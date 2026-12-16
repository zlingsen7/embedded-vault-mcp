import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copyAssetIntoPack } from "../src/clean/ingest_plan.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { VaultDb } from "../src/storage/db.js";
import { VaultManager } from "../src/vault/layout.js";
import { QueryService } from "../src/mcp/query_service.js";
import { executeVaultQuery, type VaultQueryArgs } from "../src/mcp/server.js";

let vault: VaultManager, db: VaultDb, qs: QueryService;
const fn = "HAL_SPI_TransmitReceive_DMA";
const ask = (opts: Omit<VaultQueryArgs, "action">) => executeVaultQuery(qs, { action: "related", ...opts });
const svd = "<device><name>Demo</name><peripherals>" + ["SPI1", "SPI2"].map(name =>
  `<peripheral><name>${name}</name><registers><register><name>CR1</name><addressOffset>0</addressOffset>
  <fields><field><name>SPE</name><bitOffset>6</bitOffset><bitWidth>1</bitWidth></field></fields>
  </register></registers></peripheral>`).join("") + "</peripherals></device>";

beforeEach(() => {
  vault = new VaultManager(fs.mkdtempSync(path.join(os.tmpdir(), "ev-related-")));
  for (const slug of ["f407", "private-other"]) {
    vault.createSharedPack({ kind: "chip", slug, name: slug });
    fs.writeFileSync(path.join(vault.categoryDir("chip", slug, "svd"), "board.svd"), svd);
    fs.writeFileSync(path.join(vault.categoryDir("chip", slug, "sdk"), "spi.c"), [
      "void " + fn + "(void) {", "  SPI1->CR1 |= 1;", "}",
      "void Generic(void) { hspi->Instance->CR1 |= 1; }",
      "void Another(void) { SPI2->CR1 = 0; }",
    ].join("\n"));
    const folder = path.join(vault.categoryDir("chip", slug, "example"), "SPI_DMA");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "main.c"), [
      "void " + fn + "(void);", "int main(void) {", "// " + fn + "();", 'puts("' + fn + '();");',
      ...Array.from({ length: 12 }, (_, i) => "HAL_SPI_Test" + i + "();"),
      fn + "();", "}",
    ].join("\n"));
  }
  vault.createProject({ slug: "demo", name: "Demo", uses: { chips: ["f407"], components: [] } });
  db = new VaultDb(vault.dbPath);
  new VaultIndexer(vault, db).indexAll();
  qs = new QueryService(vault, db, { project: "demo" });
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(vault.vaultDir, { recursive: true, force: true });
});

it("keeps cached scope bindings isolated from callers", () => {
  for (const opts of [{ project: "demo" }, { packId: "project:demo" }]) {
    const scope = vault.resolveScope(opts);
    scope.localAssets.sdk.push("untrusted");
    scope.allowedPackIds.push("chip:private-other");
    const fresh = vault.resolveScope(opts);
    expect(fresh.localAssets.sdk).toEqual([]);
    expect(fresh.allowedPackIds).not.toContain("chip:private-other");
  }
});

it("resolves partial source paths in SQL without loading the vault or crossing scope", () => {
  const listing = vi.spyOn(db, "listAssets");
  const short = qs.readSource({ ref: "spi.c:2-2" });
  expect(short.text).toContain("SPI1->CR1");
  expect(short.text).not.toContain("SPI2->CR1");
  expect(short.text).toBe(qs.readSource({ ref: "chip:f407:sdk/spi.c:2-2" }).text);
  expect(() => qs.readSource({ ref: "s_i.c" })).toThrow(/not found/);
  expect(() => qs.readSource({ ref: "SPI.c" })).toThrow(/not found/);
  expect(() => qs.readSource({ ref: "chip:f407:spi.c" })).toThrow(/not found/);
  expect(() => new QueryService(vault, db).readSource({ ref: "spi.c" })).toThrow(/ambiguous/i);
  expect(listing).not.toHaveBeenCalled();
});

it("links the 13th driver call to its definition and SVD, with exact readable lines", async () => {
  const result = await ask({ query: fn });
  expect(result.text).toContain("函数定义");
  expect(result.text).toContain("示例 SPI_DMA");
  expect(result.text).toContain("SVD 寄存器 SPI1.CR1");
  expect(result.text).toContain("chip:f407:examples/SPI_DMA/main.c:17-17");
  expect(result.text).not.toContain("private-other");
  expect(result.text).not.toContain("SPI2");
  const refs = result.text.match(/chip:f407:[^\s]+:\d+-\d+/g)!;
  expect(refs).toHaveLength(4);
  for (const ref of refs) {
    const content = qs.readSource({ ref });
    expect(content.meta.resultCount).toBe(1);
    expect(content.text).toMatch(/HAL_SPI_TransmitReceive_DMA|SPI1->CR1/);
  }
  expect((await ask({ query: "HAL_SPI_Transmit" })).meta.resultCount).toBe(0);
  const entries = await ask({ query: "examples/SPI_DMA", limit: 100 });
  expect(entries.text).toContain("示例目录 SPI_DMA");
  expect(entries.meta.resultCount).toBe(10);
  expect(entries.meta.truncated).toBe(true);
  expect(entries.text.length).toBeLessThanOrEqual(4000);
});

