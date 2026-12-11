import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import { VaultIndexer } from "../src/indexers/indexer.js";
import {
  OVERVIEW_PDF_COLLAPSE_THRESHOLD,
  capTextBudget,
  estimateTokens,
  sliceSourceWithBudget,
  stripLicenseBanner,
} from "../src/mcp/anti_bloat.js";
import { QueryService } from "../src/mcp/query_service.js";
import { MCP_SERVER_INSTRUCTIONS } from "../src/mcp/server.js";
import { VaultDb } from "../src/storage/db.js";
import { VaultManager } from "../src/vault/layout.js";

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

  // Shared chip: stm32f407
  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "stm32f407", "sdk"), "stm32f4xx_hal_spi.h"),
    STM32_HAL_SPI_H,
    "utf8",
  );
  // Add a >2MB SDK file to verify searchCode skips huge files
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

  // Shared chip: nrf52840 (mounted ONLY by ble-tag)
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

  // Unmounted chip: esp32s3
  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "esp32s3", "sdk"), "esp_wifi.h"),
    `int esp_wifi_secret_unmounted_init(void);\n`,
    "utf8",
  );

  // Component: mpu6050
  fs.writeFileSync(
    path.join(vault.categoryDir("component", "mpu6050", "sdk"), "mpu6050.h"),
    `int mpu6050_read_accel(int16_t *xyz);\n`,
    "utf8",
  );

  // Project A: drone-fc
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

  // Project B: ble-tag (private, isolated from drone-fc)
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
    const ascii = "HAL_SPI_Init(hspi);"; // 19 chars -> ceil(19/3.8) = 5
    expect(estimateTokens(ascii)).toBe(5);
    const cjk = "嵌入式系统寄存器配置"; // 10 CJK chars -> ceil(10/1.5) = 7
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

    // Even requesting maxLines=500 must clamp <= 150
    const clamped = sliceSourceWithBudget(raw, { maxLines: 500, maxChars: 50_000 });
    expect(clamped.linesReturned).toBe(150);
    expect(clamped.strippedHeaderLines).toBe(4);
    expect(clamped.truncated).toBe(true);
    expect(clamped.nextStartLine).toBe(155); // 4 stripped + 150 returned + 1
    expect(clamped.text).toContain("stripped 4 license header line(s)");
    expect(clamped.text).toContain("L5: int fn_1(void);");
    expect(clamped.text).toContain("L154: int fn_150(void);");

    // Second page starting at nextStartLine has 0 stripped lines note and picks up seamlessly
    const page2 = sliceSourceWithBudget(raw, { startLine: clamped.nextStartLine, maxLines: 120 });
    expect(page2.strippedHeaderLines).toBe(0);
    expect(page2.truncated).toBe(false);
    expect(page2.linesReturned).toBe(50);
    expect(page2.text).toContain("L155: int fn_151(void);");
    expect(page2.text).toContain("L204: int fn_200(void);");

    // Char budget truncation
    const tightCharSlice = sliceSourceWithBudget(raw, { maxLines: 120, maxChars: 350 });
    expect(tightCharSlice.truncated).toBe(true);
    expect(tightCharSlice.nextStartLine).toBeDefined();
    expect(tightCharSlice.text.length).toBeLessThanOrEqual(350);

    // stripLicense = false reveals line 1..4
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
      expect(collapsed.text).toContain("pdfQuery");
      expect(collapsed.text).not.toContain("STM32_App_Note_AN5010.pdf");

      const expanded = qs.getPlatformOverview({ pdfQuery: "errata" });
      expect(expanded.text).toContain("[errata]");
      expect(expanded.text).toContain("ES0182_Silicon_Errata.pdf");
      const errataAbs = fixture.pdfPaths.find((p) => p.endsWith("ES0182_Silicon_Errata.pdf"));
      expect(errataAbs).toBeDefined();
      expect(expanded.text).toContain(errataAbs!);
    } finally {
      fixture.db.close();
    }
  });
});

