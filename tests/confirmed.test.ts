import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { IngestionManager } from "../src/ingest/pipeline.js";
import { QueryService } from "../src/mcp/query_service.js";
import { executeVaultQuery, VAULT_TOOL_SCHEMAS } from "../src/mcp/server.js";
import { VaultDb } from "../src/storage/db.js";
import { METADATA_FILE } from "../src/vault/confirmed.js";
import { VaultManager } from "../src/vault/layout.js";

const pack = { packKind: "chip", packSlug: "demo" } as const;
const values = { vendor: "ST", series: "STM32F4", model: "STM32F407", sdk: "STM32CubeF4", version: "1.28.2" };
const confirmations = [{ group: 0, values }];
const file = (name: string, text: string) => ({ name, content: Buffer.from(text) });
let vault: VaultManager;
let db: VaultDb;
let manager: IngestionManager;
let root: string;

beforeEach(() => {
  vault = new VaultManager(fs.mkdtempSync(path.join(os.tmpdir(), "confirmed-sdk-")));
  vault.createSharedPack({ kind: "chip", slug: "demo", name: "Demo" });
  db = new VaultDb(vault.dbPath);
  manager = new IngestionManager(vault, db);
  root = vault.packRootDir("chip", "demo");
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(vault.vaultDir, { recursive: true, force: true });
});

