import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  AssetCategory,
  AssetCategorySchema,
  CATEGORY_SUBDIRS,
  PackId,
  PackKind,
  PackKindSchema,
  PackSlugSchema,
  PdfSubtype,
  PdfSubtypeSchema,
  ProjectUsesSchema,
  makePackId,
} from "../domain/types.js";
import { PackIndexResult, sha256File, VaultIndexer } from "../indexers/indexer.js";
import { isJunkArchivePath, validateArchiveEntryPath } from "../ingest/archive.js";
import { classifyBatch } from "../ingest/classifier.js";
import { VaultDb } from "../storage/db.js";
import { ConfirmedValues, ConfirmedValuesSchema, fileKey, updateConfirmed } from "../vault/confirmed.js";
import { resolveSafePath, VaultManager } from "../vault/layout.js";

const CleanNoteEntrySchema = z
  .object({
    relPath: z.string().trim().min(1),
    content: z.string().optional(),
    sourceFile: z.string().trim().min(1).optional(),
  })
  .refine((val) => val.content !== undefined || val.sourceFile !== undefined, {
    message: 'Note entry must specify either "content" or "sourceFile"',
  });

const CleanMetadataSchema = z
  .object({
    vendor: z.string().default(""),
    series: z.string().default(""),
    model: z.string().default(""),
    sdk: z.string().default(""),
    version: z.string().default(""),
  })
  .transform((val) => ConfirmedValuesSchema.parse(val));

const CleanFileEntrySchema = z.object({
  source: z.string().trim().min(1),
  category: AssetCategorySchema,
  targetRel: z.string().trim().min(1).optional(),
  pdfSubtype: PdfSubtypeSchema.optional(),
  replace: z.boolean().optional(),
  metadata: CleanMetadataSchema.optional(),
});

const CleanPackPlanSchema = z.object({
  kind: PackKindSchema,
  slug: PackSlugSchema,
  name: z.string().trim().min(1),
  description: z.string().optional(),
  notes: z.array(CleanNoteEntrySchema).default([]),
  files: z.array(CleanFileEntrySchema).default([]),
});

const CleanProjectPlanSchema = z.object({
  slug: PackSlugSchema,
  name: z.string().trim().min(1),
  description: z.string().optional(),
  uses: ProjectUsesSchema.partial().optional(),
  workspacePath: z.string().trim().min(1).optional(),
  syncWorkspace: z.boolean().optional(),
});

export const CleanIngestPlanSchema = z.object({
  version: z.literal(1).default(1),
  packs: z.array(CleanPackPlanSchema).default([]),
  projects: z.array(CleanProjectPlanSchema).default([]),
  archiveInbox: z.boolean().optional(),
  archiveSources: z.array(z.string().trim().min(1)).optional(),
});

export type CleanIngestPlan = z.infer<typeof CleanIngestPlanSchema>;
export type CleanFileEntry = z.infer<typeof CleanFileEntrySchema>;

export interface CleanIngestPackReport {
  packId: PackId;
  created: boolean;
  notesWritten: number;
  filesCopied: number;
  filesSkipped: number;
  filesConflicted: number;
  indexResult: PackIndexResult;
}

export interface CleanIngestResult {
  packs: CleanIngestPackReport[];
  projects: Array<{ slug: string; created: boolean; syncedWorkspace?: string }>;
  archived: Array<{ from: string; to: string }>;
  warnings: string[];
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function stripCategoryPrefix(relPath: string, category: AssetCategory): string {
  const clean = validateArchiveEntryPath(relPath);
  const parts = clean.split("/").filter(Boolean);
  const first = parts[0]?.toLowerCase();
  const subdir = CATEGORY_SUBDIRS[category];
  if (parts.length >= 2 && (first === subdir || first === category)) {
    return parts.slice(1).join("/");
  }
  return clean;
}

const MAX_CLEAN_NOTE_BYTES = 1024 * 1024;
const SAFE_CLEAN_NOTE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".txt",
]);