describe("QueryService scope isolation and 7 tools", () => {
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

      // Private notes & symbols of Project B and unmounted chips are invisible to Project A
      expect(qsA.getBoardNotes({ topic: "pairing" }).meta.resultCount).toBe(0);
      expect(qsA.getBoardNotes().text).not.toContain("ble_keys.md");
      expect(qsA.lookupSymbol({ query: "ble_tag_secret_init" }).meta.resultCount).toBe(0);
      expect(qsA.lookupSymbol({ query: "esp_wifi_secret_unmounted_init" }).meta.resultCount).toBe(
        0,
      );
      expect(qsA.lookupRegister({ peripheral: "RADIO" }).meta.resultCount).toBe(0);
      expect(qsA.searchCode({ pattern: "ble_tag_secret_init" }).meta.resultCount).toBe(0);

      // readSource security invariant: rejects any packId outside scope.allowedPackIds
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

      // Per-call override resolves scope via vault.resolveScope
      const overrideOverview = qsA.getPlatformOverview({ workspaceDir: fixture.wsDroneDir });
      expect(overrideOverview.meta.scopeMode).toBe("workspace");
      const packOverride = qsA.lookupSymbol({
        query: "mpu6050_read_accel",
        packId: "component:mpu6050",
      });
      expect(packOverride.meta.scopeMode).toBe("pack");
      expect(packOverride.meta.resultCount).toBe(1);
    } finally {
      fixture.db.close();
    }
  });

  it("verifies all 7 QueryService tools against the rich fixture vault", () => {
    const fixture = buildRichFixtureVault({ pdfCount: 3 });
    try {
      const qs = new QueryService(fixture.vault, fixture.db, { project: "drone-fc" });

      // 1. getPlatformOverview
      const overview = qs.getPlatformOverview();
      expect(overview.meta.estimatedTokens).toBeLessThanOrEqual(1100);
      expect(overview.text).toContain("chip:stm32f407");
      expect(overview.text).toContain("component:mpu6050");
      expect(overview.text).toContain("project:drone-fc");
      expect(overview.text).toContain("SPI");
      expect(overview.text).toContain("board_bringup.md");
      expect(overview.text).toContain(fixture.pdfPaths[0]!);

      // 2. lookupSymbol: exact case-insensitive match ranks before prefix/FTS
      const symRes = qs.lookupSymbol({ query: "hal_spi_init" });
      expect(symRes.meta.resultCount).toBeGreaterThanOrEqual(2);
      const firstHeaderIdx = symRes.text.indexOf("### HAL_SPI_Init (");
      const prefixHeaderIdx = symRes.text.indexOf("### HAL_SPI_Init_DMA (");
      expect(firstHeaderIdx).toBeGreaterThan(-1);
      expect(prefixHeaderIdx).toBeGreaterThan(firstHeaderIdx);
      expect(symRes.text).toContain("chip:stm32f407:sdk/stm32f4xx_hal_spi.h:");

      // 3. lookupRegister: list peripherals, list peripheral registers, exact register+fields, FTS query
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

      // 4. searchExamples: L2 cards only (never dumps raw source code!)
      const exRes = qs.searchExamples({ query: "SPI_DMA" });
      expect(exRes.meta.resultCount).toBe(1);
      expect(exRes.text).toContain("SPI_DMA");
      expect(exRes.text).toContain("SPI/SPI_DMA");
      expect(exRes.text).toContain("HAL_SPI_TransmitReceive_DMA");
      expect(exRes.text).not.toContain("EXAMPLE_BODY_ONLY_MARKER_XYZ");

      // 5. readSource: symbol jump & license stripping & exact line numbers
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

      // 6. searchCode: regex, invalid-regex literal fallback, peripheral filter, >2MB skip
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

      // 7. getBoardNotes: TOC + topic search ranking private project notes above shared chip notes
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
});

function ensureBuiltDist(): void {
  if (!fs.existsSync(DIST_MCP_BIN) || !fs.existsSync(DIST_CLI_BIN)) {
    execFileSync("npm", ["run", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

describe("CLI entrypoints and live stdio MCP server integration", () => {
  it("runs emb-vault status, index, and panel subcommands cleanly", async () => {
    ensureBuiltDist();
    const fixture = buildRichFixtureVault({ pdfCount: 2 });
    fixture.db.close();

    const statusOut = execFileSync(
      "node",
      [DIST_CLI_BIN, "status", "--vault", fixture.vaultDir],
      { encoding: "utf8" },
    );
    expect(statusOut).toContain("3 chip(s), 1 component(s), 2 project(s)");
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

      const exitCode = await new Promise<number | null>((resolve) => {
        panelProc.once("exit", (code) => resolve(code));
        panelProc.kill("SIGINT");
      });
      expect(exitCode).toBe(0);
    } finally {
      if (panelProc.exitCode === null) {
        panelProc.kill("SIGKILL");
      }
    }
  });

  it("serves all 7 tools over live stdio JSON-RPC with lean schema footprint and strict scope", async () => {
    ensureBuiltDist();
    const fixture = buildRichFixtureVault({ pdfCount: 3 });
    fixture.db.close();

    const transport = new StdioClientTransport({
      command: "node",
      args: [DIST_MCP_BIN, "--vault", fixture.vaultDir, "--project", "drone-fc"],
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
      expect(instructionsTokens).toBeLessThanOrEqual(250);

      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        "get_board_notes",
        "get_platform_overview",
        "lookup_register",
        "lookup_symbol",
        "read_source",
        "search_code",
        "search_examples",
      ]);

      const serializedToolsJson = JSON.stringify(listed.tools);
      const schemaTokenCount = estimateTokens(serializedToolsJson);
      expect(schemaTokenCount).toBeLessThan(1500);

      // Record measured schema & instruction token footprint in test output
      console.info(
        `[mcp-metrics] tools=${listed.tools.length} schemaChars=${serializedToolsJson.length} schemaTokens=${schemaTokenCount} instructionTokens=${instructionsTokens}`,
      );

      // Call get_platform_overview over stdio JSON-RPC
      const overviewRes = await client.callTool({
        name: "get_platform_overview",
        arguments: {},
      });
      const overviewText = getSingleTextContent(overviewRes);
      expect(overviewText).toContain("Drone Flight Controller");
      expect(overviewText).toContain("chip:stm32f407");
      expect(overviewText).not.toContain("ble-tag");

      // Call lookup_symbol over stdio JSON-RPC
      const symbolRes = await client.callTool({
        name: "lookup_symbol",
        arguments: { query: "HAL_SPI_TransmitReceive_DMA" },
      });
      const symbolText = getSingleTextContent(symbolRes);
      expect(symbolText).toContain("HAL_SPI_TransmitReceive_DMA");
      expect(symbolText).toContain("chip:stm32f407:sdk/stm32f4xx_hal_spi.h:");

      // Call lookup_register over stdio JSON-RPC
      const regRes = await client.callTool({
        name: "lookup_register",
        arguments: { peripheral: "SPI1", register: "CR1" },
      });
      const regText = getSingleTextContent(regRes);
      expect(regText).toContain("SPI1.CR1");
      expect(regText).toContain("[5:3]");
      expect(regText).toContain("SPE");

      // Call read_source over stdio JSON-RPC
      const readRes = await client.callTool({
        name: "read_source",
        arguments: {
          ref: "chip:stm32f407:sdk/stm32f4xx_hal_spi.h",
          symbol: "HAL_SPI_TransmitReceive_DMA",
        },
      });
      const readText = getSingleTextContent(readRes);
      expect(readText).toContain("Source: chip:stm32f407:sdk/stm32f4xx_hal_spi.h");
      expect(readText).toContain("return status;");

      // Verify cross-project access returns MCP tool error over stdio JSON-RPC
      const deniedRes = await client.callTool({
        name: "read_source",
        arguments: { ref: "project:ble-tag:notes/ble_keys.md" },
      });
      expect(deniedRes.isError).toBe(true);
      expect(getSingleTextContent(deniedRes)).toMatch(/access denied|outside active scope/i);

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
