import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  AssetCategory,
  AssetCategorySchema,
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
import { VaultDb } from "../storage/db.js";
import { VaultManager, resolveSafePath } from "../vault/layout.js";
import {
  DEFAULT_ARCHIVE_LIMITS,
  extractArchiveSafe,
  isJunkArchivePath,
  isSupportedArchive,
  isUnsupportedArchive,
  unsupportedArchiveWarning,
  validateArchiveEntryPath,
} from "./archive.js";
import { ClassificationConfidence, classifyFile } from "./classifier.js";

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
  batchId: z.string().min(1),
  createdAt: z.string().min(1),
  items: z.array(StagedItemSchema),
  ignoredItems: z.array(StagedItemSchema),
  warnings: z.array(z.string()),
  archiveCount: z.number().int().nonnegative(),
});

export type StagedBatch = z.infer<typeof StagedBatchSchema>;

export interface BatchItemOverride {
  category: AssetCategory | "ignore";
  relPath?: string;
  pdfSubtype?: PdfSubtype;
}

export interface CommitBatchOptions {
  packKind: PackKind;
  packSlug: string;
  overrides?: Record<string, BatchItemOverride>;
}

export interface CommitImportResult {
  packId: PackId;
  importedCount: number;
  skippedCount: number;
  indexResult: PackIndexResult;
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

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function readTextSnippet(absPath: string): string | undefined {
  const ext = path.extname(absPath).toLowerCase();
  if (!TEXT_SNIPPET_EXTENSIONS.has(ext)) {
    return undefined;
  }
  const fd = fs.openSync(absPath, "r");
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
        : Boolean(manifest.projects[slug]);
  if (!exists) {
    throw new Error(`Target pack "${makePackId(kind, slug)}" does not exist in vault`);
  }
}

function buildStagedItem(
  index: number,
  relPath: string,
  stagedAbsPath: string,
  sourceName: string,
): StagedItem {
  const stat = fs.statSync(stagedAbsPath);
  const snippet = readTextSnippet(stagedAbsPath);
  const cls = classifyFile(relPath, snippet);
  return {
    id: `item-${index}`,
    relPath,
    stagedAbsPath,
    sizeBytes: stat.size,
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
  private readonly indexer: VaultIndexer;

  constructor(
    private readonly vault: VaultManager,
    private readonly db: VaultDb,
    opts?: { batchTtlMs?: number },
  ) {
    this.stagingRoot = path.join(this.vault.vaultDir, ".staging");
    this.batchTtlMs = opts?.batchTtlMs ?? DEFAULT_BATCH_TTL_MS;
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
      if (!entry.isDirectory()) {
        continue;
      }
      const dir = path.join(this.stagingRoot, entry.name);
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

  async stageFiles(inputs: Array<{ name: string; content: Buffer }>): Promise<StagedBatch> {
    this.vault.ensureLayout();
    this.cleanupExpiredBatches();

    const batchId = crypto.randomUUID();
    const batchDir = this.resolveBatchDir(batchId);
    fs.mkdirSync(batchDir, { recursive: true });

    const stagedEntries: Array<{ relPath: string; stagedAbsPath: string; sourceName: string }> = [];
    const warnings: string[] = [];
    let archiveCount = 0;

    try {
      for (const [idx, input] of inputs.entries()) {
        const cleanInputName = validateArchiveEntryPath(input.name);
        if (!cleanInputName) {
          throw new Error("Staged file name cannot be empty");
        }

        if (isUnsupportedArchive(cleanInputName)) {
          warnings.push(unsupportedArchiveWarning(cleanInputName));
          continue;
        }

        if (isSupportedArchive(cleanInputName)) {
          archiveCount += 1;
          const archiveDest = path.join(batchDir, `archive_${idx}`);
          const res = await extractArchiveSafe(input.content, cleanInputName, archiveDest);
          warnings.push(...res.warnings);
          if (res.skippedJunk > 0) {
            warnings.push(
              `Skipped ${res.skippedJunk} OS/VCS junk entries while unpacking "${cleanInputName}".`,
            );
          }
          for (const rel of res.extractedFiles) {
            stagedEntries.push({
              relPath: rel,
              stagedAbsPath: resolveSafePath(archiveDest, rel),
              sourceName: cleanInputName,
            });
          }
          continue;
        }

        if (isJunkArchivePath(cleanInputName)) {
          continue;
        }

        const filesDir = path.join(batchDir, "files", String(idx));
        const stagedAbs = resolveSafePath(filesDir, cleanInputName);
        fs.mkdirSync(path.dirname(stagedAbs), { recursive: true });
        fs.writeFileSync(stagedAbs, input.content);
        stagedEntries.push({
          relPath: cleanInputName,
          stagedAbsPath: stagedAbs,
          sourceName: cleanInputName,
        });
      }

      return this.finalizeStagedBatch(batchId, batchDir, stagedEntries, warnings, archiveCount);
    } catch (err) {
      fs.rmSync(batchDir, { recursive: true, force: true });
      throw err;
    }
  }

  async stageLocalPath(localPath: string): Promise<StagedBatch> {
    this.vault.ensureLayout();
    this.cleanupExpiredBatches();

    const resolvedSource = path.resolve(localPath);
    if (!fs.existsSync(resolvedSource)) {
      throw new Error(`Local path not found: "${resolvedSource}"`);
    }
    const stat = fs.lstatSync(resolvedSource);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to stage top-level symlink: "${resolvedSource}"`);
    }

    const batchId = crypto.randomUUID();
    const batchDir = this.resolveBatchDir(batchId);
    fs.mkdirSync(batchDir, { recursive: true });

    const stagedEntries: Array<{ relPath: string; stagedAbsPath: string; sourceName: string }> = [];
    const warnings: string[] = [];
    let archiveCount = 0;

    try {
      if (stat.isFile()) {
        const fileName = path.basename(resolvedSource);
        if (isUnsupportedArchive(fileName)) {
          warnings.push(unsupportedArchiveWarning(fileName));
        } else if (isSupportedArchive(fileName)) {
          archiveCount += 1;
          const archiveDest = path.join(batchDir, "archive_0");
          const res = await extractArchiveSafe(resolvedSource, fileName, archiveDest);
          warnings.push(...res.warnings);
          if (res.skippedJunk > 0) {
            warnings.push(
              `Skipped ${res.skippedJunk} OS/VCS junk entries while unpacking "${fileName}".`,
            );
          }
          for (const rel of res.extractedFiles) {
            stagedEntries.push({
              relPath: rel,
              stagedAbsPath: resolveSafePath(archiveDest, rel),
              sourceName: fileName,
            });
          }
        } else if (!isJunkArchivePath(fileName)) {
          const stagedAbs = resolveSafePath(path.join(batchDir, "files"), fileName);
          fs.mkdirSync(path.dirname(stagedAbs), { recursive: true });
          fs.copyFileSync(resolvedSource, stagedAbs);
          stagedEntries.push({
            relPath: fileName,
            stagedAbsPath: stagedAbs,
            sourceName: fileName,
          });
        }
      } else if (stat.isDirectory()) {
        const realRoot = fs.realpathSync(resolvedSource);
        const filesDest = path.join(batchDir, "tree");
        let fileCount = 0;
        let totalBytes = 0;

        const stack: string[] = [resolvedSource];
        while (stack.length > 0) {
          const current = stack.pop();
          if (!current) {
            continue;
          }
          const entries = fs.readdirSync(current, { withFileTypes: true });
          for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isSymbolicLink()) {
              warnings.push(`Skipped symlink in local tree: "${full}"`);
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
                warnings.push(`Skipped directory escaping source root: "${full}"`);
                continue;
              }
              stack.push(full);
            } else if (entry.isFile()) {
              const fileStat = fs.statSync(full);
              fileCount += 1;
              if (fileCount > DEFAULT_ARCHIVE_LIMITS.maxFiles) {
                throw new Error(
                  `Local directory exceeds maxFiles limit (${DEFAULT_ARCHIVE_LIMITS.maxFiles})`,
                );
              }
              if (fileStat.size > DEFAULT_ARCHIVE_LIMITS.maxFileBytes) {
                throw new Error(
                  `Local file "${rel}" exceeds maxFileBytes limit (${DEFAULT_ARCHIVE_LIMITS.maxFileBytes})`,
                );
              }
              totalBytes += fileStat.size;
              if (totalBytes > DEFAULT_ARCHIVE_LIMITS.maxTotalBytes) {
                throw new Error(
                  `Local directory exceeds maxTotalBytes limit (${DEFAULT_ARCHIVE_LIMITS.maxTotalBytes})`,
                );
              }

              const stagedAbs = resolveSafePath(filesDest, rel);
              fs.mkdirSync(path.dirname(stagedAbs), { recursive: true });
              fs.copyFileSync(full, stagedAbs);
              stagedEntries.push({
                relPath: rel,
                stagedAbsPath: stagedAbs,
                sourceName: resolvedSource,
              });
            }
          }
        }
      } else {
        throw new Error(`Unsupported local path type: "${resolvedSource}"`);
      }

      return this.finalizeStagedBatch(batchId, batchDir, stagedEntries, warnings, archiveCount);
    } catch (err) {
      fs.rmSync(batchDir, { recursive: true, force: true });
      throw err;
    }
  }

  private finalizeStagedBatch(
    batchId: string,
    batchDir: string,
    stagedEntries: ReadonlyArray<{ relPath: string; stagedAbsPath: string; sourceName: string }>,
    warnings: string[],
    archiveCount: number,
  ): StagedBatch {
    const items: StagedItem[] = [];
    const ignoredItems: StagedItem[] = [];

    for (const [idx, entry] of stagedEntries.entries()) {
      const item = buildStagedItem(idx, entry.relPath, entry.stagedAbsPath, entry.sourceName);
      if (item.category === "ignore") {
        ignoredItems.push(item);
      } else {
        items.push(item);
      }
    }

    const batch: StagedBatch = {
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

  commitBatch(batchId: string, opts: CommitBatchOptions): CommitImportResult {
    const packKind = PackKindSchema.parse(opts.packKind);
    const packSlug = PackSlugSchema.parse(opts.packSlug);
    assertPackExists(this.vault, packKind, packSlug);

    const batchDir = this.resolveBatchDir(batchId);
    const batch = this.getBatch(batchId);
    const packRoot = this.vault.packRootDir(packKind, packSlug);

    let importedCount = 0;
    let skippedCount = 0;
    const pdfSubtypeOverrides: Record<string, PdfSubtype> = {};

    const allItems = [...batch.items, ...batch.ignoredItems];
    for (const item of allItems) {
      const override = opts.overrides?.[item.id] ?? opts.overrides?.[item.relPath];
      const effectiveCategory = override?.category ?? item.category;

      if (effectiveCategory === "ignore") {
        skippedCount += 1;
        continue;
      }

      const validCategory = AssetCategorySchema.parse(effectiveCategory);
      const targetSubRel = override?.relPath
        ? stripCategoryPrefix(override.relPath, validCategory)
        : stripCategoryPrefix(item.relPath, validCategory);
      if (!targetSubRel) {
        throw new Error(`Invalid empty target path for staged item "${item.relPath}"`);
      }

      const categoryDir = this.vault.categoryDir(packKind, packSlug, validCategory);
      fs.mkdirSync(categoryDir, { recursive: true });
      const destAbs = resolveSafePath(categoryDir, targetSubRel);
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.copyFileSync(item.stagedAbsPath, destAbs);

      if (validCategory === "pdf") {
        const pdfSubtype = override?.pdfSubtype ?? item.pdfSubtype;
        if (pdfSubtype) {
          const packRel = toPosix(path.relative(packRoot, destAbs));
          pdfSubtypeOverrides[packRel] = PdfSubtypeSchema.parse(pdfSubtype);
        }
      }

      importedCount += 1;
    }

    const indexResult = this.indexer.indexPack(packKind, packSlug, {
      ...(Object.keys(pdfSubtypeOverrides).length > 0 ? { pdfSubtypeOverrides } : {}),
    });

    fs.rmSync(batchDir, { recursive: true, force: true });

    return {
      packId: makePackId(packKind, packSlug),
      importedCount,
      skippedCount,
      indexResult,
    };
  }

  discardBatch(batchId: string): void {
    const batchDir = this.resolveBatchDir(batchId);
    fs.rmSync(batchDir, { recursive: true, force: true });
  }

  reclassifyAsset(input: ReclassifyVaultAssetInput): ReclassifyVaultAssetResult {
    return reclassifyVaultAsset(this.vault, this.db, input);
  }

  deleteAsset(input: DeleteVaultAssetInput): { deleted: boolean } {
    return deleteVaultAsset(this.vault, this.db, input);
  }
}
