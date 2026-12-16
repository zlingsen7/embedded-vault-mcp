import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  AssetCategory,
  AssetCategorySchema,
  CATEGORY_SUBDIRS,
  AssetRecord,
  PackId,
  PackKind,
  PackKindSchema,
  PackSlugSchema,
  PdfSubtype,
  PdfSubtypeSchema,
  makePackId,
  parsePackId,
} from "../domain/types.js";
import { PackIndexResult, VaultIndexer } from "../indexers/indexer.js";
import { applyImport, ImportPreview, ImportTarget, planImport, validatePlan } from "./import_plan.js";
import { detectMetadata, MetadataGroupSchema } from "./metadata.js";
import { VaultDb } from "../storage/db.js";
import { ConfirmationSchema, ConfirmedValues, fileKey, updateConfirmed } from "../vault/confirmed.js";
import { VaultManager, resolveSafePath } from "../vault/layout.js";
import {
  ArchiveLimits,
  extractArchiveSafe,
  isJunkArchivePath,
  isSupportedArchive,
  isUnsupportedArchive,
  resolveArchiveLimits,
  stripArchiveExtension,
  unsupportedArchiveWarning,
  validateArchiveEntryPath,
} from "./archive.js";
import {
  BatchClassifyInput,
  ClassificationConfidence,
  ClassificationResult,
  classifyBatch,
  classifyFile,
} from "./classifier.js";

const DEFAULT_BATCH_TTL_MS = 24 * 60 * 60 * 1000;
const BATCH_ID_PATTERN = /^[a-z0-9-]+$/i;
const SNIPPET_BYTES = 16 * 1024;
const TEXT_SNIPPET_EXTENSIONS = new Set([
  ".h",
  ".hpp",
  ".hh",
  ".hxx",
  ".c",
  ".cpp",
  ".cc",
  ".cxx",
  ".inc",
  ".s",
  ".xml",
  ".svd",
  ".md",
  ".markdown",
  ".txt",
  ".csv",
  ".tsv",
  ".yaml",
  ".yml",
  ".json",
]);

const CATEGORY_DIR_ALIASES: Record<AssetCategory, readonly string[]> = {
  sdk: ["sdk"],
  svd: ["svd"],
  example: ["example", "examples"],
  note: ["note", "notes"],
  pdf: ["pdf", "pdfs"],
};

const StagedItemSchema = z.object({
  id: z.string().min(1),
  relPath: z.string().min(1),
  stagedAbsPath: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  sourceName: z.string().min(1),
  category: z.union([AssetCategorySchema, z.literal("ignore")]),
  pdfSubtype: PdfSubtypeSchema.optional(),
  peripheral: z.string().nullable(),
  reason: z.string(),
  confidence: z.enum(["high", "medium", "low"]),
});

export type StagedItem = z.infer<typeof StagedItemSchema>;

const StagedBatchSchema = z.object({
  metadataGroups: z.array(MetadataGroupSchema).default([]),
  batchId: z.string().min(1),
  createdAt: z.string().min(1),
  items: z.array(StagedItemSchema),
  ignoredItems: z.array(StagedItemSchema),
  warnings: z.array(z.string()),
  archiveCount: z.number().int().nonnegative(),
});

export type StagedBatch = z.infer<typeof StagedBatchSchema>;

export interface BatchItemOverride {
  replace?: boolean;
  category: AssetCategory | "ignore";
  relPath?: string;
  pdfSubtype?: PdfSubtype;
}

export interface CommitBatchOptions {
  confirmations?: z.infer<typeof ConfirmationSchema>[];
  previewId?: string;
  packKind: PackKind;
  packSlug: string;
  overrides?: Record<string, BatchItemOverride>;
  itemIds?: string[];
  keepRemaining?: boolean;
}

export interface CommitImportResult {
  packId: PackId;
  importedCount: number;
  skippedCount: number;
  indexResult: PackIndexResult;
  remainingBatch?: StagedBatch;
}

export interface ReclassifyVaultAssetInput {
  packId: string;
  relPath: string;
  targetCategory: AssetCategory;
  targetPackId?: string;
  targetRelPath?: string;
  pdfSubtype?: PdfSubtype;
}

export interface ReclassifyVaultAssetResult {
  asset: AssetRecord;
  indexResult: PackIndexResult;
}

export interface DeleteVaultAssetInput {
  packId: string;
  relPath: string;
}

export interface IngestionManagerOptions {
  batchTtlMs?: number;
  archiveLimits?: Partial<ArchiveLimits>;
}

interface StagedEntry {
  relPath: string;
  stagedAbsPath: string;
  sourceName: string;
  snippet?: string;
  sizeBytes: number;
}

