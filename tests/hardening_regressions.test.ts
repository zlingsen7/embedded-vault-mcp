import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { zipSync, strToU8 } from "fflate";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { copyAssetIntoPack, executeCleanIngestPlan } from "../src/clean/ingest_plan.js";
import { cleanupExpiredScanDirs } from "../src/clean/scanner.js";
import { buildAllMcpClientConfigs } from "../src/clean/setup.js";
import { parseCSymbols } from "../src/indexers/c_parser.js";
import { collectBodyRefs, type CodeRef } from "../src/indexers/code_refs.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { parseSvdRegisters } from "../src/indexers/svd_parser.js";
import { extractArchiveSafe } from "../src/ingest/archive.js";
import { sliceSourceWithBudget } from "../src/mcp/anti_bloat.js";
import { manualHints } from "../src/mcp/manual.js";
import { QueryService } from "../src/mcp/query_service.js";
import { createPanelServer, startPanelServer } from "../src/panel/server.js";
import {
  UpdateManager,
  isTrustedGitHubUrl,
  pickReleaseAssets,
} from "../src/panel/updater.js";
import { VaultDb } from "../src/storage/db.js";
import { VaultManager, resolveSafePath } from "../src/vault/layout.js";
import { withFileLockSync } from "../src/vault/fs_utils.js";
import { writeVaultNote } from "../src/vault/notes_writer.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const CLI_DIST = path.resolve(import.meta.dirname, "../dist/cli.js");

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_DIST, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
    };
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Panel HTTP security boundaries", () => {
  it("blocks non-loopback Host, cross-site Origin/Sec-Fetch-Site, form Content-Type, and remote bind", async () => {
    const vaultDir = makeTempDir("panel-sec-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    const db = new VaultDb(vault.dbPath);

    const prevToken = process.env.EMB_PANEL_SHUTDOWN_TOKEN;
    process.env.EMB_PANEL_SHUTDOWN_TOKEN = "test-shutdown-secret";
    cleanups.push(() => {
      if (prevToken === undefined) delete process.env.EMB_PANEL_SHUTDOWN_TOKEN;
      else process.env.EMB_PANEL_SHUTDOWN_TOKEN = prevToken;
    });

    const { server, close } = createPanelServer({ vault, db });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(async () => {
      await close();
      db.close();
    });

    const okRes = await fetch(`${baseUrl}/api/overview`);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("x-frame-options")).toBe("DENY");
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okRes.headers.get("referrer-policy")).toBe("no-referrer");

    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");

    const crossOriginRes = await fetch(`${baseUrl}/api/index`, {
      method: "POST",
      headers: { Origin: "https://evil.example.com", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(crossOriginRes.status).toBe(403);

    const crossSiteRes = await fetch(`${baseUrl}/api/open-inbox`, {
      method: "POST",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(crossSiteRes.status).toBe(403);

    const formPostRes = await fetch(`${baseUrl}/api/index`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "a=1",
    });
    expect(formPostRes.status).toBe(415);

    const badShutdownRes = await fetch(`${baseUrl}/api/internal/shutdown`, {
      method: "POST",
      headers: { "X-Shutdown-Token": "wrong-token" },
    });
    expect(badShutdownRes.status).toBe(403);

    await expect(
      startPanelServer({ vaultDir, host: "0.0.0.0", port: 0 }),
    ).rejects.toThrow(/non-loopback/i);
  });
});

describe("Updater fail-closed & multi-platform security", () => {
  it("rejects shell metacharacters in GitHub URLs and selects platform-matched SHA256SUMS", () => {
    expect(
      isTrustedGitHubUrl("https://github.com/org/repo/releases/tag/v1&calc.exe"),
    ).toBe(false);
    expect(
      isTrustedGitHubUrl("https://github.com/org/repo/releases/tag/v1%TEMP%"),
    ).toBe(false);
    expect(
      isTrustedGitHubUrl("https://github.com/org/repo/releases/tag/v0.3.0"),
    ).toBe(true);

    const picked = pickReleaseAssets(
      [
        {
          name: "Embedded-Vault-0.3.0-linux-x64-SHA256SUMS.txt",
          browser_download_url: "https://github.com/z/r/releases/download/v0.3.0/linux-sums.txt",
        },
        {
          name: "Embedded-Vault-0.3.0-lite-win-x64-Setup.exe",
          browser_download_url: "https://github.com/z/r/releases/download/v0.3.0/lite-setup.exe",
        },
        {
          name: "Embedded-Vault-0.3.0-lite-win-x64-SHA256SUMS.txt",
          browser_download_url: "https://github.com/z/r/releases/download/v0.3.0/win-sums.txt",
        },
      ],
      "win32",
    );
    expect(picked.installer?.name).toBe("Embedded-Vault-0.3.0-lite-win-x64-Setup.exe");
    expect(picked.checksum?.name).toBe("Embedded-Vault-0.3.0-lite-win-x64-SHA256SUMS.txt");
  });

  it("refuses auto-install when SHA256SUMS is missing or returns 404", async () => {
    const downloadDir = makeTempDir("updater-fail-closed-");
    const launched: string[] = [];

    const missingSumsUpdater = new UpdateManager({
      currentVersion: "0.2.0",
      platform: "win32",
      downloadDir,
      launchInstaller: (p) => launched.push(p),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            tag_name: "v0.3.0",
            html_url: "https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.3.0",
            assets: [
              {
                name: "Embedded-Vault-0.3.0-lite-win-x64-Setup.exe",
                browser_download_url:
                  "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.3.0/Setup.exe",
                size: 16,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    const check = await missingSumsUpdater.checkForUpdate({ force: true });
    expect(check.hasUpdate).toBe(true);
    expect(check.canAutoInstall).toBe(false);

    const brokenSumsUpdater = new UpdateManager({
      currentVersion: "0.2.0",
      platform: "win32",
      downloadDir,
      launchInstaller: (p) => launched.push(p),
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/releases/latest")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.3.0",
              html_url: "https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.3.0",
              assets: [
                {
                  name: "Embedded-Vault-0.3.0-lite-win-x64-Setup.exe",
                  browser_download_url:
                    "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.3.0/Setup.exe",
                  size: 12,
                },
                {
                  name: "Embedded-Vault-0.3.0-lite-win-x64-SHA256SUMS.txt",
                  browser_download_url:
                    "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.3.0/SHA256SUMS.txt",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("SHA256SUMS.txt")) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(Buffer.from("MZ-fake-body"), { status: 200 });
      },
    });
    await expect(brokenSumsUpdater.applyUpdate()).rejects.toThrow(/SHA-256/);
    expect(launched).toHaveLength(0);
  });
});

describe("Board notes, path safety, archives, and private cache isolation", () => {
  it("writes board notes and isolates private project notes from persistent QueryCache", () => {
    const vaultDir = makeTempDir("board-notes-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createSharedPack({ kind: "board", slug: "evk-f4", name: "EVK F4 Board" });
    vault.createProject({
      slug: "secret-proj",
      name: "Secret Project",
      uses: { chips: [], components: [], boards: ["evk-f4"] },
    });
    const db = new VaultDb(vault.dbPath);
    cleanups.push(() => db.close());

    const boardWrite = writeVaultNote({
      vault,
      db,
      kind: "board",
      slug: "evk-f4",
      relPath: "pinout.md",
      content: "# Pinout\nSPI1_SCK = PA5\n",
      mode: "overwrite",
    });
    expect(boardWrite.packId).toBe("board:evk-f4");
    expect(boardWrite.relPath).toBe("notes/pinout.md");

    writeVaultNote({
      vault,
      db,
      kind: "project",
      slug: "secret-proj",
      relPath: "private.md",
      content: "# Secret\nTOP_SECRET_CALIBRATION_TOKEN_98765\n",
      mode: "overwrite",
    });

    const svc = new QueryService(vault, db, { project: "secret-proj" });
    const boardNotes = svc.getBoardNotes({ topic: "SPI1_SCK" });
    expect(boardNotes.text).toContain("PA5");

    const privateNotes = svc.getBoardNotes({ topic: "TOP_SECRET_CALIBRATION_TOKEN_98765" });
    expect(privateNotes.text).toContain("TOP_SECRET_CALIBRATION_TOKEN_98765");

    const cachePath = `${vault.dbPath}.queries`;
    if (fs.existsSync(cachePath)) {
      const rawCache = fs.readFileSync(cachePath);
      expect(rawCache.includes(Buffer.from("TOP_SECRET_CALIBRATION_TOKEN_98765"))).toBe(false);
    }
  });

  it("rejects Windows drive-relative paths in resolveSafePath and normalized duplicate ZIP entries", async () => {
    const base = makeTempDir("safe-path-");
    expect(() => resolveSafePath(base, "C:relative.txt")).toThrow(/Path traversal rejected/i);

    const dupZip = Buffer.from(
      zipSync({
        "dir/file.txt": strToU8("first"),
        "./dir/file.txt": strToU8("second"),
      }),
    );
    const outDir = makeTempDir("dup-zip-out-");
    await expect(extractArchiveSafe(dupZip, "dup.zip", outDir)).rejects.toThrow(/duplicate/i);
  });
});

describe("MCP manualHints, related, ReDoS guard, and anti-bloat", () => {
  it("preserves HAL_SPI_Init and clock_tree in manualHints and recognizes new MCU families", () => {
    const halHint = manualHints({ query: "HAL_SPI_Init" });
    expect(halHint.terms.some((t) => /HAL_SPI_Init/i.test(t))).toBe(true);
    expect(halHint.terms).not.toContain("SPI_INIT");

    const clockHint = manualHints({ query: "clock_tree" });
    expect(clockHint.terms.some((t) => /clock_tree/i.test(t))).toBe(true);

    const nxpHint = manualHints({ query: "LPC55S69 SPI1_CR1" });
    expect(nxpHint.chip).toBe("LPC55S69");
    expect(nxpHint.terms).toContain("SPI1_CR1");
  });

  it("resolves digit-less peripherals in related, rejects ReDoS in searchCode, and caps sliceSourceWithBudget", async () => {
    const vaultDir = makeTempDir("mcp-reg-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createSharedPack({ kind: "chip", slug: "stm32f4", name: "STM32F4" });

    const svdDir = vault.categoryDir("chip", "stm32f4", "svd");
    fs.mkdirSync(svdDir, { recursive: true });
    fs.writeFileSync(
      path.join(svdDir, "stm32f4.svd"),
      `<?xml version="1.0" encoding="utf-8"?>
<device><name>STM32F4</name><peripherals>
  <peripheral>
    <name>RCC</name>
    <baseAddress>0x40023800</baseAddress>
    <registers>
      <register>
        <name>CR</name>
        <addressOffset>0x00</addressOffset>
        <description>Clock control register</description>
      </register>
    </registers>
  </peripheral>
</peripherals></device>`,
      "utf8",
    );

    const db = new VaultDb(vault.dbPath);
    cleanups.push(() => db.close());
    new VaultIndexer(vault, db).indexPack("chip", "stm32f4");

    const svc = new QueryService(vault, db, { packId: "chip:stm32f4" });
    const rccRel = await svc.lookupRelated({ query: "RCC_CR" });
    expect(rccRel.text).toContain("RCC.CR");
    expect(rccRel.text).not.toContain("未找到精确定义");

    const missingReg = await svc.lookupRelated({ register: "NOPE_REG_XYZ" });
    expect(missingReg.text).toContain("未找到精确定义");

    expect(() => svc.searchCode({ pattern: "(a+)+$" })).toThrow(/regex|pattern|complex/i);
    expect(() => svc.searchCode({ pattern: "a".repeat(600) })).toThrow(/length|long|limit/i);
    expect(() => svc.readSource({ ref: "C:\\Windows\\win.ini:1" })).toThrow(/absolute/i);

    const longLineSource = `/* Copyright 2026 STMicroelectronics */\n${"x".repeat(400)}\n`;
    const sliced = sliceSourceWithBudget(longLineSource, { maxChars: 150 });
    expect(sliced.text.length).toBeLessThanOrEqual(150);
  });
});

describe("Clean ingest, indexer, parsers, setup quoting, and CLI validation", () => {
  it("filters Debug/Release build junk, preserves example Makefile/README, and preserves schematic pdfSubtype on force reindex", () => {
    const vaultDir = makeTempDir("clean-reg-vault-");
    const srcDir = makeTempDir("clean-reg-src-");
    fs.mkdirSync(path.join(srcDir, "sdk", "Debug"), { recursive: true });
    fs.mkdirSync(path.join(srcDir, "sdk", "Src"), { recursive: true });
    fs.writeFileSync(path.join(srcDir, "sdk", "Debug", "app.o"), "ELF_OBJ");
    fs.writeFileSync(path.join(srcDir, "sdk", "Debug", "junk.c"), "int junk(void) { return 0; }\n");
    fs.writeFileSync(path.join(srcDir, "sdk", "Src", "real.c"), "int real_driver(void) { return 1; }\n");

    fs.mkdirSync(path.join(srcDir, "demo"), { recursive: true });
    fs.writeFileSync(path.join(srcDir, "demo", "main.c"), "int main(void) { return 0; }\n");
    fs.writeFileSync(path.join(srcDir, "demo", "Makefile"), "all:\n\t@true\n");
    fs.writeFileSync(path.join(srcDir, "demo", "README"), "Demo usage\n");
    fs.writeFileSync(path.join(srcDir, "demo", "prj.conf"), "CONFIG_SPI=y\n");

    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    const db = new VaultDb(vault.dbPath);
    cleanups.push(() => db.close());

    expect(() =>
      copyAssetIntoPack(vault, db, {
        kind: "chip",
        slug: "missing-chip",
        entry: { source: path.join(srcDir, "sdk", "Src", "real.c"), category: "sdk" },
      }),
    ).toThrow(/not found/i);
    expect(fs.existsSync(vault.packRootDir("chip", "missing-chip"))).toBe(false);

    executeCleanIngestPlan(vault, db, {
      version: 1,
      packs: [
        {
          kind: "chip",
          slug: "demo-mcu",
          name: "Demo MCU",
          files: [
            { source: path.join(srcDir, "sdk"), category: "sdk" },
            { source: path.join(srcDir, "demo"), category: "example", targetRel: "spi_demo" },
          ],
          notes: [{ relPath: "00-overview.md", content: "# Overview\nDemo MCU\n" }],
        },
      ],
    });

    const packRoot = vault.packRootDir("chip", "demo-mcu");
    expect(fs.existsSync(path.join(packRoot, "sdk", "sdk", "Src", "real.c"))).toBe(true);
    expect(fs.existsSync(path.join(packRoot, "sdk", "sdk", "Debug", "junk.c"))).toBe(false);
    expect(fs.existsSync(path.join(packRoot, "examples", "spi_demo", "Makefile"))).toBe(true);
    expect(fs.existsSync(path.join(packRoot, "examples", "spi_demo", "README"))).toBe(true);
    expect(fs.existsSync(path.join(packRoot, "examples", "spi_demo", "prj.conf"))).toBe(true);

    expect(() =>
      executeCleanIngestPlan(vault, db, {
        version: 1,
        packs: [
          {
            kind: "chip",
            slug: "demo-mcu",
            name: "Demo MCU",
            notes: [{ relPath: "bad.exe", content: "nope" }],
          },
        ],
      }),
    ).toThrow(/extension|allowed/i);

    const schemDir = path.join(vault.categoryDir("chip", "demo-mcu", "pdf"), "Schematics");
    fs.mkdirSync(schemDir, { recursive: true });
    fs.writeFileSync(path.join(schemDir, "MainBoard_V2.pdf"), "%PDF-1.4\n%%EOF\n");
    new VaultIndexer(vault, db).indexPack("chip", "demo-mcu", { force: true });
    const pdfAsset = db
      .listAssets({ packIds: ["chip:demo-mcu"], category: "pdf" })
      .find((a) => a.relPath.endsWith("MainBoard_V2.pdf"));
    expect(pdfAsset?.pdfSubtype).toBe("schematic");
  });

  it("handles C/SVD/code_refs parser edge cases and CLI validation flags", () => {
    const cSrc = `
#define API_URL "http://example.com/v1" // trailing comment
struct SensorCfg {
  int gain;
} global_cfg;
`;
    const syms = parseCSymbols(cSrc, "sensor.h");
    const macro = syms.find((s) => s.name === "API_URL");
    expect(macro?.signature).toContain("http://example.com/v1");
    expect(syms.some((s) => s.name === "SensorCfg" && s.kind === "struct")).toBe(true);
    expect(syms.some((s) => s.name === "global_cfg")).toBe(false);

    const refs: CodeRef[] = [];
    collectBodyRefs(
      `{ ((SPI_TypeDef *)SPI1)->CR1 = 1; obj.foo(SPI1)->CR1 = 2; }`,
      1,
      "f",
      "driver.c",
      refs,
    );
    expect(refs.some((r) => r.kind === "register" && r.peripheral === "SPI1" && r.target === "CR1")).toBe(true);
    expect(refs.some((r) => r.kind === "indirect" && r.target === "CR1")).toBe(true);

    const svdXml = `<?xml version="1.0"?>
<device><peripherals>
  <peripheral><name>SPI1</name><registers><register><name>CR1</name><addressOffset>0x0</addressOffset></register></registers></peripheral>
  <peripheral><name>SPI1</name><registers><register><name>CR1</name><addressOffset>0x0</addressOffset></register></registers></peripheral>
</peripherals></device>`;
    expect(parseSvdRegisters(svdXml)).toHaveLength(1);

    const cfg = buildAllMcpClientConfigs("/tmp/vault", [], {
      mcpBinPath: "/tmp/mcp.js",
      nodeCommand: "node",
    });
    expect(cfg.mcpConfigJson).not.toContain("ELECTRON_RUN_AS_NODE");

    const badLimit = runCli(["extract-pdf", "nonexistent.pdf", "--limit", "abc"]);
    expect(badLimit.status).not.toBe(0);
    expect(badLimit.stderr).toMatch(/positive integer|--limit/i);

    const bothSetup = runCli(["setup", "--claude-only", "--codex-only"]);
    expect(bothSetup.status).not.toBe(0);

    const conflictCfg = runCli(["mcp-config", "--project", "p1", "--pack", "chip:c1"]);
    expect(conflictCfg.status).not.toBe(0);

    const tmpVault = makeTempDir("cli-scan-vault-");
    const scanHelp = runCli(["scan", "--vault", tmpVault, "--help"]);
    expect(scanHelp.status).toBe(0);
  });

  it("cleans expired scan temp dirs, blocks read-only CLI vault auto-creation, indexes suffix queries, and expands SVD dim/derivedFrom", () => {
    const fakeTmp = makeTempDir("scan-ttl-");
    const staleDir = path.join(fakeTmp, "emb-vault-scan-deadbeef");
    const freshDir = path.join(fakeTmp, "emb-vault-scan-12345678");
    const unrelatedDir = path.join(fakeTmp, "keep-me");
    fs.mkdirSync(staleDir);
    fs.mkdirSync(freshDir);
    fs.mkdirSync(unrelatedDir);
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(staleDir, oldTime, oldTime);

    expect(cleanupExpiredScanDirs(fakeTmp, 24 * 60 * 60 * 1000)).toBe(1);
    expect(fs.existsSync(staleDir)).toBe(false);
    expect(fs.existsSync(freshDir)).toBe(true);
    expect(fs.existsSync(unrelatedDir)).toBe(true);

    const missingVault = path.join(makeTempDir("missing-vault-parent-"), "typo-vault");
    for (const args of [
      ["status", "--vault", missingVault],
      ["pack", "list", "--vault", missingVault],
      ["project", "list", "--vault", missingVault],
      ["export", "--vault", missingVault],
    ]) {
      const res = runCli(args);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/not initialized/i);
      expect(fs.existsSync(missingVault)).toBe(false);
    }

    const vaultDir = makeTempDir("suffix-index-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createSharedPack({ kind: "chip", slug: "stm32f4", name: "STM32F4" });
    const db = new VaultDb(vault.dbPath);
    cleanups.push(() => db.close());
    db.upsertAsset({
      packId: "chip:stm32f4",
      category: "sdk",
      relPath: "sdk/drivers/spi.c",
      absPath: path.join(vault.categoryDir("chip", "stm32f4", "sdk"), "drivers", "spi.c"),
      sizeBytes: 100,
      mtimeMs: 1000,
      contentHash: "abc123",
      origin: "vault",
    });
    expect(db.findSourceAssets(["chip:stm32f4"], "drivers/spi.c", true)).toHaveLength(1);
    expect(db.findSourceAssets(["chip:stm32f4"], "other/spi.c", true)).toEqual([]);

    const rawDb = new DatabaseSync(vault.dbPath);
    try {
      const plan = rawDb
        .prepare(
          "EXPLAIN QUERY PLAN SELECT * FROM assets WHERE pack_id IN (?) AND basename = ? AND substr(rel_path, -length(?)) = ?",
        )
        .all("chip:stm32f4", "spi.c", "/drivers/spi.c", "/drivers/spi.c") as Array<{ detail?: string }>;
      expect(plan.map((r) => r.detail).join(" ")).toContain("idx_assets_pack_basename");
    } finally {
      rawDb.close();
    }

    const dimSvd = `<?xml version="1.0"?>
<device><peripherals>
  <peripheral>
    <name>DMA1</name>
    <registers>
      <register>
        <name>CH%s_CR</name>
        <dim>3</dim>
        <dimIncrement>0x14</dimIncrement>
        <addressOffset>0x08</addressOffset>
        <access>read-write</access>
        <fields>
          <field><name>EN%s</name><dim>2</dim><dimIncrement>1</dimIncrement><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
        </fields>
      </register>
      <register derivedFrom="CH%s_CR">
        <name>CH_SHADOW</name>
        <addressOffset>0x80</addressOffset>
      </register>
      <cluster>
        <name>BANK[%s]</name>
        <dim>2</dim>
        <dimIncrement>0x10</dimIncrement>
        <dimIndex>A-B</dimIndex>
        <addressOffset>0x100</addressOffset>
        <register><name>DATA</name><addressOffset>0x04</addressOffset></register>
      </cluster>
    </registers>
  </peripheral>
</peripherals></device>`;
    const parsedRegs = parseSvdRegisters(dimSvd);
    expect(parsedRegs.map((r) => [r.registerName, r.addressOffset])).toEqual([
      ["CH0_CR", "0x08"],
      ["CH1_CR", "0x1C"],
      ["CH2_CR", "0x30"],
      ["CH_SHADOW", "0x80"],
      ["BANKA_DATA", "0x104"],
      ["BANKB_DATA", "0x114"],
    ]);
    expect(parsedRegs[0]?.fields.map((f) => [f.name, f.bitOffset])).toEqual([
      ["EN0", 0],
      ["EN1", 1],
    ]);
    expect(parsedRegs[3]?.fields).toHaveLength(2);
    expect(parsedRegs[3]?.access).toBe("read-write");
  });

  it("serializes concurrent cross-process append writes via withFileLockSync and breaks dead-PID locks", async () => {
    const lockDir = makeTempDir("note-lock-test-");
    const staleLock = path.join(lockDir, "stale.lock");
    fs.writeFileSync(
      staleLock,
      JSON.stringify({ pid: 999_999_99, token: "dead", createdAt: Date.now() }),
      "utf8",
    );
    const ran = withFileLockSync(staleLock, () => "recovered", { timeoutMs: 1000 });
    expect(ran).toBe("recovered");
    expect(fs.existsSync(staleLock)).toBe(false);

    const vaultDir = makeTempDir("concurrent-append-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createProject({ slug: "p1", name: "P1" });

    const distNotesUrl = pathToFileURL(path.resolve(import.meta.dirname, "../dist/vault/notes_writer.js")).href;
    const distLayoutUrl = pathToFileURL(path.resolve(import.meta.dirname, "../dist/vault/layout.js")).href;
    const distDbUrl = pathToFileURL(path.resolve(import.meta.dirname, "../dist/storage/db.js")).href;

    const workerScript = `
      import { writeVaultNote } from ${JSON.stringify(distNotesUrl)};
      import { VaultManager } from ${JSON.stringify(distLayoutUrl)};
      import { VaultDb } from ${JSON.stringify(distDbUrl)};
      const [vaultDir, idx] = process.argv.slice(1);
      const vault = new VaultManager(vaultDir);
      const db = new VaultDb(vault.dbPath);
      try {
        writeVaultNote({
          vault,
          db,
          kind: "project",
          slug: "p1",
          relPath: "shared-log.md",
          heading: "Entry " + idx,
          content: "MARKER_" + idx + "_VALUE",
          mode: "append",
        });
      } finally {
        db.close();
      }
    `;

    const children = Array.from({ length: 4 }, (_, idx) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", workerScript, vaultDir, String(idx)],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (d) => {
          stderr += d.toString();
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Worker ${idx} exited with ${code}: ${stderr}`));
        });
      }),
    );

    await Promise.all(children);

    const notePath = path.join(vault.categoryDir("project", "p1", "note"), "shared-log.md");
    const content = fs.readFileSync(notePath, "utf8");
    for (let idx = 0; idx < 4; idx += 1) {
      expect(content).toContain(`MARKER_${idx}_VALUE`);
    }

    const db = new VaultDb(vault.dbPath);
    try {
      const sections = db.listNoteSections({ packIds: ["project:p1"] });
      expect(sections).toHaveLength(4);
    } finally {
      db.close();
    }
  }, 15000);
});
