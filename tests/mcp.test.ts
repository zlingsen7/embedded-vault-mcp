import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import { copyAssetIntoPack } from "../src/clean/ingest_plan.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import {
  OVERVIEW_PDF_COLLAPSE_THRESHOLD,
  capTextBudget,
  estimateTokens,
  sliceSourceWithBudget,
  stripLicenseBanner,
} from "../src/mcp/anti_bloat.js";
import { QueryService, extractRequiredCodeTokens } from "../src/mcp/query_service.js";
import { MCP_SERVER_INSTRUCTIONS } from "../src/mcp/server.js";
import { VaultDb } from "../src/storage/db.js";
import { VaultManager } from "../src/vault/layout.js";
import { MAX_PROJECT_NOTE_BYTES, normalizeNoteSubPath } from "../src/vault/notes_writer.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DIST_MCP_BIN = path.join(REPO_ROOT, "dist", "mcp-bin.js");
const DIST_CLI_BIN = path.join(REPO_ROOT, "dist", "cli.js");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const STM32_HAL_SPI_H = `/**
 ******************************************************************************
 * @file    stm32f4xx_hal_spi.h
 * @author  MCD Application Team
 * @brief   Header file of SPI HAL module.
 ******************************************************************************
 * @attention
 *
 * Copyright (c) 2017 STMicroelectronics.
 * All rights reserved.
 *
 * This software is licensed under terms that can be found in the LICENSE file
 * in the root directory of this software component.
 *
 ******************************************************************************
 */
#ifndef __STM32F4XX_HAL_SPI_H
#define __STM32F4XX_HAL_SPI_H

#define SPI_MODE_MASTER (0x00000104U)

typedef struct {
  uint32_t Mode;
  uint32_t BaudRatePrescaler;
} SPI_InitTypeDef;

/**
 * @brief Initialize SPI peripheral registers.
 */
int HAL_SPI_Init(void *hspi);

/**
 * @brief Initialize SPI with DMA channels enabled.
 */
int HAL_SPI_Init_DMA(void *hspi);

/// Transmit and receive using non-blocking DMA transfer.
int HAL_SPI_TransmitReceive_DMA(void *hspi, const uint8_t *tx, uint8_t *rx, uint16_t size) {
  int status = 0;
  if (!hspi || !tx || !rx) {
    return -1;
  }
  status = (int)size;
  return status;
}

#endif
`;

const STM32_SVD_XML = `<?xml version="1.0" encoding="utf-8"?>
<device>
  <name>STM32F407</name>
  <size>32</size>
  <peripherals>
    <peripheral>
      <name>SPI1</name>
      <registers>
        <register>
          <name>CR1</name>
          <description>SPI control register 1</description>
          <addressOffset>0x00</addressOffset>
          <resetValue>0x0000</resetValue>
          <access>read-write</access>
          <fields>
            <field>
              <name>BR</name>
              <description>Baud rate control divider</description>
              <lsb>3</lsb>
              <msb>5</msb>
            </field>
            <field>
              <name>SPE</name>
              <description>SPI enable bit</description>
              <bitOffset>6</bitOffset>
              <bitWidth>1</bitWidth>
            </field>
          </fields>
        </register>
        <register>
          <name>SR</name>
          <description>SPI status register</description>
          <addressOffset>0x08</addressOffset>
          <resetValue>0x0002</resetValue>
          <access>read-only</access>
          <fields>
            <field>
              <name>TXE</name>
              <description>Transmit buffer empty</description>
              <bitOffset>1</bitOffset>
              <bitWidth>1</bitWidth>
            </field>
          </fields>
        </register>
      </registers>
    </peripheral>
    <peripheral>
      <name>USART1</name>
      <registers>
        <register>
          <name>BRR</name>
          <description>Baud rate register</description>
          <addressOffset>0x08</addressOffset>
          <resetValue>0x0000</resetValue>
          <access>read-write</access>
        </register>
      </registers>
    </peripheral>
  </peripherals>
</device>
`;

const EXAMPLE_SPI_DMA_MAIN_C = `// Copyright (c) 2024 STMicroelectronics
// SPDX-License-Identifier: BSD-3-Clause
#include "stm32f4xx_hal_spi.h"

static const char *PRIVATE_EXAMPLE_SECRET_MARKER = "EXAMPLE_BODY_ONLY_MARKER_XYZ";

int main(void) {
  uint8_t tx[8] = {0};
  uint8_t rx[8] = {0};
  HAL_SPI_Init(0);
  HAL_SPI_TransmitReceive_DMA(0, tx, rx, 8);
  return 0;
}
`;

const EXAMPLE_SPI_DMA_README = `# SPI_DMA_Loopback

Demonstrates full-duplex SPI1 DMA transfer on STM32F407 without polling.
`;

interface FixtureVault {
  vaultDir: string;
  wsDroneDir: string;
  vault: VaultManager;
  db: VaultDb;
  pdfPaths: string[];
}

function buildRichFixtureVault(opts?: { pdfCount?: number }): FixtureVault {
  const vaultDir = makeTempDir("mcp-fixture-vault-");
  const wsDroneDir = makeTempDir("mcp-fixture-ws-drone-");
  const vault = new VaultManager(vaultDir);

  vault.createSharedPack({
    kind: "chip",
    slug: "stm32f407",
    name: "STM32F407VG",
    description: "ARM Cortex-M4 MCU",
  });
  vault.createSharedPack({
    kind: "chip",
    slug: "nrf52840",
    name: "nRF52840",
    description: "BLE SoC",
  });
  vault.createSharedPack({
    kind: "chip",
    slug: "esp32s3",
    name: "ESP32-S3",
    description: "Unmounted WiFi/BLE MCU",
  });
  vault.createSharedPack({
    kind: "component",
    slug: "mpu6050",
    name: "MPU6050 IMU",
  });

  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "stm32f407", "sdk"), "stm32f4xx_hal_spi.h"),
    STM32_HAL_SPI_H,
    "utf8",
  );
  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "stm32f407", "sdk"), "huge_generated_lut.c"),
    `/* HUGE_LUT_SKIP_MARKER */\n${"// filler line\n".repeat(170_000)}`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "stm32f407", "svd"), "STM32F407.svd"),
    STM32_SVD_XML,
    "utf8",
  );

  const spiExDir = path.join(vault.categoryDir("chip", "stm32f407", "example"), "SPI", "SPI_DMA");
  fs.mkdirSync(spiExDir, { recursive: true });
  fs.writeFileSync(path.join(spiExDir, "main.c"), EXAMPLE_SPI_DMA_MAIN_C, "utf8");
  fs.writeFileSync(path.join(spiExDir, "README.md"), EXAMPLE_SPI_DMA_README, "utf8");

  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "stm32f407", "note"), "chip_errata.md"),
    `# STM32F407 Silicon Errata

## SPI Clock Glitch

Shared errata: add pull-up on NSS during reset to avoid SPI clock glitch.
`,
    "utf8",
  );

  const pdfPaths: string[] = [];
  const pdfCount = opts?.pdfCount ?? 2;
  const pdfDir = vault.categoryDir("chip", "stm32f407", "pdf");
  const basePdfNames = [
    "STM32F407VG_Datasheet.pdf",
    "RM0090_Reference_Manual.pdf",
    "ES0182_Silicon_Errata.pdf",
    "AN4031_DMA_App_Note.pdf",
  ];
  for (let i = 0; i < pdfCount; i += 1) {
    const fileName =
      i < basePdfNames.length ? basePdfNames[i]! : `STM32_App_Note_AN${5000 + i}.pdf`;
    const pdfAbs = path.join(pdfDir, fileName);
    fs.writeFileSync(pdfAbs, "%PDF-1.4 stub", "utf8");
    pdfPaths.push(pdfAbs);
  }

  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "nrf52840", "sdk"), "nrf_radio.h"),
    `void nrf_radio_beacon_start(void);\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "nrf52840", "svd"), "nRF52840.svd"),
    `<device><peripherals><peripheral><name>RADIO</name><registers><register><name>FREQUENCY</name><addressOffset>0x508</addressOffset><description>Radio frequency</description></register></registers></peripheral></peripherals></device>`,
    "utf8",
  );

  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "esp32s3", "sdk"), "esp_wifi.h"),
    `int esp_wifi_secret_unmounted_init(void);\n`,
    "utf8",
  );

  fs.writeFileSync(
    path.join(vault.categoryDir("component", "mpu6050", "sdk"), "mpu6050.h"),
    `int mpu6050_read_accel(int16_t *xyz);\n`,
    "utf8",
  );

  vault.createProject({
    slug: "drone-fc",
    name: "Drone Flight Controller",
    uses: { chips: ["stm32f407"], components: ["mpu6050"] },
    workspacePath: wsDroneDir,
  });
  vault.syncWorkspaceConfig("drone-fc");
  fs.writeFileSync(
    path.join(vault.categoryDir("project", "drone-fc", "sdk"), "flight_pid.c"),
    `/// Computes drone roll/pitch PID loop