interface StagingContext {
  batchDir: string;
  remainingFiles: number;
  remainingBytes: number;
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  maxDepth: number;
  archiveSeq: number;
  archiveCount: number;
  warnings: string[];
  stagedEntries: StagedEntry[];
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function joinPosix(prefix: string, rel: string): string {
  return prefix ? `${prefix}/${rel}` : rel;
}

function readTextSnippet(relPath: string, source: string | Buffer): string | undefined {
  const ext = path.extname(relPath).toLowerCase();
  if (!TEXT_SNIPPET_EXTENSIONS.has(ext) && ext !== ".ioc" &&
      !/^(?:sdkconfig(?:\.defaults(?:\.[\w-]+)?)?|version\.cmake)$/i.test(path.basename(relPath))) {
    return undefined;
  }
  if (Buffer.isBuffer(source)) return source.subarray(0, SNIPPET_BYTES).toString("utf8");
  const fd = fs.openSync(source, "r");
  const buf = Buffer.allocUnsafe(SNIPPET_BYTES);
  try {
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function stripCategoryPrefix(relPath: string, category: AssetCategory): string {
  const clean = validateArchiveEntryPath(relPath);
  const parts = clean.split("/").filter((p) => p.length > 0);
  const first = parts[0]?.toLowerCase();
  if (parts.length >= 2 && first && CATEGORY_DIR_ALIASES[category].includes(first)) {
    return parts.slice(1).join("/");
  }
  return clean;
}

function stripAnyCategoryPrefix(relPath: string): string {
  const clean = validateArchiveEntryPath(relPath);
  const parts = clean.split("/").filter((p) => p.length > 0);
  const first = parts[0]?.toLowerCase();
  if (parts.length >= 2 && first) {
    for (const aliases of Object.values(CATEGORY_DIR_ALIASES)) {
      if (aliases.includes(first)) {
        return parts.slice(1).join("/");
      }
    }
  }
  return clean;
}

function moveFileWithRollback(srcAbs: string, destAbs: string): void {
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  try {
    fs.renameSync(srcAbs, destAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") {
      throw err;
    }
    fs.copyFileSync(srcAbs, destAbs);
    fs.rmSync(srcAbs, { force: true });
  }
}

function pruneEmptyParentDirs(startDir: string, stopDir: string): void {
  const resolvedStop = path.resolve(stopDir);
  let current = path.resolve(startDir);
  while (current !== resolvedStop) {
    const rel = path.relative(resolvedStop, current);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      break;
    }
    const entries = fs.readdirSync(current);
    if (entries.length > 0) {
      break;
    }
    fs.rmdirSync(current);
    current = path.dirname(current);
  }
}

function assertPackExists(vault: VaultManager, kind: PackKind, slug: string): void {
  const manifest = vault.readManifest();
  const exists =
    kind === "chip"
      ? Boolean(manifest.chips[slug])
      : kind === "component"
        ? Boolean(manifest.components[slug])
        : kind === "board"
          ? Boolean(manifest.boards[slug])
          : Boolean(manifest.projects[slug]);
  if (!exists) {
    throw new Error(`Target pack "${makePackId(kind, slug)}" does not exist in vault`);
  }
}

function buildStagedItem(
  index: number,
  { relPath, stagedAbsPath, sourceName, sizeBytes }: StagedEntry,
  cls: ClassificationResult,
): StagedItem {
  return {
    id: `item-${index}`,
    relPath,
    stagedAbsPath,
    sizeBytes,
    sourceName,
    category: cls.category,
    ...(cls.pdfSubtype ? { pdfSubtype: cls.pdfSubtype } : {}),
    peripheral: cls.peripheral,
    reason: cls.reason,
    confidence: cls.confidence as ClassificationConfidence,
  };
}

export function reclassifyVaultAsset(
  vault: VaultManager,
  db: VaultDb,
  input: ReclassifyVaultAssetInput,
): ReclassifyVaultAssetResult {
  const srcParsed = parsePackId(input.packId);
  const srcPackId = makePackId(srcParsed.kind, srcParsed.slug);
  const targetCategory = AssetCategorySchema.parse(input.targetCategory);
  const dstParsed = input.targetPackId ? parsePackId(input.targetPackId) : srcParsed;
  const dstPackId = makePackId(dstParsed.kind, dstParsed.slug);

  assertPackExists(vault, srcParsed.kind, srcParsed.slug);
  assertPackExists(vault, dstParsed.kind, dstParsed.slug);

  const existing = db.getAssetByPath(srcPackId, input.relPath);
  if (!existing) {
    throw new Error(`Asset "${input.relPath}" not found in "${srcPackId}"`);
  }
  if (existing.origin !== "vault") {
    throw new Error(`Cannot reclassify non-vault asset "${input.relPath}" (origin: ${existing.origin})`);
  }

  const srcPackRoot = vault.packRootDir(srcParsed.kind, srcParsed.slug);
  const srcCheckedAbs = resolveSafePath(srcPackRoot, existing.relPath);
  if (!fs.existsSync(srcCheckedAbs)) {
    throw new Error(`Asset file missing on disk: "${srcCheckedAbs}"`);
  }

  const targetCatDir = vault.categoryDir(dstParsed.kind, dstParsed.slug, targetCategory);
  fs.mkdirSync(targetCatDir, { recursive: true });

  const cleanTargetSubRel = input.targetRelPath
    ? stripCategoryPrefix(input.targetRelPath, targetCategory)
    : stripAnyCategoryPrefix(existing.relPath);
  if (!cleanTargetSubRel) {
    throw new Error("Target relative path cannot be empty");
  }

  const destAbs = resolveSafePath(targetCatDir, cleanTargetSubRel);
  const destPackRoot = vault.packRootDir(dstParsed.kind, dstParsed.slug);
  const newRelPath = toPosix(path.relative(destPackRoot, destAbs));

  if (destAbs !== srcCheckedAbs && fs.existsSync(destAbs)) {
    throw new Error(`Destination file already exists: "${newRelPath}" in "${dstPackId}"`);
  }

  const pdfSubtype =
    input.pdfSubtype !== undefined ? PdfSubtypeSchema.parse(input.pdfSubtype) : undefined;
  const movedOnDisk = destAbs !== srcCheckedAbs;

  if (movedOnDisk) {
    moveFileWithRollback(srcCheckedAbs, destAbs);
  }

  const indexer = new VaultIndexer(vault, db);
  try {
    return updateConfirmed([srcPackRoot, destPackRoot], (src, dst) => {
      const file = src.get(fileKey(existing.relPath));
      src.delete(fileKey(existing.relPath));
      dst.delete(fileKey(newRelPath));
      if (file) dst.set(fileKey(newRelPath), { ...file, path: newRelPath });
    }, () => db.runInTransaction(() => {
      if (movedOnDisk || srcPackId !== dstPackId || existing.category !== targetCategory) {
        db.deleteAssetById(existing.id);
      }

      const indexResult = indexer.indexPack(dstParsed.kind, dstParsed.slug, {
        force: Boolean(pdfSubtype),
        ...(pdfSubtype ? { pdfSubtypeOverrides: { [newRelPath]: pdfSubtype } } : {}),
      });

      if (srcPackId !== dstPackId) {
        indexer.indexPack(srcParsed.kind, srcParsed.slug);
      }

      if (movedOnDisk) {
        pruneEmptyParentDirs(
          path.dirname(srcCheckedAbs),
          vault.categoryDir(srcParsed.kind, srcParsed.slug, existing.category),
        );
      }

      const updated = db.getAssetByPath(dstPackId, newRelPath);
      if (!updated) {
        throw new Error(`Reclassified asset "${newRelPath}" was not found after indexing`);
      }
      return { asset: updated, indexResult };
    }));
  } catch (err) {
    if (movedOnDisk && fs.existsSync(destAbs) && !fs.existsSync(srcCheckedAbs)) {
      moveFileWithRollback(destAbs, srcCheckedAbs);
    }
    throw err;
  }
}

export function deleteVaultAsset(
  vault: VaultManager,
  db: VaultDb,
  input: DeleteVaultAssetInput,
): { deleted: boolean } {
  const { kind, slug } = parsePackId(input.packId);
  const packId = makePackId(kind, slug);
  const existing = db.getAssetByPath(packId, input.relPath);
  if (!existing) {
    return { deleted: false };
  }
  if (existing.origin !== "vault") {
    throw new Error(`Cannot delete non-vault asset "${input.relPath}" (origin: ${existing.origin})`);
  }

  const packRoot = vault.packRootDir(kind, slug);
  const checkedAbs = resolveSafePath(packRoot, existing.relPath);
  const stagingTrashDir = path.join(vault.vaultDir, ".staging");
  const backupPath = path.join(stagingTrashDir, `.trash-${crypto.randomUUID()}`);
  const fileExisted = fs.existsSync(checkedAbs);

  if (fileExisted) {
    fs.mkdirSync(stagingTrashDir, { recursive: true });
    moveFileWithRollback(checkedAbs, backupPath);
  }

  try {
    return updateConfirmed([packRoot], files => {
      files.delete(fileKey(existing.relPath));
    }, () => db.runInTransaction(() => {
      const deleted = db.deleteAssetById(existing.id);
      if (existing.category === "example") {
        new VaultIndexer(vault, db).indexPack(kind, slug);
      }
      if (fileExisted) {
        pruneEmptyParentDirs(
          path.dirname(checkedAbs),
          vault.categoryDir(kind, slug, existing.category),
        );
      }
      return { deleted };
    }));
  } catch (err) {
    if (fileExisted && fs.existsSync(backupPath) && !fs.existsSync(checkedAbs)) {
      moveFileWithRollback(backupPath, checkedAbs);
    }
    throw err;
  } finally {
    if (fs.existsSync(backupPath)) {
      fs.rmSync(backupPath, { force: true });
    }
  }
}

export class IngestionManager {
  readonly stagingRoot: string;
  private readonly batchTtlMs: number;
  private readonly archiveLimits: ArchiveLimits;
  private readonly indexer: VaultIndexer;

  constructor(
    private readonly vault: VaultManager,
    private readonly db: VaultDb,
    opts?: IngestionManagerOptions,
  ) {
    this.stagingRoot = path.join(this.vault.vaultDir, ".staging");
    this.batchTtlMs = opts?.batchTtlMs ?? DEFAULT_BATCH_TTL_MS;
    this.archiveLimits = resolveArchiveLimits(opts?.archiveLimits);
    this.indexer = new VaultIndexer(this.vault, this.db);
  }

  private resolveBatchDir(batchId: string): string {
    if (!BATCH_ID_PATTERN.test(batchId)) {
      throw new Error(`Invalid staging batch ID "${batchId}"`);
    }
    return resolveSafePath(this.stagingRoot, batchId);
  }

  private writeBatchManifest(batchDir: string, batch: StagedBatch): void {
    const validated = StagedBatchSchema.parse(batch);
    fs.writeFileSync(
      path.join(batchDir, "batch.json"),
      JSON.stringify(validated, null, 2),
      "utf8",
    );
  }

  getBatch(batchId: string): StagedBatch {
    const batchDir = this.resolveBatchDir(batchId);
    const manifestPath = path.join(batchDir, "batch.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Staging batch "${batchId}" not found`);
    }
    const raw: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return StagedBatchSchema.parse(raw);
  }

  private readBatchCreatedAtMs(manifestPath: string): number | null {
    const rawText = fs.readFileSync(manifestPath, "utf8");
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawText) as unknown;
    } catch (err) {
      if (err instanceof SyntaxError) {
        return null;
      }
      throw err;
    }
    const parsed = StagedBatchSchema.safeParse(rawJson);
    if (!parsed.success) {
      return null;
    }
    const created = Date.parse(parsed.data.createdAt);
    return Number.isNaN(created) ? null : created;
  }

