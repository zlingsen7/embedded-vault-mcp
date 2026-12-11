import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";
import { parseCSymbols } from "../src/indexers/c_parser.js";
import { scanExamples } from "../src/indexers/examples.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { parseNoteSections } from "../src/indexers/notes.js";
import { parseSvdRegisters } from "../src/indexers/svd_parser.js";
import {
  DEFAULT_ARCHIVE_LIMITS,
  extractArchiveSafe,
  isSupportedArchive,
  isUnsupportedArchive,
  stripArchiveExtension,
} from "../src/ingest/archive.js";
import {
  classifyFile,
  classifyPdfSubtype,
  detectPeripheral,
} from "../src/ingest/classifier.js";
import {
  IngestionManager,
  deleteVaultAsset,
  reclassifyVaultAsset,
} from "../src/ingest/pipeline.js";
import { VaultDb } from "../src/storage/db.js";
import { VaultManager } from "../src/vault/layout.js";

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

const SAMPLE_HAL_SPI_H = `/**
 ******************************************************************************
 * @file stm32f4xx_hal_spi.h
 * @brief Header file of SPI HAL module.
 ******************************************************************************
 */
#ifndef __STM32F4XX_HAL_SPI_H
#define __STM32F4XX_HAL_SPI_H

#ifdef __cplusplus
extern "C" {
#endif

#define SPI_MODE_MASTER (0x00000104U)
#define SPI_POLARITY_LOW (0x00000000U)

typedef enum {
  HAL_OK = 0x00U,
  HAL_ERROR = 0x01U,
  HAL_BUSY = 0x02U
} HAL_StatusTypeDef;

/**
 * @brief SPI Configuration Structure definition
 */
typedef struct {
  uint32_t Mode;
  uint32_t Direction;
  uint32_t DataSize;
  uint32_t BaudRatePrescaler;
} SPI_InitTypeDef;

/**
 * @brief Initialize the SPI according to the specified parameters.
 */
HAL_StatusTypeDef HAL_SPI_Init(void *hspi);

/// Transmit and receive an amount of data in non-blocking mode with DMA.
HAL_StatusTypeDef HAL_SPI_TransmitReceive_DMA(void *hspi, uint8_t *pTxData, uint8_t *pRxData, uint16_t Size);

__STATIC_INLINE void __HAL_SPI_ENABLE(void *hspi) {
  (void)hspi;
}

__weak void HAL_SPI_TxRxCpltCallback(void *hspi);

#ifdef __cplusplus
}
#endif

#endif /* __STM32F4XX_HAL_SPI_H */
`;

const SAMPLE_SVD_XML = `<?xml version="1.0" encoding="utf-8"?>
<device>
  <name>STM32F407</name>
  <size>32</size>
  <peripherals>
    <peripheral>
      <name>SPI1</name>
      <baseAddress>0x40013000</baseAddress>
      <registers>
        <register>
          <name>CR1</name>
          <description>SPI control
            register 1</description>
          <addressOffset>0x00</addressOffset>
          <resetValue>0x0000</resetValue>
          <access>read-write</access>
          <fields>
            <field>
              <name>SPE</name>
              <description>SPI enable</description>
              <bitOffset>6</bitOffset>
              <bitWidth>1</bitWidth>
            </field>
            <field>
              <name>BR</name>
              <description>Baud rate control</description>
              <lsb>3</lsb>
              <msb>5</msb>
            </field>
            <field>
              <name>DFF</name>
              <description>Data frame format</description>
              <bitRange>[11:11]</bitRange>
            </field>
          </fields>
        </register>
      </registers>
    </peripheral>
    <peripheral derivedFrom="SPI1">
      <name>SPI2</name>
      <baseAddress>0x40003800</baseAddress>
    </peripheral>
  </peripherals>
</device>
`;

const SAMPLE_EXAMPLE_MAIN_C = `/**
 * @brief Demonstrates full-duplex SPI DMA transfer on STM32F407.
 */
#include "stm32f4xx_hal_spi.h"

int main(void) {
  uint8_t tx[16] = {0};
  uint8_t rx[16] = {0};
  HAL_SPI_Init(0);
  HAL_SPI_TransmitReceive_DMA(0, tx, rx, 16);
  while (1) {}
  return 0;
}
`;

const SAMPLE_EXAMPLE_README = `# SPI_DMA Example

Configures SPI1 in full-duplex master mode using DMA channels for zero-CPU-copy transfers.

## Hardware Setup
Connect MOSI to MISO for loopback testing.
`;

const SAMPLE_PINOUT_MD = `# Board Pinout Notes

Main board pin assignments for bringup.

## SPI1 Bus Signals

SCK on PA5, MISO on PA6, MOSI on PA7.

\`\`\`c
// Code comment with hash must not split markdown headings
#define PIN_SPI_SCK 5
# Not a heading inside fenced block
\`\`\`

### Power Rails

3V3 LDO feeds VDDA and VDDIO.
`;