function normalizeCleanNoteSubPath(relPath: string): string {
  const sub = stripCategoryPrefix(relPath, "note");
  if (!sub) {
    throw new Error(`Invalid empty note path "${relPath}"`);
  }
  const ext = path.posix.extname(sub).toLowerCase();
  const normalized = ext ? sub : `${sub}.md`;
  const finalExt = path.posix.extname(normalized).toLowerCase();
  if (!SAFE_CLEAN_NOTE_EXTENSIONS.has(finalExt)) {
    throw new Error(
      `Unsupported clean note extension "${finalExt || "(none)"}". Allowed: ${Array.from(SAFE_CLEAN_NOTE_EXTENSIONS).join(", ")}`,
    );
  }
  return normalized;
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomUUID()}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
    }
  }
}

function hasConfirmedValues(values?: ConfirmedValues): values is ConfirmedValues {
  return Boolean(values && Object.values(values).some((v) => Boolean(v && v.trim())));
}

export function ensureVaultPack(
  vault: VaultManager,
  input: { kind: PackKind; slug: string; name: string; description?: string },
): { packId: PackId; created: boolean } {
  vault.ensureLayout();
  const kind = PackKindSchema.parse(input.kind);
  const slug = PackSlugSchema.parse(input.slug);
  const manifest = vault.readManifest();

  if (kind === "project") {
    const existing = manifest.projects[slug];
    if (existing) {
      vault.updateProject({
        slug,
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
      });
      return { packId: makePackId("project", slug), created: false };
    }
    vault.createProject({
      slug,
      name: input.name,
      description: input.description ?? "",
    });
    return { packId: makePackId("project", slug), created: true };
  }

  const bucket =
    kind === "chip"
      ? manifest.chips
      : kind === "component"
        ? manifest.components
        : manifest.boards;
  if (bucket[slug]) {
    vault.updateSharedPack({
      kind,
      slug,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
    });
    return { packId: makePackId(kind, slug), created: false };
  }

  vault.createSharedPack({
    kind,
    slug,
    name: input.name,
    description: input.description ?? "",
  });
  return { packId: makePackId(kind, slug), created: true };
}