  cleanupExpiredBatches(): number {
    if (!fs.existsSync(this.stagingRoot)) {
      return 0;
    }
    const now = Date.now();
    let removed = 0;
    for (const entry of fs.readdirSync(this.stagingRoot, { withFileTypes: true })) {
      if (entry.isFile() && /^bundle-[0-9a-f-]+\.zip$/i.test(entry.name)) {
        const filePath = path.join(this.stagingRoot, entry.name);
        if (now - fs.statSync(filePath).mtimeMs > this.batchTtlMs) {
          fs.rmSync(filePath, { force: true });
          removed += 1;
        }
        continue;
      }
      if (!entry.isDirectory()) {
        continue;
      }
      const dir = path.join(this.stagingRoot, entry.name);
      if (fs.existsSync(path.join(dir, "recovery"))) continue;
      const manifestPath = path.join(dir, "batch.json");
      let timestampMs = fs.statSync(dir).mtimeMs;
      if (fs.existsSync(manifestPath)) {
        const createdMs = this.readBatchCreatedAtMs(manifestPath);
        if (createdMs !== null) {
          timestampMs = createdMs;
        }
      }
      if (now - timestampMs > this.batchTtlMs) {
        fs.rmSync(dir, { recursive: true, force: true });
        removed += 1;
      }
    }
    return removed;
  }