describe("archive unpacker safety and formats", () => {
  it("extracts valid .zip and .tar.gz archives while skipping OS junk", async () => {
    const destZip = makeTempDir("archive-zip-");
    const zipBytes = zipSync({
      "sdk/hal_spi.h": strToU8(SAMPLE_HAL_SPI_H),
      "__MACOSX/._hal_spi.h": strToU8("junk"),
      ".DS_Store": strToU8("junk"),
      ".git/HEAD": strToU8("ref: refs/heads/main"),
      "nested/Thumbs.db": strToU8("junk"),
    });

    const zipRes = await extractArchiveSafe(Buffer.from(zipBytes), "sdk.zip", destZip);
    expect(zipRes.extractedFiles).toEqual(["sdk/hal_spi.h"]);
    expect(zipRes.skippedJunk).toBe(4);
    expect(fs.existsSync(path.join(destZip, "sdk/hal_spi.h"))).toBe(true);
    expect(fs.existsSync(path.join(destZip, ".DS_Store"))).toBe(false);

    const srcTarDir = makeTempDir("tar-src-");
    const destTar = makeTempDir("archive-tar-");
    fs.mkdirSync(path.join(srcTarDir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(srcTarDir, "notes/pinout.md"), "# Pinout\nPA5\n", "utf8");
    fs.writeFileSync(path.join(srcTarDir, "notes/empty.txt"), "", "utf8");
    fs.writeFileSync(path.join(srcTarDir, ".DS_Store"), "junk", "utf8");

    const tgzPath = path.join(makeTempDir("tar-file-"), "pack.tar.gz");
    await tar.c({ gzip: true, file: tgzPath, cwd: srcTarDir }, ["notes", ".DS_Store"]);

    const tarRes = await extractArchiveSafe(tgzPath, "pack.tar.gz", destTar);
    expect(tarRes.extractedFiles).toContain("notes/pinout.md");
    expect(tarRes.extractedFiles).toContain("notes/empty.txt");
    expect(tarRes.skippedJunk).toBe(1);
    expect(fs.readFileSync(path.join(destTar, "notes/pinout.md"), "utf8")).toBe("# Pinout\nPA5\n");
  });

  it("rejects zip-slip traversal, drive paths, escaping symlinks, and zip bombs", async () => {
    const dest = makeTempDir("archive-reject-");

    const badTraversalZip = Buffer.from(
      zipSync({ "../outside.txt": strToU8("pwn") }),
    );
    await expect(extractArchiveSafe(badTraversalZip, "evil.zip", dest)).rejects.toThrow(
      /traversal/i,
    );

    const badAbsZip = Buffer.from(
      zipSync({ "/etc/passwd": strToU8("pwn") }),
    );
    await expect(extractArchiveSafe(badAbsZip, "abs.zip", dest)).rejects.toThrow(
      /absolute/i,
    );

    const badDriveZip = Buffer.from(
      zipSync({ "C:\\Windows\\evil.txt": strToU8("pwn") }),
    );
    await expect(extractArchiveSafe(badDriveZip, "drive.zip", dest)).rejects.toThrow(
      /drive/i,
    );

    const manyFilesZip = Buffer.from(
      zipSync({
        "a.txt": strToU8("1"),
        "b.txt": strToU8("2"),
        "c.txt": strToU8("3"),
      }),
    );
    await expect(
      extractArchiveSafe(manyFilesZip, "many.zip", dest, { maxFiles: 2 }),
    ).rejects.toThrow(/maxFiles/i);

    const bigFileZip = Buffer.from(
      zipSync({ "big.txt": strToU8("x".repeat(500)) }),
    );
    await expect(
      extractArchiveSafe(bigFileZip, "big.zip", dest, { maxFileBytes: 100 }),
    ).rejects.toThrow(/maxFileBytes/i);

    const totalBombZip = Buffer.from(
      zipSync({
        "f1.txt": strToU8("a".repeat(80)),
        "f2.txt": strToU8("b".repeat(80)),
      }),
    );
    await expect(
      extractArchiveSafe(totalBombZip, "total.zip", dest, { maxTotalBytes: 120 }),
    ).rejects.toThrow(/maxTotalBytes/i);

    const tarSymlinkSrc = makeTempDir("tar-sym-src-");
    fs.symlinkSync("../../outside_secret", path.join(tarSymlinkSrc, "escape-link"));
    const evilTarPath = path.join(makeTempDir("tar-sym-out-"), "symlink.tar");
    await tar.c({ file: evilTarPath, cwd: tarSymlinkSrc }, ["escape-link"]);

    await expect(extractArchiveSafe(evilTarPath, "symlink.tar", dest)).rejects.toThrow(
      /symlink/i,
    );

    const escapingZipSymlink = Buffer.from(
      zipSync({
        escape: [strToU8("../../outside.txt"), { attrs: 0o120777 << 16 }],
      }),
    );
    await expect(extractArchiveSafe(escapingZipSymlink, "sym.zip", dest)).rejects.toThrow(
      /symlink/i,
    );

    const header = new tar.Header({
      path: "../tar-escape.txt",
      size: 3,
      mode: 0o644,
    });
    header.encode();
    const bodyBlock = Buffer.alloc(512);
    bodyBlock.write("pwn");
    const eofBlock = Buffer.alloc(1024);
    const traversalTarBuf = Buffer.concat([header.block!, bodyBlock, eofBlock]);
    await expect(extractArchiveSafe(traversalTarBuf, "evil.tar", dest)).rejects.toThrow(
      /traversal/i,
    );
  });

  it("emits clear warnings on unsupported archives (.rar, .7z, .bz2, .xz)", async () => {
    expect(isSupportedArchive("vendor_sdk.zip")).toBe(true);
    expect(isSupportedArchive("vendor_sdk.tar.gz")).toBe(true);
    expect(isSupportedArchive("vendor_sdk.tgz")).toBe(true);
    expect(isSupportedArchive("vendor_sdk.tar")).toBe(true);

    expect(isUnsupportedArchive("vendor_sdk.rar")).toBe(true);
    expect(isUnsupportedArchive("vendor_sdk.7z")).toBe(true);
    expect(isUnsupportedArchive("vendor_sdk.tar.bz2")).toBe(true);
    expect(isUnsupportedArchive("vendor_sdk.tar.xz")).toBe(true);
    expect(isUnsupportedArchive("notes.md")).toBe(false);

    const dest = makeTempDir("archive-rar-");
    const res = await extractArchiveSafe(Buffer.from("Rar!"), "vendor_sdk.rar", dest);
    expect(res.extractedFiles).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toMatch(/unsupported archive/i);
    expect(res.warnings[0]).toContain("vendor_sdk.rar");
  });

  it("strips supported archive suffixes case-insensitively with clean empty-basename fallback", () => {
    expect(DEFAULT_ARCHIVE_LIMITS.maxDepth).toBe(4);
    expect(stripArchiveExtension("Firmware/HAL_Drivers.zip")).toBe("Firmware/HAL_Drivers");
    expect(stripArchiveExtension("SVD/chip.TAR.GZ")).toBe("SVD/chip");
    expect(stripArchiveExtension("pack.TgZ")).toBe("pack");
    expect(stripArchiveExtension("bundle.Tar")).toBe("bundle");
    expect(stripArchiveExtension(".zip")).toBe(".zip");
    expect(stripArchiveExtension("Docs/.tar.gz")).toBe("Docs/.tar.gz");
    expect(stripArchiveExtension("Docs/...zip")).toBe("Docs/...zip");
    expect(stripArchiveExtension("plain/file.txt")).toBe("plain/file.txt");
  });
});

describe("rule-based classifier and peripheral detection", () => {
  it("detects embedded peripherals cleanly without substring false positives", () => {
    expect(detectPeripheral("Drivers/Inc/stm32f4xx_hal_spi.h")).toBe("SPI");
    expect(detectPeripheral("src/lpuart1_driver.c")).toBe("LPUART");
    expect(detectPeripheral("src/usart2_dma.c")).toBe("USART");
    expect(detectPeripheral("src/fdcan_bus.c")).toBe("FDCAN");
    expect(detectPeripheral("src/WiFiClient.cpp")).toBe("WIFI");
    expect(detectPeripheral("inc/regs.h", "GPIOA_MODER")).toBe("GPIO");
    expect(detectPeripheral("src/hal.c", "HAL_SPI_TransmitReceive_DMA")).toBe("SPI");
    expect(detectPeripheral("src/method.c", "scan_timeout_check")).toBeNull();
  });

  it("classifies PDF subtypes and asset categories deterministically", () => {
    expect(classifyPdfSubtype("STM32F407VG_Datasheet.pdf")).toBe("datasheet");
    expect(classifyPdfSubtype("RM0090_Reference_Manual.pdf")).toBe("reference_manual");
    expect(classifyPdfSubtype("board_schematic_revB.pdf")).toBe("schematic");
    expect(classifyPdfSubtype("ES0182_Silicon_Errata.pdf")).toBe("errata");
    expect(classifyPdfSubtype("AN4031_App_Note.pdf")).toBe("app_note");
    expect(classifyPdfSubtype("readme_overview.pdf")).toBe("general");

    expect(classifyFile("Debug/main.o").category).toBe("ignore");
    expect(classifyFile("__MACOSX/._foo.h").category).toBe("ignore");
    expect(classifyFile("svd/chip.xml", "<device><peripherals></peripherals></device>").category).toBe(
      "svd",
    );
    expect(classifyFile("config/settings.xml", "<project><name>foo</name></project>").category).toBe(
      "ignore",
    );
    expect(classifyFile("examples/SPI_DMA/README.md").category).toBe("example");
    expect(classifyFile("src/app.c", "int main(void) { return 0; }").category).toBe("example");
    expect(classifyFile("Drivers/hal/hal_spi.c", "int main(void) { return 0; }").category).toBe(
      "sdk",
    );
    expect(classifyFile("docs/pinout.csv").category).toBe("note");

    const unknown = classifyFile("assets/logo.png");
    expect(unknown.category).toBe("ignore");
    expect(unknown.confidence).toBe("low");
  });
});

describe("structural C, SVD, examples, and note parsers", () => {
  it("parses C/C++ macros, typedef structs/enums, and qualified functions with Doxygen", () => {
    const longStructLines = Array.from({ length: 35 }, (_, idx) => `  uint32_t field_${idx};`).join(
      "\n",
    );
    const code = `${SAMPLE_HAL_SPI_H}
typedef struct {
${longStructLines}
} LargeConfig_t;

IRAM_ATTR static inline uint32_t esp_spi_read_reg(uint32_t reg) {
  return reg;
}

#define __HAL_SPI_ENABLE_IT(__HANDLE__, __INT__) \\
  ((__HANDLE__)->CR2 |= (__INT__))

typedef void (*spi_xfer_cb_t)(int status);
uint8_t *spi_get_rx_buffer(void);
`;
    const syms = parseCSymbols(code, "sdk/hal_spi.h");
    const names = syms.map((s) => s.name);

    expect(names).not.toContain("__STM32F4XX_HAL_SPI_H");
    expect(names).toContain("SPI_MODE_MASTER");
    expect(names).toContain("HAL_StatusTypeDef");
    expect(names).toContain("SPI_InitTypeDef");
    expect(names).toContain("HAL_SPI_Init");
    expect(names).toContain("HAL_SPI_TransmitReceive_DMA");
    expect(names).toContain("__HAL_SPI_ENABLE");
    expect(names).toContain("HAL_SPI_TxRxCpltCallback");
    expect(names).toContain("LargeConfig_t");
    expect(names).toContain("esp_spi_read_reg");
    expect(names).toContain("__HAL_SPI_ENABLE_IT");
    expect(names).toContain("spi_xfer_cb_t");
    expect(names).toContain("spi_get_rx_buffer");

    const initStruct = syms.find((s) => s.name === "SPI_InitTypeDef");
    expect(initStruct?.kind).toBe("struct");
    expect(initStruct?.docComment).toContain("SPI Configuration Structure definition");
    expect(initStruct?.peripheral).toBe("SPI");

    const statusEnum = syms.find((s) => s.name === "HAL_StatusTypeDef");
    expect(statusEnum?.kind).toBe("enum");

    const dmaFn = syms.find((s) => s.name === "HAL_SPI_TransmitReceive_DMA");
    expect(dmaFn?.kind).toBe("function");
    expect(dmaFn?.docComment).toContain("Transmit and receive");
    expect(dmaFn?.startLine).toBeGreaterThan(20);
    expect(dmaFn?.endLine).toBeGreaterThanOrEqual(dmaFn?.startLine ?? 0);

    const large = syms.find((s) => s.name === "LargeConfig_t");
    const previewLines = large?.bodyPreview?.split("\n") ?? [];
    expect(previewLines.length).toBeLessThanOrEqual(31);
    expect(large?.bodyPreview).toContain("...");

    const espFn = syms.find((s) => s.name === "esp_spi_read_reg");
    expect(espFn?.kind).toBe("function");
    expect(espFn?.peripheral).toBe("SPI");
  });

  it("parses CMSIS-SVD registers, derivedFrom inheritance, and all 3 field formats", () => {
    const regs = parseSvdRegisters(SAMPLE_SVD_XML);
    expect(regs).toHaveLength(2);

    const spi1Cr1 = regs.find((r) => r.peripheral === "SPI1" && r.registerName === "CR1");
    const spi2Cr1 = regs.find((r) => r.peripheral === "SPI2" && r.registerName === "CR1");

    expect(spi1Cr1).toBeDefined();
    expect(spi1Cr1?.description).toBe("SPI control register 1");
    expect(spi1Cr1?.sizeBits).toBe(32);
    expect(spi1Cr1?.fields).toEqual([
      { name: "BR", bitOffset: 3, bitWidth: 3, access: "read-write", description: "Baud rate control" },
      { name: "SPE", bitOffset: 6, bitWidth: 1, access: "read-write", description: "SPI enable" },
      { name: "DFF", bitOffset: 11, bitWidth: 1, access: "read-write", description: "Data frame format" },
    ]);

    expect(spi2Cr1).toBeDefined();
    expect(spi2Cr1?.addressOffset).toBe("0x00");
    expect(spi2Cr1?.fields).toEqual(spi1Cr1?.fields);
  });

  it("splits Markdown headings while ignoring fenced code blocks and keeps CSV notes intact", () => {
    const mdSections = parseNoteSections(SAMPLE_PINOUT_MD, "notes/board_pinout.md");
    expect(mdSections.map((s) => s.heading)).toEqual([
      "Board Pinout Notes",
      "SPI1 Bus Signals",
      "Power Rails",
    ]);
    expect(mdSections.map((s) => s.level)).toEqual([1, 2, 3]);
    expect(mdSections[1]?.content).toContain("# Not a heading inside fenced block");
    expect(mdSections[1]?.startLine).toBe(5);
    expect(mdSections[2]?.startLine).toBe(15);

    const csvSections = parseNoteSections("pin,signal\nPA5,SPI1_SCK\n", "notes/pinmap.csv");
    expect(csvSections).toHaveLength(1);
    expect(csvSections[0]?.heading).toBe("pinmap.csv");
    expect(csvSections[0]?.content).toContain("PA5,SPI1_SCK");
  });

  it("scans and groups example directories with tags and driver calls", () => {
    const exRoot = makeTempDir("scan-examples-");
    const nestedDir = path.join(exRoot, "SPI", "SPI_DMA", "Src");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(exRoot, "SPI", "SPI_DMA", "README.md"), SAMPLE_EXAMPLE_README);
    fs.writeFileSync(path.join(nestedDir, "main.c"), SAMPLE_EXAMPLE_MAIN_C);

    const examples = scanExamples(exRoot, "chip:stm32f407");
    expect(examples).toHaveLength(1);
    expect(examples[0]?.relDir).toBe("SPI/SPI_DMA");
    expect(examples[0]?.peripheral).toBe("SPI");
    expect(examples[0]?.tags).toEqual(expect.arrayContaining(["SPI", "DMA"]));
    expect(examples[0]?.summary).toContain("HAL_SPI_TransmitReceive_DMA");

    const flatExRoot = makeTempDir("scan-flat-examples-");
    fs.writeFileSync(path.join(flatExRoot, "main.c"), SAMPLE_EXAMPLE_MAIN_C);
    fs.writeFileSync(path.join(flatExRoot, "README.md"), SAMPLE_EXAMPLE_README);
    const flatExamples = scanExamples(flatExRoot, "chip:stm32f407");
    expect(flatExamples).toHaveLength(1);
    expect(flatExamples[0]?.relDir).toBe(".");
    expect(flatExamples[0]?.peripheral).toBe("SPI");
  });
});

