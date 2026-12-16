import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyAssetIntoPack } from "../src/clean/ingest_plan.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { manualHints } from "../src/mcp/manual.js";
import * as bridge from "../src/mcp/pdf_bridge.js";
import { localPdfCommand, type PdfCall, type PdfSession } from "../src/mcp/pdf_bridge.js";
import { QueryService } from "../src/mcp/query_service.js";
import { executeVaultQuery, VAULT_TOOL_SCHEMAS } from "../src/mcp/server.js";
import { VaultDb } from "../src/storage/db.js";
import { VaultManager } from "../src/vault/layout.js";

const sample = (rev: string) => path.join(import.meta.dirname, "fixtures/manuals/RM9001_Rev" + rev + ".pdf");
const request = { query: "STM32F407", peripheral: "SPI1", register: "CR1" };
const pinned = { project: "demo" };
let vault: VaultManager;
let db: VaultDb;
let indexer: VaultIndexer;
let pdfDir: string;
let original: string;
const off: PdfSession = async () => { throw new Error("not installed"); };
const session = (call: PdfCall): PdfSession => work => work(call);
const service = (pdf: PdfSession = off) => new QueryService(vault, db, pinned, pdf);

beforeEach(() => {
  vault = new VaultManager(fs.mkdtempSync(path.join(os.tmpdir(), "manual-tests-")));
  for (const slug of ["stm32f407", "outside"]) {
    vault.createSharedPack({ kind: "chip", slug, name: slug });
    fs.copyFileSync(sample("A"), path.join(vault.categoryDir("chip", slug, "pdf"), "RM9001_RevA.pdf"));
  }
  vault.createProject({ slug: "demo", name: "Demo", uses: { chips: ["stm32f407"], components: [] } });
  db = new VaultDb(vault.dbPath);
  indexer = new VaultIndexer(vault, db);
  pdfDir = vault.categoryDir("chip", "stm32f407", "pdf");
  original = path.join(pdfDir, "RM9001_RevA.pdf");
  indexer.indexAll();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  db.close();
  fs.rmSync(vault.vaultDir, { recursive: true, force: true });
});