  private createStagingContext(batchDir: string): StagingContext {
    return {
      batchDir,
      remainingFiles: this.archiveLimits.maxFiles,
      remainingBytes: this.archiveLimits.maxTotalBytes,
      maxFiles: this.archiveLimits.maxFiles,
      maxTotalBytes: this.archiveLimits.maxTotalBytes,
      maxFileBytes: this.archiveLimits.maxFileBytes,
      maxDepth: this.archiveLimits.maxDepth,
      archiveSeq: 0,
      archiveCount: 0,
      warnings: [],
      stagedEntries: [],
    };
  }

  private async runStagedBatch(
    populate: (ctx: StagingContext) => Promise<void>,
  ): Promise<StagedBatch> {
    this.vault.ensureLayout();
    this.cleanupExpiredBatches();

    const batchId = crypto.randomUUID();
    const batchDir = this.resolveBatchDir(batchId);
    fs.mkdirSync(batchDir, { recursive: true });
    const ctx = this.createStagingContext(batchDir);

    try {
      await populate(ctx);
      return this.finalizeStagedBatch(
        batchId,
        batchDir,
        ctx.stagedEntries,
        ctx.warnings,
        ctx.archiveCount,
      );
    } catch (err) {
      fs.rmSync(batchDir, { recursive: true, force: true });
      throw err;
    }
  }

