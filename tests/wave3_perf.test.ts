import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import YAML from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { VaultDb } from "../src/storage/db.js";
import { reclassifyVaultAsset } from "../src/vault/asset_ops.js";
import { exportVaultBundle, importVaultBundle } from "../src/vault/bundle.js";
import { VaultManager } from "../src/vault/layout.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 3 performance optimizations", () => {
  it("uses 3-column idx_assets_pack_basename without temp B-tree even before ANALYZE", () => {
    const vaultDir = makeTempDir("w3-eqp-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    const db = new VaultDb(vault.dbPath);
    db.close();

    const raw = new DatabaseSync(vault.dbPath);
    try {
      raw.exec("DELETE FROM sqlite_stat1");
    } catch {
      // sqlite_stat1 may not exist on a fresh database.
    }
    try {
      const plan = raw
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT * FROM assets
           WHERE pack_id IN (?) AND basename = ? AND substr(rel_path, -length(?)) = ?
           ORDER BY pack_id, rel_path LIMIT 4`,
        )
        .all("chip:f407", "spi.c", "/spi.c", "/spi.c") as Array<{ detail: string }>;
      const details = plan.map((r) => r.detail).join(" | ");
      expect(details).toContain("idx_assets_pack_basename");
      expect(details).not.toContain("USE TEMP B-TREE");
    } finally {
      raw.close();
    }
  });

  it("skips rescanning local example roots on unchanged incremental refresh", () => {
    const vaultDir = makeTempDir("w3-ex-vault-");
    const wsDir = makeTempDir("w3-ex-ws-");
    const exDir = path.join(wsDir, "examples", "blink");
    fs.mkdirSync(exDir, { recursive: true });
    fs.writeFileSync(path.join(exDir, "main.c"), "int main(void) { return 0; }\n", "utf8");

    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createProject({
      slug: "demo",
      name: "Demo",
      uses: { chips: [], components: [] },
      workspacePath: wsDir,
      localAssets: { examples: [path.join(wsDir, "examples")] },
    });

    const db = new VaultDb(vault.dbPath);
    try {
      const indexer = new VaultIndexer(vault, db);
      const first = indexer.indexPack("project", "demo");
      expect(first.examplesIndexed).toBe(1);

      const deleteSpy = vi.spyOn(db, "deleteExamplesForPack");
      const second = indexer.indexPack("project", "demo");
      expect(second.indexedAssets).toBe(0);
      expect(second.skippedAssets).toBe(1);
      expect(second.examplesIndexed).toBe(1);
      expect(deleteSpy).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("caches workspace YAML by file stat and invalidates when modified", () => {
    const vaultDir = makeTempDir("w3-ws-cache-vault-");
    const wsDir = makeTempDir("w3-ws-cache-dir-");
    const cfgPath = path.join(wsDir, ".embedded-mcp.yaml");
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({ project: "demo", uses: { chips: ["f407"], components: [] } }),
      "utf8",
    );

    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    const readSpy = vi.spyOn(fs, "readFileSync");

    const c1 = vault.readWorkspaceConfig(wsDir);
    const c2 = vault.readWorkspaceConfig(wsDir);
    expect(c1?.project).toBe("demo");
    expect(c2?.project).toBe("demo");
    expect(readSpy).toHaveBeenCalledTimes(1);

    fs.writeFileSync(
      cfgPath,
      YAML.stringify({ project: "demo-v2", uses: { chips: ["f407"], components: [] } }),
      "utf8",
    );
    const c3 = vault.readWorkspaceConfig(wsDir);
    expect(c3?.project).toBe("demo-v2");
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it("updates single PDF subtype via reclassify without forcing full pack re-index", () => {
    const vaultDir = makeTempDir("w3-reclass-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createSharedPack({ kind: "chip", slug: "f407", name: "F407" });
    fs.writeFileSync(
      path.join(vault.categoryDir("chip", "f407", "sdk"), "a.c"),
      "void stay_cached(void) {}\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(vault.categoryDir("chip", "f407", "pdf"), "manual.pdf"),
      "%PDF-1.4\n%%EOF\n",
      "utf8",
    );

    const db = new VaultDb(vault.dbPath);
    try {
      new VaultIndexer(vault, db).indexPack("chip", "f407");
      const res = reclassifyVaultAsset(vault, db, {
        packId: "chip:f407",
        relPath: "pdfs/manual.pdf",
        targetCategory: "pdf",
        pdfSubtype: "datasheet",
      });
      expect(res.asset.pdfSubtype).toBe("datasheet");
      expect(res.indexResult.indexedAssets).toBe(1);
      expect(res.indexResult.skippedAssets).toBe(1);
      expect(db.countAssetsByCategory("pdf")).toBe(1);
    } finally {
      db.close();
    }
  });

  it("round-trips stored PDFs in bundle export and move-based import", async () => {
    const srcVaultDir = makeTempDir("w3-bundle-src-");
    const dstVaultDir = makeTempDir("w3-bundle-dst-");
    const srcVault = new VaultManager(srcVaultDir);
    srcVault.ensureLayout();
    srcVault.createSharedPack({ kind: "chip", slug: "f407", name: "F407" });
    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    fs.writeFileSync(path.join(srcVault.categoryDir("chip", "f407", "pdf"), "doc.pdf"), pdfBytes);

    const exported = exportVaultBundle(srcVault, { mode: "full" });
    const dstVault = new VaultManager(dstVaultDir);
    dstVault.ensureLayout();
    const dstDb = new VaultDb(dstVault.dbPath);
    try {
      const imported = await importVaultBundle(exported.buffer, dstVault, dstDb);
      expect(imported.filesImported).toBe(1);
      const restored = fs.readFileSync(path.join(dstVault.categoryDir("chip", "f407", "pdf"), "doc.pdf"));
      expect(restored.equals(pdfBytes)).toBe(true);
    } finally {
      dstDb.close();
    }
  });
});