describe("end-to-end IngestionManager, VaultIndexer, incremental reindex, and asset mutations", () => {
  it("stages .zip + .rar, filters junk, auto-classifies, commits, indexes, and stays incremental", async () => {
    const vaultDir = makeTempDir("vault-e2e-");
    const vault = new VaultManager(vaultDir);
    vault.createSharedPack({
      kind: "chip",
      slug: "stm32f407",
      name: "STM32F407VG",
    });

    const db = new VaultDb(vault.dbPath);
    try {
      const ingestion = new IngestionManager(vault, db);

      const zipBuffer = Buffer.from(
        zipSync({
          "Drivers/STM32F4xx_HAL_Driver/Inc/stm32f4xx_hal_spi.h": strToU8(SAMPLE_HAL_SPI_H),
          "svd/STM32F407.svd": strToU8(SAMPLE_SVD_XML),
          "examples/SPI_DMA/main.c": strToU8(SAMPLE_EXAMPLE_MAIN_C),
          "examples/SPI_DMA/README.md": strToU8(SAMPLE_EXAMPLE_README),
          "notes/board_pinout.md": strToU8(SAMPLE_PINOUT_MD),
          "pdfs/STM32F407VG_Datasheet.pdf": strToU8("%PDF-1.4 stub"),
          "__MACOSX/._hal_spi.h": strToU8("apple-double"),
          "Debug/stm32f4xx_hal_spi.o": strToU8("elf-object"),
          "misc/custom.cfg": strToU8("baud=115200"),
        }),
      );

      const batch = await ingestion.stageFiles([
        { name: "stm32f407_bundle.zip", content: zipBuffer },
        { name: "legacy_docs.rar", content: Buffer.from("Rar!stub") },
      ]);

      expect(batch.archiveCount).toBe(1);
      expect(batch.warnings.some((w) => /legacy_docs\.rar/i.test(w))).toBe(true);
      expect(batch.warnings.some((w) => /junk/i.test(w))).toBe(true);

      const byRel = new Map(batch.items.map((item) => [item.relPath, item]));
      expect(byRel.get("Drivers/STM32F4xx_HAL_Driver/Inc/stm32f4xx_hal_spi.h")?.category).toBe(
        "sdk",
      );
      expect(byRel.get("svd/STM32F407.svd")?.category).toBe("svd");
      expect(byRel.get("examples/SPI_DMA/main.c")?.category).toBe("example");
      expect(byRel.get("examples/SPI_DMA/README.md")?.category).toBe("example");
      expect(byRel.get("notes/board_pinout.md")?.category).toBe("note");
      const pdfItem = byRel.get("pdfs/STM32F407VG_Datasheet.pdf");
      expect(pdfItem?.category).toBe("pdf");
      expect(pdfItem?.pdfSubtype).toBe("datasheet");

      const ignoredByRel = new Map(batch.ignoredItems.map((item) => [item.relPath, item]));
      expect(ignoredByRel.get("Debug/stm32f4xx_hal_spi.o")?.confidence).toBe("high");
      const customCfg = ignoredByRel.get("misc/custom.cfg");
      expect(customCfg?.confidence).toBe("low");

      const commitResult = ingestion.commitBatch(batch.batchId, {
        packKind: "chip",
        packSlug: "stm32f407",
        overrides: customCfg
          ? { [customCfg.id]: { category: "note", relPath: "custom.txt" } }
          : undefined,
      });

      expect(commitResult.packId).toBe("chip:stm32f407");
      expect(commitResult.importedCount).toBe(7);
      expect(commitResult.skippedCount).toBe(1);
      expect(fs.existsSync(path.join(ingestion.stagingRoot, batch.batchId))).toBe(false);

      expect(
        db.searchSymbols({ query: "HAL_SPI_TransmitReceive_DMA", packIds: ["chip:stm32f407"] }),
      ).toHaveLength(1);
      expect(
        db.searchRegisters({ query: "SPI2 CR1", packIds: ["chip:stm32f407"] }),
      ).toHaveLength(1);
      expect(
        db.searchExamples({ query: "SPI_DMA", packIds: ["chip:stm32f407"] }),
      ).toHaveLength(1);
      expect(
        db.searchNoteSections({ query: "VDDA VDDIO", packIds: ["chip:stm32f407"] }),
      ).toHaveLength(1);
      expect(
        db.searchNoteSections({ query: "115200", packIds: ["chip:stm32f407"] }),
      ).toHaveLength(1);

      const pdfAsset = db.getAssetByPath("chip:stm32f407", "pdfs/STM32F407VG_Datasheet.pdf");
      expect(pdfAsset?.pdfSubtype).toBe("datasheet");

      const indexer = new VaultIndexer(vault, db);
      const unchangedRun = indexer.indexPack("chip", "stm32f407");
      expect(unchangedRun.indexedAssets).toBe(0);
      expect(unchangedRun.skippedAssets).toBe(7);

      const pinoutAbs = vault.categoryDir("chip", "stm32f407", "note");
      const pinoutFile = path.join(pinoutAbs, "board_pinout.md");
      fs.writeFileSync(
        pinoutFile,
        `${SAMPLE_PINOUT_MD}\n### CAN Transceiver\n\nTJA1051 standby pin on PB12.\n`,
        "utf8",
      );

      const modifiedRun = indexer.indexPack("chip", "stm32f407");
      expect(modifiedRun.indexedAssets).toBe(1);
      expect(modifiedRun.skippedAssets).toBe(6);
      expect(
        db.searchNoteSections({ query: "TJA1051", packIds: ["chip:stm32f407"] }),
      ).toHaveLength(1);

      fs.rmSync(path.join(pinoutAbs, "custom.txt"));
      const deletedRun = indexer.indexPack("chip", "stm32f407");
      expect(deletedRun.removedAssets).toBe(1);
      expect(
        db.searchNoteSections({ query: "115200", packIds: ["chip:stm32f407"] }),
      ).toEqual([]);

      db.checkFtsIntegrity();
    } finally {
      db.close();
    }
  });

  it("reclassifies assets between categories/packs, deletes assets atomically, and indexes project localAssets", async () => {
    const vaultDir = makeTempDir("vault-mutate-");
    const localDir = makeTempDir("local-ws-");
    const vault = new VaultManager(vaultDir);
    vault.createSharedPack({ kind: "chip", slug: "nrf52840", name: "nRF52840" });
    vault.createSharedPack({ kind: "component", slug: "bme280", name: "BME280" });

    fs.mkdirSync(path.join(localDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(localDir, "src/sensor_app.c"),
      "/// Reads BME280 pressure\nvoid read_bme280(void);\n",
      "utf8",
    );
    vault.createProject({
      slug: "weather-station",
      name: "Weather Station",
      uses: { chips: ["nrf52840"], components: ["bme280"] },
      workspacePath: localDir,
      localAssets: { sdk: [path.join(localDir, "src")] },
    });

    const db = new VaultDb(vault.dbPath);
    try {
      const ingestion = new IngestionManager(vault, db);

      const staged = await ingestion.stageFiles([
        { name: "bme280_guide.md", content: Buffer.from("# BME280 Setup\nConnect I2C SDA/SCL.\n") },
        { name: "discard_me.txt", content: Buffer.from("temporary") },
      ]);
      expect(staged.items).toHaveLength(2);

      const stagedDiscard = await ingestion.stageFiles([
        { name: "temp.txt", content: Buffer.from("nope") },
      ]);
      ingestion.discardBatch(stagedDiscard.batchId);
      expect(fs.existsSync(path.join(ingestion.stagingRoot, stagedDiscard.batchId))).toBe(false);

      ingestion.commitBatch(staged.batchId, {
        packKind: "chip",
        packSlug: "nrf52840",
      });

      expect(
        db.searchNoteSections({ query: "BME280", packIds: ["chip:nrf52840"] }),
      ).toHaveLength(1);

      const moved = reclassifyVaultAsset(vault, db, {
        packId: "chip:nrf52840",
        relPath: "notes/bme280_guide.md",
        targetCategory: "note",
        targetPackId: "component:bme280",
        targetRelPath: "setup_guide.md",
      });
      expect(moved.asset.packId).toBe("component:bme280");
      expect(moved.asset.relPath).toBe("notes/setup_guide.md");
      expect(
        fs.existsSync(path.join(vault.categoryDir("chip", "nrf52840", "note"), "bme280_guide.md")),
      ).toBe(false);
      expect(
        fs.existsSync(path.join(vault.categoryDir("component", "bme280", "note"), "setup_guide.md")),
      ).toBe(true);
      expect(
        db.searchNoteSections({ query: "BME280", packIds: ["chip:nrf52840"] }),
      ).toEqual([]);
      expect(
        db.searchNoteSections({ query: "BME280", packIds: ["component:bme280"] }),
      ).toHaveLength(1);

      const del = deleteVaultAsset(vault, db, {
        packId: "chip:nrf52840",
        relPath: "notes/discard_me.txt",
      });
      expect(del.deleted).toBe(true);
      expect(
        fs.existsSync(path.join(vault.categoryDir("chip", "nrf52840", "note"), "discard_me.txt")),
      ).toBe(false);
      expect(
        db.searchNoteSections({ query: "temporary", packIds: ["chip:nrf52840"] }),
      ).toEqual([]);

      const allRes = new VaultIndexer(vault, db).indexAll();
      expect(allRes.packs).toHaveLength(3);
      expect(
        db.searchSymbols({ query: "read_bme280", packIds: ["project:weather-station"] }),
      ).toHaveLength(1);

      const localTreeBatch = await ingestion.stageLocalPath(path.join(localDir, "src"));
      expect(localTreeBatch.items.some((i) => i.relPath === "sensor_app.c")).toBe(true);
      ingestion.discardBatch(localTreeBatch.batchId);

      const localZipPath = path.join(makeTempDir("local-zip-"), "bundle.zip");
      fs.writeFileSync(
        localZipPath,
        Buffer.from(zipSync({ "examples/uart_demo/main.c": strToU8("int main(void){ HAL_UART_Init(0); }") })),
      );
      const localZipBatch = await ingestion.stageLocalPath(localZipPath);
      expect(localZipBatch.archiveCount).toBe(1);
      const committedEx = ingestion.commitBatch(localZipBatch.batchId, {
        packKind: "chip",
        packSlug: "nrf52840",
      });
      expect(committedEx.importedCount).toBe(1);
      expect(db.searchExamples({ query: "uart_demo", packIds: ["chip:nrf52840"] })).toHaveLength(1);

      const movedToNote = reclassifyVaultAsset(vault, db, {
        packId: "chip:nrf52840",
        relPath: "examples/uart_demo/main.c",
        targetCategory: "note",
        targetRelPath: "uart_demo_snippet.md",
      });
      expect(movedToNote.asset.category).toBe("note");
      expect(db.searchExamples({ query: "uart_demo", packIds: ["chip:nrf52840"] })).toEqual([]);

      const expiredIngestion = new IngestionManager(vault, db, { batchTtlMs: -1 });
      await expiredIngestion.stageFiles([{ name: "stale.md", content: Buffer.from("# stale") }]);
      const expiredCount = expiredIngestion.cleanupExpiredBatches();
      expect(expiredCount).toBeGreaterThanOrEqual(1);

      db.checkFtsIntegrity();
    } finally {
      db.close();
    }
  });

  it("recursively unpacks nested .zip and .tar.gz archives without filename collisions and indexes all assets", async () => {
    const vaultDir = makeTempDir("vault-nested-");
    const vault = new VaultManager(vaultDir);
    vault.createSharedPack({
      kind: "chip",
      slug: "stm32h743",
      name: "STM32H743",
    });

    const svdSrcDir = makeTempDir("nested-svd-src-");
    const svdXml = `<?xml version="1.0" encoding="utf-8"?>
<device>
  <name>STM32H743</name>
  <size>32</size>
  <peripherals>
    <peripheral>
      <name>USART1</name>
      <baseAddress>0x40011000</baseAddress>
      <registers>
        <register>
          <name>ISR</name>
          <description>Interrupt and status register</description>
          <addressOffset>0x1C</addressOffset>
          <access>read-only</access>
        </register>
      </registers>
    </peripheral>
  </peripherals>
</device>`;
    fs.writeFileSync(path.join(svdSrcDir, "STM32H743.svd"), svdXml, "utf8");
    const chipTgzPath = path.join(makeTempDir("nested-svd-tgz-"), "chip.tar.gz");
    await tar.c({ gzip: true, file: chipTgzPath, cwd: svdSrcDir }, ["STM32H743.svd"]);

    const halDriversZip = zipSync({
      "stm32h7xx_hal_spi.h": strToU8(
        "typedef enum { HAL_OK = 0 } HAL_StatusTypeDef;\nHAL_StatusTypeDef HAL_H7_SPI_Init(void *hspi);\n",
      ),
    });
    const spiDemoZip = zipSync({
      "main.c": strToU8(
        "/** @brief H7 SPI demo */\nint main(void) { HAL_H7_SPI_Init(0); return 0; }\n",
      ),
    });
    const uartDemoZip = zipSync({
      "main.c": strToU8(
        "/** @brief H7 UART demo */\nint main(void) { HAL_H7_UART_Init(0); return 0; }\n",
      ),
    });

    const outerVendorZip = Buffer.from(
      zipSync({
        "Firmware/HAL_Drivers.zip": halDriversZip,
        "Examples/SPI_Demo.zip": spiDemoZip,
        "Examples/UART_Demo.zip": uartDemoZip,
        "SVD/chip.tar.gz": new Uint8Array(fs.readFileSync(chipTgzPath)),
        "Docs/legacy.rar": strToU8("Rar!stub"),
      }),
    );

    const db = new VaultDb(vault.dbPath);
    try {
      const ingestion = new IngestionManager(vault, db);
      const batch = await ingestion.stageFiles([
        { name: "stm32h743_vendor.zip", content: outerVendorZip },
      ]);

      expect(batch.archiveCount).toBe(5);
      expect(batch.warnings.some((w) => /legacy\.rar/i.test(w))).toBe(true);
      expect(batch.ignoredItems).toEqual([]);

      const byRel = new Map(batch.items.map((item) => [item.relPath, item]));
      expect(byRel.size).toBe(4);
      expect(byRel.get("Firmware/HAL_Drivers/stm32h7xx_hal_spi.h")?.category).toBe("sdk");
      expect(byRel.get("Examples/SPI_Demo/main.c")?.category).toBe("example");
      expect(byRel.get("Examples/UART_Demo/main.c")?.category).toBe("example");
      expect(byRel.get("SVD/chip/STM32H743.svd")?.category).toBe("svd");

      for (const item of [...batch.items, ...batch.ignoredItems]) {
        expect(item.relPath).not.toMatch(/\.(zip|tar\.gz|tgz|tar|rar)$/i);
      }

      const committed = ingestion.commitBatch(batch.batchId, {
        packKind: "chip",
        packSlug: "stm32h743",
      });
      expect(committed.importedCount).toBe(4);
      expect(committed.skippedCount).toBe(0);

      expect(
        db.searchSymbols({ query: "HAL_H7_SPI_Init", packIds: ["chip:stm32h743"] }),
      ).toHaveLength(1);
      expect(
        db.searchRegisters({ query: "USART1 ISR", packIds: ["chip:stm32h743"] }),
      ).toHaveLength(1);
      expect(
        db.searchExamples({ query: "SPI_Demo", packIds: ["chip:stm32h743"] }),
      ).toHaveLength(1);
      expect(
        db.searchExamples({ query: "UART_Demo", packIds: ["chip:stm32h743"] }),
      ).toHaveLength(1);

      db.checkFtsIntegrity();
    } finally {
      db.close();
    }
  });

  it("unpacks and classifies nested archives encountered inside a local directory", async () => {
    const vaultDir = makeTempDir("vault-local-nested-");
    const localDir = makeTempDir("local-nested-dir-");
    const vault = new VaultManager(vaultDir);
    vault.createSharedPack({ kind: "chip", slug: "l476", name: "STM32L476" });

    fs.mkdirSync(path.join(localDir, "Drivers"), { recursive: true });
    fs.mkdirSync(path.join(localDir, "Docs"), { recursive: true });
    const innerZipPath = path.join(localDir, "Drivers", "L4_HAL.zip");
    fs.writeFileSync(
      innerZipPath,
      zipSync({
        "hal_i2c.h": strToU8("void HAL_L4_I2C_Init(void);\n"),
        "Examples/I2C_Scan/main.c": strToU8("int main(void) { HAL_L4_I2C_Init(); return 0; }\n"),
      }),
    );
    fs.writeFileSync(path.join(localDir, "Docs", "notes.md"), "# L4 Notes\nI2C pullups.\n", "utf8");
    fs.writeFileSync(path.join(localDir, "Docs", "old.rar"), "Rar!stub", "utf8");

    const db = new VaultDb(vault.dbPath);
    try {
      const ingestion = new IngestionManager(vault, db);
      const batch = await ingestion.stageLocalPath(localDir);

      expect(batch.archiveCount).toBe(1);
      expect(batch.warnings.some((w) => /old\.rar/i.test(w))).toBe(true);
      expect(batch.ignoredItems).toEqual([]);

      const byRel = new Map(batch.items.map((item) => [item.relPath, item]));
      expect(byRel.get("Drivers/L4_HAL/hal_i2c.h")?.category).toBe("sdk");
      expect(byRel.get("Drivers/L4_HAL/Examples/I2C_Scan/main.c")?.category).toBe("example");
      expect(byRel.get("Docs/notes.md")?.category).toBe("note");
      expect(fs.existsSync(innerZipPath)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("enforces max nesting depth with a clear warning and without staging deeper archives", async () => {
    const vaultDir = makeTempDir("vault-maxdepth-");
    const vault = new VaultManager(vaultDir);

    const level2Zip = zipSync({ "deep.md": strToU8("# Too Deep") });
    const level1Zip = zipSync({
      "mid.md": strToU8("# Mid Level"),
      "level2.zip": level2Zip,
    });
    const level0Zip = Buffer.from(
      zipSync({
        "top.md": strToU8("# Top Level"),
        "level1.zip": level1Zip,
      }),
    );

    const db = new VaultDb(vault.dbPath);
    try {
      const ingestion = new IngestionManager(vault, db, {
        archiveLimits: { maxDepth: 2 },
      });
      const batch = await ingestion.stageFiles([{ name: "level0.zip", content: level0Zip }]);

      expect(batch.archiveCount).toBe(2);
      expect(batch.items.map((i) => i.relPath).sort()).toEqual(["level1/mid.md", "top.md"]);
      expect(batch.ignoredItems).toEqual([]);
      expect(
        batch.warnings.some((w) => w.includes("level1/level2.zip") && /\b2\b/.test(w)),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("enforces shared recursive maxFiles and maxTotalBytes budgets across sibling nested archives and cleans up staging", async () => {
    const vaultDir = makeTempDir("vault-budget-");
    const vault = new VaultManager(vaultDir);

    const fileBombOuter = Buffer.from(
      zipSync({
        "first.zip": zipSync({ "a.txt": strToU8("a"), "b.txt": strToU8("b") }),
        "second.zip": zipSync({ "c.txt": strToU8("c"), "d.txt": strToU8("d") }),
      }),
    );

    const byteBombOuter = Buffer.from(
      zipSync({
        "first.zip": zipSync({ "a.txt": strToU8("a".repeat(1500)) }),
        "second.zip": zipSync({ "b.txt": strToU8("b".repeat(1500)) }),
      }),
    );

    const db = new VaultDb(vault.dbPath);
    try {
      const fileLimited = new IngestionManager(vault, db, {
        archiveLimits: { maxFiles: 3 },
      });
      await expect(
        fileLimited.stageFiles([{ name: "file_bomb.zip", content: fileBombOuter }]),
      ).rejects.toThrow(/maxFiles/i);
      expect(fs.readdirSync(fileLimited.stagingRoot)).toEqual([]);

      const byteLimited = new IngestionManager(vault, db, {
        archiveLimits: { maxTotalBytes: 2500 },
      });
      await expect(
        byteLimited.stageFiles([{ name: "byte_bomb.zip", content: byteBombOuter }]),
      ).rejects.toThrow(/maxTotalBytes/i);
      expect(fs.readdirSync(byteLimited.stagingRoot)).toEqual([]);
    } finally {
      db.close();
    }
  });
});