  private recordRegularFile(
    ctx: StagingContext,
    relPath: string,
    sizeBytes: number,
    stagedAbsPath: string,
    sourceName: string,
    content?: Buffer,
  ): void {
    const safeRel = validateArchiveEntryPath(relPath);
    if (!safeRel) {
      throw new Error("Staged file relative path cannot be empty");
    }
    if (sizeBytes > ctx.maxFileBytes) {
      throw new Error(`File "${safeRel}" exceeds maxFileBytes limit (${ctx.maxFileBytes})`);
    }
    ctx.remainingFiles -= 1;
    if (ctx.remainingFiles < 0) {
      throw new Error(`Batch exceeds maxFiles limit (${ctx.maxFiles})`);
    }
    ctx.remainingBytes -= sizeBytes;
    if (ctx.remainingBytes < 0) {
      throw new Error(`Batch exceeds maxTotalBytes limit (${ctx.maxTotalBytes})`);
    }
    ctx.stagedEntries.push({
      relPath: safeRel,
      stagedAbsPath,
      sourceName,
      sizeBytes,
      snippet: content && readTextSnippet(safeRel, content),
    });
  }

  private async stageArchiveRecursive(
    ctx: StagingContext,
    opts: {
      source: Buffer | string;
      fileName: string;
      logicalPath: string;
      prefix: string;
      sourceName: string;
      depth: number;
    },
  ): Promise<void> {
    if (ctx.remainingFiles < 1) {
      throw new Error(`Batch exceeds maxFiles limit (${ctx.maxFiles})`);
    }

    const archiveDest = path.join(ctx.batchDir, `archive_${ctx.archiveSeq}`);
    ctx.archiveSeq += 1;

    const res = await extractArchiveSafe(opts.source, opts.fileName, archiveDest, {
      maxFiles: ctx.remainingFiles,
      maxTotalBytes: Math.max(1, ctx.remainingBytes),
      maxFileBytes: ctx.maxFileBytes,
    });
    ctx.archiveCount += 1;

    ctx.warnings.push(...res.warnings);
    if (res.skippedJunk > 0) {
      ctx.warnings.push(
        `Skipped ${res.skippedJunk} OS/VCS junk entries while unpacking "${opts.logicalPath}".`,
      );
    }

    for (const rel of res.extractedFiles) {
      const extractedAbs = resolveSafePath(archiveDest, rel);
      const logicalRel = validateArchiveEntryPath(joinPosix(opts.prefix, rel));

      if (isUnsupportedArchive(rel)) {
        ctx.warnings.push(unsupportedArchiveWarning(logicalRel));
        fs.rmSync(extractedAbs, { force: true });
        continue;
      }

      if (isSupportedArchive(rel)) {
        if (opts.depth + 1 >= ctx.maxDepth) {
          ctx.warnings.push(
            `Nested archive "${logicalRel}" reached max depth (${ctx.maxDepth}) and was not unpacked.`,
          );
          fs.rmSync(extractedAbs, { force: true });
          continue;
        }

        const nestedPrefix = validateArchiveEntryPath(
          joinPosix(opts.prefix, stripArchiveExtension(rel)),
        );
        await this.stageArchiveRecursive(ctx, {
          source: extractedAbs,
          fileName: rel,
          logicalPath: logicalRel,
          prefix: nestedPrefix,
          sourceName: opts.sourceName,
          depth: opts.depth + 1,
        });
        fs.rmSync(extractedAbs, { force: true });
        continue;
      }

      const fileStat = fs.statSync(extractedAbs);
      this.recordRegularFile(ctx, logicalRel, fileStat.size, extractedAbs, opts.sourceName);
    }
  }