describe("confirmed SDK metadata", () => {
  it("filters every vault_query action before LIMIT across releases in one pack, even after an index rebuild", async () => {
    const batch = await manager.stageFiles(["old", "latest"].flatMap((name, i) => {
      const dir = "STM32Cube_FW_F4_V1." + (27 + i) + ".0";
      return [
        file(dir + "/driver.h", "int HAL_SPI_Init(int " + name + ");"),
        file(dir + "/demo/main.c", "int main(void) { return HAL_SPI_Init(0); }"),
        file(dir + "/guide.md", "# Wiring\n" + name + " SPI"),
        file(dir + "/manual.pdf", "%PDF " + name),
        file(dir + "/device.svd", `<device><name>STM32F4</name><peripherals><peripheral>
          <name>SPI1</name><registers><register><name>CR1</name><description>${name}</description>
          <addressOffset>0</addressOffset></register></registers></peripheral></peripherals></device>`),
      ];
    }));
    expect(batch.metadataGroups).toHaveLength(2);
    const overrides = Object.fromEntries([...batch.items, ...batch.ignoredItems].map(item =>
      [item.id, { category: item.relPath.endsWith(".c") ? "example" : item.category }]));
    manager.commitBatch(batch.batchId, {
      ...pack, overrides, confirmations: [
        { group: 0, values: { ...values, version: "1.27.0" } }, { group: 1, values },
      ],
    });
    expect(db.listConfirmed(["chip:demo"])).toHaveLength(10);
    db.close();
    db = new VaultDb(":memory:");
    new VaultIndexer(vault, db).indexAll({ force: true });
    expect(db.listAssets()).toHaveLength(10);
    const qs = new QueryService(vault, db, { packId: "chip:demo" });
    const run = (action: string, extra: object = {}) => executeVaultQuery(qs,
      VAULT_TOOL_SCHEMAS.vault_query.parse({ action, version: "1.28.2", limit: 1, ...extra }));
    expect(qs.getPlatformOverview().text).toContain("version=1.27.0");
    const overview = await run("overview");
    expect(overview.text).toContain("version=1.28.2");
    expect(overview.text).toContain("5 assets");
    expect(overview.text).not.toContain("1.27.0");
    expect((await run("overview", { version: "1.28" })).meta.resultCount).toBe(0);
    for (const [action, args] of [
      ["overview", { query: "manual" }], ["symbol", { query: "HAL_SPI_Init" }],
      ["code", { query: "HAL_SPI_Init" }], ["code", { query: "HAL.*Init" }],
      ["notes", {}], ["notes", { query: "Wiring" }], ["examples", {}], ["examples", { query: "demo" }],
    ] as const) {
      const result = await run(action, { ...args, vendor: "st", model: "stm32f407", sdk: "stm32cubef4", series: "stm32f4" });
      expect(result.text, action).toContain("V1.28.0");
      expect(result.text).not.toContain("V1.27.0");
    }
    expect((await run("register")).text).toContain("SPI1");
    expect((await run("register", { query: "CR1" })).text).toContain("latest");
    expect((await run("register", { peripheral: "SPI1", register: "CR1" })).text).not.toContain("old");
    expect((await run("symbol", { query: "HAL_SPI_Init", model: "STM32F401" })).meta.resultCount).toBe(0);
    await expect(run("overview", { packId: "chip:outside" })).rejects.toThrow(/scope/i);
  });

  it("never promotes guesses and preserves, corrects or clears labels on identical imports", async () => {
    const stage = () => manager.stageFiles([file("esp-idf-v5.0.1/core.h", "int init(void);")]);
    const first = await stage();
    expect(first.metadataGroups[0].fields.version.value).toBe("5.0.1");
    manager.commitBatch(first.batchId, pack);
    expect(db.listConfirmed(["chip:demo"])).toHaveLength(0);
    expect(manager.commitBatch((await stage()).batchId, { ...pack, confirmations }).importedCount).toBe(0);
    manager.commitBatch((await stage()).batchId, pack);
    expect(db.listConfirmed(["chip:demo"])[0].values).toEqual(values);
    manager.commitBatch((await stage()).batchId, { ...pack, confirmations: [
      { group: 0, values: { vendor: "", series: "", model: "", sdk: "", version: "" } },
    ] });
    expect(db.listConfirmed(["chip:demo"])).toHaveLength(0);
    expect(fs.existsSync(path.join(root, METADATA_FILE))).toBe(false);
  });

  it("tracks renamed paths, ignored items, moves and deletes without tagging unrelated files", async () => {
    vault.createSharedPack({ kind: "chip", slug: "other", name: "Other" });
    const batch = await manager.stageFiles([file("a.h", "a"), file("b.h", "b")]);
    manager.commitBatch(batch.batchId, { ...pack, confirmations, overrides: {
      "item-0": { category: "sdk", relPath: "custom/a.h" }, "item-1": { category: "ignore" },
    } });
    expect(db.listAssets({ metadata: values }).map(a => a.relPath)).toEqual(["sdk/custom/a.h"]);
    const rescan = await manager.stageLocalPath(root);
    expect([...rescan.items, ...rescan.ignoredItems].map(item => item.relPath)).toEqual(["sdk/custom/a.h"]);
    manager.reclassifyAsset({ packId: "chip:demo", relPath: "sdk/custom/a.h",
      targetPackId: "chip:other", targetCategory: "example", targetRelPath: "dir/main.c" });
    expect(db.listConfirmed(["chip:demo"])).toHaveLength(0);
    expect(db.listConfirmed(["chip:other"])[0].values).toEqual(values);
    manager.deleteAsset({ packId: "chip:other", relPath: "examples/dir/main.c" });
    expect(fs.existsSync(path.join(vault.packRootDir("chip", "other"), METADATA_FILE))).toBe(false);
  });

  it("rejects two confirmed versions for one destination even if the bytes are identical", async () => {
    const batch = await manager.stageFiles([
      file("esp-idf-v5.1.0/lib.h", "int common(void);"),
      file("esp-idf-v5.2.0/lib.h", "int common(void);"),
    ]);
    expect(batch.metadataGroups).toHaveLength(2);
    const destination = { category: "sdk", relPath: "lib.h" } as const;
    const opts = {
      ...pack, overrides: { "item-0": destination, "item-1": destination },
      confirmations: ["5.1.0", "5.2.0"].map((version, group) => ({
        group, values: { vendor: "Espressif", sdk: "ESP-IDF", series: "", model: "", version },
      })),
    };
    expect(() => manager.commitBatch(batch.batchId, opts)).toThrow(/ambiguous metadata/i);
    expect(fs.existsSync(path.join(root, "sdk/lib.h"))).toBe(false);
    expect(fs.existsSync(path.join(root, METADATA_FILE))).toBe(false);
    const selected = { ...opts, overrides: { ...opts.overrides, "item-0": { category: "ignore" as const } } };
    manager.commitBatch(batch.batchId, selected);
    expect(db.listConfirmed(["chip:demo"]).map(row => row.values.version)).toEqual(["5.2.0"]);
  });

  it("rolls back metadata, content and index together and drops stale labels on replacement", async () => {
    const stage = (text: string) => manager.stageFiles([file("a.h", text)]);
    manager.commitBatch((await stage("old")).batchId, { ...pack, confirmations });
    const next = await stage("new");
    const preview = manager.previewBatch(next.batchId, pack);
    const opts = { ...pack, previewId: preview.previewId, overrides: {
      "item-0": { category: "sdk", replace: true },
    } } as const;
    const snapshot = fs.readFileSync(path.join(root, METADATA_FILE), "utf8");
    vi.spyOn(db, "syncConfirmed").mockImplementationOnce(() => { throw new Error("injected failure"); });
    expect(() => manager.commitBatch(next.batchId, opts)).toThrow(/injected/);
    expect(fs.readFileSync(path.join(root, METADATA_FILE), "utf8")).toBe(snapshot);
    expect(fs.readFileSync(path.join(root, "sdk/a.h"), "utf8")).toBe("old");
    expect(db.listConfirmed(["chip:demo"])[0].values).toEqual(values);
    manager.commitBatch(next.batchId, opts);
    expect(db.listConfirmed(["chip:demo"])).toHaveLength(0);
  });

  it("rejects invalid confirmations before writing and drops externally changed content on reindex", async () => {
    const batch = await manager.stageFiles([file("a.h", "old")]);
    for (const invalid of [
      [{ group: 9, values }], [...confirmations, ...confirmations],
      [{ group: 0, values: { ...values, vendor: "C:/local" } }],
    ]) {
      expect(() => manager.commitBatch(batch.batchId, { ...pack, confirmations: invalid })).toThrow();
    }
    expect(db.listAssets()).toHaveLength(0);
    manager.commitBatch(batch.batchId, { ...pack, confirmations });
    fs.writeFileSync(path.join(root, "sdk/a.h"), "changed");
    new VaultIndexer(vault, db).indexAll();
    expect(db.listAssets({ metadata: values })).toHaveLength(0);
  });
});
