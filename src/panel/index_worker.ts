import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { ZodError } from "zod";
import { parsePackId, type PackId } from "../domain/types.js";
import { VaultIndexer } from "../indexers/indexer.js";
import { ImportConflictError } from "../ingest/import_plan.js";
import {
  IngestionManager, deleteVaultAsset, reclassifyVaultAsset,
  type CommitBatchOptions, type DeleteVaultAssetInput, type ReclassifyVaultAssetInput,
} from "../ingest/pipeline.js";
import { VaultDb } from "../storage/db.js";
import { importVaultBundle, type ImportVaultBundleOptions } from "../vault/bundle.js";
import { VaultManager, resolveSafePath } from "../vault/layout.js";
import { writeVaultNote, type WriteVaultNoteOptions } from "../vault/notes_writer.js";

export type IndexTask =
  | { op: "index"; packId?: PackId; force?: boolean }
  | { op: "stage"; path: string }
  | { op: "upload"; files: { name: string; content: Uint8Array }[] }
  | { op: "preview" | "commit"; batchId: string; options: CommitBatchOptions }
  | { op: "bundle"; id: string; options: ImportVaultBundleOptions }
  | { op: "note"; input: Omit<WriteVaultNoteOptions, "vault" | "db"> }
  | { op: "move"; input: ReclassifyVaultAssetInput }
  | { op: "delete"; input: DeleteVaultAssetInput };

const port = parentPort!;
const vault = new VaultManager(workerData.vaultDir);
const db = new VaultDb(vault.dbPath);
const indexer = new VaultIndexer(vault, db);
const ingest = new IngestionManager(vault, db);

async function perform(task: IndexTask) {
  switch (task.op) {
    case "index": {
      if (!task.packId) return indexer.indexAll({ force: task.force });
      const { kind, slug } = parsePackId(task.packId);
      return indexer.indexPack(kind, slug, { force: task.force });
    }
    case "stage": return ingest.stageLocalPath(task.path);
    case "upload": return ingest.stageFiles(task.files.map(({name, content}) => ({
      name, content: Buffer.from(content.buffer, content.byteOffset, content.byteLength),
    })));
    case "preview": return ingest.previewBatch(task.batchId, task.options);
    case "commit": return ingest.commitBatch(task.batchId, task.options);
    case "move": return reclassifyVaultAsset(vault, db, task.input);
    case "delete": return deleteVaultAsset(vault, db, task.input);
    case "note": {
      const { asset, indexResult, noteSections } = writeVaultNote({ ...task.input, vault, db });
      return { asset, indexResult, noteSections };
    }
    case "bundle": {
      const file = resolveSafePath(ingest.stagingRoot, "bundle-" + task.id + ".zip");
      const result = await importVaultBundle(fs.readFileSync(file), vault, db, task.options);
      fs.rmSync(file, { force: true });
      return result;
    }
  }
}

// The parent sends only one task at a time, including during graceful shutdown.
port.on("message", async (task: IndexTask | null) => {
  if (!task) {
    db.close();
    port.close();
    return;
  }
  try {
    port.postMessage({ ok: true, result: await perform(task) });
  } catch (err) {
    port.postMessage({ ok: false, message: err instanceof Error ? err.message : String(err),
      preview: err instanceof ImportConflictError ? err.preview : undefined,
      issues: err instanceof ZodError ? err.issues : undefined });
  }
});
