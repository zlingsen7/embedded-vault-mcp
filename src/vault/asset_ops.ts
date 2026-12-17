import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AssetCategory,
  AssetCategorySchema,
  AssetRecord,
  PdfSubtype,
  PdfSubtypeSchema,
  assertValidWindowsTargetPath,
  makePackId,
  parsePackId,
} from "../domain/types.js";
import { PackIndexResult, VaultIndexer } from "../indexers/indexer.js";
import { VaultDb } from "../storage/db.js";
import { fileKey, updateConfirmed } from "./confirmed.js";
import {
  moveFileAcrossDevices,
  pruneEmptyParentDirs,
  stripAnyCategoryPrefix,
  stripCategoryPrefix,
  toPosix,
} from "./fs_utils.js";
import { VaultManager, resolveSafePath } from "./layout.js";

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

function assertPackExists(vault: VaultManager, kind: ReturnType<typeof parsePackId>["kind"], slug: string): void {
  const manifest = vault.readManifest();
  if (!vault.getPackEntry(manifest, kind, slug)) {
    throw new Error(`Target pack "${makePackId(kind, slug)}" does not exist in vault`);
  }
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
  assertValidWindowsTargetPath(cleanTargetSubRel);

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
    moveFileAcrossDevices(srcCheckedAbs, destAbs);
  }

  const indexer = new VaultIndexer(vault, db);
  try {
    return updateConfirmed(
      [srcPackRoot, destPackRoot],
      (src, dst) => {
        const file = src.get(fileKey(existing.relPath));
        src.delete(fileKey(existing.relPath));
        dst.delete(fileKey(newRelPath));
        if (file) dst.set(fileKey(newRelPath), { ...file, path: newRelPath });
      },
      () =>
        db.runInTransaction(() => {
          if (movedOnDisk || srcPackId !== dstPackId || existing.category !== targetCategory) {
            db.deleteAssetById(existing.id);
          }

          const indexResult = indexer.indexPack(dstParsed.kind, dstParsed.slug, {
            force: false,
            ...(pdfSubtype
              ? {
                  importedPaths: new Set([newRelPath]),
                  pdfSubtypeOverrides: { [newRelPath]: pdfSubtype },
                }
              : {}),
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
        }),
    );
  } catch (err) {
    if (movedOnDisk && fs.existsSync(destAbs) && !fs.existsSync(srcCheckedAbs)) {
      moveFileAcrossDevices(destAbs, srcCheckedAbs);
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
    moveFileAcrossDevices(checkedAbs, backupPath);
  }

  try {
    return updateConfirmed(
      [packRoot],
      (files) => {
        files.delete(fileKey(existing.relPath));
      },
      () =>
        db.runInTransaction(() => {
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
        }),
    );
  } catch (err) {
    if (fileExisted && fs.existsSync(backupPath) && !fs.existsSync(checkedAbs)) {
      moveFileAcrossDevices(backupPath, checkedAbs);
    }
    throw err;
  } finally {
    if (fs.existsSync(backupPath)) {
      fs.rmSync(backupPath, { force: true });
    }
  }
}
