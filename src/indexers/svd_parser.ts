import { XMLParser } from "fast-xml-parser";
import { RegisterField } from "../domain/types.js";
import { RegisterInput } from "../storage/db.js";

const ARRAY_TAGS = new Set(["peripheral", "register", "field", "cluster"]);
const MAX_SVD_DIM = 4096;
const MAX_SVD_TOTAL_REGISTERS = 50_000;
const MAX_SVD_FIELDS_PER_REGISTER = 256;
const MAX_SVD_CLUSTER_DEPTH = 16;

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

function expandDimIndices(dim: number, dimIndexRaw: string | null): string[] {
  const count = Math.min(dim, MAX_SVD_DIM);
  if (count <= 0) return [];
  if (dimIndexRaw) {
    const numRange = dimIndexRaw.match(/^(\d+)\s*-\s*(\d+)$/);
    if (numRange) {
      const start = Number.parseInt(numRange[1]!, 10);
      const end = Number.parseInt(numRange[2]!, 10);
      const out: string[] = [];
      const step = start <= end ? 1 : -1;
      for (let v = start; out.length < count && (step > 0 ? v <= end : v >= end); v += step) {
        out.push(String(v));
      }
      while (out.length < count) out.push(String(out.length));
      return out;
    }
    const alphaRange = dimIndexRaw.match(/^([A-Za-z])\s*-\s*([A-Za-z])$/);
    if (alphaRange) {
      const start = alphaRange[1]!.charCodeAt(0);
      const end = alphaRange[2]!.charCodeAt(0);
      const out: string[] = [];
      const step = start <= end ? 1 : -1;
      for (let c = start; out.length < count && (step > 0 ? c <= end : c >= end); c += step) {
        out.push(String.fromCharCode(c));
      }
      while (out.length < count) out.push(String(out.length));
      return out;
    }
    const parts = dimIndexRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      const out = parts.slice(0, count);
      while (out.length < count) out.push(String(out.length));
      return out;
    }
  }
  return Array.from({ length: count }, (_, i) => String(i));
}

function formatDimName(template: string, idxToken: string): string {
  return template.replace(/\[%s\]|%s/g, idxToken);
}

function readDimSpec(node: RawXmlRecord): { indices: string[]; increment: number } | null {
  const dim = parseSvdInt(getString(node, "dim"));
  if (dim === null || dim <= 0) return null;
  const increment = parseSvdInt(getString(node, "dimIncrement")) ?? 0;
  const indices = expandDimIndices(dim, getString(node, "dimIndex"));
  return { indices, increment };
}

function parseFieldList(rawField: RawXmlRecord, fallbackAccess: string | null): RegisterField[] {
  const name = getString(rawField, "name");
  if (!name) {
    return [];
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
    return [];
  }

  const access = getString(rawField, "access") ?? fallbackAccess;
  const description = cleanDescription(getString(rawField, "description"));
  const dimSpec = readDimSpec(rawField);
  if (!dimSpec) {
    return [
      {
        name,
        bitOffset,
        bitWidth,
        ...(access ? { access } : {}),
        ...(description ? { description } : {}),
      },
    ];
  }

  return dimSpec.indices.map((idxToken, i) => ({
    name: formatDimName(name, idxToken),
    bitOffset: bitOffset + i * dimSpec.increment,
    bitWidth,
    ...(access ? { access } : {}),
    ...(description ? { description } : {}),
  }));
}

interface ResolvedRegisterTemplate {
  sizeBits: number | null;
  access: string | null;
  resetValue: string | null;
  description: string | null;
  fields: RegisterField[];
}

interface SvdParseBudget {
  registers: number;
}

function consumeRegisterBudget(budget: SvdParseBudget, count = 1): void {
  budget.registers += count;
  if (budget.registers > MAX_SVD_TOTAL_REGISTERS) {
    throw new Error(
      `SVD exceeds maximum total register expansion limit (${MAX_SVD_TOTAL_REGISTERS})`,
    );
  }
}

