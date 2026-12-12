import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const metadataKeys = ["vendor", "series", "model", "sdk", "version"] as const;
const field = z.string().trim().max(100).regex(/^[^\\/\x00-\x1f\x7f]*$/, "Expected a label, not a path");
export const ConfirmedValuesSchema = z.object({
  vendor: field, series: field, model: field, sdk: field, version: field,
}).strict();
export type ConfirmedValues = z.infer<typeof ConfirmedValuesSchema>;
export type MetadataFilter = Partial<ConfirmedValues>;
export const ConfirmationSchema = z.object({
  group: z.number().int().nonnegative(),
  values: ConfirmedValuesSchema,
}).strict();

const relativeFile = z.string().refine(rel =>
  /^(sdk|svd|examples|notes|pdfs)\//.test(rel) && !/[\\:\x00-\x1f]/.test(rel) &&
  rel.split("/").every(p => p && p !== "." && p !== ".."), "Invalid metadata asset path");

export const fileKey = (rel: string) => process.platform === "win32" ? rel.toLowerCase() : rel;
export const ConfirmedGroupsSchema = z.array(z.object({
  values: ConfirmedValuesSchema.refine(v => Object.values(v).some(Boolean)),
  files: z.array(z.object({ path: relativeFile, sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1),
}).strict()).refine(groups => {
  const files = groups.flatMap(g => g.files.map(f => fileKey(f.path)));
  return files.length === new Set(files).size;
}, "Duplicate metadata asset path");
type Groups = z.infer<typeof ConfirmedGroupsSchema>;
const documentSchema = z.object({ version: z.literal(1), groups: ConfirmedGroupsSchema }).strict();
export const METADATA_FILE = ".sdk-metadata.json";
export type ConfirmedFiles = Map<string, { path: string; sha256: string; values: ConfirmedValues }>;

export function expandGroups(groups: Groups): ConfirmedFiles {
  const files: ConfirmedFiles = new Map();
  for (const { values, files: entries } of groups) {
    for (const file of entries) files.set(fileKey(file.path), { ...file, values });
  }
  return files;
}

export function groupFiles(files: ConfirmedFiles): Groups {
  const groups = new Map<string, Groups[number]>();
  for (const { path, sha256, values } of files.values()) {
    const key = JSON.stringify(values);
    const group = groups.get(key) ?? { values, files: [] };
    group.files.push({ path, sha256 });
    groups.set(key, group);
  }
  return [...groups.values()];
}

// The sidecar is outside all indexed category directories. Never follow a link to it.
export function readConfirmed(root: string): ConfirmedFiles {
  const file = path.join(root, METADATA_FILE);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return new Map();
  if (!stat.isFile()) throw new Error(`Invalid ${METADATA_FILE} in pack`);
  return expandGroups(documentSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))).groups);
}

function save(root: string, files: ConfirmedFiles) {
  const file = path.join(root, METADATA_FILE);
  if (!files.size) {
    fs.rmSync(file, { force: true });
    return;
  }
  const data = documentSchema.parse({ version: 1, groups: groupFiles(files) });
  const temp = path.join(root, `.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Keep sidecars and the index in step, including both packs of a move.
export function updateConfirmed<T>(
  roots: string[], edit: (...packs: ConfirmedFiles[]) => void, commit: () => T,
): T {
  const before = new Map([...new Set(roots)].map(root => [root, readConfirmed(root)]));
  const after = new Map([...before].map(([root, files]) => [root, new Map(files)]));
  edit(...roots.map(root => after.get(root)!));
  const written: string[] = [];
  try {
    for (const [root, files] of after) {
      const old = before.get(root)!;
      if (files.size === old.size && [...files].every(([key, f]) => old.get(key) === f)) continue;
      save(root, files);
      written.push(root);
    }
    return commit();
  } catch (error) {
    const failures: unknown[] = [];
    for (const root of written.reverse()) {
      try { save(root, before.get(root)!); } catch (err) { failures.push(err); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], "Metadata rollback incomplete");
    throw error;
  }
}
