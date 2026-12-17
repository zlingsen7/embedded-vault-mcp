import { z } from "zod";
import { isSupportedArchive, stripArchiveExtension } from "./archive.js";

const evidenceSchema = z.object({
  value: z.string(),
  source: z.string(),
  rule: z.string(),
  confidence: z.enum(["high", "medium", "low"]),
  scope: z.enum(["sdk", "project", "device", "path"]),
});
type Evidence = z.infer<typeof evidenceSchema>;
const fieldSchema = z.object({
  value: z.string().nullable(),
  conflict: z.boolean(),
  candidates: z.array(evidenceSchema),
  omitted: z.number(),
});
const keys = ["vendor", "series", "model", "sdk", "version"] as const;
type Key = typeof keys[number];

export const MetadataGroupSchema = z.object({
  root: z.string(),
  itemIds: z.array(z.string()),
  fields: z.object({
    vendor: fieldSchema, series: fieldSchema, model: fieldSchema, sdk: fieldSchema, version: fieldSchema,
  }),
});
export type MetadataGroup = z.infer<typeof MetadataGroupSchema>;

export interface MetadataInput {
  id: string;
  relPath: string;
  /** Archive name or selected local folder's basename, never an absolute path. */
  container?: string;
  snippet?: string;
}

// Keep CubeMX, CubeIDE and utility headers such as stm32tools.h out of the family list.
const cubeName = /^stm32cube(?:[_-]fw)?[_-]?([a-z]\d|w[bl]|mp)(?:[_-]v?(\d+\.\d+\.\d+))?(?:[-_].*)?$/i;
const idfName = /^esp[-_]idf(?:[-_]v?(\d+\.\d+(?:\.\d+)?(?:-(?:rc|beta|alpha)\d*)?))?(?:[-_].*)?$/i;
const idfHeader = /(?:^|\/)components\/esp_common\/include\/esp_idf_version\.h$/i;
const idfCmake = /(?:^|\/)tools\/cmake\/version\.cmake$/i;
const cubeDrivers = /(?:^|\/)Drivers\/STM32[a-z][a-z0-9]xx_HAL_Driver\//i;
const config = /^sdkconfig(?:\.defaults(?:\.[\w-]+)?)?$/i;
const rank = { high: 3, medium: 2, low: 1 };
const parent = (name: string) => name.slice(0, Math.max(0, name.lastIndexOf("/")));
const basename = (name: string) => name.slice(name.lastIndexOf("/") + 1);