function collectClusterRegisters(
  container: RawXmlRecord,
  prefixName: string,
  baseOffset: number,
  defaultSizeBits: number | null,
  defaultAccess: string | null,
  peripheralName: string,
  resolvedPeripheralRegs: ReadonlyMap<string, RegisterInput[]>,
  out: RegisterInput[],
  budget: SvdParseBudget,
  depth: number,
): void {
  if (depth > MAX_SVD_CLUSTER_DEPTH) {
    throw new Error(`SVD exceeds maximum cluster nesting depth (${MAX_SVD_CLUSTER_DEPTH})`);
  }
  const rawRegisters = toRecordArray(container["register"]);
  const localByName = new Map<string, RawXmlRecord>();
  for (const reg of rawRegisters) {
    const regName = getString(reg, "name");
    if (regName) localByName.set(regName, reg);
  }

  const templateCache = new Map<string, ResolvedRegisterTemplate>();
  const resolveRegTemplate = (reg: RawXmlRecord, visiting: Set<string>): ResolvedRegisterTemplate => {
    const regName = getString(reg, "name") ?? "";
    const cached = regName ? templateCache.get(regName) : undefined;
    if (cached) return cached;

    let baseTemplate: ResolvedRegisterTemplate = {
      sizeBits: defaultSizeBits,
      access: defaultAccess,
      resetValue: null,
      description: null,
      fields: [],
    };
    const derivedFrom = getString(reg, "@_derivedFrom");
    if (derivedFrom) {
      if (visiting.has(derivedFrom)) {
        throw new Error(`Circular SVD register derivedFrom reference involving "${derivedFrom}"`);
      }
      const dotIdx = derivedFrom.indexOf(".");
      if (dotIdx > 0) {
        const targetPeriph = derivedFrom.slice(0, dotIdx);
        const targetReg = derivedFrom.slice(dotIdx + 1);
        const ext = resolvedPeripheralRegs.get(targetPeriph)?.find((r) => r.registerName === targetReg);
        if (ext) {
          baseTemplate = {
            sizeBits: ext.sizeBits ?? null,
            access: ext.access ?? null,
            resetValue: ext.resetValue ?? null,
            description: ext.description ?? null,
            fields: ext.fields.map((f) => ({ ...f })),
          };
        }
      } else {
        const localBase = localByName.get(derivedFrom);
        if (localBase) {
          visiting.add(regName);
          baseTemplate = resolveRegTemplate(localBase, visiting);
          visiting.delete(regName);
        }
      }
    }

    const sizeBits = parseSvdInt(getString(reg, "size")) ?? baseTemplate.sizeBits;
    const access = getString(reg, "access") ?? baseTemplate.access;
    const resetValue = getString(reg, "resetValue") ?? baseTemplate.resetValue;
    const description = cleanDescription(getString(reg, "description")) ?? baseTemplate.description;

    const fieldsNode = asRecord(reg["fields"]);
    const rawFields = fieldsNode ? toRecordArray(fieldsNode["field"]) : [];
    let fields: RegisterField[];
    if (rawFields.length > 0) {
      fields = [];
      for (const field of rawFields) {
        for (const expanded of parseFieldList(field, access)) {
          if (fields.length >= MAX_SVD_FIELDS_PER_REGISTER) {
            throw new Error(
              `SVD register "${regName ?? ""}" exceeds maximum field limit (${MAX_SVD_FIELDS_PER_REGISTER})`,
            );
          }
          fields.push(expanded);
        }
      }
      fields.sort((a, b) => a.bitOffset - b.bitOffset);
    } else {
      fields = baseTemplate.fields.map((f) => ({ ...f }));
    }

    const resolved: ResolvedRegisterTemplate = { sizeBits, access, resetValue, description, fields };
    if (regName) templateCache.set(regName, resolved);
    return resolved;
  };

  for (const reg of rawRegisters) {
    const regName = getString(reg, "name");
    const rawOffset = getString(reg, "addressOffset");
    if (!regName || !rawOffset) {
      continue;
    }

    const tpl = resolveRegTemplate(reg, new Set<string>());
    const offsetNum = parseSvdInt(rawOffset);
    const dimSpec = readDimSpec(reg);

    if (dimSpec && offsetNum !== null) {
      consumeRegisterBudget(budget, dimSpec.indices.length);
      for (const [i, idxToken] of dimSpec.indices.entries()) {
        const itemName = formatDimName(regName, idxToken);
        const totalOffset = baseOffset + offsetNum + i * dimSpec.increment;
        const formattedOffset =
          baseOffset === 0 && i === 0 ? rawOffset : `0x${totalOffset.toString(16).toUpperCase()}`;
        out.push({
          peripheral: peripheralName,
          registerName: prefixName ? `${prefixName}_${itemName}` : itemName,
          addressOffset: formattedOffset,
          resetValue: tpl.resetValue,
          sizeBits: tpl.sizeBits,
          access: tpl.access,
          description: tpl.description,
          fields: tpl.fields.map((f) => ({ ...f })),
        });
      }
      continue;
    }

    consumeRegisterBudget(budget, 1);
    const formattedOffset =
      baseOffset > 0 && offsetNum !== null
        ? `0x${(baseOffset + offsetNum).toString(16).toUpperCase()}`
        : rawOffset;

    out.push({
      peripheral: peripheralName,
      registerName: prefixName ? `${prefixName}_${regName}` : regName,
      addressOffset: formattedOffset,
      resetValue: tpl.resetValue,
      sizeBits: tpl.sizeBits,
      access: tpl.access,
      description: tpl.description,
      fields: tpl.fields,
    });
  }

  for (const cluster of toRecordArray(container["cluster"])) {
    const clusterName = getString(cluster, "name") ?? "";
    const clusterOffset = parseSvdInt(getString(cluster, "addressOffset")) ?? 0;
    const nextSize = parseSvdInt(getString(cluster, "size")) ?? defaultSizeBits;
    const nextAccess = getString(cluster, "access") ?? defaultAccess;
    const dimSpec = readDimSpec(cluster);

    if (dimSpec) {
      for (const [i, idxToken] of dimSpec.indices.entries()) {
        const expandedName = formatDimName(clusterName, idxToken);
        const nextPrefix =
          prefixName && expandedName ? `${prefixName}_${expandedName}` : expandedName || prefixName;
        collectClusterRegisters(
          cluster,
          nextPrefix,
          baseOffset + clusterOffset + i * dimSpec.increment,
          nextSize,
          nextAccess,
          peripheralName,
          resolvedPeripheralRegs,
          out,
          budget,
          depth + 1,
        );
      }
      continue;
    }

    const nextPrefix =
      prefixName && clusterName ? `${prefixName}_${clusterName}` : clusterName || prefixName;
    collectClusterRegisters(
      cluster,
      nextPrefix,
      baseOffset + clusterOffset,
      nextSize,
      nextAccess,
      peripheralName,
      resolvedPeripheralRegs,
      out,
      budget,
      depth + 1,
    );
  }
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
  const budget: SvdParseBudget = { registers: 0 };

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
    const ownRegisters: RegisterInput[] = [];
    if (regsNode) {
      collectClusterRegisters(
        regsNode,
        "",
        0,
        pSize,
        pAccess,
        name,
        resolvedCache,
        ownRegisters,
        budget,
        0,
      );
    }

    if (inherited.length > 0) {
      consumeRegisterBudget(budget, inherited.length);
    }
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
    for (const reg of resolvePeripheral(name, new Set<string>())) {
      results.push(reg);
    }
  }
  return results;
}
