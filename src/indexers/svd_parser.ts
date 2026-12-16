import { XMLParser } from "fast-xml-parser";
import { RegisterField } from "../domain/types.js";
import { RegisterInput } from "../storage/db.js";

const ARRAY_TAGS = new Set(["peripheral", "register", "field", "cluster"]);

const svdParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
  trimValues: true,
  isArray: (tagName) => ARRAY_TAGS.has(tagName),
});

interface RawXmlRecord {
  [key: string]: unknown;
}

function asRecord(val: unknown): RawXmlRecord | null {
  return val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as RawXmlRecord)
    : null;
}

function toRecordArray(val: unknown): RawXmlRecord[] {
  if (Array.isArray(val)) {
    return val.map(asRecord).filter((item): item is RawXmlRecord => item !== null);
  }
  const single = asRecord(val);
  return single ? [single] : [];
}

function getString(node: RawXmlRecord, key: string): string | null {
  const val = node[key];
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof val === "number") {
    return String(val);
  }
  return null;
}

function cleanDescription(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const cleaned = raw.replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

function parseSvdInt(raw: string | null): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (/^0x[0-9a-f]+$/i.test(trimmed)) {
    return Number.parseInt(trimmed.slice(2), 16);
  }
  if (/^0b[01]+$/i.test(trimmed)) {
    return Number.parseInt(trimmed.slice(2), 2);
  }
  if (/^#[01]+$/.test(trimmed)) {
    return Number.parseInt(trimmed.slice(1), 2);
  }
  if (/^-?\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  return null;
}

function parseField(rawField: RawXmlRecord, fallbackAccess: string | null): RegisterField | null {
  const name = getString(rawField, "name");
  if (!name) {
    return null;
  }

  let bitOffset: number | null = null;
  let bitWidth: number | null = null;

  const rawOffset = parseSvdInt(getString(rawField, "bitOffset"));
  if (rawOffset !== null) {
    bitOffset = rawOffset;
    bitWidth = parseSvdInt(getString(rawField, "bitWidth")) ?? 1;
  } else {
    const lsb = parseSvdInt(getString(rawField, "lsb"));
    const msb = parseSvdInt(getString(rawField, "msb"));
    if (lsb !== null && msb !== null) {
      bitOffset = Math.min(lsb, msb);
      bitWidth = Math.abs(msb - lsb) + 1;
    } else {
      const bitRange = getString(rawField, "bitRange");
      const rangeMatch = bitRange?.match(/\[\s*(\d+)\s*:\s*(\d+)\s*\]/);
      if (rangeMatch) {
        const a = Number.parseInt(rangeMatch[1] ?? "0", 10);
        const b = Number.parseInt(rangeMatch[2] ?? "0", 10);
        bitOffset = Math.min(a, b);
        bitWidth = Math.abs(a - b) + 1;
      }
    }
  }

  if (bitOffset === null || bitWidth === null || bitOffset < 0 || bitWidth <= 0) {
    return null;
  }

  const access = getString(rawField, "access") ?? fallbackAccess;
  const description = cleanDescription(getString(rawField, "description"));

  return {
    name,
    bitOffset,
    bitWidth,
    ...(access ? { access } : {}),
    ...(description ? { description } : {}),
  };
}

function collectClusterRegisters(
  container: RawXmlRecord,
  prefixName: string,
  baseOffset: number,
  defaultSizeBits: number | null,
  defaultAccess: string | null,
  peripheralName: string,
): RegisterInput[] {
  const out: RegisterInput[] = [];
  const rawRegisters = toRecordArray(container["register"]);
  for (const reg of rawRegisters) {
    const regName = getString(reg, "name");
    const rawOffset = getString(reg, "addressOffset");
    if (!regName || !rawOffset) {
      continue;
    }

    const offsetNum = parseSvdInt(rawOffset);
    const formattedOffset =
      baseOffset > 0 && offsetNum !== null
        ? `0x${(baseOffset + offsetNum).toString(16).toUpperCase()}`
        : rawOffset;

    const sizeBits = parseSvdInt(getString(reg, "size")) ?? defaultSizeBits;
    const access = getString(reg, "access") ?? defaultAccess;
    const resetValue = getString(reg, "resetValue");
    const description = cleanDescription(getString(reg, "description"));

    const fieldsNode = asRecord(reg["fields"]);
    const rawFields = fieldsNode ? toRecordArray(fieldsNode["field"]) : [];
    const fields = rawFields
      .map((field) => parseField(field, access))
      .filter((f): f is RegisterField => f !== null)
      .sort((a, b) => a.bitOffset - b.bitOffset);

    out.push({
      peripheral: peripheralName,
      registerName: prefixName ? `${prefixName}_${regName}` : regName,
      addressOffset: formattedOffset,
      resetValue,
      sizeBits,
      access,
      description,
      fields,
    });
  }

  for (const cluster of toRecordArray(container["cluster"])) {
    const clusterName = getString(cluster, "name") ?? "";
    const clusterOffset = parseSvdInt(getString(cluster, "addressOffset")) ?? 0;
    const nextPrefix = prefixName && clusterName ? `${prefixName}_${clusterName}` : clusterName || prefixName;
    const nextSize = parseSvdInt(getString(cluster, "size")) ?? defaultSizeBits;
    const nextAccess = getString(cluster, "access") ?? defaultAccess;
    out.push(
      ...collectClusterRegisters(
        cluster,
        nextPrefix,
        baseOffset + clusterOffset,
        nextSize,
        nextAccess,
        peripheralName,
      ),
    );
  }

  return out;
}

export function parseSvdRegisters(xmlContent: string): RegisterInput[] {
  const parsed: unknown = svdParser.parse(xmlContent);
  const root = asRecord(parsed);
  const device = root ? asRecord(root["device"]) : null;
  if (!device) {
    return [];
  }

  const deviceSizeBits = parseSvdInt(getString(device, "size"));
  const deviceAccess = getString(device, "access");
  const peripheralsNode = asRecord(device["peripherals"]);
  const peripheralNodes = peripheralsNode ? toRecordArray(peripheralsNode["peripheral"]) : [];

  const byName = new Map<string, RawXmlRecord>();
  const orderedNames: string[] = [];

  for (const pNode of peripheralNodes) {
    const name = getString(pNode, "name");
    if (!name) {
      continue;
    }
    if (!byName.has(name)) {
      orderedNames.push(name);
    }
    byName.set(name, pNode);
  }

  const resolvedCache = new Map<string, RegisterInput[]>();

  const resolvePeripheral = (name: string, visiting: Set<string>): RegisterInput[] => {
    const cached = resolvedCache.get(name);
    if (cached) {
      return cached;
    }
    if (visiting.has(name)) {
      throw new Error(`Circular SVD derivedFrom reference involving peripheral "${name}"`);
    }

    const pNode = byName.get(name);
    if (!pNode) {
      return [];
    }

    visiting.add(name);
    const derivedFrom = getString(pNode, "@_derivedFrom");
    const inherited = derivedFrom ? resolvePeripheral(derivedFrom, visiting) : [];
    visiting.delete(name);

    const pSize = parseSvdInt(getString(pNode, "size")) ?? deviceSizeBits;
    const pAccess = getString(pNode, "access") ?? deviceAccess;
    const regsNode = asRecord(pNode["registers"]);
    const ownRegisters = regsNode
      ? collectClusterRegisters(regsNode, "", 0, pSize, pAccess, name)
      : [];

    const mergedByName = new Map<string, RegisterInput>();
    for (const reg of inherited) {
      mergedByName.set(reg.registerName, {
        ...reg,
        peripheral: name,
        fields: reg.fields.map((f) => ({ ...f })),
      });
    }
    for (const reg of ownRegisters) {
      mergedByName.set(reg.registerName, reg);
    }

    const resolved = Array.from(mergedByName.values());
    resolvedCache.set(name, resolved);
    return resolved;
  };

  const results: RegisterInput[] = [];
  for (const name of orderedNames) {
    results.push(...resolvePeripheral(name, new Set<string>()));
  }
  return results;
}