describe("scoped manual search", () => {
  it("reuses a single idle PDF client, retires it on expiry, cancellation, configuration changes and shutdown", async () => {
    vi.stubEnv("EMB_PDF_MCP", "uvx");
    vi.useFakeTimers();
    const connect = vi.spyOn(Client.prototype, "connect").mockResolvedValue(undefined);
    const close = vi.spyOn(Client.prototype, "close").mockResolvedValue(undefined);
    const sessions = new bridge.LocalPdfSessions(1000);
    const controller = new AbortController();
    const run = () => sessions.run(async () => {}, new AbortController().signal);
    await run();
    await run();
    expect(connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(close).toHaveBeenCalledTimes(1);
    await sessions.run(async () => controller.abort(), controller.signal);
    expect(close).toHaveBeenCalledTimes(2);
    await run();
    vi.stubEnv("EMB_PDF_MCP", "off");
    await expect(run()).rejects.toThrow(/未启用/);
    expect(close).toHaveBeenCalledTimes(3);
    vi.stubEnv("EMB_PDF_MCP", "uvx");
    await sessions.run(async () => { await run(); }, new AbortController().signal);
    expect(connect).toHaveBeenCalledTimes(5);
    expect(close).toHaveBeenCalledTimes(4);
    await sessions.close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(close).toHaveBeenCalledTimes(5);
    await expect(run()).rejects.toThrow(/未启用/);
  });

  it("reuses only verified evidence, checks scope, cancellation, command and hashes on every hit", async () => {
    vi.stubEnv("EMB_PDF_MCP", "uvx");
    const lookup = vi.spyOn(bridge, "locatePages").mockResolvedValueOnce([{ text: "超时", verified: false }])
      .mockImplementation(async assets => assets.map(a => ({ text: "verified " + a.relPath, verified: true })));
    const qs = new QueryService(vault, db, pinned);
    expect((await qs.lookupManual(request)).text).toContain("超时");
    const good = await qs.lookupManual(request);
    expect(good.text).toContain("verified");
    expect(await qs.lookupManual(request)).toEqual(good);
    const reopened = new VaultDb(vault.dbPath);
    try {
      expect(await new QueryService(vault, reopened, pinned).lookupManual(request)).toEqual(good);
    } finally { reopened.close(); }
    expect(lookup).toHaveBeenCalledTimes(2);
    const other = path.join(pdfDir, "RM9002.pdf");
    fs.copyFileSync(sample("B"), other);
    indexer.indexAll();
    const mixed = await qs.lookupManual(request);
    expect(mixed.meta.manuals?.map(m => m.finding)).toEqual(["verified pdfs/RM9001_RevA.pdf", "verified pdfs/RM9002.pdf"]);
    expect(lookup.mock.calls.at(-1)?.[0].map(a => a.absPath)).toEqual([other]);
    await qs.lookupManual({ ...request, register: "CR2" });
    expect(lookup.mock.calls.at(-1)?.[0]).toHaveLength(2);
    lookup.mockRestore();
    expect((await qs.lookupManual(request, AbortSignal.abort())).text).toContain("已取消");
    vi.stubEnv("EMB_PDF_MCP", "off");
    expect((await qs.lookupManual(request)).text).not.toContain("verified");
    vi.stubEnv("EMB_PDF_MCP", "uvx");
    const changed = fs.readFileSync(original);
    changed[0] ^= 1;
    fs.writeFileSync(original, changed);
    expect((await qs.lookupManual(request)).text).not.toContain("RM9001");
    const manifest = vault.readManifest();
    manifest.projects.demo.uses.chips = [];
    vault.writeManifest(manifest);
    expect((await qs.lookupManual(request)).meta.resultCount).toBe(0);
  });

  it("uses query for catalog choice and derives register terms independently", async () => {
    expect(manualHints(request).terms).toEqual(["SPI_CR1", "SPI1_CR1", "SPI control register"]);
    expect(manualHints({ query: "STM32F407 的 SPI1_CR1 在哪一节？" }).terms[0]).toBe("SPI_CR1");
    expect(manualHints({ register: "SPI1_CR1" }).terms[0]).toBe("SPI_CR1");
    const result = await executeVaultQuery(service(), { action: "manual", ...request });
    expect(result.text).toContain(original);
    expect(result.text).toContain("chip:stm32f407:pdfs/RM9001_RevA.pdf");
    expect(result.text).toContain("RevA");
    expect(result.text).not.toContain("outside");
    expect(result.text).not.toMatch(/第\s*\d+\s*页/);
    expect(result.text).toContain("PDF-MCP");
    expect(result.text.length).toBeLessThanOrEqual(3800);
    expect((await service().lookupManual({ query: "RM9999" })).meta.resultCount).toBe(0);
    await expect(service().lookupManual({ ...request, packId: "chip:outside" })).rejects.toThrow(/scope/i);
    expect(() => VAULT_TOOL_SCHEMAS.vault_query.parse({ action: "manual", path: "https://example.org" })).toThrow();
    expect(localPdfCommand("off")).toBeNull();
    expect(localPdfCommand("https://example.org")).toBeNull();
    expect(localPdfCommand("../pdf-mcp")).toBeNull();
  });

  it("ranks document types, keeps multiple revisions and separates identically named files in other packs", async () => {
    for (const name of ["DS9001.pdf", "ES9001.pdf", "RM9001_RevB.pdf", "UM0001.pdf"]) {
      fs.copyFileSync(sample("B"), path.join(pdfDir, name));
    }
    fs.copyFileSync(sample("A"), path.join(vault.categoryDir("project", "demo", "pdf"), "wiring.pdf"));
    indexer.indexAll();
    const qs = service();
    for (const [query, expected] of [["电气参数", "DS9001"], ["勘误", "ES9001"], ["board wiring", "wiring.pdf"]]) {
      expect((await qs.lookupManual({ query, limit: 1 })).text).toContain(expected);
    }
    const result = await qs.lookupManual(request);
    expect(result.meta.resultCount).toBe(3);
    expect(result.meta.truncated).toBe(true);
    expect(result.text).toContain("RevA");
    expect(result.text).toContain("RevB");
    const both = await new QueryService(vault, db, {}, off).lookupManual({ query: "RM9001" });
    expect(both.text).toContain("chip:outside:pdfs/RM9001_RevA.pdf");
    expect(both.text).toContain("chip:stm32f407:pdfs/RM9001_RevA.pdf");
  });

  it("uses confirmed model and SDK filters without treating SDK version as manual revision", async () => {
    const tmpSrc = fs.mkdtempSync(path.join(os.tmpdir(), "manual-confirmed-"));
    try {
      const pdfFile = path.join(tmpSrc, "generic.pdf");
      fs.copyFileSync(sample("B"), pdfFile);
      copyAssetIntoPack(vault, db, {
        kind: "chip",
        slug: "stm32f407",
        entry: {
          source: pdfFile,
          category: "pdf",
          metadata: { vendor: "", series: "", model: "STM32F407", sdk: "", version: "7.3" },
        },
      });
    } finally {
      fs.rmSync(tmpSrc, { recursive: true, force: true });
    }
    const result = await service().lookupManual({ ...request, limit: 1 });
    expect(result.text).toContain("generic.pdf");
    expect(result.text).toContain("修订版 未知");
    expect(result.text).not.toContain("7.3");
    expect((await service().lookupManual({ ...request, metadata: { version: "7.4" } })).meta.resultCount).toBe(0);
  });

  it("reads back the specific page and rejects contents, hidden text and partial keyword hits", async () => {
    let body = "SPI_CR1 controls the example.";
    const call: PdfCall = async (name, args) => {
      if (name === "pdf_info") return { page_count: 3 };
      if (name === "pdf_search") return args.granularity === "section"
        ? { sections: [{ title: "4.2 Control", start_page: 2, end_page: 2, title_source: "toc" }] }
        : { matches: [{ page: 1 }, { page: 2 }, { page: 3, hidden_text: true }, { page: 28 }] };
      return { pages: [{ page: 1, text: "Contents\n SPI_CR1 .... 17" }, { page: 2, text: body },
        { page: 3, text: "SPI_CR1" }, { page: 28, text: "SPI_CR1" }] };
    };
    const qs = service(session(call));
    const result = await qs.lookupManual(request);
    expect(result.text).toContain("PDF 第 2 页");
    expect(result.text).toContain("4.2 Control");
    expect(result.text).toContain(body);
    body = "SPI_CR12 and CR1 are different references.";
    expect((await qs.lookupManual(request)).text).not.toContain("PDF 第");
    body = "SPI control register 2 (SPI_CR2)";
    expect((await qs.lookupManual(request)).text).not.toContain("PDF 第");
  });

  it("does not allow stale references after changes or unmounts during search", async () => {
    const call = vi.fn(async () => {
      const manifest = vault.readManifest();
      manifest.projects.demo.uses.chips = [];
      vault.writeManifest(manifest);
      return { page_count: 2 };
    });
    fs.copyFileSync(sample("B"), original);
    const qs = service(session(call));
    expect((await qs.lookupManual(request)).meta.resultCount).toBe(0);
    expect(call).not.toHaveBeenCalled();
    indexer.indexAll({ force: true });
    const result = await qs.lookupManual(request);
    expect(call).toHaveBeenCalledTimes(1);
    expect(result.text).not.toContain(original);
    expect(result.meta.resultCount).toBe(0);
  });

  it("handles timeouts, tool errors, missing OCR and cancellation without inventing pages", async () => {
    for (const [call, hint] of [
      [async () => { throw new Error("Request timed out"); }, "超时"],
      [async () => ({ error: "encrypted PDF" }), "已加密"],
      [async () => ({ error: "unavailable" }), "无法读取"],
      [async () => ({ page_count: 1, text_coverage: { summary: { pages_with_text: 0 } } }), "OCR 不可用"],
    ] as const) {
      const result = await service(session(call)).lookupManual(request);
      expect(result.text).toContain(hint);
      expect(result.text).toContain(original);
      expect(result.text).not.toContain("PDF 第");
    }
    const start = vi.fn(off);
    const cancelled = await service(start).lookupManual(request, AbortSignal.abort());
    expect(start).not.toHaveBeenCalled();
    expect(cancelled.text).toContain("已取消");
  });
});

if (process.env.EMB_TEST_PDF_MCP) {
  it("checks real PDF-MCP through the live pinned Vault stdio server", async () => {
    fs.copyFileSync(sample("scan"), path.join(pdfDir, "RM9002.pdf"));
    fs.writeFileSync(path.join(vault.categoryDir("chip", "stm32f407", "sdk"), "spi.c"),
      "void HAL_SPI_Transfer(void) { SPI1->CR1 = 1; }");
    const dir = path.join(vault.categoryDir("chip", "stm32f407", "example"), "SPI_Demo");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "main.c"), "int main(void) { HAL_SPI_Transfer(); }");
    fs.writeFileSync(path.join(vault.categoryDir("chip", "stm32f407", "svd"), "board.svd"),
      "<device><name>Demo</name><peripherals><peripheral><name>SPI1</name><registers><register>" +
      "<name>CR1</name><addressOffset>0</addressOffset></register></registers></peripheral></peripherals></device>");
    indexer.indexAll();
    const transport = new StdioClientTransport({
      command: "node", args: [path.resolve("dist/mcp-bin.js"), "--vault", vault.vaultDir, "--project", "demo"],
      env: { EMB_PDF_MCP: process.env.EMB_TEST_PDF_MCP! }, stderr: "pipe",
    });
    const client = new Client({ name: "manual-integration", version: "1" });
    try {
      await client.connect(transport);
      const related = await client.callTool({ name: "vault_query",
        arguments: { action: "related", peripheral: "SPI1", register: "CR1" } });
      if (!Array.isArray(related.content)) throw new Error("Missing related response");
      const combined = String(related.content[0].text);
      expect(related.isError).not.toBe(true);
      for (const expected of ["board.svd", "spi.c:1-1", "SPI_Demo/main.c:1-1", "HAL_SPI_Transfer",
        "RM9001_RevA.pdf", "PDF 第 2 页", "4.2 SPI control register"]) expect(combined).toContain(expected);
      expect(combined).not.toContain("outside");
      async function ask(query: string) {
        const res = await client.callTool({ name: "vault_query",
          arguments: { action: "manual", query, peripheral: "SPI1", register: "CR1", limit: 1 } });
        if (!Array.isArray(res.content)) throw new Error("Missing tool response");
        const text = String(res.content[0].text);
        console.info(query, text.replaceAll(vault.vaultDir, "<vault>"));
        expect(res.isError).not.toBe(true);
        expect(text).not.toContain("outside");
        return text;
      }
      const a = await ask("RM9001");
      expect(a).toContain("PDF 第 2 页");
      expect(a).toContain("4.2 SPI control register");
      fs.copyFileSync(sample("B"), original);
      indexer.indexAll({ force: true });
      const b = await ask("RM9001");
      expect(b).toContain("PDF 第 3 页");
      expect(b).toContain("4.2 SPI control register");
      expect(b).not.toContain("PDF 第 2 页");
      const scan = await ask("RM9002");
      expect(scan).toContain("OCR");
      expect(scan).not.toContain("PDF 第");
    } finally {
      await client.close();
    }
  }, 130000);
}
