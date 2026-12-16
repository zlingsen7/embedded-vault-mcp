import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { executeCleanIngestPlan } from "../src/clean/ingest_plan.js";
import { inspectPdf, parsePageSpec, readPdfPages, searchPdf } from "../src/clean/pdf_extract.js";
import { formatScanReportText, scanRawSource } from "../src/clean/scanner.js";
import { runVaultSetup } from "../src/clean/setup.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { QueryService } from "../src/mcp/query_service.js";
import { createPanelServer } from "../src/panel/server.js";
import {
  resolveAppRoot,
  resolveDefaultInboxDir,
  resolveNodeCommand,
  resolvePdfJsDir,
  resolveWorkerPath,
} from "../src/runtime_paths.js";
import { VaultDb } from "../src/storage/db.js";
import { exportVaultBundle, importVaultBundle } from "../src/vault/bundle.js";
import { VaultManager } from "../src/vault/layout.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DIST_CLI_BIN = path.join(REPO_ROOT, "dist", "cli.js");
const FIXTURE_PDF_A = path.join(REPO_ROOT, "tests", "fixtures", "manuals", "RM9001_RevA.pdf");
const FIXTURE_PDF_SCAN = path.join(REPO_ROOT, "tests", "fixtures", "manuals", "RM9001_Revscan.pdf");

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe("built-in PDF extractor (no pdf-mcp binary required)", () => {
  it("parses page specs cleanly", () => {
    expect(parsePageSpec("1-3, 5, 2-4, 99", 6)).toEqual([1, 2, 3, 4, 5]);
    expect(() => parsePageSpec("", 6)).toThrow();
    expect(() => parsePageSpec("5-2", 6)).toThrow();
  });

  it("extracts page count, outline with resolved pages, page ranges, and search hits from fixture PDF", async () => {
    const info = await inspectPdf(FIXTURE_PDF_A);
    expect(info.pageCount).toBe(2);
    expect(info.textCoverage.likelyScanned).toBe(false);
    expect(info.outline.length).toBeGreaterThanOrEqual(1);
    expect(info.outline.some((o) => /SPI control register/i.test(o.title) && o.page === 2)).toBe(true);
    expect(info.previewPages.some((p) => p.page === 2 && p.text.includes("SPI_CR1"))).toBe(true);

    const readRes = await readPdfPages(FIXTURE_PDF_A, "2");
    expect(readRes.pages).toHaveLength(1);
    expect(readRes.pages[0]?.text).toContain("SPI_CR1");

    const searchRes = await searchPdf(FIXTURE_PDF_A, "SPI_CR1");
    expect(searchRes.matches.some((m) => m.page === 2 && m.snippet.includes("SPI_CR1"))).toBe(true);
  });

  it("flags scanned PDFs without text layer", async () => {
    const scanInfo = await inspectPdf(FIXTURE_PDF_SCAN);
    expect(scanInfo.pageCount).toBeGreaterThanOrEqual(1);
    expect(scanInfo.textCoverage.likelyScanned).toBe(true);
  });
});

