import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CATEGORY_SUBDIRS, type PackId, type PdfSubtype } from "../domain/types.js";
import { sha256File, walkFilesSafe } from "../indexers/indexer.js";
import { resolveSafePath } from "../vault/layout.js";

export interface ImportTarget {
  id: string;
  source: string;
  target: string;
  pdfSubtype?: PdfSubtype;
  editSubtype: boolean;
  replace: boolean;
}

export interface PreviewItem {
  id: string;
  target: string | null;
  status: "ignored" | "new" | "duplicate" | "identical" | "conflict" | "batch-conflict" | "blocked";
  action: "write" | "skip" | "review";
  duplicateOf?: string;
  comparison?: { incoming: string; existing: string; existingBytes: number };
}

export interface ImportPreview {
  packId: PackId;
  previewId: string;
  items: PreviewItem[];
}

export class ImportConflictError extends Error {
  constructor(message: string, readonly preview: ImportPreview) {
    super(message);
  }
}

interface PlannedFile extends ImportTarget {
  hash: string;
  existingHash?: string;
  dest: string;
  row: PreviewItem;
}

// Windows paths alias across case. Do not fold case on case-sensitive filesystems.
const pathKey = (rel: string) => process.platform === "win32" ? rel.toLowerCase() : rel;

function inspectPath(root: string, rel: string): "blocked" | "file" | "missing" {
  let current = root;
  const parts = rel.split("/");
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (stat.isSymbolicLink()) return "blocked";
    if (i === parts.length - 1) return stat.isFile() ? "file" : "blocked";
    if (!stat.isDirectory()) return "blocked";
  }
  return "blocked";
}