  private async stageSourceEntry(
    ctx: StagingContext,
    entry: {
      source: Buffer | string;
      relPath: string;
      archivePrefix: string;
      sourceName: string;
    },
  ): Promise<void> {
    if (isUnsupportedArchive(entry.relPath)) {
      ctx.warnings.push(unsupportedArchiveWarning(entry.relPath));
      return;
    }

    if (isSupportedArchive(entry.relPath)) {
      await this.stageArchiveRecursive(ctx, {
        source: entry.source,
        fileName: entry.relPath,
        logicalPath: entry.relPath,
        prefix: entry.archivePrefix,
        sourceName: entry.sourceName,
        depth: 0,
      });
      return;
    }

    const sizeBytes = Buffer.isBuffer(entry.source)
      ? entry.source.length
      : fs.statSync(entry.source).size;
    // The manifest preserves logical paths. Numbered payloads avoid per-file directory trees and collisions.
    const stagedAbs = path.join(ctx.batchDir, "payload-" + ctx.stagedEntries.length);
    this.recordRegularFile(ctx, entry.relPath, sizeBytes, stagedAbs, entry.sourceName,
      Buffer.isBuffer(entry.source) ? entry.source : undefined);
    if (Buffer.isBuffer(entry.source)) {
      fs.writeFileSync(stagedAbs, entry.source, { flag: "wx" });
    } else {
      fs.copyFileSync(entry.source, stagedAbs, fs.constants.COPYFILE_EXCL);
      if (fs.statSync(stagedAbs).size !== sizeBytes) throw new Error("Source size changed while staging");
    }
  }

  async stageFiles(inputs: Array<{ name: string; content: Buffer }>): Promise<StagedBatch> {
    return this.runStagedBatch(async (ctx) => {
      for (const input of inputs) {
        const cleanInputName = validateArchiveEntryPath(input.name);
        if (!cleanInputName) {
          throw new Error("Staged file name cannot be empty");
        }
        if (isJunkArchivePath(cleanInputName)) {
          continue;
        }
        await this.stageSourceEntry(ctx, {
          source: input.content,
          relPath: cleanInputName,
          archivePrefix: "",
          sourceName: cleanInputName,
        });
      }
    });
  }