describe("AI cleaning workflow: scan -> ingest plan -> board packs -> MCP query -> setup", () => {
  it("scans chaotic folder with nested zip archives and ignores build junk", async () => {
    const rawDir = makeTempDir("raw-materials-");
    const extractDir = makeTempDir("raw-extracted-");

    fs.mkdirSync(path.join(rawDir, "STM32F407_Docs"), { recursive: true });
    fs.copyFileSync(FIXTURE_PDF_A, path.join(rawDir, "STM32F407_Docs", "RM9001_RevA.pdf"));
    fs.writeFileSync(
      path.join(rawDir, "STM32F407_Docs", "STM32F407.svd"),
      "<device><name>STM32F407</name><peripherals></peripherals></device>",
      "utf8",
    );

    const zipBytes = zipSync({
      "Explorer_Board/README.md": strToU8("# Explorer F407 Dev Board\nLED0 on PF9"),
      "Explorer_Board/Examples/SPI_Demo/main.c": strToU8("int main(void) { return 0; }\n"),
      "Explorer_Board/Debug/firmware.o": strToU8("junk object bytes"),
    });
    fs.writeFileSync(path.join(rawDir, "Explorer_Board.zip"), zipBytes);

    const report = await scanRawSource(rawDir, { extractArchives: true, extractDir });
    expect(report.archiveCount).toBe(1);
    expect(report.extractedDir).toBe(extractDir);
    expect(report.ignoredFiles).toBeGreaterThanOrEqual(1);
    expect(report.groups.some((g) => g.pdfs.length === 1 && g.svds.length === 1)).toBe(true);
    expect(report.groups.some((g) => g.notes.some((n) => n.relPath.endsWith("README.md")))).toBe(true);

    const text = formatScanReportText(report);
    expect(text).toContain("RM9001_RevA.pdf");
    expect(text).toContain("STM32F407.svd");
  });

  it("ingests chip + component + board packs with cleaned cards and exposes them via scoped MCP", async () => {
    const vaultDir = makeTempDir("clean-vault-");
    const rawDir = makeTempDir("clean-raw-");
    const wsDir = makeTempDir("clean-ws-");

    const sdkDir = path.join(rawDir, "Drivers");
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(
      path.join(sdkDir, "stm32f4xx_hal_spi.h"),
      "int HAL_SPI_Init(void *hspi);\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sdkDir, "ignored.o"),
      "object-junk",
      "utf8",
    );
    const pdfSrc = path.join(rawDir, "RM9001_RevA.pdf");
    fs.copyFileSync(FIXTURE_PDF_A, pdfSrc);

    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    expect(fs.existsSync(vault.inboxDir)).toBe(true);

    const db = new VaultDb(vault.dbPath);
    cleanups.push(() => db.close());

    const result = executeCleanIngestPlan(vault, db, {
      version: 1,
      packs: [
        {
          kind: "chip",
          slug: "stm32f407",
          name: "STM32F407VG",
          description: "Cortex-M4 168MHz MCU",
          notes: [
            {
              relPath: "00-overview.md",
              content: "# STM32F407VG 概览\n\n## 核心参数\n- 主频 168MHz，Flash 1MB [RM9001_RevA.pdf p.2]\n",
            },
          ],
          files: [
            {
              source: sdkDir,
              category: "sdk",
              targetRel: "CubeF4/Drivers",
              metadata: { vendor: "ST", series: "STM32F4", model: "STM32F407", sdk: "CubeF4", version: "1.28.2" },
            },
            {
              source: pdfSrc,
              category: "pdf",
              pdfSubtype: "reference_manual",
            },
          ],
        },
        {
          kind: "component",
          slug: "mpu6050",
          name: "MPU6050 IMU",
          description: "I2C 6-axis IMU",
          notes: [
            {
              relPath: "00-overview.md",
              content: "# MPU6050\n\n## I2C 地址\n- AD0=0 -> 0x68, AD0=1 -> 0x69\n",
            },
          ],
        },
        {
          kind: "board",
          slug: "explorer-f407",
          name: "正点原子探索者 F407",
          description: "STM32F407ZGT6 开发板",
          notes: [
            {
              relPath: "01-pinmap.md",
              content: "# 板级引脚分配\n\n## LED\n- LED0 -> PF9\n- LED1 -> PF10\n",
            },
          ],
        },
      ],
      projects: [
        {
          slug: "smart-car",
          name: "智能小车",
          uses: { chips: ["stm32f407"], components: ["mpu6050"], boards: ["explorer-f407"] },
          workspacePath: wsDir,
          syncWorkspace: true,
        },
      ],
    });

    expect(result.packs).toHaveLength(3);
    expect(result.projects).toHaveLength(1);
    expect(fs.existsSync(path.join(wsDir, ".embedded-mcp.yaml"))).toBe(true);

    // Ensure junk .o file inside sdkDir was filtered out during copy
    const sdkAssets = db.listAssets({ packIds: ["chip:stm32f407"], category: "sdk" });
    expect(sdkAssets.map((a) => a.relPath)).toEqual(["sdk/CubeF4/Drivers/stm32f4xx_hal_spi.h"]);

    // Verify project-scoped MCP sees chip, component, AND board + cleaned cards first
    const qs = new QueryService(vault, db, { project: "smart-car" });
    const overview = qs.getPlatformOverview();
    expect(overview.meta.allowedPackIds).toEqual([
      "project:smart-car",
      "chip:stm32f407",
      "component:mpu6050",
      "board:explorer-f407",
    ]);
    expect(overview.text).toContain("## Cleaned Knowledge Cards & Notes");
    expect(overview.text).toContain("board:explorer-f407:notes/01-pinmap.md");
    expect(overview.text).toContain("chip:stm32f407:notes/00-overview.md");

    const notesHit = qs.getBoardNotes({ topic: "PF9" });
    expect(notesHit.text).toContain("LED0 -> PF9");

    const cardRead = qs.readSource({ ref: "board:explorer-f407:notes/01-pinmap.md" });
    expect(cardRead.text).toContain("LED1 -> PF10");

    // Verify shared board pack is read-only from MCP
    const boardOnlyQs = new QueryService(vault, db, { packId: "board:explorer-f407" });
    expect(() =>
      boardOnlyQs.saveProjectNote({ relPath: "hack.md", content: "nope" }),
    ).toThrow(/read-only/i);

    // Verify bundle export/import preserves board pack and project board mount
    const exported = exportVaultBundle(vault, { packId: "project:smart-car", includeMountedShared: true });
    expect(exported.summary.packs).toContain("board:explorer-f407");

    const dstVault = new VaultManager(makeTempDir("clean-bundle-dst-"));
    dstVault.ensureLayout();
    const dstDb = new VaultDb(dstVault.dbPath);
    cleanups.push(() => dstDb.close());
    const imported = await importVaultBundle(exported.buffer, dstVault, dstDb);
    expect(imported.importedPacks).toContain("board:explorer-f407");
    expect(dstVault.readManifest().projects["smart-car"]?.uses.boards).toEqual(["explorer-f407"]);
  });

  it("installs Claude/Codex cleaning skill via setup and runs new CLI subcommands", () => {
    const tmp = makeTempDir("clean-setup-");
    const vaultDir = path.join(tmp, "vault");
    const homeDir = path.join(tmp, "home");

    const setupRes = runVaultSetup({ vaultDir, homeDir });
    expect(fs.existsSync(setupRes.inboxDir)).toBe(true);
    expect(setupRes.installedSkills).toHaveLength(2);
    for (const s of setupRes.installedSkills) {
      const content = fs.readFileSync(s.path, "utf8");
      expect(content).toContain("embedded-vault-clean");
      expect(content).toContain(vaultDir);
      expect(content).not.toContain("{{CLI_BIN}}");
    }
    expect(setupRes.mcpConfigs.claudeCommand).toContain("claude mcp add embedded-vault");
    expect(setupRes.mcpConfigs.codexCommand).toContain("codex mcp add embedded-vault");

    // Run CLI commands end-to-end
    const cfgOut = execFileSync(
      process.execPath,
      [DIST_CLI_BIN, "mcp-config", "--vault", vaultDir, "--client", "codex"],
      { encoding: "utf8" },
    );
    expect(cfgOut).toContain("codex mcp add embedded-vault");

    const ensureOut = execFileSync(
      process.execPath,
      [
        DIST_CLI_BIN, "pack", "ensure",
        "--vault", vaultDir,
        "--kind", "board",
        "--slug", "my-board",
        "--name", "My Dev Board",
      ],
      { encoding: "utf8" },
    );
    expect(ensureOut).toContain("Created board:my-board");
  });

  it("exposes inboxDir, board CRUD, and Claude/Codex MCP commands on Panel API", async () => {
    const vaultDir = makeTempDir("panel-board-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    const db = new VaultDb(vault.dbPath);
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

    const createRes = await fetch(`${baseUrl}/api/shared`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "board", slug: "nucleo-f401", name: "NUCLEO-F401RE" }),
    });
    expect(createRes.status).toBe(201);

    const overviewRes = await fetch(`${baseUrl}/api/overview`);
    const overview = (await overviewRes.json()) as {
      inboxDir: string;
      manifest: { boards: Record<string, { name: string }> };
    };
    expect(overview.inboxDir).toBe(vault.inboxDir);
    expect(overview.manifest.boards["nucleo-f401"]?.name).toBe("NUCLEO-F401RE");

    const cfgRes = await fetch(`${baseUrl}/api/config`);
    const cfg = (await cfgRes.json()) as { claudeCommand: string; codexCommand: string };
    expect(cfg.claudeCommand).toContain("claude mcp add embedded-vault");
    expect(cfg.codexCommand).toContain("codex mcp add embedded-vault");
  });

  it("archives processed inbox items into inbox/_done/YYYY-MM-DD, refuses outside paths, and skips _done on scan", async () => {
    const vaultDir = makeTempDir("archive-vault-");
    const outsideDir = makeTempDir("archive-outside-");
    const outsideFile = path.join(outsideDir, "keep-me.txt");
    fs.writeFileSync(outsideFile, "untouched", "utf8");

    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    const inboxFile = path.join(vault.inboxDir, "sensor.md");
    const inboxSubdir = path.join(vault.inboxDir, "board_pack");
    fs.mkdirSync(inboxSubdir, { recursive: true });
    fs.writeFileSync(inboxFile, "# Sensor Doc", "utf8");
    fs.writeFileSync(path.join(inboxSubdir, "pinout.md"), "# Pinout", "utf8");

    const db = new VaultDb(vault.dbPath);
    cleanups.push(() => db.close());

    const res = executeCleanIngestPlan(vault, db, {
      version: 1,
      packs: [
        {
          kind: "component",
          slug: "bme280",
          name: "BME280",
          notes: [{ relPath: "00-overview.md", content: "# BME280\nI2C 0x76" }],
        },
      ],
      archiveInbox: true,
      archiveSources: [outsideFile],
    });

    expect(res.archived).toHaveLength(2);
    expect(fs.existsSync(inboxFile)).toBe(false);
    expect(fs.existsSync(inboxSubdir)).toBe(false);
    expect(fs.existsSync(outsideFile)).toBe(true);
    expect(res.warnings.some((w) => /outside inbox/i.test(w))).toBe(true);
    for (const item of res.archived) {
      expect(item.to).toContain(path.join("_done"));
      expect(fs.existsSync(item.to)).toBe(true);
    }

    // Re-scanning inbox must ignore _done
    const rescan = await scanRawSource(vault.inboxDir);
    expect(rescan.totalFiles).toBe(0);
  });

  it("resolves runtime paths for both source tree and esbuild-bundled layout, and safely opens inbox via POST /api/open-inbox", async () => {
    const fakeRoot = makeTempDir("runtime-root-");
    fs.mkdirSync(path.join(fakeRoot, "public"), { recursive: true });
    fs.mkdirSync(path.join(fakeRoot, "dist", "panel"), { recursive: true });
    const bundledCliUrl = pathToFileURL(path.join(fakeRoot, "dist", "cli.js")).href;
    const bundledWorkerUrl = pathToFileURL(path.join(fakeRoot, "dist", "panel", "index_worker.js")).href;

    expect(resolveAppRoot(bundledCliUrl)).toBe(fakeRoot);
    expect(resolveAppRoot(bundledWorkerUrl)).toBe(fakeRoot);
    expect(resolvePdfJsDir(bundledCliUrl)).toBe(path.join(fakeRoot, "node_modules", "pdfjs-dist"));
    expect(resolveWorkerPath(bundledCliUrl)).toBe(path.join(fakeRoot, "dist", "panel", "index_worker.js"));
    expect(resolveNodeCommand(bundledCliUrl)).toBe(process.env.EMB_NODE_BIN?.trim() || "node");

    // Packaged app with Embedded Vault.exe defaults inbox into install dir when no explicit vaultDir is given
    const fakeVaultDefault = path.join(fakeRoot, "user-vault");
    expect(resolveDefaultInboxDir(bundledCliUrl, fakeVaultDefault)).toBe(path.join(fakeVaultDefault, "inbox"));
    fs.writeFileSync(path.join(fakeRoot, "Embedded Vault.exe"), "", "utf8");
    expect(resolveDefaultInboxDir(bundledCliUrl, fakeVaultDefault)).toBe(path.join(fakeRoot, "inbox"));
    // Explicit custom vaultDir keeps its own isolated inbox
    expect(resolveDefaultInboxDir(bundledCliUrl, fakeVaultDefault, fakeVaultDefault)).toBe(
      path.join(fakeVaultDefault, "inbox"),
    );

    const bundledNode = path.join(fakeRoot, "runtime", "node.exe");
    fs.mkdirSync(path.dirname(bundledNode), { recursive: true });
    fs.writeFileSync(bundledNode, "", "utf8");
    expect(resolveNodeCommand(bundledCliUrl)).toBe(bundledNode);

    const vaultDir = makeTempDir("open-inbox-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    fs.rmSync(vault.inboxDir, { recursive: true, force: true });
    expect(fs.existsSync(vault.inboxDir)).toBe(false);

    const openedDirs: string[] = [];
    const db = new VaultDb(vault.dbPath);
    const { server, close } = createPanelServer({
      vault,
      db,
      openDir: (dir) => {
        openedDirs.push(dir);
      },
    });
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

    const openRes = await fetch(`${baseUrl}/api/open-inbox`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "C:\\Windows\\System32" }),
    });
    expect(openRes.status).toBe(200);
    const body = (await openRes.json()) as { ok: boolean; inboxDir: string };
    expect(body).toEqual({ ok: true, inboxDir: vault.inboxDir });
    expect(fs.existsSync(vault.inboxDir)).toBe(true);
    expect(openedDirs).toEqual([vault.inboxDir]);
  });

  it("matches CJK multi-keyword notes queries and verifies manuals via built-in pdfjs without external pdf-mcp", async () => {
    const vaultDir = makeTempDir("cjk-manual-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createSharedPack({ kind: "chip", slug: "at32f403a", name: "AT32F403A" });
    vault.createSharedPack({ kind: "board", slug: "aaa-board", name: "AAA Board" });
    fs.writeFileSync(
      path.join(vault.categoryDir("chip", "at32f403a", "note"), "pwc.md"),
      "# 电源控制单元\n\n## PWC 低功耗模式\n支持睡眠、深度睡眠和待机低功耗模式，供电引脚包含 VDD/VDDA/VBAT。\n",
      "utf8",
    );
    fs.copyFileSync(FIXTURE_PDF_A, path.join(vault.categoryDir("chip", "at32f403a", "pdf"), "RM9001_RevA.pdf"));
    fs.copyFileSync(FIXTURE_PDF_SCAN, path.join(vault.categoryDir("board", "aaa-board", "pdf"), "AN0001_Note.pdf"));

    const db = new VaultDb(vault.dbPath);
    cleanups.push(() => db.close());
    new VaultIndexer(vault, db).indexAll();

    const qs = new QueryService(vault, db);
    const noteRes = qs.getBoardNotes({ topic: "电源 PWC 功耗" });
    expect(noteRes.meta.resultCount).toBeGreaterThanOrEqual(1);
    expect(noteRes.text).toContain("PWC 低功耗模式");

    // Default built-in pdfjs manual search ranks chip reference_manual above board app_note and verifies page 2.
    const manualRes = await qs.lookupManual({ query: "SPI_CR1", limit: 1 });
    expect(manualRes.text).toContain("chip:at32f403a:pdfs/RM9001_RevA.pdf");
    expect(manualRes.text).toContain("PDF 第 2 页");
    expect(manualRes.text).toContain("4.2 SPI control register");
  });
});
