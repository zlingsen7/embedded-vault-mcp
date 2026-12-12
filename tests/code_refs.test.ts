import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseCSymbols } from "../src/indexers/c_parser.js";
import type { CodeRef } from "../src/indexers/code_refs.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { IngestionManager } from "../src/ingest/pipeline.js";
import { VaultDb, type RefScope } from "../src/storage/db.js";
import { VaultManager } from "../src/vault/layout.js";
import { exportVaultBundle, importVaultBundle } from "../src/vault/bundle.js";

let vault: VaultManager, db: VaultDb, base: string;
const scope: RefScope = { packIds: ["chip:test"] };
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-refs-"));
  vault = new VaultManager(base);
  vault.createSharedPack({ kind: "chip", slug: "test", name: "Example" });
  db = new VaultDb(vault.dbPath);
});
afterEach(() => {
  db.close();
  fs.rmSync(base, { recursive: true, force: true });
});

it("indexes body expressions with actual token lines, excluding prototypes, literals, comments and directives", () => {
  const refs: CodeRef[] = [];
  parseCSymbols([
    "void HAL_SPI_Init(void);",
    "void HAL_SPI_Init(void) { SPI1->CR1 = 0; }",
    "int demo(void)",
    "{",
    "  extern void HAL_SPI_Init(void);",
    "  // HAL_SPI_Init(); SPI2->CR1",
    '  puts("HAL_SPI_Init(); SPI3->CR1");',
    "  /* HAL_SPI_Init();",
    "     SPI4->CR1 */",
    "  #define TEST() HAL_SPI_Init()",
    "  HAL_SPI_Init",
    "    (); HAL_SPI_Init(); HAL_SPI_Init();",
    "  hspi->Instance->CR1 = 1;",
    "  obj.HAL_SPI_Init();",
    "  return 0;",
    "}",
  ].join("\r\n"), "sdk/test.c", refs);
  expect(refs.filter(r => r.target === "HAL_SPI_Init" && r.kind === "call").map(r => r.line)).toEqual([11, 12, 12]);
  expect(refs.filter(r => r.kind === "text")).toMatchObject([{ target: "HAL_SPI_Init", line: 14 }]);
  expect(refs.filter(r => r.target === "CR1")).toEqual([
    { line: 2, peripheral: "SPI1", target: "CR1", kind: "register", owner: "HAL_SPI_Init" },
    { line: 13, peripheral: "SPI", target: "CR1", kind: "indirect", owner: "demo" },
  ]);
});

it("upgrades v4 search indexes in place and keeps escaped symbol prefixes literal", () => {
  fs.writeFileSync(path.join(vault.categoryDir("chip", "test", "sdk"), "demo.c"),
    "void Test_Fn(void) { Keep(); }\nvoid TestxFn(void) {}");
  new VaultIndexer(vault, db).indexAll();
  db.close();
  const raw = new DatabaseSync(vault.dbPath);
  raw.exec("DROP INDEX idx_symbol_prefix; DROP INDEX idx_register_lookup; DROP INDEX idx_asset_size;" +
    "UPDATE schema_meta SET value='4' WHERE key='schema_version';");
  raw.close();
  db = new VaultDb(vault.dbPath);
  expect(db.findSymbolsExact({ ...scope, name: "test_f" }).map(s => s.name)).toEqual(["Test_Fn"]);
  expect(db.findCodeRefs(scope, { target: "Keep" })).toHaveLength(1);
  expect(db.hasAnyCodeFts(["chip:test"])).toBe(true);
  expect(db.hasAnyCodeFts(["chip:empty"])).toBe(false);
  const verify = new DatabaseSync(vault.dbPath, { readOnly: true });
  try {
    expect(verify.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN " +
      "('idx_symbol_prefix','idx_register_lookup','idx_asset_size')").all()).toHaveLength(3);
  } finally {
    verify.close();
  }
});

it("backfills a v3 database once and tracks edits, exact example boundaries, moves and deletion", async () => {
  const dir = vault.categoryDir("chip", "test", "example");
  for (const sub of ["SPI", "SPI_DMA"]) {
    fs.mkdirSync(path.join(dir, sub));
    fs.writeFileSync(path.join(dir, sub, "main.c"), "int main(void) { Kick(); Kick(); }");
  }
  new VaultIndexer(vault, db).indexAll();
  db.close();
  const raw = new DatabaseSync(vault.dbPath);
  raw.exec("DROP TABLE code_refs; DROP TABLE code_ref_files; UPDATE schema_meta SET value='3' WHERE key='schema_version';");
  raw.close();
  db = new VaultDb(vault.dbPath);
  expect(db.missingRefFiles("chip:test").size).toBe(2);
  const indexer = new VaultIndexer(vault, db);
  indexer.indexAll();
  expect(db.missingRefFiles("chip:test").size).toBe(0);
  expect(indexer.indexAll().totalSkippedAssets).toBe(2);
  indexer.indexAll({ force: true });
  expect(db.findCodeRefs(scope, { target: "Kick" })).toHaveLength(2);
  expect(db.findCodeRefs(scope, { exampleDir: "SPI" })).toMatchObject([{ relPath: "examples/SPI/main.c", line: 1 }]);
  fs.writeFileSync(path.join(dir, "SPI", "main.c"), "int main(void) { OtherCall(); }");
  indexer.indexAll();
  expect(db.findCodeRefs(scope, { target: "Kick" })).toHaveLength(1);
  const ingest = new IngestionManager(vault, db);
  ingest.reclassifyAsset({ packId: "chip:test", relPath: "examples/SPI/main.c",
    targetCategory: "sdk", targetRelPath: "moved.c" });
  expect(db.findCodeRefs(scope, { target: "OtherCall" })).toMatchObject([{ relPath: "sdk/moved.c", exampleDir: null }]);
  ingest.deleteAsset({ packId: "chip:test", relPath: "sdk/moved.c" });
  expect(db.findCodeRefs(scope, { target: "OtherCall" })).toEqual([]);
  const bundle = exportVaultBundle(vault);
  db.deletePackData("chip:test");
  expect(db.findCodeRefs(scope, { target: "Kick" })).toEqual([]);
  await importVaultBundle(bundle.buffer, vault, db, { conflictStrategy: "overwrite" });
  expect(db.findCodeRefs(scope, { target: "Kick" })).toMatchObject([{ exampleDir: "SPI_DMA" }]);
});
