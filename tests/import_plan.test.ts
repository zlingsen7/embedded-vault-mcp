import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImportConflictError } from "../src/ingest/import_plan.js";
import { IngestionManager } from "../src/ingest/pipeline.js";
import { VaultDb } from "../src/storage/db.js";
import { VaultManager } from "../src/vault/layout.js";

const pack = { packKind: "chip", packSlug: "demo" } as const;
const file = (name: string, content: string) => ({ name, content: Buffer.from(content) });
let vault: VaultManager;
let db: VaultDb;
let manager: IngestionManager;
let notes: string;

beforeEach(() => {
  vault = new VaultManager(fs.mkdtempSync(path.join(os.tmpdir(), "import-plan-")));
  vault.createSharedPack({ kind: "chip", slug: "demo", name: "Demo" });
  db = new VaultDb(vault.dbPath);
  manager = new IngestionManager(vault, db);
  notes = vault.categoryDir("chip", "demo", "note");
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(vault.vaultDir, { recursive: true, force: true });
});

describe("import planning", () => {
  it("preserves duplicate upload names and sizes while sharing one staging directory", async () => {
    const batch = await manager.stageFiles([file("nested/a.md", "one"), file("nested/a.md", "second")]);
    const [first, second] = batch.items;
    expect(first.relPath).toBe(second.relPath);
    expect(first.sizeBytes).toBe(3);
    expect(second.sizeBytes).toBe(6);
    expect(path.dirname(first.stagedAbsPath)).toBe(path.dirname(second.stagedAbsPath));
    expect(fs.readFileSync(first.stagedAbsPath, "utf8")).toBe("one");
    expect(fs.readFileSync(second.stagedAbsPath, "utf8")).toBe("second");
    expect(manager.previewBatch(batch.batchId, pack).items.map(i => i.status)).toEqual(["batch-conflict", "batch-conflict"]);
  });

  it("skips identical content at the same destination but preserves distinct paths", async () => {
    const batch = await manager.stageFiles([
      file("a.md", "same"), file("notes/a.md", "same"), file("nested/a.md", "same"),
      file("other.md", "diff"),
    ]);
    const preview = manager.previewBatch(batch.batchId, pack);
    expect(preview.items.map(i => i.status)).toEqual(["new", "identical", "duplicate", "new"]);
    expect(preview.items[2].duplicateOf).toBe("notes/a.md");
    expect(manager.commitBatch(batch.batchId, pack)).toMatchObject({ importedCount: 3, skippedCount: 1 });
    expect(fs.readFileSync(path.join(notes, "nested/a.md"), "utf8")).toBe("same");
    const local = await manager.stageLocalPath(notes);
    expect(manager.commitBatch(local.batchId, pack)).toMatchObject({ importedCount: 0, skippedCount: 3 });
    expect(db.listAssets({ packIds: ["chip:demo"] })).toHaveLength(3);
  });

  it("keeps both archives' homonymous files and requires a rename or skip", async () => {
    const batch = await manager.stageFiles(["first", "second"].map(s => ({
      name: s + ".zip", content: Buffer.from(zipSync({ "readme.md": strToU8(s) })),
    })));
    expect(batch.items).toHaveLength(2);
    const preview = manager.previewBatch(batch.batchId, pack);
    expect(preview.items.map(i => i.status)).toEqual(["batch-conflict", "batch-conflict"]);
    expect(() => manager.commitBatch(batch.batchId, { ...pack, previewId: preview.previewId,
      overrides: { "item-0": { category: "note", replace: true } },
    })).toThrow(ImportConflictError);
    const opts = { ...pack, overrides: { "item-1": { category: "note", relPath: "docs/second.md" } } } as const;
    expect(() => manager.commitBatch(batch.batchId, { ...opts, previewId: preview.previewId })).toThrow(ImportConflictError);
    const updated = manager.previewBatch(batch.batchId, opts);
    expect(manager.commitBatch(batch.batchId, { ...opts, previewId: updated.previewId }).importedCount).toBe(2);
    expect(fs.readFileSync(path.join(notes, "readme.md"), "utf8")).toBe("first");
    expect(fs.readFileSync(path.join(notes, "docs/second.md"), "utf8")).toBe("second");
  });

  it("identifies an existing duplicate even when the matching reimport appears last", async () => {
    fs.writeFileSync(path.join(notes, "original.md"), "same");
    const batch = await manager.stageFiles([file("copy.md", "same"), file("original.md", "same")]);
    const { items } = manager.previewBatch(batch.batchId, pack);
    expect(items[0]).toMatchObject({ status: "duplicate", duplicateOf: "notes/original.md" });
    expect(items[1].status).toBe("identical");
  });

  it("only checks the selected pack and detects unindexed files, blocked paths and traversal", async () => {
    vault.createSharedPack({ kind: "chip", slug: "other", name: "Other" });
    fs.writeFileSync(path.join(vault.categoryDir("chip", "other", "note"), "hidden.md"), "secret");
    fs.writeFileSync(path.join(notes, "existing.md"), "local");
    fs.mkdirSync(path.join(notes, "dir.md"));
    const batch = await manager.stageFiles([
      file("new.md", "secret"), file("copy.md", "local"), file("dir.md", "new"),
    ]);
    const preview = manager.previewBatch(batch.batchId, pack);
    expect(preview.items.map(i => i.status)).toEqual(["new", "duplicate", "blocked"]);
    expect(preview.items[1].duplicateOf).toBe("notes/existing.md");
    expect(JSON.stringify(preview)).not.toContain("hidden.md");
    expect(() => manager.commitBatch(batch.batchId, pack)).toThrow(ImportConflictError);
    expect(() => manager.previewBatch(batch.batchId, { ...pack,
      overrides: { "item-0": { category: "note", relPath: "../x.md" } },
    })).toThrow(/traversal/i);
    const opts = { ...pack, overrides: { "item-2": { category: "ignore" } } } as const;
    expect(manager.commitBatch(batch.batchId, opts).importedCount).toBe(2);
  });

  it("detects parent-file collisions and Windows case aliases before writing", async () => {
    const batch = await manager.stageFiles([
      file("a.md", "one"), file("a.md/b.md", "two"), file("Case.md", "three"), file("case.md", "four"),
    ]);
    const rows = manager.previewBatch(batch.batchId, pack).items;
    expect(rows.slice(0, 2).every(i => i.status === "batch-conflict")).toBe(true);
    expect(rows[2].status).toBe(process.platform === "win32" ? "batch-conflict" : "new");
    expect(() => manager.commitBatch(batch.batchId, pack)).toThrow(ImportConflictError);
    expect(fs.readdirSync(notes)).toEqual([]);
  });

  it("preserves a manual PDF subtype on reimport unless explicitly edited", async () => {
    const stage = () => manager.stageFiles([file("spec.pdf", "%PDF-1.4")]);
    const setSubtype = (pdfSubtype: "errata" | "schematic") => ({
      ...pack, overrides: { "item-0": { category: "pdf" as const, pdfSubtype } },
    });
    manager.commitBatch((await stage()).batchId, setSubtype("errata"));
    manager.commitBatch((await stage()).batchId, pack);
    expect(db.getAssetByPath("chip:demo", "pdfs/spec.pdf")?.pdfSubtype).toBe("errata");
    const result = manager.commitBatch((await stage()).batchId, setSubtype("schematic"));
    expect(result.importedCount).toBe(0);
    expect(db.getAssetByPath("chip:demo", "pdfs/spec.pdf")?.pdfSubtype).toBe("schematic");
  });

  it("keeps backups out of discard and TTL cleanup if restoration fails", async () => {
    fs.writeFileSync(path.join(notes, "a.md"), "original");
    const batch = await manager.stageFiles([file("a.md", "changed")]);
    const { previewId } = manager.previewBatch(batch.batchId, pack);
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from).includes(path.sep + "recovery" + path.sep)) throw new Error("restore failed");
      rename(from, to);
    });
    vi.spyOn(db, "replaceNoteSectionsForAsset").mockImplementationOnce(() => {
      throw new Error("index failed");
    });
    expect(() => manager.commitBatch(batch.batchId, {
      ...pack, previewId, overrides: { "item-0": { category: "note", replace: true } },
    })).toThrow(/Rollback incomplete.*restore failed/);
    vi.restoreAllMocks();
    expect(() => manager.discardBatch(batch.batchId)).toThrow(/recovery/);
    new IngestionManager(vault, db, { batchTtlMs: -1 }).cleanupExpiredBatches();
    const backup = path.join(manager.stagingRoot, batch.batchId, "recovery", "notes", "a.md");
    expect(fs.readFileSync(backup, "utf8")).toBe("original");
  });

  it.each(["copy", "index"])("rolls back replacements, creations and SQLite on %s failure", async (failure) => {
    manager.commitBatch((await manager.stageFiles([file("a.md", "original")])).batchId, pack);
    const before = db.getAssetByPath("chip:demo", "notes/a.md");
    const batch = await manager.stageFiles([
      file("a.md", "modified"), file("nested/b.md", "created"), file("c.md", "last"),
    ]);
    const preview = manager.previewBatch(batch.batchId, pack);
    const opts = { ...pack, previewId: preview.previewId,
      overrides: { "item-0": { category: "note", replace: true } },
    } as const;
    if (failure === "copy") {
      const original = fs.copyFileSync;
      vi.spyOn(fs, "copyFileSync").mockImplementation((src, dest, mode) => {
        if (src === batch.items[2].stagedAbsPath) throw new Error("injected copy failure");
        return original(src, dest, mode);
      });
    } else {
      vi.spyOn(db, "replaceNoteSectionsForAsset").mockImplementationOnce(() => {
        throw new Error("injected index failure");
      });
    }
    expect(() => manager.commitBatch(batch.batchId, opts)).toThrow(/injected/);
    vi.restoreAllMocks();
    expect(fs.readdirSync(notes)).toEqual(["a.md"]);
    expect(fs.readFileSync(path.join(notes, "a.md"), "utf8")).toBe("original");
    expect(db.getAssetByPath("chip:demo", "notes/a.md")).toEqual(before);
    expect(manager.getBatch(batch.batchId).items).toHaveLength(3);
    expect(manager.commitBatch(batch.batchId, opts).importedCount).toBe(3);
    expect(fs.readFileSync(path.join(notes, "a.md"), "utf8")).toBe("modified");
  });
});