int compute_drone_pid(int err) { return err * 2; }
`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(vault.categoryDir("project", "drone-fc", "note"), "board_bringup.md"),
    `# Drone FC Bringup

## SPI Clock Glitch

Board rev B: route SPI1 SCK with 33-ohm series resistor on PA5 for clean edge.

## IMU Calibration

Mount MPU6050 flat before gyro bias capture.
`,
    "utf8",
  );

  vault.createProject({
    slug: "ble-tag",
    name: "BLE Asset Tag",
    uses: { chips: ["nrf52840"], components: [] },
  });
  fs.writeFileSync(
    path.join(vault.categoryDir("project", "ble-tag", "sdk"), "ble_beacon.c"),
    `int ble_tag_secret_init(void) { return 42; }\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(vault.categoryDir("project", "ble-tag", "note"), "ble_keys.md"),
    `# Private BLE Tag Keys

## Pairing Rotation

Private pairing key rotation interval is 15 minutes on ble-tag hardware.
`,
    "utf8",
  );

  const db = new VaultDb(vault.dbPath);
  const indexer = new VaultIndexer(vault, db);
  indexer.indexAll();

  return { vaultDir, wsDroneDir, vault, db, pdfPaths };
}

describe("anti-bloat primitives", () => {
  it("estimates tokens accurately for ASCII code and CJK text", () => {
    expect(estimateTokens("")).toBe(0);
    const ascii = "HAL_SPI_Init(hspi);";
    expect(estimateTokens(ascii)).toBe(5);
    const cjk = "嵌入式系统寄存器配置";
    expect(estimateTokens(cjk)).toBe(7);
  });

  it("strips block and // license banners while preserving exact 1-based line numbers", () => {
    const blockFile = [
      "/*",
      " * Copyright (c) 2024 STMicroelectronics",
      " * All rights reserved.",
      " */",
      "#include <stdint.h>",
      "void driver_init(void);",
    ];
    const strippedBlock = stripLicenseBanner(blockFile);
    expect(strippedBlock.strippedHeaderLines).toBe(4);
    expect(strippedBlock.lines).toEqual([
      { lineNo: 5, text: "#include <stdint.h>" },
      { lineNo: 6, text: "void driver_init(void);" },
    ]);

    const slashFile = [
      "// SPDX-License-Identifier: Apache-2.0",
      "// Copyright (c) 2024 Espressif Systems",
      "",
      "void esp_start(void);",
    ];
    const strippedSlash = stripLicenseBanner(slashFile);
    expect(strippedSlash.strippedHeaderLines).toBe(2);
    expect(strippedSlash.lines[0]).toEqual({ lineNo: 3, text: "" });
    expect(strippedSlash.lines[1]).toEqual({ lineNo: 4, text: "void esp_start(void);" });

    const doxyOnly = [
      "/**",
      " * @file spi.h",
      " * @brief Public SPI driver API.",
      " */",
      "void spi_init(void);",
    ];
    const notStripped = stripLicenseBanner(doxyOnly);
    expect(notStripped.strippedHeaderLines).toBe(0);
    expect(notStripped.lines[0]?.lineNo).toBe(1);
  });

  it("enforces hard line/char slicing budgets with exact pagination via nextStartLine", () => {
    const header = [
      "/*",
      " * Copyright (c) 2025 GigaDevice",
      " * BSD-3-Clause License",
      " */",
    ];
    const codeLines = Array.from({ length: 200 }, (_, i) => `int fn_${i + 1}(void);`);
    const raw = `${header.join("\n")}\n${codeLines.join("\n")}\n`;

    const clamped = sliceSourceWithBudget(raw, { maxLines: 500, maxChars: 50_000 });
    expect(clamped.linesReturned).toBe(150);
    expect(clamped.strippedHeaderLines).toBe(4);
    expect(clamped.truncated).toBe(true);
    expect(clamped.nextStartLine).toBe(155);
    expect(clamped.text).toContain("stripped 4 license header line(s)");
    expect(clamped.text).toContain("L5: int fn_1(void);");
    expect(clamped.text).toContain("L154: int fn_150(void);");

    const page2 = sliceSourceWithBudget(raw, { startLine: clamped.nextStartLine, maxLines: 120 });
    expect(page2.strippedHeaderLines).toBe(0);
    expect(page2.truncated).toBe(false);
    expect(page2.linesReturned).toBe(50);
    expect(page2.text).toContain("L155: int fn_151(void);");
    expect(page2.text).toContain("L204: int fn_200(void);");

    const tightCharSlice = sliceSourceWithBudget(raw, { maxLines: 120, maxChars: 350 });
    expect(tightCharSlice.truncated).toBe(true);
    expect(tightCharSlice.nextStartLine).toBeDefined();
    expect(tightCharSlice.text.length).toBeLessThanOrEqual(350);

    const withLicense = sliceSourceWithBudget(raw, { stripLicense: false, maxLines: 5 });
    expect(withLicense.strippedHeaderLines).toBe(0);
    expect(withLicense.text).toContain("L2:  * Copyright (c) 2025 GigaDevice");

    const capped = capTextBudget("line1\nline2\nline3\nline4\nline5", 22);
    expect(capped.truncated).toBe(true);
    expect(capped.text.length).toBeLessThanOrEqual(22);

    const tinyCapped = capTextBudget("abcdef", 4);
    expect(tinyCapped.truncated).toBe(true);
    expect(tinyCapped.text).toBe("abcd");
  });

  it("collapses PDFs in overview when count > 15 and expands via pdfQuery", () => {
    const fixture = buildRichFixtureVault({ pdfCount: OVERVIEW_PDF_COLLAPSE_THRESHOLD + 3 });
    try {
      const qs = new QueryService(fixture.vault, fixture.db, { project: "drone-fc" });

      const collapsed = qs.getPlatformOverview();
      expect(collapsed.text).toContain(`Collapsed ${OVERVIEW_PDF_COLLAPSE_THRESHOLD + 3} PDFs`);
      expect(collapsed.text).toContain('vault_query(action="overview", query="datasheet")');
      expect(collapsed.text).not.toContain("pdfQuery");
      expect(collapsed.text).not.toContain("STM32_App_Note_AN5010.pdf");

      const expanded = qs.getPlatformOverview({ pdfQuery: "errata" });
      expect(expanded.text).toContain("[errata]");
      expect(expanded.text).toContain("ES0182_Silicon_Errata.pdf");
      const errataAbs = fixture.pdfPaths.find((p) => p.endsWith("ES0182_Silicon_Errata.pdf"));
      expect(errataAbs).toBeDefined();
      expect(expanded.text).toContain(errataAbs!);
      expect(expanded.meta).toMatchObject({ resultCount: 1, truncated: false });
      const limited = qs.getPlatformOverview({ pdfQuery: "chip:stm32f407", limit: 999 });
      expect(limited.meta).toMatchObject({ resultCount: 15, truncated: true });
      expect(limited.text).toContain("Showing 15 of 18 PDFs");
      const other = new QueryService(fixture.vault, fixture.db, { project: "ble-tag" });
      const isolated = other.getPlatformOverview({ pdfQuery: "errata" });
      expect(isolated.meta.resultCount).toBe(0);
      expect(isolated.text).not.toContain(errataAbs!);
    } finally {
      fixture.db.close();
    }
  });

  it("preserves complete PDF paths within the character budget", () => {
    const fixture = buildRichFixtureVault({ pdfCount: 0 });
    try {
      const qs = new QueryService(fixture.vault, fixture.db, { project: "drone-fc" });
      const paths = Array.from({ length: 10 }, (_, i) =>
        path.join(fixture.vaultDir, "manuals/".repeat(70), `guide-${i}.pdf`),
      );
      paths.forEach((absPath, i) => fixture.db.upsertAsset({
        packId: "chip:stm32f407",
        category: "pdf",
        relPath: `pdfs/guide-${i}.pdf`,
        absPath,
        sizeBytes: 16,
        mtimeMs: 1000,
        contentHash: `guide-${i}`,
        origin: "vault",
      }));
      const overview = qs.getPlatformOverview();
      expect(overview.text).toContain("Collapsed 10 PDFs");
      expect(overview.text).not.toContain("manuals");
      const result = qs.getPlatformOverview({ pdfQuery: " GUIDE   STM32F407 " });
      expect(result.text.length).toBeLessThanOrEqual(3800);
      expect(result.meta.truncated).toBe(true);
      expect(result.meta.resultCount).toBeGreaterThan(0);
      expect(result.meta.resultCount).toBeLessThan(paths.length);
      const rows = result.text.split("\n").filter((line) => line.startsWith("- ["));
      expect(rows).toHaveLength(result.meta.resultCount);
      rows.forEach((row, i) => expect(row.endsWith(paths[i]!)).toBe(true));
      expect(result.text).toContain("Refine `query`");
    } finally {
      fixture.db.close();
    }
  });
});