  async stageLocalPath(localPath: string): Promise<StagedBatch> {
    const resolvedSource = path.resolve(localPath);
    if (!fs.existsSync(resolvedSource)) {
      throw new Error(`Local path not found: "${resolvedSource}"`);
    }
    const stat = fs.lstatSync(resolvedSource);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to stage top-level symlink: "${resolvedSource}"`);
    }
    if (!stat.isFile() && !stat.isDirectory()) {
      throw new Error(`Unsupported local path type: "${resolvedSource}"`);
    }

    return this.runStagedBatch(async (ctx) => {
      if (stat.isFile()) {
        const fileName = path.basename(resolvedSource);
        if (isJunkArchivePath(fileName)) {
          return;
        }
        await this.stageSourceEntry(ctx, {
          source: resolvedSource,
          relPath: fileName,
          archivePrefix: "",
          sourceName: fileName,
        });
        return;
      }

      const realRoot = fs.realpathSync(resolvedSource);
      const stack: string[] = [resolvedSource];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current) {
          continue;
        }
        const entries = fs
          .readdirSync(current, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          const full = path.join(current, entry.name);
          if (entry.isSymbolicLink()) {
            ctx.warnings.push(`Skipped symlink in local tree: "${full}"`);
            continue;
          }
          const rel = toPosix(path.relative(resolvedSource, full));
          if (isJunkArchivePath(rel)) {
            continue;
          }
          if (entry.isDirectory()) {
            if (entry.name.toLowerCase() === "node_modules") {
              continue;
            }
            const realChild = fs.realpathSync(full);
            const relReal = path.relative(realRoot, realChild);
            if (
              relReal === ".." ||
              relReal.startsWith(`..${path.sep}`) ||
              path.isAbsolute(relReal)
            ) {
              ctx.warnings.push(`Skipped directory escaping source root: "${full}"`);
              continue;
            }
            stack.push(full);
          } else if (entry.isFile()) {
            await this.stageSourceEntry(ctx, {
              source: full,
              relPath: rel,
              archivePrefix: stripArchiveExtension(rel),
              sourceName: resolvedSource,
            });
          }
        }
      }
    });
  }

  private finalizeStagedBatch(
    batchId: string,
    batchDir: string,
    stagedEntries: readonly StagedEntry[],
    warnings: string[],
    archiveCount: number,
  ): StagedBatch {
    const items: StagedItem[] = [];
    const ignoredItems: StagedItem[] = [];

    const batchInputs: BatchClassifyInput[] = stagedEntries.map((entry) => ({
      relPath: entry.relPath,
      snippet: entry.snippet ?? readTextSnippet(entry.relPath, entry.stagedAbsPath),
    }));
    const classifications = classifyBatch(batchInputs);

    for (const [idx, entry] of stagedEntries.entries()) {
      const cls = classifications.get(entry.relPath) ?? classifyFile(entry.relPath);
      const item = buildStagedItem(idx, entry, cls);
      if (item.category === "ignore") {
        ignoredItems.push(item);
      } else {
        items.push(item);
      }
    }

    // Keep the selected directory / archive name as evidence without changing import paths.
    const metadataGroups = detectMetadata(stagedEntries.map((entry, i) => ({
      ...batchInputs[i],
      id: `item-${i}`,
      container: path.isAbsolute(entry.sourceName) ? path.basename(entry.sourceName)
        : isSupportedArchive(entry.sourceName) ? entry.sourceName : undefined,
    })));
    const batch: StagedBatch = {
      metadataGroups,
      batchId,
      createdAt: new Date().toISOString(),
      items,
      ignoredItems,
      warnings,
      archiveCount,
    };

    this.writeBatchManifest(batchDir, batch);
    return batch;
  }

  private prepareBatch(batchId: string, opts: CommitBatchOptions) {
    const kind = PackKindSchema.parse(opts.packKind);
    const slug = PackSlugSchema.parse(opts.packSlug);
    assertPackExists(this.vault, kind, slug);
    const root = this.vault.packRootDir(kind, slug);
    const batchDir = this.resolveBatchDir(batchId);
    this.assertNoRecovery(batchDir);
    const batch = this.getBatch(batchId);
    const allItems = [...batch.items, ...batch.ignoredItems];
    let selectedIds: Set<string> | null = null;
    if (opts.itemIds !== undefined) {
      if (opts.itemIds.length === 0) {
        throw new Error("Invalid itemIds: cannot be empty");
      }
      const knownIds = new Set(allItems.map((item) => item.id));
      selectedIds = new Set<string>();
      for (const id of opts.itemIds) {
        if (!knownIds.has(id)) {
          throw new Error(`Invalid unknown batch item ID "${id}"`);
        }
        selectedIds.add(id);
      }
    }
    const activeItems = selectedIds
      ? allItems.filter((item) => selectedIds.has(item.id))
      : allItems;
    const targets: ImportTarget[] = [];
    const dirs = new Map<AssetCategory, string>();
    const ignored: string[] = [];
    for (const item of activeItems) {
      const overrides = opts.overrides;
      const override = overrides?.[item.id] ??
        (overrides && !/^item-\d+$/.test(item.relPath) && Object.hasOwn(overrides, item.relPath)
          ? overrides[item.relPath] : undefined);
      const selected = override?.category ?? item.category;
      if (selected === "ignore") {
        ignored.push(item.id);
        continue;
      }
      const category = AssetCategorySchema.parse(selected);
      const subRel = stripCategoryPrefix(override?.relPath ?? item.relPath, category);
      if (!subRel) throw new Error(`Invalid empty target path for "${item.relPath}"`);
      let dir = dirs.get(category);
      if (!dir) {
        dir = resolveSafePath(root, CATEGORY_SUBDIRS[category]);
        dirs.set(category, dir);
      }
      const target = toPosix(path.relative(root, resolveSafePath(dir, subRel)));
      if (isJunkArchivePath(target) || target.toLowerCase().split("/").includes("node_modules")) {
        throw new Error(`Invalid import target excluded from indexing: "${target}"`);
      }
      const source = resolveSafePath(batchDir, path.relative(batchDir, item.stagedAbsPath));
      targets.push({
        id: item.id, target, source, replace: override?.replace === true,
        pdfSubtype: category === "pdf" ? override?.pdfSubtype ?? item.pdfSubtype : undefined,
        editSubtype: category === "pdf" && override?.pdfSubtype !== undefined,
      });
    }
    const plan = planImport(batchId, makePackId(kind, slug), root, targets, ignored);
    return { plan, kind, slug, root, batchDir, batch, selectedIds };
  }

  previewBatch(batchId: string, opts: CommitBatchOptions): ImportPreview {
    return this.prepareBatch(batchId, opts).plan.preview;
  }

  commitBatch(batchId: string, opts: CommitBatchOptions): CommitImportResult {
    const { plan, kind, slug, root, batchDir, batch, selectedIds } = this.prepareBatch(batchId, opts);
    validatePlan(plan, opts.previewId);
    const confirmed = new Map<string, ConfirmedValues>();
    for (const { group, values } of ConfirmationSchema.array().parse(opts.confirmations ?? [])) {
      const source = batch.metadataGroups[group];
      if (!source) throw new Error("Invalid metadata group");
      for (const id of source.itemIds) {
        if (confirmed.has(id)) throw new Error("Invalid duplicate metadata group");
        confirmed.set(id, values);
      }
    }
    const pdfSubtypeOverrides: Record<string, PdfSubtype> = {};
    const importedPaths = new Set<string>();
    const assigned = new Map<string, ConfirmedValues>();
    for (const file of plan.files) {
      const values = confirmed.get(file.id);
      if (values) {
        const key = fileKey(file.target);
        const previous = assigned.get(key);
        if (previous && JSON.stringify(previous) !== JSON.stringify(values)) {
          throw new Error(`Ambiguous metadata for "${file.target}". Rename one file or import separately.`);
        }
        assigned.set(key, values);
      }
      if (file.row.action !== "skip") importedPaths.add(file.target);
      if (file.pdfSubtype && (file.row.action !== "skip" || file.editSubtype)) {
        pdfSubtypeOverrides[file.target] = PdfSubtypeSchema.parse(file.pdfSubtype);
      }
    }
    const indexResult = applyImport(plan, root, batchDir, () =>
      updateConfirmed([root], files => {
        for (const { target, hash } of plan.files) {
          const key = fileKey(target);
          const values = assigned.get(key);
          const old = files.get(key);
          if (!values) {
            if (old && old.sha256 !== hash) files.delete(key);
            continue;
          }
          if (!Object.values(values).some(Boolean)) files.delete(key);
          else if (old?.sha256 !== hash || JSON.stringify(old.values) !== JSON.stringify(values)) {
            files.set(key, { path: target, sha256: hash, values });
          }
        }
      }, () => this.indexer.indexPack(kind, slug, { pdfSubtypeOverrides, importedPaths })),
    );
    const remainingItems = selectedIds
      ? batch.items.filter((item) => !selectedIds.has(item.id))
      : [];
    const remainingIgnored = selectedIds
      ? batch.ignoredItems.filter((item) => !selectedIds.has(item.id))
      : [];
    const shouldKeepRemaining =
      opts.keepRemaining === true &&
      selectedIds !== null &&
      (remainingItems.length > 0 || remainingIgnored.length > 0);

    let remainingBatch: StagedBatch | undefined;
    if (shouldKeepRemaining) {
      const remainingIdSet = new Set([
        ...remainingItems.map((item) => item.id),
        ...remainingIgnored.map((item) => item.id),
      ]);
      remainingBatch = {
        ...batch,
        items: remainingItems,
        ignoredItems: remainingIgnored,
        metadataGroups: batch.metadataGroups
          .map((group) => ({
            ...group,
            itemIds: group.itemIds.filter((id) => remainingIdSet.has(id)),
          }))
          .filter((group) => group.itemIds.length > 0),
      };
      this.writeBatchManifest(batchDir, remainingBatch);

      const remainingPaths = new Set(
        [...remainingItems, ...remainingIgnored].map((item) => path.resolve(item.stagedAbsPath)),
      );
      try {
        fs.rmSync(path.join(batchDir, "recovery"), { recursive: true, force: true });
      } catch (err) {
        indexResult.warnings.push(`Imported successfully, but recovery cleanup failed: ${err}`);
      }
      for (const item of [...batch.items, ...batch.ignoredItems]) {
        if (!selectedIds.has(item.id)) continue;
        if (remainingPaths.has(path.resolve(item.stagedAbsPath))) continue;
        try {
          const stagedFile = resolveSafePath(batchDir, path.relative(batchDir, item.stagedAbsPath));
          fs.rmSync(stagedFile, { force: true });
        } catch (err) {
          indexResult.warnings.push(
            `Imported successfully, but staged file cleanup failed for "${item.relPath}": ${err}`,
          );
        }
      }
    } else {
      try {
        fs.rmSync(batchDir, { recursive: true, force: true });
      } catch (err) {
        indexResult.warnings.push(`Imported successfully, but staging cleanup failed: ${err}`);
      }
    }
    return {
      packId: plan.preview.packId,
      importedCount: importedPaths.size,
      skippedCount: plan.preview.items.length - importedPaths.size,
      indexResult,
      ...(remainingBatch ? { remainingBatch } : {}),
    };
  }

  private assertNoRecovery(batchDir: string): void {
    const recovery = path.join(batchDir, "recovery");
    if (fs.existsSync(recovery)) {
      throw new Error(`Unresolved import recovery files in ${recovery}. Inspect before retrying.`);
    }
  }

  discardBatch(batchId: string): void {
    const batchDir = this.resolveBatchDir(batchId);
    this.assertNoRecovery(batchDir);
    fs.rmSync(batchDir, { recursive: true, force: true });
  }

  reclassifyAsset(input: ReclassifyVaultAssetInput): ReclassifyVaultAssetResult {
    return reclassifyVaultAsset(this.vault, this.db, input);
  }

  deleteAsset(input: DeleteVaultAssetInput): { deleted: boolean } {
    return deleteVaultAsset(this.vault, this.db, input);
  }
}