export function planImport(
  batchId: string, packId: PackId, root: string, targets: ImportTarget[], ignored: string[],
) {
  const groups = new Map<string, PlannedFile[]>();
  const sizes = new Set<number>();
  const files: PlannedFile[] = targets.map((target) => {
    const { source, id, target: rel } = target;
    if (process.platform === "win32" && rel.split("/").some(part =>
      /[:<>"|?*]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) {
      throw new Error(`Invalid Windows target path "${rel}"`);
    }
    const stat = fs.lstatSync(source);
    if (!stat.isFile()) throw new Error(`Invalid staged file "${id}"`);
    sizes.add(stat.size);
    const file: PlannedFile = {
      ...target, dest: resolveSafePath(root, rel), hash: sha256File(source),
      row: { id, target: rel, status: "new", action: "write" },
    };
    const key = pathKey(rel);
    const group = groups.get(key) ?? [];
    group.push(file);
    groups.set(key, group);
    return file;
  });

  // Find duplicate content even for unindexed files, without reading unrelated packs.
  const byHash = new Map<string, string>();
  const hashes = new Map<string, string>();
  for (const dir of Object.values(CATEGORY_SUBDIRS)) {
    const base = path.join(root, dir);
    if (!sizes.size || !fs.lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const abs of walkFilesSafe(base)) {
      if (!sizes.has(fs.statSync(abs).size)) continue;
      const rel = path.relative(root, abs).split(path.sep).join("/");
      const hash = sha256File(abs);
      hashes.set(pathKey(rel), hash);
      // A same-path reimport is still a duplicate source for other paths.
      const incoming = groups.get(pathKey(rel));
      if (!byHash.has(hash) && (!incoming || incoming.every(f => f.hash === hash))) byHash.set(hash, rel);
    }
  }

  // A batch cannot create both a file and a child of that file.
  const collisions = new Set<string>();
  for (const [key, group] of groups) {
    if (group.some(file => file.hash !== group[0].hash || file.pdfSubtype !== group[0].pdfSubtype)) {
      collisions.add(key);
    }
    for (let parent = path.posix.dirname(key); parent !== "." && parent !== "/"; parent = path.posix.dirname(parent)) {
      if (groups.has(parent)) {
        collisions.add(parent);
        collisions.add(key);
      }
    }
  }

  for (const [key, group] of groups) {
    const first = group[0];
    const state = inspectPath(root, first.target);
    const existing = state === "file" ? hashes.get(key) ?? sha256File(first.dest) : undefined;
    for (const file of group) {
      file.existingHash = existing;
      const { row, hash } = file;
      if (collisions.has(key)) {
        row.status = "batch-conflict";
        row.action = "review";
      } else if (state === "blocked") {
        row.status = "blocked";
        row.action = "review";
      } else if (file !== first || existing === hash) {
        row.status = "identical";
        row.action = "skip";
        row.duplicateOf = first.target;
      } else if (existing !== undefined) {
        row.status = "conflict";
        row.action = "review";
        row.comparison = {
          incoming: hash.slice(0, 12), existing: existing.slice(0, 12),
          existingBytes: fs.statSync(first.dest).size,
        };
      } else if (byHash.has(hash)) {
        row.status = "duplicate";
        row.duplicateOf = byHash.get(hash);
      }
      if (row.action !== "review" && !byHash.has(hash)) byHash.set(hash, file.target);
    }
  }

  const items = files.map(file => file.row);
  for (const id of ignored) items.push({ id, target: null, status: "ignored", action: "skip" });
  // Replacement consent is separate from the snapshot and only valid for that snapshot.
  const previewId = crypto.createHash("sha256").update(JSON.stringify([
    batchId, packId, items, files.map(f => [f.hash, f.existingHash, f.pdfSubtype, f.editSubtype]),
  ])).digest("hex");
  return { preview: { packId, previewId, items }, files };
}

export function validatePlan(plan: ReturnType<typeof planImport>, previewId?: string) {
  const { files, preview } = plan;
  if (previewId !== undefined && previewId !== preview.previewId) {
    throw new ImportConflictError("Import preview changed. Review the updated files.", preview);
  }
  for (const { row, replace } of files) {
    if (replace ? (!previewId || row.status !== "conflict") : row.action === "review") {
      throw new ImportConflictError("Resolve import conflicts before committing.", preview);
    }
  }
}

export function applyImport<T>(
  plan: ReturnType<typeof planImport>, root: string, batchDir: string, index: () => T,
): T {
  const recovery = path.join(batchDir, "recovery");
  const applied: PlannedFile[] = [];
  const createdDirs = new Set<string>();
  const backupPath = (f: PlannedFile) => resolveSafePath(recovery, f.target);
  const changed = () => new ImportConflictError("File changed during import. Preview again.", plan.preview);
  try {
    for (const file of plan.files) {
      if (file.row.action === "skip") continue;
      const { dest, source, target, replace } = file;
      const state = inspectPath(root, target);
      if (state !== (replace ? "file" : "missing")) throw changed();
      const dir = path.dirname(dest);
      // mkdirSync may return a namespaced Windows path, unlike path.dirname().
      for (let p = dir; p !== root && p !== path.dirname(p) && !fs.existsSync(p); p = path.dirname(p)) {
        createdDirs.add(p);
      }
      fs.mkdirSync(dir, { recursive: true });
      if (replace) {
        const backup = backupPath(file);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.copyFileSync(dest, backup, fs.constants.COPYFILE_EXCL);
        if (sha256File(backup) !== file.existingHash) throw changed();
        const temp = path.join(dir, `.import-${crypto.randomUUID()}.tmp`);
        fs.copyFileSync(source, temp, fs.constants.COPYFILE_EXCL);
        try {
          if (sha256File(temp) !== file.hash) throw changed();
          if (inspectPath(root, target) !== "file" || sha256File(dest) !== file.existingHash) throw changed();
          fs.renameSync(temp, dest);
        } catch (error) {
          fs.unlinkSync(temp);
          throw error;
        }
      } else {
        // Exclusively create even if another writer appeared after preflight.
        try {
          fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") throw changed();
          throw error;
        }
      }
      applied.push(file);
    }
    for (const file of plan.files) {
      if (inspectPath(root, file.target) !== "file" || sha256File(file.dest) !== file.hash) throw changed();
    }
    return index();
  } catch (error) {
    const failures: string[] = [];
    for (const file of applied.reverse()) {
      try {
        if (inspectPath(root, file.target) !== "file" || sha256File(file.dest) !== file.hash) throw changed();
        if (file.replace) fs.renameSync(backupPath(file), file.dest);
        else fs.unlinkSync(file.dest);
      } catch (err) {
        failures.push(`${file.target}: ${err}`);
      }
    }
    for (const dir of [...createdDirs].sort((a, b) => b.length - a.length)) {
      try { fs.rmdirSync(dir); } catch { /* Never remove a nonempty directory. */ }
    }
    if (failures.length) {
      fs.mkdirSync(recovery, { recursive: true });
      throw new Error(`${error}. Rollback incomplete, recovery files in ${recovery}: ${failures.join("; ")}`, { cause: error });
    }
    fs.rmSync(recovery, { recursive: true, force: true });
    throw error;
  }
}