describe("QueryService scope isolation and 8 tools", () => {
  it("isolates projects and rejects cross-project or unmounted readSource refs", () => {
    const fixture = buildRichFixtureVault({ pdfCount: 3 });
    try {
      const qsA = new QueryService(fixture.vault, fixture.db, { project: "drone-fc" });

      const overviewA = qsA.getPlatformOverview();
      expect(overviewA.meta.scopeMode).toBe("project");
      expect(overviewA.meta.allowedPackIds).toEqual([
        "project:drone-fc",
        "chip:stm32f407",
        "component:mpu6050",
      ]);
      expect(overviewA.text).not.toContain("ble-tag");
      expect(overviewA.text).not.toContain("nrf52840");
      expect(overviewA.text).not.toContain("esp32s3");

      expect(qsA.getBoardNotes({ topic: "pairing" }).meta.resultCount).toBe(0);
      expect(qsA.getBoardNotes().text).not.toContain("ble_keys.md");
      expect(qsA.lookupSymbol({ query: "ble_tag_secret_init" }).meta.resultCount).toBe(0);
      expect(qsA.lookupSymbol({ query: "esp_wifi_secret_unmounted_init" }).meta.resultCount).toBe(
        0,
      );
      expect(qsA.lookupRegister({ peripheral: "RADIO" }).meta.resultCount).toBe(0);
      expect(qsA.searchCode({ pattern: "ble_tag_secret_init" }).meta.resultCount).toBe(0);

      expect(() =>
        qsA.readSource({ ref: "project:ble-tag:notes/ble_keys.md" }),
      ).toThrow(/access denied|outside active scope/i);
      expect(() =>
        qsA.readSource({ ref: "project:ble-tag:sdk/ble_beacon.c" }),
      ).toThrow(/access denied|outside active scope/i);
      expect(() =>
        qsA.readSource({ ref: "chip:nrf52840:sdk/nrf_radio.h" }),
      ).toThrow(/access denied|outside active scope/i);
      expect(() =>
        qsA.readSource({ ref: "chip:esp32s3:sdk/esp_wifi.h" }),
      ).toThrow(/access denied|outside active scope/i);
      expect(() => qsA.readSource({ ref: "notes/ble_keys.md" })).toThrow(/not found/i);
      expect(() => qsA.readSource({ ref: "../outside.txt" })).toThrow(/traversal/i);

      const overrideOverview = qsA.getPlatformOverview({ workspaceDir: fixture.wsDroneDir });
      expect(overrideOverview.meta.scopeMode).toBe("workspace");
      const packOverride = qsA.lookupSymbol({
        query: "mpu6050_read_accel",
        packId: "component:mpu6050",
      });
      expect(packOverride.meta.scopeMode).toBe("pack");
      expect(packOverride.meta.resultCount).toBe(1);

      const chipPackNarrow = qsA.lookupRegister({
        peripheral: "SPI1",
        register: "CR1",
        packId: "chip:stm32f407",
      });
      expect(chipPackNarrow.meta.scopeMode).toBe("pack");
      expect(chipPackNarrow.text).toContain("SPI1.CR1");

      const otherWsDir = makeTempDir("mcp-other-ws-");
      expect(() => qsA.getPlatformOverview({ project: "ble-tag" })).toThrow(/Scope violation/i);
      expect(() => qsA.lookupSymbol({ query: "ble_tag_secret_init", project: "ble-tag" })).toThrow(
        /Scope violation/i,
      );
      expect(() => qsA.lookupRegister({ peripheral: "RADIO", project: "ble-tag" })).toThrow(
        /Scope violation/i,
      );
      expect(() => qsA.searchExamples({ project: "ble-tag" })).toThrow(/Scope violation/i);
      expect(() =>
        qsA.readSource({ ref: "project:ble-tag:notes/ble_keys.md", project: "ble-tag" }),
      ).toThrow(/Scope violation/i);
      expect(() => qsA.searchCode({ pattern: "ble_tag_secret_init", project: "ble-tag" })).toThrow(
        /Scope violation/i,
      );
      expect(() => qsA.getBoardNotes({ project: "ble-tag" })).toThrow(/Scope violation/i);

      expect(() => qsA.getPlatformOverview({ packId: "project:ble-tag" })).toThrow(
        /Scope violation/i,
      );
      expect(() => qsA.getPlatformOverview({ packId: "chip:esp32s3" })).toThrow(/Scope violation/i);
      expect(() => qsA.getPlatformOverview({ workspaceDir: otherWsDir })).toThrow(
        /Scope violation/i,
      );
    } finally {
      fixture.db.close();
    }
  });

  it("supports save_project_note overwrite, heading append, and enforces all write red lines", () => {
    const fixture = buildRichFixtureVault({ pdfCount: 2 });
    try {
      const qsDrone = new QueryService(fixture.vault, fixture.db, { project: "drone-fc" });

      const firstWrite = qsDrone.saveProjectNote({
        relPath: "pinout_extra.md",
        content: "# Extra Pinout\n\n## Power\n\n5V BEC feeds LDO.\n",
      });
      expect(firstWrite.text).toContain("project:drone-fc:notes/pinout_extra.md");
      expect(firstWrite.text).toContain("Mode: overwrite");

      const afterFirst = qsDrone.getBoardNotes({ topic: "BEC" });
      expect(afterFirst.meta.resultCount).toBe(1);
      expect(afterFirst.text).toContain("5V BEC feeds LDO.");

      qsDrone.saveProjectNote({
        relPath: "notes/pinout_extra.md",
        content: "# Extra Pinout\n\n## Telemetry\n\nUSART2 on PA2/PA3.\n",
        mode: "overwrite",
      });
      expect(qsDrone.getBoardNotes({ topic: "BEC" }).meta.resultCount).toBe(0);
      expect(qsDrone.getBoardNotes({ topic: "Telemetry" }).text).toContain("USART2 on PA2/PA3.");

      const appended = qsDrone.saveProjectNote({
        relPath: "./notes/pinout_extra.md",
        content: "PA5 SCK, PA6 MISO, PA7 MOSI.",
        mode: "append",
        heading: "SPI1 Bus",
      });
      expect(appended.text).toContain("Mode: append");

      const noteAbs = path.join(
        fixture.vault.categoryDir("project", "drone-fc", "note"),
        "pinout_extra.md",
      );
      const diskText = fs.readFileSync(noteAbs, "utf8");
      expect(diskText).toContain("USART2 on PA2/PA3.\n\n## SPI1 Bus\n\nPA5 SCK, PA6 MISO, PA7 MOSI.");

      const afterAppend = qsDrone.getBoardNotes({ topic: "SPI1 Bus" });
      expect(afterAppend.text).toContain("PA5 SCK, PA6 MISO, PA7 MOSI.");

      qsDrone.saveProjectNote({
        relPath: "fresh_heading.md",
        content: "Add 100nF decoupling capacitor on VDDA.",
        mode: "append",
        heading: "ADC Noise Fix",
      });
      const freshAbs = path.join(
        fixture.vault.categoryDir("project", "drone-fc", "note"),
        "fresh_heading.md",
      );
      expect(fs.readFileSync(freshAbs, "utf8")).toBe(
        "## ADC Noise Fix\n\nAdd 100nF decoupling capacitor on VDDA.\n",
      );
      expect(qsDrone.getBoardNotes({ topic: "decoupling" }).text).toContain("ADC Noise Fix");

      qsDrone.saveProjectNote({
        relPath: "pin_table.csv",
        content: "pin,signal\nPA5,SPI1_SCK\n",
      });
      expect(qsDrone.getBoardNotes({ topic: "SPI1_SCK" }).text).toContain("pin_table.csv");

      expect(() =>
        qsDrone.saveProjectNote({
          project: "ble-tag",
          relPath: "hijack.md",
          content: "should fail",
        }),
      ).toThrow(/Scope violation/i);
      expect(
        fs.existsSync(path.join(fixture.vault.categoryDir("project", "ble-tag", "note"), "hijack.md")),
      ).toBe(false);

      const qsChip = new QueryService(fixture.vault, fixture.db, { packId: "chip:stm32f407" });
      expect(() =>
        qsChip.saveProjectNote({ relPath: "chip_hack.md", content: "shared write" }),
      ).toThrow(/Write denied.*read-only/i);
      expect(() =>
        qsChip.saveProjectNote({
          project: "drone-fc",
          relPath: "chip_hack.md",
          content: "switch project",
        }),
      ).toThrow(/Scope violation/i);

      const qsComp = new QueryService(fixture.vault, fixture.db, { packId: "component:mpu6050" });
      expect(() =>
        qsComp.saveProjectNote({ relPath: "comp_hack.md", content: "shared write" }),
      ).toThrow(/Write denied.*read-only/i);

      const qsWs = new QueryService(fixture.vault, fixture.db, {
        workspaceDir: fixture.wsDroneDir,
      });
      expect(() =>
        qsWs.saveProjectNote({ project: "ble-tag", relPath: "bad.md", content: "x" }),
      ).toThrow(/Scope violation/i);
      const wsWrite = qsWs.saveProjectNote({
        relPath: "ws_bringup.txt",
        content: "Workspace note saved.\n",
      });
      expect(wsWrite.text).toContain("project:drone-fc:notes/ws_bringup.txt");

      const qsProjPack = new QueryService(fixture.vault, fixture.db, {
        packId: "project:drone-fc",
      });
      expect(() => qsProjPack.getPlatformOverview({ packId: "chip:stm32f407" })).toThrow(
        /Scope violation/i,
      );
      expect(
        qsProjPack.saveProjectNote({ relPath: "pack_only.md", content: "allowed\n" }).text,
      ).toContain("project:drone-fc:notes/pack_only.md");

      const qsUnscoped = new QueryService(fixture.vault, fixture.db);
      expect(() =>
        qsUnscoped.saveProjectNote({ relPath: "no_proj.md", content: "fail" }),
      ).toThrow(/Write denied.*existing private project/i);
      expect(() =>
        qsUnscoped.saveProjectNote({
          project: "phantom-board",
          relPath: "no_proj.md",
          content: "fail",
        }),
      ).toThrow(/not found/i);
      expect(fs.existsSync(path.join(fixture.vaultDir, "projects", "phantom-board"))).toBe(false);

      const qsGhostPack = new QueryService(fixture.vault, fixture.db, {
        packId: "project:phantom-board",
      });
      expect(() =>
        qsGhostPack.saveProjectNote({ relPath: "no_proj.md", content: "fail" }),
      ).toThrow(/Write denied.*does not exist/i);
      expect(fs.existsSync(path.join(fixture.vaultDir, "projects", "phantom-board"))).toBe(false);

      const badPaths = [
        "../sdk/evil.c",
        "../sdk/evil.md",
        "/etc/passwd",
        "../../shared/chips/stm32f407/notes/x.md",
        "notes/../../shared/chips/stm32f407/notes/x.md",
        "C:\\evil.md",
        "pinout.md\0.txt",
        "",
        "   ",
        "notes/",
      ];
      for (const badPath of badPaths) {
        expect(() => normalizeNoteSubPath(badPath)).toThrow();
        expect(() =>
          qsDrone.saveProjectNote({ relPath: badPath, content: "blocked" }),
        ).toThrow();
      }

      for (const badExt of ["driver.c", "hack.sh", "reg.svd", "meta.json", "README", ".md"]) {
        expect(() =>
          qsDrone.saveProjectNote({ relPath: badExt, content: "blocked" }),
        ).toThrow(/extension/i);
      }

      for (const emptyText of ["", "   \n\t  "]) {
        expect(() =>
          qsDrone.saveProjectNote({ relPath: "empty.md", content: emptyText }),
        ).toThrow(/empty/i);
      }

      const outsideTarget = path.join(makeTempDir("mcp-symlink-target-"), "outside.md");
      fs.writeFileSync(outsideTarget, "outside", "utf8");
      const symlinkPath = path.join(
        fixture.vault.categoryDir("project", "drone-fc", "note"),
        "linked.md",
      );
      // Windows directory junctions work without the Create Symbolic Links privilege.
      const isWindows = process.platform === "win32";
      if (isWindows) {
        fs.symlinkSync(path.dirname(outsideTarget), symlinkPath, "junction");
      } else {
        fs.symlinkSync(outsideTarget, symlinkPath);
      }
      expect(() =>
        qsDrone.saveProjectNote({
          relPath: isWindows ? "linked.md/outside.md" : "linked.md",
          content: "overwrite symlink",
        }),
      ).toThrow(/symlink/i);
      expect(fs.readFileSync(outsideTarget, "utf8")).toBe("outside");

      const oversized = "x".repeat(MAX_PROJECT_NOTE_BYTES + 1);
      expect(() =>
        qsDrone.saveProjectNote({ relPath: "too_big.md", content: oversized }),
      ).toThrow(/exceeds/i);
      expect(
        fs.existsSync(
          path.join(fixture.vault.categoryDir("project", "drone-fc", "note"), "too_big.md"),
        ),
      ).toBe(false);

      const nearLimit = "a".repeat(MAX_PROJECT_NOTE_BYTES - 10);
      qsDrone.saveProjectNote({ relPath: "near_limit.txt", content: nearLimit });
      expect(() =>
        qsDrone.saveProjectNote({
          relPath: "near_limit.txt",
          content: "extra bytes pushing over limit",
          mode: "append",
        }),
      ).toThrow(/exceeds/i);
      expect(
        fs.readFileSync(
          path.join(fixture.vault.categoryDir("project", "drone-fc", "note"), "near_limit.txt"),
          "utf8",
        ),
      ).toBe(nearLimit);
    } finally {
      fixture.db.close();
    }
  });

  it("verifies all 7 QueryService tools against the rich fixture vault", () => {
    const fixture = buildRichFixtureVault({ pdfCount: 3 });
    try {
      const qs = new QueryService(fixture.vault, fixture.db, { project: "drone-fc" });

      const overview = qs.getPlatformOverview();
      expect(overview.meta.estimatedTokens).toBeLessThanOrEqual(1100);
      expect(overview.text).toContain("chip:stm32f407");
      expect(overview.text).toContain("component:mpu6050");
      expect(overview.text).toContain("project:drone-fc");
      expect(overview.text).toContain("SPI");
      expect(overview.text).toContain("board_bringup.md");
      expect(overview.text).toContain(fixture.pdfPaths[0]!);

      const symRes = qs.lookupSymbol({ query: "hal_spi_init" });
      expect(symRes.meta.resultCount).toBeGreaterThanOrEqual(2);
      const firstHeaderIdx = symRes.text.indexOf("### HAL_SPI_Init (");
      const prefixHeaderIdx = symRes.text.indexOf("### HAL_SPI_Init_DMA (");
      expect(firstHeaderIdx).toBeGreaterThan(-1);
      expect(prefixHeaderIdx).toBeGreaterThan(firstHeaderIdx);
      expect(symRes.text).toContain("chip:stm32f407:sdk/stm32f4xx_hal_spi.h:");

      const periphs = qs.lookupRegister();
      expect(periphs.text).toContain("SPI1");
      expect(periphs.text).toContain("USART1");

      const spiRegs = qs.lookupRegister({ peripheral: "SPI1" });
      expect(spiRegs.text).toContain("CR1");
      expect(spiRegs.text).toContain("0x00");
      expect(spiRegs.text).toContain("SR");

      const exactCr1 = qs.lookupRegister({ peripheral: "spi1", register: "cr1" });
      expect(exactCr1.text).toContain("SPI1.CR1");
      expect(exactCr1.text).toContain("[5:3]");
      expect(exactCr1.text).toContain("BR");
      expect(exactCr1.text).toContain("[6]");
      expect(exactCr1.text).toContain("SPE");

      const ftsReg = qs.lookupRegister({ query: "divider" });
      expect(ftsReg.text).toContain("SPI1.CR1");

      const exRes = qs.searchExamples({ query: "SPI_DMA" });
      expect(exRes.meta.resultCount).toBe(1);
      expect(exRes.text).toContain("SPI_DMA");
      expect(exRes.text).toContain("SPI/SPI_DMA");
      expect(exRes.text).toContain("HAL_SPI_TransmitReceive_DMA");
      expect(exRes.text).not.toContain("EXAMPLE_BODY_ONLY_MARKER_XYZ");

      const readSym = qs.readSource({
        ref: "chip:stm32f407:sdk/stm32f4xx_hal_spi.h",
        symbol: "HAL_SPI_TransmitReceive_DMA",
      });
      expect(readSym.text).toContain("HAL_SPI_TransmitReceive_DMA");
      expect(readSym.text).toContain("L38:");
      expect(readSym.text).toContain("return status;");

      const readHeaderTop = qs.readSource({
        ref: "chip:stm32f407:sdk/stm32f4xx_hal_spi.h",
        maxLines: 10,
      });
      expect(readHeaderTop.meta.strippedHeaderLines).toBe(16);
      expect(readHeaderTop.text).toContain("stripped 16 license header line(s)");
      expect(readHeaderTop.text).toContain("L17: #ifndef __STM32F4XX_HAL_SPI_H");

      expect(() =>
        qs.readSource({ ref: "chip:stm32f407:pdfs/STM32F407VG_Datasheet.pdf" }),
      ).toThrow(/pdf-mcp/i);

      const regexCode = qs.searchCode({ pattern: "HAL_SPI_\\w+_DMA", scope: "sdk" });
      expect(regexCode.meta.resultCount).toBeGreaterThanOrEqual(2);
      expect(regexCode.text).toContain("stm32f4xx_hal_spi.h");

      const literalFallback = qs.searchCode({ pattern: "HAL_SPI_Init(", scope: "example" });
      expect(literalFallback.meta.resultCount).toBe(1);
      expect(literalFallback.text).toContain("mode: literal");
      expect(literalFallback.text).toContain("SPI/SPI_DMA/main.c");

      const hugeSkipped = qs.searchCode({ pattern: "HUGE_LUT_SKIP_MARKER", scope: "sdk" });
      expect(hugeSkipped.meta.resultCount).toBe(0);
      expect(hugeSkipped.text).toContain("skipped 1 file(s) >2MB");

      const toc = qs.getBoardNotes();
      expect(toc.text).toContain("project:drone-fc:notes/board_bringup.md");
      expect(toc.text).toContain("IMU Calibration");
      expect(toc.text).toContain("chip:stm32f407:notes/chip_errata.md");

      const topicNotes = qs.getBoardNotes({ topic: "SPI Clock Glitch" });
      expect(topicNotes.meta.resultCount).toBe(2);
      const privIdx = topicNotes.text.indexOf("[project:drone-fc]");
      const sharedIdx = topicNotes.text.indexOf("[chip:stm32f407]");
      expect(privIdx).toBeGreaterThan(-1);
      expect(sharedIdx).toBeGreaterThan(privIdx);
    } finally {
      fixture.db.close();
    }
  });

  it("extracts lossless required tokens and matches full-scan searchCode parity + code_fts cleanup", () => {
    expect(extractRequiredCodeTokens("TransmitReceive_DMA_390")).toEqual(["TransmitReceive_DMA_390"]);
    expect(extractRequiredCodeTokens("HAL_SPI_Init(")).toEqual(["HAL_SPI_Init"]);
    expect(extractRequiredCodeTokens("HAL_SPI_\\w+_DMA")).toEqual(["HAL_SPI_", "_DMA"]);
    expect(extractRequiredCodeTokens("foo|bar")).toBeNull();
    expect(extractRequiredCodeTokens("ab?c")).toBeNull();
    expect(extractRequiredCodeTokens("(foo)?bar")).toEqual(["bar"]);
    expect(extractRequiredCodeTokens("SPI[0-9]_CR1")).toEqual(["SPI", "_CR1"]);
    expect(extractRequiredCodeTokens("HAL_SPI_+DMA")).toEqual(["HAL_SPI_", "_DMA"]);
    expect(extractRequiredCodeTokens("HAL_SPI_Init{0,2}")).toEqual(["HAL_SPI_Ini"]);

    const fixture = buildRichFixtureVault({ pdfCount: 1 });
    try {
      const qs = new QueryService(fixture.vault, fixture.db, { project: "drone-fc" });
      expect(fixture.db.hasAnyCodeFts(["chip:stm32f407"])).toBe(true);
      fixture.db.checkFtsIntegrity();

      const patterns: Array<{ pattern: string; scope: "sdk" | "example" | "all" }> = [
        { pattern: "HAL_SPI_Init(", scope: "example" },
        { pattern: "TransmitReceive_DMA", scope: "all" },
        { pattern: "HAL_SPI_\\w+_DMA", scope: "sdk" },
        { pattern: "compute_drone_pid|EXAMPLE_BODY_ONLY_MARKER_XYZ", scope: "all" },
        { pattern: "HUGE_LUT_SKIP_MARKER", scope: "sdk" },
      ];

      const ftsResults = patterns.map((p) => qs.searchCode(p));
      expect(ftsResults[0]?.meta.resultCount).toBe(1);
      expect(ftsResults[1]?.meta.resultCount).toBeGreaterThanOrEqual(2);
      expect(ftsResults[2]?.meta.resultCount).toBeGreaterThanOrEqual(2);
      expect(ftsResults[3]?.meta.resultCount).toBe(2);
      expect(ftsResults[4]?.meta.resultCount).toBe(0);
      expect(ftsResults[4]?.text).toContain("skipped 1 file(s) >2MB");

      for (const asset of fixture.db.listAssets()) {
        fixture.db.deleteCodeContentForAsset(asset.id);
      }
      expect(fixture.db.hasAnyCodeFts()).toBe(false);

      const fullScanResults = patterns.map((p) => qs.searchCode(p));
      for (let i = 0; i < patterns.length; i += 1) {
        expect(ftsResults[i]?.meta.resultCount).toBe(fullScanResults[i]?.meta.resultCount);
        expect(ftsResults[i]?.text).toBe(fullScanResults[i]?.text);
      }

      const backfill = new VaultIndexer(fixture.vault, fixture.db).indexPack("chip", "stm32f407");
      expect(backfill.indexedAssets).toBe(0);
      expect(fixture.db.hasAnyCodeFts(["chip:stm32f407"])).toBe(true);

      const sdkAsset = fixture.db.getAssetByPath("chip:stm32f407", "sdk/stm32f4xx_hal_spi.h");
      expect(sdkAsset).not.toBeNull();
      expect(
        fixture.db.searchCodeCandidateAssetIds({
          ftsQuery: '"HAL_SPI_Init"',
          packIds: ["chip:stm32f407"],
          categories: ["sdk"],
        }),
      ).toContain(sdkAsset!.id);

      expect(fixture.db.deleteAssetById(sdkAsset!.id)).toBe(true);
      expect(
        fixture.db.searchCodeCandidateAssetIds({
          ftsQuery: '"HAL_SPI_Init"',
          packIds: ["chip:stm32f407"],
          categories: ["sdk"],
        }),
      ).not.toContain(sdkAsset!.id);
      fixture.db.checkFtsIntegrity();

      fixture.db.deletePackData("chip:stm32f407");
      expect(fixture.db.hasAnyCodeFts(["chip:stm32f407"])).toBe(false);
      fixture.db.checkFtsIntegrity();
    } finally {
      fixture.db.close();
    }
  });

  it("supports getAssetsByIds ordering >900 rows, countLargeCodeAssets, getChangeVersion, and searchCode candidate-ID parity with >2MB skips", () => {
    const fixture = buildRichFixtureVault({ pdfCount: 1 });
    try {
      fixture.vault.createProject({
        slug: "notes-only",
        name: "Notes Only Project",
        uses: { chips: ["stm32f407"], components: [] },
      });
      fs.writeFileSync(
        path.join(fixture.vault.categoryDir("project", "notes-only", "note"), "pins.md"),
        "# Pins\n\nPA5 SPI1 SCK.\n",
        "utf8",
      );
      new VaultIndexer(fixture.vault, fixture.db).indexPack("project", "notes-only");

      const qsNotesOnly = new QueryService(fixture.vault, fixture.db, { project: "notes-only" });
      const ftsMatchWithLarge = qsNotesOnly.searchCode({
        pattern: "HAL_SPI_TransmitReceive_DMA",
        scope: "all",
      });
      expect(ftsMatchWithLarge.meta.resultCount).toBeGreaterThanOrEqual(2);
      expect(ftsMatchWithLarge.text).toContain("Note: skipped 1 file(s) larger than 2MB.");

      const ftsZeroWithLarge = qsNotesOnly.searchCode({
        pattern: "HUGE_LUT_SKIP_MARKER",
        scope: "sdk",
      });
      expect(ftsZeroWithLarge.meta.resultCount).toBe(0);
      expect(ftsZeroWithLarge.text).toContain("skipped 1 file(s) >2MB");

      const ftsExampleOnly = qsNotesOnly.searchCode({
        pattern: "EXAMPLE_BODY_ONLY_MARKER_XYZ",
        scope: "example",
      });
      expect(ftsExampleOnly.meta.resultCount).toBe(1);
      expect(ftsExampleOnly.text).not.toContain("skipped");

      expect(
        fixture.db.countLargeCodeAssets({
          packIds: ["project:notes-only", "chip:stm32f407"],
          categories: ["sdk", "example"],
          minSizeExclusive: 2 * 1024 * 1024,
        }),
      ).toBe(1);
      expect(
        fixture.db.countLargeCodeAssets({
          packIds: ["project:notes-only", "chip:stm32f407"],
          categories: ["example"],
          minSizeExclusive: 2 * 1024 * 1024,
        }),
      ).toBe(0);

      for (const asset of fixture.db.listAssets()) {
        fixture.db.deleteCodeContentForAsset(asset.id);
      }
      const fullMatchWithLarge = qsNotesOnly.searchCode({
        pattern: "HAL_SPI_TransmitReceive_DMA",
        scope: "all",
      });
      const fullZeroWithLarge = qsNotesOnly.searchCode({
        pattern: "HUGE_LUT_SKIP_MARKER",
        scope: "sdk",
      });
      const fullExampleOnly = qsNotesOnly.searchCode({
        pattern: "EXAMPLE_BODY_ONLY_MARKER_XYZ",
        scope: "example",
      });
      expect(ftsMatchWithLarge.text).toBe(fullMatchWithLarge.text);
      expect(ftsZeroWithLarge.text).toBe(fullZeroWithLarge.text);
      expect(ftsExampleOnly.text).toBe(fullExampleOnly.text);

      expect(fixture.db.getAssetsByIds([])).toEqual([]);
      const v0 = fixture.db.getChangeVersion();
      const insertedIds: number[] = [];
      fixture.db.runInTransaction(() => {
        for (let i = 0; i < 950; i += 1) {
          const rec = fixture.db.upsertAsset({
            packId: i % 2 === 0 ? "chip:stm32f407" : "project:notes-only",
            category: "sdk",
            relPath: `sdk/bulk_${String(950 - i).padStart(4, "0")}.h`,
            absPath: `/tmp/bulk_${i}.h`,
            sizeBytes: 16,
            mtimeMs: 1000,
            contentHash: `h${i}`,
            origin: "vault",
          });
          insertedIds.push(rec.id);
        }
      });
      const v1 = fixture.db.getChangeVersion();
      expect(v1).not.toBe(v0);

      const singleById = fixture.db.getAssetsByIds([insertedIds[0]!]);
      expect(singleById).toHaveLength(1);
      expect(singleById[0]?.id).toBe(insertedIds[0]);

      const reversedIds = [...insertedIds].reverse();
      const fetchedChunked = fixture.db.getAssetsByIds([...reversedIds, insertedIds[0]!]);
      expect(fetchedChunked).toHaveLength(950);
      for (let i = 1; i < fetchedChunked.length; i += 1) {
        const prev = fetchedChunked[i - 1]!;
        const curr = fetchedChunked[i]!;
        const ordered =
          prev.packId < curr.packId ||
          (prev.packId === curr.packId && prev.relPath <= curr.relPath);
        expect(ordered).toBe(true);
      }

      const otherDb = new VaultDb(fixture.vault.dbPath);
      try {
        otherDb.upsertAsset({
          packId: "project:notes-only",
          category: "note",
          relPath: "notes/cross_conn.md",
          absPath: "/tmp/cross_conn.md",
          sizeBytes: 10,
          mtimeMs: 2000,
          contentHash: "xhash",
          origin: "vault",
        });
      } finally {
        otherDb.close();
      }
      const v2 = fixture.db.getChangeVersion();
      expect(v2).not.toBe(v1);
    } finally {
      fixture.db.close();
    }
  });
});

