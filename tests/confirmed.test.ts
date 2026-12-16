import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyAssetIntoPack, executeCleanIngestPlan } from "../src/clean/ingest_plan.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { detectMetadata } from "../src/ingest/metadata.js";
import { QueryService } from "../src/mcp/query_service.js";
import { executeVaultQuery, VAULT_TOOL_SCHEMAS } from "../src/mcp/server.js";
import { VaultDb } from "../src/storage/db.js";
import { deleteVaultAsset, reclassifyVaultAsset } from "../src/vault/asset_ops.js";
import {
  ConfirmedValuesSchema,
  METADATA_FILE,
  fileKey,
  updateConfirmed,
} from "../src/vault/confirmed.js";
import { VaultManager } from "../src/vault/layout.js";

const values = {
  vendor: "ST",
  series: "STM32F4",
  model: "STM32F407",
  sdk: "STM32CubeF4",
  version: "1.28.2",
};

let vault: VaultManager;
let db: VaultDb;
let root: string;
let srcDir: string;

function writeSrcFile(rel: string, content: string): string {
  const full = path.join(srcDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

beforeEach(() => {
  vault = new VaultManager(fs.mkdtempSync(path.join(os.tmpdir(), "confirmed-sdk-")));
  vault.createSharedPack({ kind: "chip", slug: "demo", name: "Demo" });
  db = new VaultDb(vault.dbPath);
  root = vault.packRootDir("chip", "demo");
  srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "confirmed-src-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(vault.vaultDir, { recursive: true, force: true });
  fs.rmSync(srcDir, { recursive: true, force: true });
});

describe("confirmed SDK metadata", () => {
  it("filters every vault_query action before LIMIT across releases in one pack, even after an index rebuild", async () => {
    const packsFiles = ["old", "latest"].flatMap((name, i) => {
      const dir = `STM32Cube_FW_F4_V1.${27 + i}.0`;
      const meta = i === 0 ? { ...values, version: "1.27.0" } : values;
      return [
        {
          source: writeSrcFile(`${dir}/driver.h`, `int HAL_SPI_Init(int ${name});`),
          category: "sdk" as const,
          targetRel: `${dir}/driver.h`,
          metadata: meta,
        },
        {
          source: writeSrcFile(`${dir}/demo/main.c`, "int main(void) { return HAL_SPI_Init(0); }"),
          category: "example" as const,
          targetRel: `${dir}/demo/main.c`,
          metadata: meta,
        },
        {
          source: writeSrcFile(`${dir}/guide.md`, `# Wiring\n${name} SPI`),
          category: "note" as const,
          targetRel: `${dir}/guide.md`,
          metadata: meta,
        },
        {
          source: writeSrcFile(`${dir}/manual.pdf`, `%PDF ${name}`),
          category: "pdf" as const,
          targetRel: `${dir}/manual.pdf`,
          metadata: meta,
        },
        {
          source: writeSrcFile(
            `${dir}/device.svd`,
            `<device><name>STM32F4</name><peripherals><peripheral>
              <name>SPI1</name><registers><register><name>CR1</name><description>${name}</description>
              <addressOffset>0</addressOffset></register></registers></peripheral></peripherals></device>`,
          ),
          category: "svd" as const,
          targetRel: `${dir}/device.svd`,
          metadata: meta,
        },
      ];
    });

    executeCleanIngestPlan(vault, db, {
      version: 1,
      packs: [{ kind: "chip", slug: "demo", name: "Demo", files: packsFiles }],
    });

    expect(db.listConfirmed(["chip:demo"])).toHaveLength(10);
    db.close();
    db = new VaultDb(":memory:");
    new VaultIndexer(vault, db).indexAll({ force: true });
    expect(db.listAssets()).toHaveLength(10);

    const qs = new QueryService(vault, db, { packId: "chip:demo" });
    const run = (action: string, extra: object = {}) =>
      executeVaultQuery(
        qs,
        VAULT_TOOL_SCHEMAS.vault_query.parse({ action, version: "1.28.2", limit: 1, ...extra }),
      );
    expect(qs.getPlatformOverview().text).toContain("version=1.27.0");
    const overview = await run("overview");
    expect(overview.text).toContain("version=1.28.2");
    expect(overview.text).toContain("5 assets");
    expect(overview.text).not.toContain("1.27.0");
    expect((await run("overview", { version: "1.28" })).meta.resultCount).toBe(0);
    for (const [action, args] of [
      ["overview", { query: "manual" }],
      ["symbol", { query: "HAL_SPI_Init" }],
      ["code", { query: "HAL_SPI_Init" }],
      ["code", { query: "HAL.*Init" }],
      ["notes", {}],
      ["notes", { query: "Wiring" }],
      ["examples", {}],
      ["examples", { query: "demo" }],
    ] as const) {
      const result = await run(action, {
        ...args,
        vendor: "st",
        model: "stm32f407",
        sdk: "stm32cubef4",
        series: "stm32f4",
      });
      expect(result.text, action).toContain("V1.28.0");
      expect(result.text).not.toContain("V1.27.0");
    }
    expect((await run("register")).text).toContain("SPI1");
    expect((await run("register", { query: "CR1" })).text).toContain("latest");
    expect((await run("register", { peripheral: "SPI1", register: "CR1" })).text).not.toContain("old");
    expect((await run("symbol", { query: "HAL_SPI_Init", model: "STM32F401" })).meta.resultCount).toBe(0);
    await expect(run("overview", { packId: "chip:outside" })).rejects.toThrow(/scope/i);
  });

  it("never promotes guesses and preserves, corrects or clears labels on identical imports", () => {
    const src = writeSrcFile("esp-idf-v5.0.1/core.h", "int init(void);");
    const detected = detectMetadata([{ id: "item-0", relPath: "esp-idf-v5.0.1/core.h", sizeBytes: 15 }]);
    expect(detected[0]?.fields.version.value).toBe("5.0.1");

    copyAssetIntoPack(vault, db, {
      kind: "chip",
      slug: "demo",
      entry: { source: src, category: "sdk", targetRel: "esp-idf-v5.0.1/core.h" },
    });
    expect(db.listConfirmed(["chip:demo"])).toHaveLength(0);

    const confirmedRes = copyAssetIntoPack(vault, db, {
      kind: "chip",
      slug: "demo",
      entry: { source: src, category: "sdk", targetRel: "esp-idf-v5.0.1/core.h", metadata: values },
    });
    expect(confirmedRes.copied).toBe(0);
    expect(db.listConfirmed(["chip:demo"])[0]?.values).toEqual(values);

    copyAssetIntoPack(vault, db, {
      kind: "chip",
      slug: "demo",
      entry: { source: src, category: "sdk", targetRel: "esp-idf-v5.0.1/core.h" },
    });
    expect(db.listConfirmed(["chip:demo"])[0]?.values).toEqual(values);

    updateConfirmed(
      [root],
      (files) => files.delete(fileKey("sdk/esp-idf-v5.0.1/core.h")),
      () => new VaultIndexer(vault, db).indexPack("chip", "demo"),
    );
    expect(db.listConfirmed(["chip:demo"])).toHaveLength(0);
    expect(fs.existsSync(path.join(root, METADATA_FILE))).toBe(false);
  });

  it("tracks renamed paths, moves and deletes without tagging unrelated files", () => {
    vault.createSharedPack({ kind: "chip", slug: "other", name: "Other" });
    const srcA = writeSrcFile("a.h", "a");
    const srcB = writeSrcFile("b.h", "b");
    copyAssetIntoPack(vault, db, {
      kind: "chip",
      slug: "demo",
      entry: { source: srcA, category: "sdk", targetRel: "custom/a.h", metadata: values },
    });
    copyAssetIntoPack(vault, db, {
      kind: "chip",
      slug: "demo",
      entry: { source: srcB, category: "sdk", targetRel: "plain/b.h" },
    });
    expect(db.listAssets({ metadata: values }).map((a) => a.relPath)).toEqual(["sdk/custom/a.h"]);

    reclassifyVaultAsset(vault, db, {
      packId: "chip:demo",
      relPath: "sdk/custom/a.h",
      targetPackId: "chip:other",
      targetCategory: "example",
      targetRelPath: "dir/main.c",
    });
    expect(db.listConfirmed(["chip:demo"])).toHaveLength(0);
    expect(db.listConfirmed(["chip:other"])[0]?.values).toEqual(values);

    deleteVaultAsset(vault, db, { packId: "chip:other", relPath: "examples/dir/main.c" });
    expect(fs.existsSync(path.join(vault.packRootDir("chip", "other"), METADATA_FILE))).toBe(false);
  });

  it("rolls back metadata, content and index together and drops stale labels on replacement", () => {
    const srcOld = writeSrcFile("old/a.h", "old");
    const srcNew = writeSrcFile("new/a.h", "new");
    copyAssetIntoPack(vault, db, {
      kind: "chip",
      slug: "demo",
      entry: { source: srcOld, category: "sdk", targetRel: "a.h", metadata: values },
    });

    const snapshot = fs.readFileSync(path.join(root, METADATA_FILE), "utf8");
    const destFile = path.join(root, "sdk/a.h");
    const beforeBytes = fs.readFileSync(destFile, "utf8");
    vi.spyOn(db, "syncConfirmed").mockImplementationOnce(() => {
      throw new Error("injected failure");
    });
    expect(() =>
      updateConfirmed(
        [root],
        (files) => files.delete(fileKey("sdk/a.h")),
        () => new VaultIndexer(vault, db).indexPack("chip", "demo"),
      ),
    ).toThrow(/injected/);
    expect(fs.readFileSync(path.join(root, METADATA_FILE), "utf8")).toBe(snapshot);
    expect(fs.readFileSync(destFile, "utf8")).toBe(beforeBytes);
    expect(db.listConfirmed(["chip:demo"])[0]?.values).toEqual(values);

    copyAssetIntoPack(vault, db, {
      kind: "chip",
      slug: "demo",
      entry: { source: srcNew, category: "sdk", targetRel: "a.h", replace: true },
    });
    expect(fs.readFileSync(destFile, "utf8")).toBe("new");
    expect(db.listConfirmed(["chip:demo"])).toHaveLength(0);
  });

  it("rejects invalid metadata labels and drops externally changed content on reindex", () => {
    expect(() =>
      ConfirmedValuesSchema.parse({ ...values, vendor: "C:/local" }),
    ).toThrow();
    expect(db.listAssets()).toHaveLength(0);

    const src = writeSrcFile("a.h", "old");
    copyAssetIntoPack(vault, db, {
      kind: "chip",
      slug: "demo",
      entry: { source: src, category: "sdk", targetRel: "a.h", metadata: values },
    });
    fs.writeFileSync(path.join(root, "sdk/a.h"), "changed");
    new VaultIndexer(vault, db).indexAll();
    expect(db.listAssets({ metadata: values })).toHaveLength(0);
  });
});