it("traces bounded forward and reverse paths with all source lines and no cycles", async () => {
  const file = path.join(vault.categoryDir("chip","f407","sdk"),"wrapper.c");
  fs.writeFileSync(file, [
    "void StartTransfer(void) {",
    "  " + fn + "();",
    "  Retry();",
    "}",
    "void Retry(void) { StartTransfer(); }",
  ].join("\n"));
  const main = path.join(vault.categoryDir("chip","f407","example"),"SPI_DMA","main.c");
  fs.writeFileSync(main,"int main(void) { StartTransfer(); }");
  new VaultIndexer(vault,db).indexAll();
  const chain = "main → StartTransfer → " + fn + " → SPI1.CR1";
  expect((await ask({query:"SPI1.CR1"})).text).not.toContain("静态路径");
  expect((await ask({query:"SPI1.CR1",depth:2})).text).not.toContain(chain);
  for (const query of ["SPI1.CR1","examples/SPI_DMA"]) {
    const result = await ask({query,depth:3,limit:10});
    const link = result.meta.related?.links.find(l=>l.reason.includes(chain));
    expect(link, result.text).toBeDefined();
    expect(link!.via).toHaveLength(2);
    for (const ref of [link!.ref,...link!.via!]) {
      expect(result.text).toContain(ref);
      expect(qs.readSource({ref}).text).toMatch(/StartTransfer|HAL_SPI_TransmitReceive_DMA|SPI1->CR1/);
    }
    expect(result.text).not.toContain("private-other");
    expect(result.text).not.toContain("StartTransfer → Retry → StartTransfer");
    expect(result.text.length).toBeLessThanOrEqual(4000);
  }
  expect((await ask({query:fn,depth:2})).text).toContain("main → StartTransfer → " + fn);
  const compact = await ask({query:"SPI1.CR1",depth:3,limit:10,compact:true});
  expect(compact.text).toContain(chain);
  expect(compact.text).toContain("#2 ");
  expect(compact.text.match(/chip:f407:sdk\/spi.c:2-2/g)).toHaveLength(1);
  expect(compact.text).toMatch(/关联行 .*#2/);
  expect((await ask({query:"SPI1.CR1",depth:3,limit:10,compact:false})).text).not.toContain("#2 ");
  const forward = await ask({query:"StartTransfer",depth:2});
  expect(forward.text).toContain("StartTransfer → " + fn + " → SPI1.CR1");
  expect(forward.text).toContain("SVD 寄存器 SPI1.CR1");
  fs.writeFileSync(path.join(path.dirname(file),"duplicate.c"),"void StartTransfer(void) {}");
  new VaultIndexer(vault,db).indexAll();
  expect((await ask({query:"SPI1.CR1",depth:3})).text).not.toContain(chain);
});

it("keeps instance evidence separate and asks for the missing peripheral or pack", async () => {
  const result = await ask({ peripheral: "SPI1", register: "CR1" });
  expect(result.text).toContain("SPE[6]");
  expect(result.text).toContain(fn + " 直接引用 SPI1.CR1");
  expect(result.text).toContain("Generic 引用 CR1 · SPI 实例未确定");
  expect(result.text).toContain("示例 SPI_DMA");
  expect(result.text).not.toContain("Another");
  expect((await ask({ query: "SPI1.CR1" })).text).toBe(result.text);
  const bare = await ask({ query: "CR1" });
  expect(bare.text).toContain("请指定");
  expect(bare.text).toContain("SPI2.CR1");
  expect(bare.text).not.toContain("直接引用");
  await expect(ask({ query: fn, packId: "chip:private-other" })).rejects.toThrow(/scope/i);
  const manifest = vault.readManifest();
  manifest.projects.demo.uses.chips.push("private-other");
  vault.writeManifest(manifest);
  for (const opts of [{ query: fn }, { register: "CR1", peripheral: "SPI1" }]) {
    const ambiguous = await ask(opts);
    expect(ambiguous.text).toContain("请指定");
    expect(ambiguous.text).toContain("chip:private-other");
    expect(ambiguous.text).not.toContain("直接引用");
  }
  manifest.projects.demo.uses.chips = [];
  vault.writeManifest(manifest);
  expect((await ask({ query: fn })).meta.resultCount).toBe(0);
});

it("reuses persisted results on reopen and invalidates filters, scope and committed edits", async () => {
  const symbol = qs.lookupSymbol({query:fn});
  const related = await ask({query:fn});
  db.close();
  db = new VaultDb(vault.dbPath);
  qs = new QueryService(vault, db, {project:"demo"});
  const collect = vi.spyOn(db,"relatedEntities");
  const find = vi.spyOn(db,"findSymbolsExact");
  expect(await ask({query:fn})).toEqual(related);
  expect(qs.lookupSymbol({query:fn})).toEqual(symbol);
  expect(collect).not.toHaveBeenCalled();
  expect(find).not.toHaveBeenCalled();
  expect((await ask({query:fn,version:"9.9"})).meta.resultCount).toBe(0);
  expect(collect).toHaveBeenCalled();
  expect(() => db.runInTransaction(() => {
    db.deletePackData("chip:f407");
    expect(qs.lookupSymbol({query:fn}).meta.resultCount).toBe(0);
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(qs.lookupSymbol({query:fn})).toEqual(symbol);
  fs.writeFileSync(path.join(vault.categoryDir("chip","f407","sdk"),"spi.c"), "void Updated(void) {}");
  const writer = new VaultDb(vault.dbPath);
  try { new VaultIndexer(vault,writer).indexAll(); } finally { writer.close(); }
  expect((await ask({query:fn})).text).not.toContain("SPI1.CR1");
  expect(qs.lookupSymbol({query:fn}).text).not.toContain("sdk/spi.c");
  const manifest = vault.readManifest();
  manifest.projects.demo.uses.chips = [];
  vault.writeManifest(manifest);
  expect((await ask({query:fn})).meta.resultCount).toBe(0);
});

it("treats expired, corrupted and locked persistent cache entries as optional", () => {
  const expected = qs.lookupSymbol({ query: fn });
  const cache = new DatabaseSync(vault.dbPath + ".queries");
  const lookup = vi.spyOn(db, "findSymbolsExact");
  try {
    cache.exec("UPDATE hits SET created=0");
    expect(qs.lookupSymbol({ query: fn })).toEqual(expected);
    cache.exec("UPDATE hits SET value='invalid'");
    cache.exec("BEGIN IMMEDIATE");
    expect(qs.lookupSymbol({ query: fn })).toEqual(expected);
    cache.exec("ROLLBACK");
    expect(lookup).toHaveBeenCalledTimes(2);
    for (let i=0; i<260; i++) db.queryCache.write(db.queryCache.key([i]), { i });
    expect(cache.prepare("SELECT count(*) AS n FROM hits").get()?.n).toBe(256);
  } finally { cache.close(); }
});

it("groups versions before applying limits and keeps confirmed filters on links", async () => {
  const srcRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ev-rel-ver-"));
  try {
    for (const version of ["1.27.0", "1.28.2"]) {
      const dir = path.join(srcRoot, version);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "lib.c"), "void SameName(void) {}");
      fs.writeFileSync(path.join(dir, "test.c"), "void test(void) { SameName(); }");
      copyAssetIntoPack(vault, db, {
        kind: "chip",
        slug: "f407",
        entry: {
          source: dir,
          category: "sdk",
          targetRel: version,
          metadata: { vendor: "ST", sdk: "Cube", series: "", model: "", version },
        },
      });
    }
  } finally {
    fs.rmSync(srcRoot, { recursive: true, force: true });
  }
  const both = await ask({ query: "SameName" });
  expect(both.text).toContain("请指定");
  expect(both.text).toContain("1.27.0");
  expect(both.text).toContain("1.28.2");
  const only = await ask({ query: "SameName", version: "1.28.2" });
  expect(only.text).toContain("1.28.2/test.c");
  expect(only.text).not.toContain("1.27.0");
  expect((await ask({ query: "SameName", version: "1.28" })).meta.resultCount).toBe(0);
});

it("keeps code and a same-pack candidate without PDF-MCP and discards stale async results", async () => {
  for (const slug of ["f407", "private-other"]) {
    fs.copyFileSync(path.join(import.meta.dirname, "fixtures/manuals/RM9001_RevA.pdf"),
      path.join(vault.categoryDir("chip", slug, "pdf"), "RM9001.pdf"));
  }
  new VaultIndexer(vault, db).indexAll();
  const off = vi.fn(async () => { throw new Error("unavailable"); });
  qs = new QueryService(vault, db, { project: "demo" }, off);
  await ask({ query: fn, limit: 1 });
  expect(off).not.toHaveBeenCalled();
  const result = await ask({ query: fn });
  expect(result.text).toContain("chip:f407:pdfs/RM9001.pdf");
  expect(result.text).toContain("SPI_CR1");
  expect(result.text).toContain("PDF-MCP");
  expect(result.text).not.toContain("PDF 第");
  expect(result.text).toContain("示例 SPI_DMA");
  expect(result.text).not.toContain("private-other");
  expect(result.meta.related?.links).toHaveLength(5);
  qs = new QueryService(vault, db, { project: "demo" }, async () => {
    const manifest = vault.readManifest();
    manifest.projects.demo.uses.chips = [];
    vault.writeManifest(manifest);
    throw new Error("unmounted");
  });
  const stale = await ask({ query: fn });
  expect(stale.text).toContain("重新查询");
  expect(JSON.stringify(stale)).not.toContain("f407");
});

it("invalidates overview and reference readiness on other connections, pack renames and rollbacks", () => {
  const first = qs.getPlatformOverview();
  first.meta.allowedPackIds.length = 0;
  expect(qs.getPlatformOverview().meta.allowedPackIds).toContain("chip:f407");
  const manifest = vault.readManifest();
  manifest.chips.f407.name = "Renamed chip";
  vault.writeManifest(manifest);
  expect(qs.getPlatformOverview().text).toContain("Renamed chip");
  const before = qs.getPlatformOverview();
  expect(db.missingRefFiles("chip:f407").size).toBe(0);
  expect(() => db.runInTransaction(() => {
    db.deletePackData("chip:f407");
    expect(qs.getPlatformOverview().text).not.toEqual(before.text);
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(qs.getPlatformOverview()).toEqual(before);
  const other = new VaultDb(vault.dbPath);
  try {
    const asset = other.getAssetByPath("chip:f407", "sdk/spi.c")!;
    other.upsertAsset({ ...asset, relPath: "sdk/extra.c" });
    expect(db.missingRefFiles("chip:f407").size).toBe(1);
    expect(qs.getPlatformOverview().text).not.toEqual(before.text);
  } finally {
    other.close();
  }
});

it("paginates FTS candidates in path order, re-reads content and honors changes to scope and index", () => {
  const dir = vault.categoryDir("chip", "f407", "sdk");
  for (let i = 24; i >= 0; i--) {
    fs.writeFileSync(path.join(dir, "sdk_" + String(i).padStart(2, "0") + ".c"),
      "void Filter_" + i + "(void) { SharedProbe(" + i + "); }");
  }
  const other = new VaultDb(vault.dbPath);
  try {
    const indexer = new VaultIndexer(vault, other);
    indexer.indexAll();
    const lookup = vi.spyOn(db, "searchCodeCandidateAssetIds");
    const search = () => qs.searchCode({ pattern: "SharedProbe\\(\\d+\\)", limit: 1 });
    expect(search().text).toContain("sdk_00.c");
    expect(qs.searchCode({pattern:"SharedProbe\\([2][4]\\)"}).text).toContain("sdk_24.c");
    fs.writeFileSync(path.join(dir,"sdk_00.c"), "void Filter_0(void) { SharedProbe(123); }");
    expect(search().text).toContain("SharedProbe(123)");
    expect(lookup).toHaveBeenCalledTimes(1);
    fs.writeFileSync(path.join(dir,"first.c"), "void New(void) { SharedProbe(42); }");
    indexer.indexAll();
    expect(search().text).toContain("first.c");
    expect(lookup).toHaveBeenCalledTimes(2);
    const manifest = vault.readManifest();
    manifest.projects.demo.uses.chips = [];
    vault.writeManifest(manifest);
    expect(search().meta.resultCount).toBe(0);
  } finally {
    other.close();
  }
});

it("returns stable results after reindex and avoids reading source files on hot queries", async () => {
  const start = performance.now();
  const first = await ask({ query: fn });
  const cold = performance.now() - start;
  const read = vi.spyOn(fs, "readFileSync");
  const hot = performance.now();
  for (let i = 0; i < 10; i++) expect((await ask({ query: fn })).text).toBe(first.text);
  console.info(`[related] first=${cold.toFixed(2)}ms warm(mean)=${((performance.now() - hot) / 10).toFixed(2)}ms`);
  expect(read.mock.calls.filter(([p]) => /\.(c|h|svd)$/i.test(String(p)))).toHaveLength(0);
  read.mockRestore();
  new VaultIndexer(vault, db).indexAll({ force: true });
  expect((await ask({ query: fn })).text).toBe(first.text);
  vi.spyOn(db, "missingRefFiles").mockReturnValueOnce(new Set([1]));
  expect((await ask({ query: fn })).text).toContain("关联索引暂不可用");
  expect(qs.lookupSymbol({ query: fn }).text).toContain(fn);
});