function collectCopyEntries(
  sourceAbs: string,
  category: AssetCategory,
  targetRelOverride: string | undefined,
  warnings: string[],
): Array<{ srcAbs: string; subRel: string }> {
  if (!fs.existsSync(sourceAbs)) {
    throw new Error(`Source path not found: "${sourceAbs}"`);
  }
  const stat = fs.lstatSync(sourceAbs);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to copy top-level symlink: "${sourceAbs}"`);
  }

  if (stat.isFile()) {
    const subRel = targetRelOverride
      ? stripCategoryPrefix(targetRelOverride, category)
      : path.basename(sourceAbs);
    if (!subRel) {
      throw new Error(`Invalid targetRel "${targetRelOverride ?? ""}"`);
    }
    return [{ srcAbs: sourceAbs, subRel }];
  }

  if (!stat.isDirectory()) {
    throw new Error(`Unsupported source path type: "${sourceAbs}"`);
  }

  const baseTarget = targetRelOverride
    ? stripCategoryPrefix(targetRelOverride, category)
    : path.basename(sourceAbs);
  const realRoot = fs.realpathSync(sourceAbs);
  const stack: string[] = [sourceAbs];
  const rawCollected: Array<{ srcAbs: string; rel: string; subRel: string }> = [];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const dirents = fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      const full = path.join(current, dirent.name);
      if (dirent.isSymbolicLink()) {
        warnings.push(`Skipped symlink while copying "${sourceAbs}": "${full}"`);
        continue;
      }
      const rel = toPosix(path.relative(sourceAbs, full));
      if (isJunkArchivePath(rel)) continue;
      if (dirent.isDirectory()) {
        const lower = dirent.name.toLowerCase();
        if (lower === "node_modules" || lower === ".git") continue;
        const realChild = fs.realpathSync(full);
        const relReal = path.relative(realRoot, realChild);
        if (relReal === ".." || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
          warnings.push(`Skipped directory escaping root: "${full}"`);
          continue;
        }
        stack.push(full);
      } else if (dirent.isFile()) {
        const subRel = baseTarget ? `${baseTarget}/${rel}` : rel;
        rawCollected.push({ srcAbs: full, rel, subRel });
      }
    }
  }

  if (category === "sdk" || category === "example") {
    const classifyKey = (rel: string): string => (category === "example" ? `examples/${rel}` : rel);
    const classifications = classifyBatch(
      rawCollected.map((item) => ({ relPath: classifyKey(item.rel) })),
    );
    return rawCollected
      .filter((item) => classifications.get(classifyKey(item.rel))?.category !== "ignore")
      .map(({ srcAbs, subRel }) => ({ srcAbs, subRel }));
  }

  return rawCollected.map(({ srcAbs, subRel }) => ({ srcAbs, subRel }));
}

export function copyAssetIntoPack(
  vault: VaultManager,
  db: VaultDb,
  opts: {
    kind: PackKind;
    slug: string;
    entry: CleanFileEntry;
    baseDir?: string;
    skipIndex?: boolean;
  },
): {
  copied: number;
  skipped: number;
  conflicted: number;
  warnings: string[];
  pdfSubtypeOverrides: Record<string, PdfSubtype>;
  confirmedEntries: Array<{ relPath: string; sha256: string; values: ConfirmedValues }>;
  clearedMetadataPaths: string[];
  indexResult?: PackIndexResult;
} {
  const validKind = PackKindSchema.parse(opts.kind);
  const validSlug = PackSlugSchema.parse(opts.slug);
  if (!vault.getPackEntry(vault.readManifest(), validKind, validSlug)) {
    throw new Error(`Pack "${makePackId(validKind, validSlug)}" not found in vault manifest`);
  }

  const warnings: string[] = [];
  const sourceAbs = path.isAbsolute(opts.entry.source)
    ? path.resolve(opts.entry.source)
    : path.resolve(opts.baseDir ?? process.cwd(), opts.entry.source);
  const packRoot = vault.packRootDir(validKind, validSlug);
  const catDir = vault.categoryDir(validKind, validSlug, opts.entry.category);

  const copyItems = collectCopyEntries(
    sourceAbs,
    opts.entry.category,
    opts.entry.targetRel,
    warnings,
  );
  fs.mkdirSync(catDir, { recursive: true });

  let copied = 0;
  let skipped = 0;
  let conflicted = 0;
  const pdfSubtypeOverrides: Record<string, PdfSubtype> = {};
  const confirmedEntries: Array<{ relPath: string; sha256: string; values: ConfirmedValues }> = [];
  const clearedMetadataPaths: string[] = [];
  const replace = opts.entry.replace === true;
  const hasNewMetadata = hasConfirmedValues(opts.entry.metadata);

  for (const item of copyItems) {
    const destAbs = resolveSafePath(catDir, item.subRel);
    const relPath = toPosix(path.relative(packRoot, destAbs));
    const srcHash = sha256File(item.srcAbs);

    if (fs.existsSync(destAbs)) {
      const existingStat = fs.lstatSync(destAbs);
      if (!existingStat.isFile()) {
        conflicted += 1;
        warnings.push(`Destination "${relPath}" is not a regular file; skipped.`);
        continue;
      }
      const dstHash = sha256File(destAbs);
      if (dstHash === srcHash) {
        skipped += 1;
      } else if (replace) {
        fs.copyFileSync(item.srcAbs, destAbs);
        copied += 1;
        if (!hasNewMetadata) {
          clearedMetadataPaths.push(relPath);
        }
      } else {
        conflicted += 1;
        warnings.push(
          `Skipped conflicting file "${relPath}" in ${makePackId(validKind, validSlug)} (pass replace=true to overwrite).`,
        );
        continue;
      }
    } else {
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.copyFileSync(item.srcAbs, destAbs);
      copied += 1;
    }

    if (opts.entry.category === "pdf" && opts.entry.pdfSubtype) {
      pdfSubtypeOverrides[relPath] = opts.entry.pdfSubtype;
    }
    if (hasNewMetadata && opts.entry.metadata) {
      confirmedEntries.push({
        relPath,
        sha256: srcHash,
        values: opts.entry.metadata,
      });
    }
  }

  if (opts.skipIndex) {
    return {
      copied,
      skipped,
      conflicted,
      warnings,
      pdfSubtypeOverrides,
      confirmedEntries,
      clearedMetadataPaths,
    };
  }

  const indexer = new VaultIndexer(vault, db);
  const indexResult = updateConfirmed(
    [packRoot],
    (files) => {
      for (const rel of clearedMetadataPaths) {
        files.delete(fileKey(rel));
      }
      for (const c of confirmedEntries) {
        files.set(fileKey(c.relPath), { path: c.relPath, sha256: c.sha256, values: c.values });
      }
    },
    () =>
      indexer.indexPack(validKind, validSlug, {
        force: false,
        ...(Object.keys(pdfSubtypeOverrides).length > 0 ? { pdfSubtypeOverrides } : {}),
      }),
  );

  return {
    copied,
    skipped,
    conflicted,
    warnings,
    pdfSubtypeOverrides,
    confirmedEntries,
    clearedMetadataPaths,
    indexResult,
  };
}

function formatLocalDateStamp(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function moveEntrySafe(srcAbs: string, destAbs: string): void {
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  try {
    fs.renameSync(srcAbs, destAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    fs.cpSync(srcAbs, destAbs, { recursive: true });
    fs.rmSync(srcAbs, { recursive: true, force: true });
  }
}

function pickUniqueArchiveDest(dir: string, baseName: string): string {
  const initial = path.join(dir, baseName);
  if (!fs.existsSync(initial)) return initial;
  const ext = path.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  for (let i = 1; i < 10_000; i += 1) {
    const candidate = path.join(dir, `${stem}-${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Unable to allocate unique archive path for "${baseName}"`);
}

function archiveInboxEntries(
  inboxDir: string,
  opts: { archiveAll: boolean; sources?: readonly string[]; baseDir: string },
  warnings: string[],
): Array<{ from: string; to: string }> {
  if (!opts.archiveAll && (!opts.sources || opts.sources.length === 0)) {
    return [];
  }
  if (!fs.existsSync(inboxDir)) {
    return [];
  }

  const realInbox = fs.realpathSync(inboxDir);
  const doneRoot = path.join(inboxDir, "_done");
  const targetDir = path.join(doneRoot, formatLocalDateStamp());
  const candidates = new Set<string>();

  if (opts.archiveAll) {
    for (const entry of fs.readdirSync(inboxDir, { withFileTypes: true })) {
      if (entry.name === "_done") continue;
      if (entry.isSymbolicLink()) {
        warnings.push(`Skipped archiving symlink in inbox: "${path.join(inboxDir, entry.name)}"`);
        continue;
      }
      candidates.add(path.join(inboxDir, entry.name));
    }
  }

  for (const rawSrc of opts.sources ?? []) {
    const resolved = path.isAbsolute(rawSrc)
      ? path.resolve(rawSrc)
      : path.resolve(opts.baseDir, rawSrc);
    const lstat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!lstat) {
      warnings.push(`Skipped archiving missing path: "${resolved}"`);
      continue;
    }
    if (lstat.isSymbolicLink()) {
      warnings.push(`Skipped archiving symlink: "${resolved}"`);
      continue;
    }
    const realSrc = fs.realpathSync(resolved);
    const rel = path.relative(realInbox, realSrc);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      warnings.push(`Refused to archive path outside inbox: "${resolved}"`);
      continue;
    }
    const topName = rel.split(path.sep)[0];
    if (!topName || topName === "_done") continue;
    candidates.add(resolved);
  }

  const archived: Array<{ from: string; to: string }> = [];
  for (const srcAbs of Array.from(candidates).sort()) {
    const lstat = fs.lstatSync(srcAbs, { throwIfNoEntry: false });
    if (!lstat || lstat.isSymbolicLink()) continue;
    const destAbs = pickUniqueArchiveDest(targetDir, path.basename(srcAbs));
    moveEntrySafe(srcAbs, destAbs);
    archived.push({ from: srcAbs, to: destAbs });
  }
  return archived;
}

export function executeCleanIngestPlan(
  vault: VaultManager,
  db: VaultDb,
  rawPlan: unknown,
  opts?: { baseDir?: string; archiveInbox?: boolean },
): CleanIngestResult {
  const plan = CleanIngestPlanSchema.parse(rawPlan);
  vault.ensureLayout();

  const baseDir = opts?.baseDir ?? process.cwd();
  const warnings: string[] = [];
  const packReports: CleanIngestPackReport[] = [];
  const projectReports: CleanIngestResult["projects"] = [];
  const indexer = new VaultIndexer(vault, db);

  for (const packPlan of plan.packs) {
    const { packId, created } = ensureVaultPack(vault, {
      kind: packPlan.kind,
      slug: packPlan.slug,
      name: packPlan.name,
      description: packPlan.description,
    });

    const packRoot = vault.packRootDir(packPlan.kind, packPlan.slug);
    const notesDir = vault.categoryDir(packPlan.kind, packPlan.slug, "note");
    fs.mkdirSync(notesDir, { recursive: true });

    let notesWritten = 0;
    for (const note of packPlan.notes) {
      const subRel = normalizeCleanNoteSubPath(note.relPath);
      const destAbs = resolveSafePath(notesDir, subRel);
      const existingDest = fs.lstatSync(destAbs, { throwIfNoEntry: false });
      if (existingDest) {
        if (existingDest.isSymbolicLink()) {
          throw new Error(`Symlink traversal rejected: "${subRel}" is a symbolic link`);
        }
        if (!existingDest.isFile()) {
          throw new Error(`Invalid note path "${subRel}": target exists and is not a regular file`);
        }
      }
      let content = note.content;
      if (content === undefined && note.sourceFile) {
        const srcAbs = path.isAbsolute(note.sourceFile)
          ? path.resolve(note.sourceFile)
          : path.resolve(baseDir, note.sourceFile);
        const srcStat = fs.lstatSync(srcAbs, { throwIfNoEntry: false });
        if (!srcStat) {
          throw new Error(`Note sourceFile not found: "${srcAbs}"`);
        }
        if (srcStat.isSymbolicLink()) {
          throw new Error(`Refusing to read symlink note sourceFile: "${srcAbs}"`);
        }
        if (!srcStat.isFile()) {
          throw new Error(`Note sourceFile is not a regular file: "${srcAbs}"`);
        }
        if (srcStat.size > MAX_CLEAN_NOTE_BYTES) {
          throw new Error(
            `Note "${subRel}" exceeds maximum allowed limit of ${MAX_CLEAN_NOTE_BYTES} bytes`,
          );
        }
        content = fs.readFileSync(srcAbs, "utf8");
      }
      const finalContent = content ?? "";
      const sizeBytes = Buffer.byteLength(finalContent, "utf8");
      if (sizeBytes > MAX_CLEAN_NOTE_BYTES) {
        throw new Error(
          `Note "${subRel}" (${sizeBytes} bytes) exceeds maximum allowed limit of ${MAX_CLEAN_NOTE_BYTES} bytes`,
        );
      }
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      resolveSafePath(notesDir, subRel);
      writeFileAtomicSync(destAbs, finalContent);
      notesWritten += 1;
    }

    let filesCopied = 0;
    let filesSkipped = 0;
    let filesConflicted = 0;
    const pdfSubtypeOverrides: Record<string, PdfSubtype> = {};
    const metadataOps: Array<{
      relPath: string;
      record?: { path: string; sha256: string; values: ConfirmedValues };
    }> = [];

    for (const fileEntry of packPlan.files) {
      const copyRes = copyAssetIntoPack(vault, db, {
        kind: packPlan.kind,
        slug: packPlan.slug,
        entry: fileEntry,
        baseDir,
        skipIndex: true,
      });
      filesCopied += copyRes.copied;
      filesSkipped += copyRes.skipped;
      filesConflicted += copyRes.conflicted;
      warnings.push(...copyRes.warnings);
      Object.assign(pdfSubtypeOverrides, copyRes.pdfSubtypeOverrides);
      for (const rel of copyRes.clearedMetadataPaths) {
        metadataOps.push({ relPath: rel });
      }
      for (const c of copyRes.confirmedEntries) {
        metadataOps.push({
          relPath: c.relPath,
          record: { path: c.relPath, sha256: c.sha256, values: c.values },
        });
      }
    }

    const indexResult = updateConfirmed(
      [packRoot],
      (files) => {
        for (const op of metadataOps) {
          if (op.record) {
            files.set(fileKey(op.relPath), op.record);
          } else {
            files.delete(fileKey(op.relPath));
          }
        }
      },
      () =>
        indexer.indexPack(packPlan.kind, packPlan.slug, {
          force: false,
          ...(Object.keys(pdfSubtypeOverrides).length > 0 ? { pdfSubtypeOverrides } : {}),
        }),
    );

    warnings.push(...indexResult.warnings);
    packReports.push({
      packId,
      created,
      notesWritten,
      filesCopied,
      filesSkipped,
      filesConflicted,
      indexResult,
    });
  }

  for (const projPlan of plan.projects) {
    const manifest = vault.readManifest();
    const existing = manifest.projects[projPlan.slug];
    let created = false;
    if (existing) {
      const mergedChips = projPlan.uses?.chips
        ? Array.from(new Set([...existing.uses.chips, ...projPlan.uses.chips]))
        : existing.uses.chips;
      const mergedComponents = projPlan.uses?.components
        ? Array.from(new Set([...existing.uses.components, ...projPlan.uses.components]))
        : existing.uses.components;
      const mergedBoards = projPlan.uses?.boards
        ? Array.from(new Set([...(existing.uses.boards ?? []), ...projPlan.uses.boards]))
        : existing.uses.boards;
      vault.updateProject({
        slug: projPlan.slug,
        name: projPlan.name,
        ...(projPlan.description !== undefined ? { description: projPlan.description } : {}),
        uses: {
          chips: mergedChips,
          components: mergedComponents,
          ...(mergedBoards && mergedBoards.length > 0 ? { boards: mergedBoards } : {}),
        },
        ...(projPlan.workspacePath !== undefined ? { workspacePath: projPlan.workspacePath } : {}),
      });
    } else {
      created = true;
      vault.createProject({
        slug: projPlan.slug,
        name: projPlan.name,
        description: projPlan.description ?? "",
        uses: projPlan.uses,
        workspacePath: projPlan.workspacePath,
      });
    }

    let syncedWorkspace: string | undefined;
    const effectiveWorkspace = projPlan.workspacePath ?? existing?.workspacePath;
    if (projPlan.syncWorkspace && effectiveWorkspace) {
      const synced = vault.syncWorkspaceConfig(projPlan.slug, effectiveWorkspace);
      syncedWorkspace = synced.workspacePath;
    }

    indexer.indexPack("project", projPlan.slug);
    projectReports.push({
      slug: projPlan.slug,
      created,
      ...(syncedWorkspace ? { syncedWorkspace } : {}),
    });
  }

  const totalConflicted = packReports.reduce((sum, p) => sum + p.filesConflicted, 0);
  const archiveAll = opts?.archiveInbox === true || plan.archiveInbox === true;
  const wantsArchive = archiveAll || (plan.archiveSources !== undefined && plan.archiveSources.length > 0);
  let archived: Array<{ from: string; to: string }> = [];
  if (wantsArchive && totalConflicted > 0) {
    warnings.push(
      `Skipped archiving inbox entries because ${totalConflicted} file(s) had conflicts (resolve conflicts or set replace=true first).`,
    );
  } else {
    archived = archiveInboxEntries(
      vault.inboxDir,
      {
        archiveAll,
        sources: plan.archiveSources,
        baseDir,
      },
      warnings,
    );
  }

  return {
    packs: packReports,
    projects: projectReports,
    archived,
    warnings,
  };
}