describe("CLI entrypoints and live stdio MCP server integration", () => {
  it("runs emb-vault status, index, and panel subcommands cleanly", { timeout: 20000 }, async () => {
    const fixture = buildRichFixtureVault({ pdfCount: 2 });
    fixture.db.close();

    const statusOut = execFileSync(
      "node",
      [DIST_CLI_BIN, "status", "--vault", fixture.vaultDir],
      { encoding: "utf8" },
    );
    expect(statusOut).toContain("3 chip(s), 1 component(s), 0 board(s), 2 project(s)");
    expect(statusOut).toContain("chip:stm32f407");

    const indexOut = execFileSync(
      "node",
      [DIST_CLI_BIN, "index", "--vault", fixture.vaultDir, "--pack", "chip:stm32f407", "--force"],
      { encoding: "utf8" },
    );
    expect(indexOut).toContain("Indexed chip:stm32f407:");

    const panelProc = spawn(
      "node",
      [DIST_CLI_BIN, "panel", "--vault", fixture.vaultDir, "--port", "0"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      const listeningUrl = await new Promise<string>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for panel startup. stdout=${stdout} stderr=${stderr}`));
        }, 5000);
        panelProc.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+/);
          if (match && stdout.includes(fixture.vaultDir)) {
            clearTimeout(timer);
            resolve(match[0]);
          }
        });
        panelProc.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        panelProc.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Panel exited unexpectedly with code ${code}: ${stderr}`));
        });
      });

      const overviewRes = await fetch(`${listeningUrl}/api/overview`);
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as { vaultDir: string };
      expect(overview.vaultDir).toBe(fixture.vaultDir);

      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        panelProc.once("exit", (code, signal) => resolve({ code, signal }));
        panelProc.kill("SIGINT");
      });
      // On Windows child.kill terminates the process without running its SIGINT handler.
      expect(exit).toEqual(process.platform === "win32"
        ? { code: null, signal: "SIGINT" }
        : { code: 0, signal: null });
    } finally {
      if (panelProc.exitCode === null && panelProc.signalCode === null) {
        panelProc.kill("SIGKILL");
      }
    }
  });

  it("serves 3 consolidated tools over live stdio JSON-RPC with hidden pinned scope and lean token footprint", async () => {
    const fixture = buildRichFixtureVault({ pdfCount: OVERVIEW_PDF_COLLAPSE_THRESHOLD + 3 });
    const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-release-src-"));
    try {
      const releaseHeader = path.join(srcDir, "release.h");
      fs.writeFileSync(releaseHeader, "int ReleaseProbe(void);", "utf8");
      for (const packSlug of ["stm32f407", "esp32s3"]) {
        copyAssetIntoPack(fixture.vault, fixture.db, {
          kind: "chip",
          slug: packSlug,
          entry: {
            source: releaseHeader,
            category: "sdk",
            metadata: { vendor: "", series: "", model: packSlug, sdk: "ExampleSDK", version: "2.1" },
          },
        });
      }
    } finally {
      fs.rmSync(srcDir, { recursive: true, force: true });
    }
    fixture.db.close();

    const transport = new StdioClientTransport({
      command: "node",
      args: ["--disable-warning=ExperimentalWarning", DIST_MCP_BIN, "--vault", fixture.vaultDir, "--project", "drone-fc"],
      stderr: "pipe",
    });
    const stderrChunks: string[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
    });

    const client = new Client({ name: "mcp-integration-test", version: "1.0.0" });

    try {
      await client.connect(transport);

      const instructions = client.getInstructions() ?? "";
      expect(instructions).toBe(MCP_SERVER_INSTRUCTIONS);
      const instructionsTokens = estimateTokens(instructions);
      expect(instructionsTokens).toBeLessThanOrEqual(100);

      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(3);
      const toolNames = listed.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual(["vault_query", "vault_read", "vault_save_note"]);

      for (const tool of listed.tools) {
        const props =
          (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
        expect(props).not.toHaveProperty("project");
        expect(props).not.toHaveProperty("packId");
      }

      const queryToolMeta = listed.tools.find((t) => t.name === "vault_query");
      const readToolMeta = listed.tools.find((t) => t.name === "vault_read");
      const saveToolMeta = listed.tools.find((t) => t.name === "vault_save_note");
      expect(queryToolMeta?.annotations).toMatchObject({ readOnlyHint: true });
      expect(readToolMeta?.annotations).toMatchObject({ readOnlyHint: true });
      expect(saveToolMeta?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      });

      const serializedToolsJson = JSON.stringify(listed.tools);
      const schemaTokenCount = estimateTokens(serializedToolsJson);
      const totalTokenCount = schemaTokenCount + instructionsTokens;
      expect(totalTokenCount).toBeLessThan(600);

      console.info(
        `[mcp-metrics:pinned] tools=${listed.tools.length} schemaChars=${serializedToolsJson.length} schemaTokens=${schemaTokenCount} instructionChars=${instructions.length} instructionTokens=${instructionsTokens} totalTokens=${totalTokenCount}`,
      );

      const overviewRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "overview" },
      });
      expect(overviewRes.isError).not.toBe(true);
      const overviewText = getSingleTextContent(overviewRes);
      expect(overviewText).toContain("Drone Flight Controller");
      expect(overviewText).toContain("chip:stm32f407");
      expect(overviewText).not.toContain("ble-tag");
      expect(overviewText).toContain("Collapsed 18 PDFs");
      expect(overviewText).toContain("version=2.1");
      expect(overviewText).not.toContain("esp32s3");
      const versioned = await client.callTool({
        name: "vault_query", arguments: { action: "symbol", query: "ReleaseProbe", sdk: "examplesdk", version: "2.1" },
      });
      expect(getSingleTextContent(versioned)).toContain("chip:stm32f407:sdk/release.h");
      expect(getSingleTextContent(versioned)).not.toContain("esp32s3");
      const related = await client.callTool({
        name: "vault_query", arguments: { action: "related", query: "ReleaseProbe", version: "2.1", limit: 1 },
      });
      expect(getSingleTextContent(related)).toContain("chip:stm32f407:sdk/release.h:1-1");
      expect(getSingleTextContent(related)).not.toContain("esp32s3");
      const wrongVersion = await client.callTool({
        name: "vault_query", arguments: { action: "symbol", query: "ReleaseProbe", version: "2.0" },
      });
      expect(getSingleTextContent(wrongVersion)).toContain("No symbols found");

      const pdfRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "overview", query: "STM32F407 errata", limit: 1 },
      });
      expect(pdfRes.isError).not.toBe(true);
      expect(getSingleTextContent(pdfRes)).toContain(fixture.pdfPaths[2]!);
      expect(getSingleTextContent(pdfRes)).toContain("Showing 1 of 1 PDFs");
      const limitedPdfRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "overview", query: "chip:stm32f407", limit: 2 },
      });
      expect(getSingleTextContent(limitedPdfRes)).toContain("Showing 2 of 18 PDFs");
      expect(getSingleTextContent(limitedPdfRes).match(/\.pdf$/gm)).toHaveLength(2);

      const symbolRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "symbol", query: "HAL_SPI_TransmitReceive_DMA" },
      });
      expect(symbolRes.isError).not.toBe(true);
      const symbolText = getSingleTextContent(symbolRes);
      expect(symbolText).toContain("HAL_SPI_TransmitReceive_DMA");
      expect(symbolText).toContain("chip:stm32f407:sdk/stm32f4xx_hal_spi.h:");

      const missingSymQueryRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "symbol" },
      });
      expect(missingSymQueryRes.isError).toBe(true);
      expect(getSingleTextContent(missingSymQueryRes)).toMatch(/query.*required/i);

      const regRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "register", peripheral: "SPI1", register: "CR1" },
      });
      expect(regRes.isError).not.toBe(true);
      const regText = getSingleTextContent(regRes);
      expect(regText).toContain("SPI1.CR1");
      expect(regText).toContain("[5:3]");
      expect(regText).toContain("SPE");

      const examplesRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "examples", query: "SPI_DMA" },
      });
      expect(examplesRes.isError).not.toBe(true);
      const examplesText = getSingleTextContent(examplesRes);
      expect(examplesText).toContain("vault_read");
      expect(examplesText).toContain("SPI/SPI_DMA");
      expect(examplesText).toContain("HAL_SPI_TransmitReceive_DMA");
      expect(examplesText).not.toContain("EXAMPLE_BODY_ONLY_MARKER_XYZ");

      const codeRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "code", query: "HAL_SPI_\\w+_DMA", scope: "sdk" },
      });
      expect(codeRes.isError).not.toBe(true);
      expect(getSingleTextContent(codeRes)).toContain("stm32f4xx_hal_spi.h");
      const details = async (args: Record<string, unknown>) => getSingleTextContent(await client.callTool({
        name: "vault_query", arguments: { ...args, compact: false },
      }));
      const fullSymbol = await details({action:"symbol",query:"HAL_SPI_TransmitReceive_DMA"});
      const fullRegister = await details({action:"register",peripheral:"SPI1",register:"CR1"});
      const fullCode = await details({action:"code",query:"HAL_SPI_\\w+_DMA",scope:"sdk"});
      expect(fullSymbol).toContain("Preview:");
      expect(symbolText).not.toContain("Preview:");
      expect(fullRegister).toContain("Description");
      const lean = [symbolText,regText,getSingleTextContent(codeRes)].map(estimateTokens);
      const full = [fullSymbol,fullRegister,fullCode].map(estimateTokens);
      console.info("[mcp-response-tokens] symbol/register/code", {lean, full});
      for (const [i, tokens] of lean.entries()) expect(tokens).toBeLessThan(full[i]);
      const firstRef = getSingleTextContent(codeRes).split(" ")[0];
      const slice = await client.callTool({name:"vault_read",arguments:{ref:firstRef}});
      expect(getSingleTextContent(slice)).toContain("HAL_SPI_");
      const invalidDepth = await client.callTool({name:"vault_query",arguments:{action:"related",query:"SPI1.CR1",depth:4}});
      expect(invalidDepth.isError).toBe(true);

      const emptyCodeQueryRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "code", query: "   " },
      });
      expect(emptyCodeQueryRes.isError).toBe(true);
      expect(getSingleTextContent(emptyCodeQueryRes)).toMatch(/query.*required/i);

      const notesTocRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "notes" },
      });
      expect(notesTocRes.isError).not.toBe(true);
      expect(getSingleTextContent(notesTocRes)).toContain("pass `query`");
      expect(getSingleTextContent(notesTocRes)).toContain("project:drone-fc:notes/board_bringup.md");

      const readRes = await client.callTool({
        name: "vault_read",
        arguments: {
          ref: "chip:stm32f407:sdk/stm32f4xx_hal_spi.h",
          symbol: "HAL_SPI_TransmitReceive_DMA",
        },
      });
      expect(readRes.isError).not.toBe(true);
      const readText = getSingleTextContent(readRes);
      expect(readText).toContain("Source: chip:stm32f407:sdk/stm32f4xx_hal_spi.h");
      expect(readText).toContain("return status;");

      const deniedRes = await client.callTool({
        name: "vault_read",
        arguments: { ref: "project:ble-tag:notes/ble_keys.md" },
      });
      expect(deniedRes.isError).toBe(true);
      expect(getSingleTextContent(deniedRes)).toMatch(/access denied|outside active scope/i);

      const saveOverwriteRes = await client.callTool({
        name: "vault_save_note",
        arguments: {
          relPath: "live_bringup.md",
          content: "# Live Bringup\n\nInitial 3.3V rail verified.\n",
          mode: "overwrite",
        },
      });
      expect(saveOverwriteRes.isError).not.toBe(true);
      expect(getSingleTextContent(saveOverwriteRes)).toContain(
        "project:drone-fc:notes/live_bringup.md",
      );

      const saveAppendRes = await client.callTool({
        name: "vault_save_note",
        arguments: {
          relPath: "live_bringup.md",
          content: "PA5 SCK, PA6 MISO, PA7 MOSI.",
          mode: "append",
          heading: "SPI1 Wiring",
        },
      });
      expect(saveAppendRes.isError).not.toBe(true);
      expect(getSingleTextContent(saveAppendRes)).toContain("Mode: append");

      const liveNotesRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "notes", query: "SPI1 Wiring" },
      });
      expect(liveNotesRes.isError).not.toBe(true);
      const liveNotesText = getSingleTextContent(liveNotesRes);
      expect(liveNotesText).toContain("project:drone-fc");
      expect(liveNotesText).toContain("PA5 SCK, PA6 MISO, PA7 MOSI.");

      const crossProjectWriteRes = await client.callTool({
        name: "vault_save_note",
        arguments: {
          project: "ble-tag",
          relPath: "pwn.md",
          content: "cross-project write attempt",
        },
      });
      expect(crossProjectWriteRes.isError).toBe(true);

      const crossProjectReadRes = await client.callTool({
        name: "vault_query",
        arguments: { action: "overview", project: "ble-tag" },
      });
      expect(crossProjectReadRes.isError).toBe(true);

      const traversalWriteRes = await client.callTool({
        name: "vault_save_note",
        arguments: {
          relPath: "../../shared/chips/stm32f407/notes/x.md",
          content: "escape",
        },
      });
      expect(traversalWriteRes.isError).toBe(true);
      expect(getSingleTextContent(traversalWriteRes)).toMatch(/traversal/i);

      const badExtWriteRes = await client.callTool({
        name: "vault_save_note",
        arguments: {
          relPath: "driver.c",
          content: "int x;",
        },
      });
      expect(badExtWriteRes.isError).toBe(true);
      expect(getSingleTextContent(badExtWriteRes)).toMatch(/extension/i);

      expect(stderrChunks.join("")).toBe("");
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it("exposes project and packId on unscoped stdio server and measures unscoped token footprint", async () => {
    const fixture = buildRichFixtureVault({ pdfCount: 2 });
    fixture.db.close();

    const transport = new StdioClientTransport({
      command: "node",
      args: ["--disable-warning=ExperimentalWarning", DIST_MCP_BIN, "--vault", fixture.vaultDir],
      stderr: "pipe",
    });
    const stderrChunks: string[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
    });

    const client = new Client({ name: "mcp-unscoped-test", version: "1.0.0" });

    try {
      await client.connect(transport);

      const instructions = client.getInstructions() ?? "";
      const instructionsTokens = estimateTokens(instructions);
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(3);

      const queryProps =
        (listed.tools.find((t) => t.name === "vault_query")?.inputSchema as {
          properties?: Record<string, unknown>;
        })?.properties ?? {};
      const readProps =
        (listed.tools.find((t) => t.name === "vault_read")?.inputSchema as {
          properties?: Record<string, unknown>;
        })?.properties ?? {};
      const saveProps =
        (listed.tools.find((t) => t.name === "vault_save_note")?.inputSchema as {
          properties?: Record<string, unknown>;
        })?.properties ?? {};

      expect(queryProps).toHaveProperty("project");
      expect(queryProps).toHaveProperty("packId");
      expect(readProps).toHaveProperty("project");
      expect(readProps).toHaveProperty("packId");
      expect(saveProps).toHaveProperty("project");
      expect(saveProps).not.toHaveProperty("packId");

      const serializedToolsJson = JSON.stringify(listed.tools);
      const schemaTokenCount = estimateTokens(serializedToolsJson);
      const totalTokenCount = schemaTokenCount + instructionsTokens;
      expect(totalTokenCount).toBeLessThan(650);

      console.info(
        `[mcp-metrics:unscoped] tools=${listed.tools.length} schemaChars=${serializedToolsJson.length} schemaTokens=${schemaTokenCount} instructionChars=${instructions.length} instructionTokens=${instructionsTokens} totalTokens=${totalTokenCount}`,
      );

      const bleOverview = await client.callTool({
        name: "vault_query",
        arguments: { action: "overview", project: "ble-tag" },
      });
      expect(bleOverview.isError).not.toBe(true);
      const bleText = getSingleTextContent(bleOverview);
      expect(bleText).toContain("BLE Asset Tag");
      expect(bleText).toContain("chip:nrf52840");
      expect(bleText).not.toContain("stm32f407");

      const unscopedWriteWithoutProject = await client.callTool({
        name: "vault_save_note",
        arguments: { relPath: "orphan.md", content: "should fail" },
      });
      expect(unscopedWriteWithoutProject.isError).toBe(true);
      expect(getSingleTextContent(unscopedWriteWithoutProject)).toMatch(/Write denied/i);

      expect(stderrChunks.join("")).toBe("");
    } finally {
      await client.close();
      await transport.close();
    }
  });
});

function getSingleTextContent(res: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = res.content as Array<{ type: string; text?: string }>;
  expect(content.length).toBeGreaterThan(0);
  expect(content[0]?.type).toBe("text");
  return content[0]?.text ?? "";
}
