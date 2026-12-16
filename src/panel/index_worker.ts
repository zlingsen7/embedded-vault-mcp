import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { ZodError } from "zod";
import { parsePackId, type PackId } from "../domain/types.js";
import { VaultIndexer } from "../indexers/indexer.js";
import { VaultDb } from "../storage/db.js";
import {
  deleteVaultAsset,
  reclassifyVaultAsset,
  type DeleteVaultAssetInput,
  type ReclassifyVaultAssetInput,
} from "../vault/asset_ops.js";
import { importVaultBundle, type ImportVaultBundleOptions } from "../vault/bundle.js";
import { VaultManager, resolveSafePath } from "../vault/layout.js";
import { writeVaultNote, type WriteVaultNoteOptions } from "../vault/notes_writer.js";

export type IndexTask =
  | { op: "index"; packId?: PackId; force?: boolean }
  | { op: "bundle"; id: string; options: ImportVaultBundleOptions }
  | { op: "note"; input: Omit<WriteVaultNoteOptions, "vault" | "db"> }
  | { op: "move"; input: ReclassifyVaultAssetInput }
  | { op: "delete"; input: DeleteVaultAssetInput };

const port = parentPort!;
const vault = new VaultManager(workerData.vaultDir);
const db = new VaultDb(vault.dbPath);
const indexer = new VaultIndexer(vault, db);
const stagingRoot = path.join(vault.vaultDir, ".staging");

async function perform(task: IndexTask) {
  switch (task.op) {
    case "index": {
      if (!task.packId) return indexer.indexAll({ force: task.force });
      const { kind, slug } = parsePackId(task.packId);
      return indexer.indexPack(kind, slug, { force: task.force });
    }
    case "move":
      return reclassifyVaultAsset(vault, db, task.input);
    case "delete":
      return deleteVaultAsset(vault, db, task.input);
    case "note": {
      const { asset, indexResult, noteSections } = writeVaultNote({ ...task.input, vault, db });
      return { asset, indexResult, noteSections };
    }
    case "bundle": {
      const file = resolveSafePath(stagingRoot, `bundle-${task.id}.zip`);
      const result = await importVaultBundle(fs.readFileSync(file), vault, db, task.options);
      fs.rmSync(file, { force: true });
      return result;
    }
  }
}

port.on("message", async (task: IndexTask | null) => {
  if (!task) {
    db.close();
    port.close();
    return;
  }
  try {
    port.postMessage({ ok: true, result: await perform(task) });
  } catch (err) {
    port.postMessage({
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      issues: err instanceof ZodError ? err.issues : undefined,
    });
  }
});