const XML_COMMENT_FILE_RE = /\.(?:xml|svd|html?|md)$/i;
const IDF_CMAKE_PART_RES = ["MAJOR", "MINOR", "PATCH"].map(
  (part) => new RegExp(`^[ \\t]*set[ \\t]*\\([ \\t]*IDF_VERSION_${part}[ \\t]+"?(\\d{1,5})"?[ \\t]*\\)`, "im"),
);
const IDF_HEADER_PART_RES = ["MAJOR", "MINOR", "PATCH"].map(
  (part) => new RegExp(`^[ \\t]*#[ \\t]*define[ \\t]+ESP_IDF_VERSION_${part}[ \\t]+\\(?(\\d{1,5})\\)?(?:[ \\t\\r]|$)`, "im"),
);
const SDKCONFIG_TARGET_RE = /^[ \t]*CONFIG_IDF_TARGET[ \t]*=[ \t]*["']?(esp32(?:[a-z]\d+)?|esp8266)["']?[ \t\r]*$/im;
const IOC_USER_NAME_RE = /^[ \t]*Mcu\.UserName[ \t]*=[ \t]*(STM32[A-Z0-9]+)[ \t\r]*$/im;
const IOC_NAME_RE = /^[ \t]*Mcu\.Name[ \t]*=[ \t]*(STM32[A-Z0-9]+)[ \t\r]*$/im;

function stripDelimitedComments(text: string, open: string, close: string): string {
  let start = text.indexOf(open);
  if (start === -1) return text;
  let out = "";
  let cursor = 0;
  while (start !== -1) {
    out += text.slice(cursor, start);
    const end = text.indexOf(close, start + open.length);
    if (end === -1) {
      return out + text.slice(start);
    }
    cursor = end + close.length;
    start = text.indexOf(open, cursor);
  }
  return out + text.slice(cursor);
}

function parseInput(input: MetadataInput) {
  const name = input.container ? `${input.container}/${input.relPath}` : input.relPath;
  const base = basename(name);
  const rawSnippet = (input.snippet ?? "").slice(0, 16384);
  const text = XML_COMMENT_FILE_RE.test(base)
    ? stripDelimitedComments(rawSnippet, "<!--", "-->")
    : rawSnippet;
  const manifest = /^package\.xml$/i.test(base) ? /<PackDescription\b[^>]*>/i.exec(text)?.[0] : undefined;
  const project = config.test(base) || /\.ioc$/i.test(base);
  return { id: input.id, name, base, text, manifest, project };
}
type Entry = ReturnType<typeof parseInput>;

// Collect roots before assigning files so evidence is independent of traversal order.
export function detectMetadata(inputs: MetadataInput[]): MetadataGroup[] {
  const entries = inputs.map(parseInput);
  const roots = new Set<string>();
  const projects = new Set<string>();
  for (const { name, manifest, project } of entries) {
    if (manifest && /\b(?:Release|Patch)\s*=\s*["']FW\./i.test(manifest)) roots.add(parent(name));
    if (project) projects.add(parent(name));
    const marker = idfHeader.exec(name) ?? idfCmake.exec(name) ?? cubeDrivers.exec(name);
    if (marker) roots.add(name.slice(0, marker.index));
  }

  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    let root = "";
    let project: string | undefined;
    let sdk = false;
    let dir = parent(entry.name);
    while (true) {
      const part = basename(dir);
      if (projects.has(dir)) project ??= dir;
      if (roots.has(dir) || cubeName.test(stripArchiveExtension(part)) || idfName.test(stripArchiveExtension(part))) {
        root = dir;
        sdk = true;
        break;
      }
      if (isSupportedArchive(part) || !dir) {
        root = project ?? dir;
        break;
      }
      dir = parent(dir);
    }
    const bucket = groups.get(root) ?? [];
    bucket.push(entry);
    groups.set(root, bucket);
    if (sdk) roots.add(root);
  }

  return Array.from(groups, ([root, entries]) => ({
    root: root || ".",
    itemIds: entries.map(e => e.id),
    fields: inferFields(root, entries, roots.has(root)),
  })).sort((a, b) => a.root.localeCompare(b.root));
}

function inferFields(root: string, entries: Entry[], isSdkRoot: boolean): MetadataGroup["fields"] {
  const evidence: Record<Key, Evidence[]> = { vendor: [], series: [], model: [], sdk: [], version: [] };
  function record(
    source: string, rule: string, confidence: Evidence["confidence"], scope: Evidence["scope"],
    values: Partial<Record<Key, string | undefined>>,
  ) {
    for (const key of keys) {
      const value = values[key];
      if (value) evidence[key].push({ value, source, rule, confidence, scope });
    }
  }
  const st = { vendor: "STMicroelectronics" };
  const esp = { vendor: "Espressif" };
  const idf = { ...esp, sdk: "ESP-IDF" };
  const cube = (family: string) => ({
    ...st, series: "STM32" + family.toUpperCase(), sdk: "STM32Cube" + family.toUpperCase(),
  });
  const label = stripArchiveExtension(basename(root));
  const fw = cubeName.exec(label);
  const idfDir = idfName.exec(label);
  if (fw) record(root, "STM32Cube 目录名", "low", "path", { ...cube(fw[1]), version: fw[2] });
  if (idfDir) record(root, "ESP-IDF 目录名", "low", "path", { ...idf, version: idfDir[1] });

  for (const { name, base, text, manifest } of entries) {
    if (manifest) {
      const release = /\bRelease\s*=\s*["']FW\.([a-z][a-z0-9])\.(\d+\.\d+\.\d+)["']/i.exec(manifest);
      const patch = /\bPatch\s*=\s*["']FW\.([a-z][a-z0-9])\.(\d+\.\d+\.\d+)["']/i.exec(manifest);
      const current = patch ?? release;
      if (current) {
        record(name, patch ? "PackDescription.Patch" : "PackDescription.Release", "high", "sdk",
          { ...cube(current[1]), version: current[2] });
        if (patch && release && patch[1].toUpperCase() !== release[1].toUpperCase()) {
          record(name, "PackDescription.Release", "high", "sdk", { ...cube(release[1]), version: release[2] });
        }
      }
    }
    // A vendored header in an example can belong to a different IDF release.
    const standaloneHeader = /^esp_idf_version\.h$/i.test(base) && (!isSdkRoot || parent(name) === root);
    if (standaloneHeader || idfHeader.test(name) || idfCmake.test(name)) {
      const cmake = idfCmake.test(name);
      const clean = stripDelimitedComments(text, "/*", "*/");
      const partRes = cmake ? IDF_CMAKE_PART_RES : IDF_HEADER_PART_RES;
      const parts = partRes.map((re) => re.exec(clean)?.[1]);
      if (parts.every(Boolean)) {
        record(name, cmake ? "IDF_VERSION 三段版本" : "ESP_IDF_VERSION 三段宏", "high", "sdk",
          { ...idf, version: parts.join(".") });
      }
    }
    if (config.test(base)) {
      const raw = SDKCONFIG_TARGET_RE.exec(text)?.[1];
      if (raw) record(name, "CONFIG_IDF_TARGET", "high", "project", {
        ...idf, series: raw.slice(0, 5).toUpperCase() === "ESP32" ? "ESP32" : "ESP8266",
        model: raw.toUpperCase().replace(/^ESP32([A-Z])/, "ESP32-$1"),
      });
    }
    if (/\.ioc$/i.test(base)) {
      const model = (IOC_USER_NAME_RE.exec(text) ?? IOC_NAME_RE.exec(text))?.[1];
      if (model && model.length >= 9) record(name, "CubeMX 工程目标", "high", "project", {
        ...st, series: model.slice(0, 7).toUpperCase(), model: model.toUpperCase(),
      });
    }
    if (/\.(svd|xml)$/i.test(base)) {
      const device = /<device\b[^>]*>([\s\S]*?)(?:<peripherals\b|<\/device>|$)/i.exec(text)?.[1];
      const model = device && /<name>\s*(STM32[A-Z0-9]{2,12})\s*<\/name>/i.exec(device)?.[1];
      if (model) record(name, "SVD device.name", "medium", "device", {
        ...st, series: model.slice(0, 7).toUpperCase(),
        model: model.length >= 9 && !/x$/i.test(model) ? model.toUpperCase() : undefined,
      });
    }
    // Headers distributed with a family SDK do not establish a specific target or SDK version.
    const series = /^(stm32(?:[a-z]\d|w[bl]|mp))(?:[a-z0-9]*|xx_hal[^/]*)\.h$/i.exec(base)?.[1];
    if (series) record(name, "STM32 头文件名", "low", "path", { ...st, series: series.toUpperCase() });
  }

  function resolve(key: Key) {
    // Project and device hints remain visible but cannot override the containing SDK.
    const priority = (hint: Evidence) => isSdkRoot && (hint.scope === "project" || hint.scope === "device")
      ? rank[hint.confidence] - 3 : rank[hint.confidence];
    const sorted = evidence[key].sort((a, b) =>
      priority(b) - priority(a) || a.source.localeCompare(b.source) || a.value.localeCompare(b.value));
    const unique = new Map<string, Evidence>();
    for (const hint of sorted) {
      if (!unique.has(hint.value)) unique.set(hint.value, hint);
    }
    const candidates = [...unique.values()];
    const first = candidates[0];
    const conflict = candidates.length > 1 && priority(first) === priority(candidates[1]);
    return {
      value: first && !conflict && priority(first) > 0 ? first.value : null,
      conflict,
      candidates: candidates.slice(0, 12),
      omitted: Math.max(0, candidates.length - 12),
    };
  }
  return { vendor: resolve("vendor"), series: resolve("series"), model: resolve("model"),
    sdk: resolve("sdk"), version: resolve("version") };
}
