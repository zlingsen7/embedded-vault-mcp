import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { WorkspaceLinkConfigSchema } from "../src/domain/types.js";
import type { StagedBatch } from "../src/ingest/pipeline.js";
import { createPanelServer, startPanelServer } from "../src/panel/server.js";
import { VaultDb } from "../src/storage/db.js";
import { VaultManager } from "../src/vault/layout.js";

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
    if (fn) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function startTestServer(): Promise<{
  baseUrl: string;
  vaultDir: string;
  vault: VaultManager;
  db: VaultDb;
}> {
  const vaultDir = makeTempDir("panel-api-vault-");
  const vault = new VaultManager(vaultDir);
  vault.ensureLayout();
  const db = new VaultDb(vault.dbPath);
  const { server, close } = createPanelServer({ vault, db });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric server port");
  }

  cleanups.push(async () => {
    await close();
    db.close();
  });

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    vaultDir,
    vault,
    db,
  };
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; data: T }> {
  const res = await fetch(url, init);
  const text = await res.text();
  const data = (text ? JSON.parse(text) : null) as T;
  return { status: res.status, data };
}

async function httpGetRaw(
  targetUrl: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(targetUrl, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}

const HAL_SPI_HEADER = `/*
 * Copyright (c) 2024 STMicroelectronics.
 * All rights reserved.
 * BSD-3-Clause License
 */
#ifndef __HAL_SPI_H
#define __HAL_SPI_H

#define SPI_BAUDRATEPRESCALER_8 (0x00000010U)

/**
 * @brief Initialize SPI peripheral.
 */
int HAL_SPI_Init(void *hspi);

/// Transmit and receive using DMA.
int HAL_SPI_TransmitReceive_DMA(void *hspi, const uint8_t *tx, uint8_t *rx, uint16_t size) {
  return (int)size;
}
#endif
`;

const CHIP_SVD_XML = `<?xml version="1.0" encoding="utf-8"?>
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
              <description>Baud rate divider</description>
              <lsb>3</lsb>
              <msb>5</msb>
            </field>
            <field>
              <name>SPE</name>
              <description>SPI enable</description>
              <bitOffset>6</bitOffset>
              <bitWidth>1</bitWidth>
            </field>
          </fields>
        </register>
      </registers>
    </peripheral>
  </peripherals>
</device>
`;

const EXAMPLE_MAIN_C = `#include "stm32f4xx_hal_spi.h"
int main(void) {
  HAL_SPI_Init(0);
  return 0;
}
`;

describe("Panel HTTP server and REST API integration", () => {
  it("serves offline static assets and overview metrics cleanly", async () => {
    const { baseUrl, vaultDir } = await startTestServer();

    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    const html = await htmlRes.text();
    expect(html).toContain("Embedded Vault MCP");
    expect(html).not.toMatch(/https?:\/\//i);

    const cssRes = await fetch(`${baseUrl}/styles.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");

    const jsRes = await fetch(`${baseUrl}/app.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("application/javascript");
    const jsText = await jsRes.text();
    expect(jsText).not.toMatch(/innerHTML/i);
    const reviewRes = await fetch(`${baseUrl}/metadata-review.js`);
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.headers.get("content-type")).toContain("application/javascript");
    expect(await reviewRes.text()).toContain("createMetadataReview");

    const missingStatic = await fetch(`${baseUrl}/../../package.json`);
    expect(missingStatic.status).toBe(404);

    const overview = await fetchJson<{
      vaultDir: string;
      manifest: { version: number; chips: Record<string, unknown> };
      stats: { assets: number; symbols: number };
      dbSizeBytes: number;
      schemaTokenEstimate: number;
    }>(`${baseUrl}/api/overview`);
    expect(overview.status).toBe(200);
    expect(overview.data.vaultDir).toBe(vaultDir);
    expect(overview.data.manifest.version).toBe(1);
    expect(overview.data.stats.assets).toBe(0);
    expect(overview.data.dbSizeBytes).toBeGreaterThan(0);
    expect(overview.data.schemaTokenEstimate).toBeGreaterThan(200);
    expect(overview.data.schemaTokenEstimate).toBeLessThan(700);
  });

  it("executes the full CRUD, multipart zip ingestion, note editing, reclassification, MCP query isolation, config sync, and cleanup lifecycle", async () => {
    const { baseUrl, vaultDir, vault, db } = await startTestServer();
    const workspaceDir = makeTempDir("panel-drone-ws-");

    const chip1 = await fetchJson<{ pack: { slug: string; kind: string } }>(`${baseUrl}/api/shared`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "chip",
        slug: "stm32f407",
        name: "STM32F407VG",
        description: "ARM Cortex-M4 MCU",
      }),
    });
    expect(chip1.status).toBe(201);
    expect(chip1.data.pack.slug).toBe("stm32f407");

    const chip2 = await fetchJson(`${baseUrl}/api/shared`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "chip", slug: "nrf52840", name: "nRF52840" }),
    });
    expect(chip2.status).toBe(201);

    const comp1 = await fetchJson(`${baseUrl}/api/shared`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "component", slug: "mpu6050", name: "MPU6050 IMU" }),
    });
    expect(comp1.status).toBe(201);

    const patchComp = await fetchJson<{ pack: { description: string } }>(
      `${baseUrl}/api/shared/component/mpu6050`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ description: "6-axis IMU via I2C" }),
      },
    );
    expect(patchComp.status).toBe(200);
    expect(patchComp.data.pack.description).toBe("6-axis IMU via I2C");

    const projA = await fetchJson<{ project: { slug: string; uses: { chips: string[]; components: string[] } } }>(
      `${baseUrl}/api/projects`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          slug: "drone-fc",
          name: "Drone Flight Controller",
          uses: { chips: ["stm32f407"], components: ["mpu6050"] },
          workspacePath: workspaceDir,
        }),
      },
    );
    expect(projA.status).toBe(201);
    expect(projA.data.project.uses).toEqual({ chips: ["stm32f407"], components: ["mpu6050"] });

    const projB = await fetchJson(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slug: "ble-tag",
        name: "BLE Tag",
        uses: { chips: ["nrf52840"], components: [] },
      }),
    });
    expect(projB.status).toBe(201);

    const zipBytes = zipSync({
      "Drivers/STM32F4xx_HAL_Driver/Inc/stm32f4xx_hal_spi.h": strToU8(HAL_SPI_HEADER),
      "svd/STM32F407.svd": strToU8(CHIP_SVD_XML),
      "examples/SPI_DMA/main.c": strToU8(EXAMPLE_MAIN_C),
      "examples/SPI_DMA/README.md": strToU8("# SPI_DMA\nDMA loopback demo."),
      "notes/chip_errata.md": strToU8("# Chip Errata\n\n## SPI Clock\n\nShared SPI note."),
      "pdfs/STM32F407VG_Datasheet.pdf": strToU8("%PDF-1.4 stub"),
      "__MACOSX/._hal_spi.h": strToU8("junk"),
      "Debug/build.o": strToU8("object"),
    });

    const form = new FormData();
    form.append("files", new Blob([Buffer.from(zipBytes)], { type: "application/zip" }), "stm32_bundle.zip");

    const stagedZipRes = await fetchJson<{
      batchId: string;
      archiveCount: number;
      warnings: string[];
      items: Array<{ id: string; relPath: string; category: string; pdfSubtype?: string; peripheral: string | null }>;
      ignoredItems: Array<{ id: string; relPath: string; category: string }>;
    }>(`${baseUrl}/api/ingest/stage-upload`, {
      method: "POST",
      body: form,
    });
    expect(stagedZipRes.status).toBe(200);
    expect(stagedZipRes.data.archiveCount).toBe(1);
    expect(stagedZipRes.data.ignoredItems.some((i) => i.relPath === "Debug/build.o")).toBe(true);

    const byRel = new Map(stagedZipRes.data.items.map((i) => [i.relPath, i]));
    expect(byRel.get("Drivers/STM32F4xx_HAL_Driver/Inc/stm32f4xx_hal_spi.h")?.category).toBe("sdk");
    expect(byRel.get("Drivers/STM32F4xx_HAL_Driver/Inc/stm32f4xx_hal_spi.h")?.peripheral).toBe("SPI");
    expect(byRel.get("svd/STM32F407.svd")?.category).toBe("svd");
    expect(byRel.get("examples/SPI_DMA/main.c")?.category).toBe("example");
    expect(byRel.get("pdfs/STM32F407VG_Datasheet.pdf")?.pdfSubtype).toBe("datasheet");

    const commitRes = await fetchJson<{ packId: string; importedCount: number; indexResult: { symbolsIndexed: number; registersIndexed: number } }>(
      `${baseUrl}/api/ingest/batches/${stagedZipRes.data.batchId}/commit`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          packKind: "chip",
          packSlug: "stm32f407",
        }),
      },
    );
    expect(commitRes.status).toBe(200);
    expect(commitRes.data.packId).toBe("chip:stm32f407");
    expect(commitRes.data.importedCount).toBe(6);
    expect(commitRes.data.indexResult.symbolsIndexed).toBeGreaterThanOrEqual(3);
    expect(commitRes.data.indexResult.registersIndexed).toBe(1);

    const jsonUpload = await fetchJson<{ batchId: string; items: Array<{ relPath: string }> }>(
      `${baseUrl}/api/ingest/stage-upload`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          files: [{ name: "mpu6050.h", contentBase64: Buffer.from("int mpu_read(void);\n").toString("base64") }],
        }),
      },
    );
    expect(jsonUpload.status).toBe(200);
    const commitComp = await fetchJson<{ importedCount: number }>(
      `${baseUrl}/api/ingest/batches/${jsonUpload.data.batchId}/commit`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ packKind: "component", packSlug: "mpu6050" }),
      },
    );
    expect(commitComp.status).toBe(200);
    expect(commitComp.data.importedCount).toBe(1);

    const localStageDir = makeTempDir("panel-local-stage-");
    fs.writeFileSync(path.join(localStageDir, "temp.md"), "# Temp\nhello\n", "utf8");
    const stagedLocal = await fetchJson<{ batchId: string; items: Array<{ relPath: string }> }>(
      `${baseUrl}/api/ingest/stage-path`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ localPath: localStageDir }),
      },
    );
    expect(stagedLocal.status).toBe(200);
    expect(stagedLocal.data.items.some((i) => i.relPath === "temp.md")).toBe(true);
    const discardRes = await fetchJson<{ discarded: boolean }>(
      `${baseUrl}/api/ingest/batches/${stagedLocal.data.batchId}`,
      { method: "DELETE" },
    );
    expect(discardRes.status).toBe(200);
    expect(discardRes.data.discarded).toBe(true);

    const badNote = await fetchJson<{ error: string }>(`${baseUrl}/api/packs/project:drone-fc/notes`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ relPath: "../escape.md", content: "bad" }),
    });
    expect(badNote.status).toBe(400);

    const putNote = await fetchJson<{
      asset: { relPath: string; category: string };
      noteSections: Array<{ heading: string }>;
    }>(`${baseUrl}/api/packs/project:drone-fc/notes`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        relPath: "board_pinout.md",
        content: "# Drone Board Pinout\n\n## SPI1 Routing\n\nPA5 SCK, PA6 MISO, PA7 MOSI.\n",
      }),
    });
    expect(putNote.status).toBe(200);
    expect(putNote.data.asset.relPath).toBe("notes/board_pinout.md");
    expect(putNote.data.noteSections.map((s) => s.heading)).toContain("SPI1 Routing");

    const editNote = await fetchJson<{ noteSections: Array<{ heading: string }> }>(
      `${baseUrl}/api/packs/project:drone-fc/notes`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          relPath: "notes/board_pinout.md",
          content: "# Drone Board Pinout\n\n## SPI1 Routing\n\nPA5 SCK.\n\n## IMU Bus\n\nI2C1 PB6/PB7.\n",
        }),
      },
    );
    expect(editNote.status).toBe(200);
    expect(editNote.data.noteSections.map((s) => s.heading)).toContain("IMU Bus");

    await fetchJson(`${baseUrl}/api/packs/project:ble-tag/notes`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        relPath: "ble_secret.md",
        content: "# BLE Secret\n\nPrivate key rotation every 10 minutes.\n",
      }),
    });

    const chipAssets = await fetchJson<{
      assets: Array<{ relPath: string; category: string; symbolCount: number; registerCount: number }>;
    }>(`${baseUrl}/api/packs/chip:stm32f407/assets`);
    expect(chipAssets.status).toBe(200);
    const halAsset = chipAssets.data.assets.find((a) =>
      a.relPath.endsWith("stm32f4xx_hal_spi.h"),
    );
    expect(halAsset?.symbolCount).toBeGreaterThanOrEqual(3);
    const svdAsset = chipAssets.data.assets.find((a) => a.relPath.endsWith("STM32F407.svd"));
    expect(svdAsset?.registerCount).toBe(1);

    const halContent = await fetchJson<{
      isBinary: boolean;
      content: string;
      symbols: Array<{ name: string }>;
    }>(
      `${baseUrl}/api/assets/content?packId=${encodeURIComponent("chip:stm32f407")}&relPath=${encodeURIComponent(halAsset!.relPath)}`,
    );
    expect(halContent.status).toBe(200);
    expect(halContent.data.isBinary).toBe(false);
    expect(halContent.data.content).toContain("HAL_SPI_TransmitReceive_DMA");
    expect(halContent.data.symbols.some((s) => s.name === "HAL_SPI_Init")).toBe(true);

    const pdfContent = await fetchJson<{ isBinary: boolean; content: string | null }>(
      `${baseUrl}/api/assets/content?packId=${encodeURIComponent("chip:stm32f407")}&relPath=${encodeURIComponent("pdfs/STM32F407VG_Datasheet.pdf")}`,
    );
    expect(pdfContent.status).toBe(200);
    expect(pdfContent.data.isBinary).toBe(true);
    expect(pdfContent.data.content).toBeNull();

    const moveNote = await fetchJson<{ asset: { packId: string; relPath: string; category: string } }>(
      `${baseUrl}/api/assets/reclassify`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          packId: "chip:stm32f407",
          relPath: "notes/chip_errata.md",
          targetCategory: "note",
          targetPackId: "project:drone-fc",
          targetRelPath: "moved_errata.md",
        }),
      },
    );
    expect(moveNote.status).toBe(200);
    expect(moveNote.data.asset.packId).toBe("project:drone-fc");
    expect(moveNote.data.asset.relPath).toBe("notes/moved_errata.md");
    expect(db.getAssetByPath("chip:stm32f407", "notes/chip_errata.md")).toBeNull();
    expect(db.getAssetByPath("project:drone-fc", "notes/moved_errata.md")).not.toBeNull();
    expect(
      fs.existsSync(path.join(vault.categoryDir("project", "drone-fc", "note"), "moved_errata.md")),
    ).toBe(true);

    const qOverview = await fetchJson<{
      text: string;
      meta: { scopeMode: string; allowedPackIds: string[]; estimatedTokens: number };
    }>(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool: "vault_query",
        params: { action: "overview", project: "drone-fc" },
      }),
    });
    expect(qOverview.status).toBe(200);
    expect(qOverview.data.meta.scopeMode).toBe("project");
    expect(qOverview.data.meta.allowedPackIds).toEqual([
      "project:drone-fc",
      "chip:stm32f407",
      "component:mpu6050",
    ]);
    expect(qOverview.data.meta.estimatedTokens).toBeLessThanOrEqual(1100);
    expect(qOverview.data.text).toContain("STM32F407VG_Datasheet.pdf");
    expect(qOverview.data.text).not.toContain("ble-tag");
    expect(qOverview.data.text).not.toContain("nrf52840");

    const qSym = await fetchJson<{ text: string; meta: { resultCount: number } }>(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool: "vault_query",
        params: { action: "symbol", project: "drone-fc", query: "HAL_SPI_Init" },
      }),
    });
    expect(qSym.status).toBe(200);
    expect(qSym.data.meta.resultCount).toBe(1);
    expect(qSym.data.text).toContain("chip:stm32f407:");

    const qReg = await fetchJson<{ text: string; meta: { resultCount: number } }>(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool: "vault_query",
        params: { action: "register", project: "drone-fc", peripheral: "SPI1", register: "CR1" },
      }),
    });
    expect(qReg.status).toBe(200);
    expect(qReg.data.text).toContain("SPI1.CR1");
    expect(qReg.data.text).toContain("[5:3]");

    const qRead = await fetchJson<{
      text: string;
      meta: { strippedHeaderLines?: number; estimatedTokens: number };
    }>(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool: "vault_read",
        params: {
          project: "drone-fc",
          ref: `chip:stm32f407:${halAsset!.relPath}`,
          symbol: "HAL_SPI_TransmitReceive_DMA",
        },
      }),
    });
    expect(qRead.status).toBe(200);
    expect(qRead.data.text).toContain("return (int)size;");

    const deniedRead = await fetchJson<{ error: string }>(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool: "vault_read",
        params: { project: "drone-fc", ref: "project:ble-tag:notes/ble_secret.md" },
      }),
    });
    expect(deniedRead.status).toBe(403);

    const legacyToolRes = await fetchJson<{ error: string }>(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool: "get_platform_overview",
        params: { project: "drone-fc" },
      }),
    });
    expect(legacyToolRes.status).toBe(400);

    const missingQueryRes = await fetchJson<{ error: string }>(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool: "vault_query",
        params: { action: "symbol", project: "drone-fc" },
      }),
    });
    expect(missingQueryRes.status).toBe(400);

    const qSaveNote = await fetchJson<{ text: string }>(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool: "vault_save_note",
        params: {
          project: "drone-fc",
          relPath: "api_check.md",
          content: "# API Check\n\nSaved via /api/query.\n",
        },
      }),
    });
    expect(qSaveNote.status).toBe(200);
    expect(qSaveNote.data.text).toContain("project:drone-fc:notes/api_check.md");

    const cfgRes = await fetchJson<{
      mcpConfigJson: string;
      workspaceYaml: string;
      cliCommand: string;
    }>(`${baseUrl}/api/projects/drone-fc/config`);
    expect(cfgRes.status).toBe(200);
    const parsedMcp = JSON.parse(cfgRes.data.mcpConfigJson) as {
      mcpServers: { "embedded-vault": { command: string; args: string[] } };
    };
    expect(parsedMcp.mcpServers["embedded-vault"].args).toContain("--vault");
    expect(parsedMcp.mcpServers["embedded-vault"].args).toContain(vaultDir);
    expect(parsedMcp.mcpServers["embedded-vault"].args).toContain("--project");
    expect(parsedMcp.mcpServers["embedded-vault"].args).toContain("drone-fc");
    const parsedWsYaml = WorkspaceLinkConfigSchema.parse(YAML.parse(cfgRes.data.workspaceYaml));
    expect(parsedWsYaml.project).toBe("drone-fc");
    expect(cfgRes.data.cliCommand).toContain("--project drone-fc");

    const globalCfg = await fetchJson<{ scope: string; mcpConfigJson: string }>(
      `${baseUrl}/api/config`,
    );
    expect(globalCfg.status).toBe(200);
    expect(globalCfg.data.scope).toBe("all");

    const syncWrite = await fetchJson<{ configPath: string }>(
      `${baseUrl}/api/projects/drone-fc/sync-workspace`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ direction: "write" }),
      },
    );
    expect(syncWrite.status).toBe(200);
    expect(fs.existsSync(path.join(workspaceDir, ".embedded-mcp.yaml"))).toBe(true);

    const patchProj = await fetchJson<{ project: { uses: { components: string[] } } }>(
      `${baseUrl}/api/projects/drone-fc`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uses: { chips: ["stm32f407"], components: [] } }),
      },
    );
    expect(patchProj.status).toBe(200);
    expect(patchProj.data.project.uses.components).toEqual([]);

    const reindexAll = await fetchJson<{ packs: unknown[] }>(`${baseUrl}/api/index`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(reindexAll.status).toBe(200);
    expect(reindexAll.data.packs).toHaveLength(5);

    const delAsset = await fetchJson<{ deleted: boolean }>(`${baseUrl}/api/assets`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ packId: "project:drone-fc", relPath: "notes/moved_errata.md" }),
    });
    expect(delAsset.status).toBe(200);
    expect(delAsset.data.deleted).toBe(true);
    expect(db.getAssetByPath("project:drone-fc", "notes/moved_errata.md")).toBeNull();
    expect(
      fs.existsSync(path.join(vault.categoryDir("project", "drone-fc", "note"), "moved_errata.md")),
    ).toBe(false);

    const delChip = await fetchJson<{ deleted: boolean; assetsDeleted: number }>(
      `${baseUrl}/api/shared/chip/stm32f407`,
      { method: "DELETE" },
    );
    expect(delChip.status).toBe(200);
    expect(delChip.data.deleted).toBe(true);
    expect(delChip.data.assetsDeleted).toBeGreaterThan(0);
    expect(db.listAssets({ packIds: ["chip:stm32f407"] })).toEqual([]);
    expect(fs.existsSync(vault.packRootDir("chip", "stm32f407"))).toBe(false);
    expect(vault.readManifest().projects["drone-fc"]?.uses.chips).toEqual([]);

    const delProj = await fetchJson<{ deleted: boolean }>(`${baseUrl}/api/projects/ble-tag`, {
      method: "DELETE",
    });
    expect(delProj.status).toBe(200);
    expect(delProj.data.deleted).toBe(true);
    expect(db.listAssets({ packIds: ["project:ble-tag"] })).toEqual([]);
    expect(fs.existsSync(vault.packRootDir("project", "ble-tag"))).toBe(false);

    db.checkFtsIntegrity();
  });

  it("serves reads and queues writes while the indexing thread waits for a writer", async () => {
    const { vault, baseUrl, db } = await startTestServer();
    vault.createSharedPack({ kind: "chip", slug: "busy", name: "Demo" });
    fs.writeFileSync(path.join(vault.categoryDir("chip", "busy", "sdk"), "busy.c"), "void WorkerProbe(void) {}");
    const lock = new DatabaseSync(vault.dbPath);
    lock.exec("BEGIN IMMEDIATE");
    const index = () => fetchJson<{ totalIndexedAssets: number }>(baseUrl + "/api/index", { method: "POST", body: "{}" });
    const first = index();
    const second = index();
    try {
      const status = async () => (await fetchJson<{ active: string; queued: number }>(baseUrl + "/api/index/status")).data;
      await expect.poll(status, { timeout: 3000 }).toMatchObject({ active: "index", queued: 1 });
      const overview = await fetchJson<{ stats: { assets: number } }>(baseUrl + "/api/overview");
      expect(overview.data.stats.assets).toBe(0);
      expect((await status()).active).toBe("index");
    } finally {
      lock.exec("ROLLBACK");
      lock.close();
    }
    const results = await Promise.all([first, second]);
    expect(results.map(item => item.data.totalIndexedAssets).sort()).toEqual([0, 1]);
    expect(db.findSymbolsExact({name:"WorkerProbe"})).toHaveLength(1);
  }, 15000);

  it("starts and closes cleanly via startPanelServer on localhost ephemeral port", async () => {
    const vaultDir = makeTempDir("panel-start-helper-");
    const started = await startPanelServer({ vaultDir, host: "127.0.0.1", port: 0 });
    cleanups.push(() => started.close());

    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(started.port).toBeGreaterThan(0);
    const res = await fetch(`${started.url}/api/overview`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { vaultDir: string };
    expect(body.vaultDir).toBe(vaultDir);
  });

  it("serves ETag/304 + gzip static/API caching and invalidates immediately on Panel API and cross-process writes", async () => {
    const publicDir = makeTempDir("panel-public-copy-");
    const repoPublicDir = path.resolve(import.meta.dirname, "../public");
    for (const file of ["index.html", "styles.css", "app.js", "metadata-review.js"]) {
      fs.copyFileSync(path.join(repoPublicDir, file), path.join(publicDir, file));
    }

    const vaultDir = makeTempDir("panel-cache-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    const db = new VaultDb(vault.dbPath);
    const { server, close } = createPanelServer({ vault, db, publicDir });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected numeric server port");
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(async () => {
      await close();
      db.close();
    });

    const jsGzip = await httpGetRaw(`${baseUrl}/app.js`, { "accept-encoding": "gzip" });
    expect(jsGzip.status).toBe(200);
    expect(jsGzip.headers["content-encoding"]).toBe("gzip");
    expect(jsGzip.headers["vary"]).toBe("Accept-Encoding");
    expect(jsGzip.headers["cache-control"]).toBe("no-cache");
    const jsEtag = jsGzip.headers["etag"];
    expect(typeof jsEtag).toBe("string");
    const decodedJs = zlib.gunzipSync(jsGzip.body).toString("utf8");
    expect(decodedJs).toBe(fs.readFileSync(path.join(publicDir, "app.js"), "utf8"));

    const jsRaw = await httpGetRaw(`${baseUrl}/app.js`, { "accept-encoding": "identity" });
    expect(jsRaw.status).toBe(200);
    expect(jsRaw.headers["content-encoding"]).toBeUndefined();
    expect(jsRaw.body.toString("utf8")).toBe(decodedJs);

    const jsNotModified = await httpGetRaw(`${baseUrl}/app.js`, {
      "accept-encoding": "gzip",
      "if-none-match": jsEtag as string,
    });
    expect(jsNotModified.status).toBe(304);
    expect(jsNotModified.body.length).toBe(0);

    fs.appendFileSync(path.join(publicDir, "app.js"), "\nvoid 0;\n", "utf8");
    const jsAfterEdit = await httpGetRaw(`${baseUrl}/app.js`, {
      "accept-encoding": "gzip",
      "if-none-match": jsEtag as string,
    });
    expect(jsAfterEdit.status).toBe(200);
    expect(jsAfterEdit.headers["etag"]).not.toBe(jsEtag);
    expect(zlib.gunzipSync(jsAfterEdit.body).toString("utf8")).toContain("void 0;");

    const createProj = await fetchJson(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "cache-board", name: "Cache Board" }),
    });
    expect(createProj.status).toBe(201);

    for (let i = 0; i < 15; i += 1) {
      const noteRes = await fetchJson(`${baseUrl}/api/packs/project:cache-board/notes`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          relPath: `note_${i}.md`,
          content: `# Note ${i}\n\nDetails for cache test section ${i}.\n`,
        }),
      });
      expect(noteRes.status).toBe(200);
    }

    const overview1 = await httpGetRaw(`${baseUrl}/api/overview`, { "accept-encoding": "gzip" });
    expect(overview1.status).toBe(200);
    expect(overview1.headers["cache-control"]).toBe("no-cache");
    const overviewEtag1 = overview1.headers["etag"] as string;
    expect(overviewEtag1).toBeTruthy();

    const overview304 = await httpGetRaw(`${baseUrl}/api/overview`, {
      "accept-encoding": "gzip",
      "if-none-match": overviewEtag1,
    });
    expect(overview304.status).toBe(304);
    expect(overview304.body.length).toBe(0);

    const assets1 = await httpGetRaw(`${baseUrl}/api/packs/project:cache-board/assets`, {
      "accept-encoding": "gzip",
    });
    expect(assets1.status).toBe(200);
    expect(assets1.headers["content-encoding"]).toBe("gzip");
    expect(assets1.headers["vary"]).toBe("Accept-Encoding");
    const assetsEtag1 = assets1.headers["etag"] as string;
    const assetsPayload1 = JSON.parse(zlib.gunzipSync(assets1.body).toString("utf8")) as {
      assets: Array<{ relPath: string }>;
    };
    expect(assetsPayload1.assets).toHaveLength(15);

    const assets304 = await httpGetRaw(`${baseUrl}/api/packs/project:cache-board/assets`, {
      "accept-encoding": "gzip",
      "if-none-match": assetsEtag1,
    });
    expect(assets304.status).toBe(304);
    expect(assets304.body.length).toBe(0);

    const putNewNote = await fetchJson(`${baseUrl}/api/packs/project:cache-board/notes`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        relPath: "instant_invalidate.md",
        content: "# Instant\n\nCache must invalidate immediately.\n",
      }),
    });
    expect(putNewNote.status).toBe(200);

    const assetsAfterMut = await httpGetRaw(`${baseUrl}/api/packs/project:cache-board/assets`, {
      "accept-encoding": "gzip",
      "if-none-match": assetsEtag1,
    });
    expect(assetsAfterMut.status).toBe(200);
    const assetsEtag2 = assetsAfterMut.headers["etag"] as string;
    expect(assetsEtag2).not.toBe(assetsEtag1);
    const assetsPayload2 = JSON.parse(zlib.gunzipSync(assetsAfterMut.body).toString("utf8")) as {
      assets: Array<{ relPath: string }>;
    };
    expect(assetsPayload2.assets).toHaveLength(16);
    expect(assetsPayload2.assets.some((a) => a.relPath === "notes/instant_invalidate.md")).toBe(true);

    const overviewAfterMut = await httpGetRaw(`${baseUrl}/api/overview`, {
      "if-none-match": overviewEtag1,
    });
    expect(overviewAfterMut.status).toBe(200);
    expect(overviewAfterMut.headers["etag"]).not.toBe(overviewEtag1);

    const externalDb = new VaultDb(vault.dbPath);
    try {
      externalDb.upsertAsset({
        packId: "project:cache-board",
        category: "sdk",
        relPath: "sdk/external_cli.h",
        absPath: path.join(vault.categoryDir("project", "cache-board", "sdk"), "external_cli.h"),
        sizeBytes: 64,
        mtimeMs: Date.now(),
        contentHash: "ext-hash",
        origin: "vault",
      });
    } finally {
      externalDb.close();
    }

    const assetsAfterExternalWrite = await httpGetRaw(
      `${baseUrl}/api/packs/project:cache-board/assets`,
      { "accept-encoding": "gzip", "if-none-match": assetsEtag2 },
    );
    expect(assetsAfterExternalWrite.status).toBe(200);
    expect(assetsAfterExternalWrite.headers["etag"]).not.toBe(assetsEtag2);
    const assetsPayload3 = JSON.parse(
      zlib.gunzipSync(assetsAfterExternalWrite.body).toString("utf8"),
    ) as { assets: Array<{ relPath: string }> };
    expect(assetsPayload3.assets).toHaveLength(17);
    expect(assetsPayload3.assets.some((a) => a.relPath === "sdk/external_cli.h")).toBe(true);

    const externalVault = new VaultManager(vaultDir);
    externalVault.createSharedPack({ kind: "chip", slug: "ext-chip", name: "External Chip" });
    const overviewAfterManifest = await httpGetRaw(`${baseUrl}/api/overview`, {
      "if-none-match": overviewAfterMut.headers["etag"] as string,
    });
    expect(overviewAfterManifest.status).toBe(200);
    const overviewJson = JSON.parse(overviewAfterManifest.body.toString("utf8")) as {
      manifest: { chips: Record<string, unknown> };
    };
    expect(overviewJson.manifest.chips["ext-chip"]).toBeDefined();
  });

  it("exports, inspects, auto-detects on stage-upload, imports, and discards portable vault bundles over HTTP API", async () => {
    const src = await startTestServer();
    const dst = await startTestServer();

    await fetchJson(`${src.baseUrl}/api/shared`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "chip", slug: "stm32f407", name: "STM32F407VG" }),
    });
    const sdkUpload = await fetchJson<{ batchId: string }>(`${src.baseUrl}/api/ingest/stage-upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        files: [
          { name: "hal_spi.h", contentBase64: Buffer.from(HAL_SPI_HEADER).toString("base64") },
          { name: "STM32F407.svd", contentBase64: Buffer.from(CHIP_SVD_XML).toString("base64") },
        ],
      }),
    });
    await fetchJson(`${src.baseUrl}/api/ingest/batches/${sdkUpload.data.batchId}/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ packKind: "chip", packSlug: "stm32f407" }),
    });

    await fetchJson(`${src.baseUrl}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slug: "drone-fc",
        name: "Drone FC",
        uses: { chips: ["stm32f407"], components: [] },
      }),
    });
    await fetchJson(`${src.baseUrl}/api/packs/project:drone-fc/notes`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        relPath: "pinout.md",
        content: "# Pinout\n\n## SPI1\n\nPA5 SCK.\n",
      }),
    });

    const missingPackExport = await httpGetRaw(`${src.baseUrl}/api/export?packId=chip:missing`);
    expect(missingPackExport.status).toBe(404);

    const projExportRes = await httpGetRaw(
      `${src.baseUrl}/api/export?packId=${encodeURIComponent("project:drone-fc")}&includeShared=true`,
    );
    expect(projExportRes.status).toBe(200);
    expect(projExportRes.headers["content-type"]).toBe("application/zip");
    expect(projExportRes.headers["cache-control"]).toBe("no-store");
    expect(projExportRes.headers["content-disposition"]).toMatch(
      /^attachment; filename="project-drone-fc-\d{4}-\d{2}-\d{2}\.zip"$/,
    );

    const projOnlyRes = await httpGetRaw(
      `${src.baseUrl}/api/export?packId=${encodeURIComponent("project:drone-fc")}&includeShared=false`,
    );
    expect(projOnlyRes.status).toBe(200);

    const nonBundleZip = Buffer.from(zipSync({ "sdk/raw.h": strToU8("int raw_fn(void);\n") }));
    const badInspectForm = new FormData();
    badInspectForm.append("file", new Blob([nonBundleZip], { type: "application/zip" }), "raw.zip");
    const badInspect = await fetchJson<{ error: string }>(`${dst.baseUrl}/api/bundle/inspect`, {
      method: "POST",
      body: badInspectForm,
    });
    expect(badInspect.status).toBe(400);

    const inspectForm = new FormData();
    inspectForm.append(
      "file",
      new Blob([projExportRes.body], { type: "application/zip" }),
      "bundle.zip",
    );
    const inspected = await fetchJson<{
      bundleId: string;
      isBundle: boolean;
      packs: Array<{ packId: string; conflict: boolean; fileCount: number }>;
      totalFiles: number;
    }>(`${dst.baseUrl}/api/bundle/inspect`, {
      method: "POST",
      body: inspectForm,
    });
    expect(inspected.status).toBe(200);
    expect(inspected.data.isBundle).toBe(true);
    expect(inspected.data.packs.map((p) => p.packId)).toEqual([
      "chip:stm32f407",
      "project:drone-fc",
    ]);
    expect(inspected.data.packs.every((p) => p.conflict === false)).toBe(true);
    const stagedFile1 = path.join(dst.vaultDir, ".staging", `bundle-${inspected.data.bundleId}.zip`);
    expect(fs.existsSync(stagedFile1)).toBe(true);

    const discarded = await fetchJson<{ discarded: boolean }>(
      `${dst.baseUrl}/api/bundle/${inspected.data.bundleId}`,
      { method: "DELETE" },
    );
    expect(discarded.status).toBe(200);
    expect(discarded.data.discarded).toBe(true);
    expect(fs.existsSync(stagedFile1)).toBe(false);

    const stageForm = new FormData();
    stageForm.append(
      "files",
      new Blob([projExportRes.body], { type: "application/zip" }),
      "drone_export.zip",
    );
    const detectedRes = await fetchJson<{
      detectedBundle?: {
        bundleId: string;
        isBundle: boolean;
        packs: Array<{ packId: string }>;
      };
    }>(`${dst.baseUrl}/api/ingest/stage-upload`, {
      method: "POST",
      body: stageForm,
    });
    expect(detectedRes.status).toBe(200);
    expect(detectedRes.data.detectedBundle).toBeDefined();
    expect(detectedRes.data.detectedBundle!.packs.map((p) => p.packId)).toEqual([
      "chip:stm32f407",
      "project:drone-fc",
    ]);

    const stagedFile2 = path.join(
      dst.vaultDir,
      ".staging",
      `bundle-${detectedRes.data.detectedBundle!.bundleId}.zip`,
    );
    expect(fs.existsSync(stagedFile2)).toBe(true);

    const imported = await fetchJson<{
      importedPacks: string[];
      skippedPacks: string[];
      filesImported: number;
    }>(`${dst.baseUrl}/api/bundle/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bundleId: detectedRes.data.detectedBundle!.bundleId,
        conflictStrategy: "merge",
      }),
    });
    expect(imported.status).toBe(200);
    expect(imported.data.importedPacks).toEqual(["chip:stm32f407", "project:drone-fc"]);
    expect(imported.data.filesImported).toBe(3);
    expect(fs.existsSync(stagedFile2)).toBe(false);

    const dstOverview = await fetchJson<{
      manifest: {
        chips: Record<string, unknown>;
        projects: Record<string, { uses: { chips: string[] } }>;
      };
      stats: { assets: number; symbols: number; registers: number };
    }>(`${dst.baseUrl}/api/overview`);
    expect(dstOverview.status).toBe(200);
    expect(dstOverview.data.manifest.chips["stm32f407"]).toBeDefined();
    expect(dstOverview.data.manifest.projects["drone-fc"]?.uses.chips).toEqual(["stm32f407"]);
    expect(dstOverview.data.stats.assets).toBe(3);
    expect(dstOverview.data.stats.registers).toBe(1);

    const jsonInspect = await fetchJson<{
      bundleId: string;
      packs: Array<{ packId: string; conflict: boolean }>;
    }>(`${dst.baseUrl}/api/bundle/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contentBase64: projOnlyRes.body.toString("base64") }),
    });
    expect(jsonInspect.status).toBe(200);
    expect(jsonInspect.data.packs).toHaveLength(1);
    expect(jsonInspect.data.packs[0]?.packId).toBe("project:drone-fc");
    expect(jsonInspect.data.packs[0]?.conflict).toBe(true);

    await fetchJson(`${dst.baseUrl}/api/bundle/${jsonInspect.data.bundleId}`, {
      method: "DELETE",
    });

    dst.db.checkFtsIntegrity();
  });
});

it("returns separate SDK suggestions for mixed archives without changing target paths", async () => {
  const { baseUrl, vault, db } = await startTestServer();
  vault.createSharedPack({ kind: "chip", slug: "demo", name: "Demo" });
  const form = new FormData();
  form.append("files", new Blob([zipSync({
    "package.xml": strToU8('<Package><PackDescription Release="FW.F4.1.28.0"/></Package>'),
    "Drivers/stm32f407xx.h": strToU8("int read_sensor(void);"),
  })]), "STM32Cube_FW_F4_V1.27.0.zip");
  form.append("files", new Blob([zipSync({
    "tools/cmake/version.cmake": strToU8("set(IDF_VERSION_MAJOR 5)\nset(IDF_VERSION_MINOR 3)\nset(IDF_VERSION_PATCH 2)"),
    "examples/demo/sdkconfig": strToU8('CONFIG_IDF_TARGET="esp32s3"'),
    "components/other.h": strToU8("int other(void);"),
  })]), "esp-idf.zip");
  const staged = await fetchJson<StagedBatch>(baseUrl + "/api/ingest/stage-upload", {
    method: "POST", body: form,
  });
  expect(staged.status).toBe(200);
  const { metadataGroups, items, ignoredItems, batchId } = staged.data;
  expect(metadataGroups).toHaveLength(2);
  expect(metadataGroups.flatMap(g => g.itemIds).sort()).toEqual([...items, ...ignoredItems].map(i => i.id).sort());
  const cube = metadataGroups.find(g => g.root.startsWith("STM32Cube"))!;
  const idf = metadataGroups.find(g => g.root === "esp-idf.zip")!;
  expect(cube.fields.version.value).toBe("1.28.0");
  expect(cube.fields.model.value).toBeNull();
  expect(idf.fields.version.value).toBe("5.3.2");
  expect(idf.fields.model.value).toBeNull();
  expect(idf.fields.model.candidates[0]).toMatchObject({ scope: "project", value: "ESP32-S3" });
  const endpoint = baseUrl + "/api/ingest/batches/" + batchId;
  const post = <T>(route: string, body: unknown) => fetchJson<T>(endpoint + route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const pack = { packKind: "chip", packSlug: "demo" };
  const preview = await post<{ previewId: string }>("/preview", pack);
  expect(preview.status).toBe(200);
  expect((await post("/commit", { ...pack, previewId: preview.data.previewId })).status).toBe(200);
  expect(db.getAssetByPath("chip:demo", "sdk/Drivers/stm32f407xx.h")).not.toBeNull();
  expect(db.getAssetByPath("chip:demo", "sdk/components/other.h")).not.toBeNull();
});

it("uses the selected local SDK folder as evidence without exposing absolute metadata paths", async () => {
  const { baseUrl, vault } = await startTestServer();
  vault.createSharedPack({ kind: "chip", slug: "demo", name: "Demo" });
  const dir = path.join(makeTempDir("sdk-metadata-"), "STM32Cube_FW_F4_V1.28.0");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "board.ioc"), "Mcu.UserName=STM32F407VGT6\r\n");
  fs.writeFileSync(path.join(dir, "driver.h"), "int demo(void);");
  const result = await fetchJson<StagedBatch>(baseUrl + "/api/ingest/stage-path", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ localPath: dir }),
  });
  expect(result.status).toBe(200);
  const groups = result.data.metadataGroups;
  expect(groups).toHaveLength(1);
  expect(groups[0].root).toBe(path.basename(dir));
  expect(groups[0].fields.version.value).toBe("1.28.0");
  expect(groups[0].fields.model.candidates[0].source).toBe("STM32Cube_FW_F4_V1.28.0/board.ioc");
  expect(JSON.stringify(groups)).not.toContain("sdk-metadata-");
  const values = { vendor: "ST", series: "STM32F4", model: "", sdk: "STM32CubeF4", version: "1.28.2" };
  const commit = await fetchJson(baseUrl + "/api/ingest/batches/" + result.data.batchId + "/commit", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ packKind: "chip", packSlug: "demo", confirmations: [{ group: 0, values }] }),
  });
  expect(commit.status).toBe(200);
  const assets = await fetchJson<{ assets: { metadata: unknown }[] }>(baseUrl + "/api/packs/chip:demo/assets");
  expect(assets.data.assets[0].metadata).toEqual(values);
});

it("requires a fresh preview and explicit consent before replacing a file in a batch", async () => {
  const { baseUrl, vault, db } = await startTestServer();
  vault.createSharedPack({ kind: "chip", slug: "demo", name: "Demo" });
  const dir = vault.categoryDir("chip", "demo", "note");
  const existing = path.join(dir, "last.md");
  fs.writeFileSync(existing, "old");
  const post = <T>(url: string, data: unknown) => fetchJson<T>(baseUrl + url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  });
  const { data } = await post<{ batchId: string }>("/api/ingest/stage-upload", {
    files: ["first.md", "last.md"].map(name => ({ name, contentBase64: Buffer.from("new").toString("base64") })),
  });
  const batch = `/api/ingest/batches/${data.batchId}`;
  const pack = { packKind: "chip", packSlug: "demo" };
  const preview = await post<{ previewId: string; items: {status: string}[] }>(batch + "/preview", pack);
  expect(preview.status).toBe(200);
  expect(preview.data.items[1].status).toBe("conflict");
  expect((await post(batch + "/commit", pack)).status).toBe(409);
  const replace = { ...pack, overrides: { "item-1": { category: "note", replace: true } } };
  expect((await post(batch + "/commit", replace)).status).toBe(409);
  fs.writeFileSync(existing, "alt");
  const stale = await post<{preview: {previewId: string}}>(batch + "/commit", {
    ...replace, previewId: preview.data.previewId,
  });
  expect(stale.status).toBe(409);
  expect(stale.data.preview.previewId).not.toBe(preview.data.previewId);
  expect(fs.readdirSync(dir)).toEqual(["last.md"]);
  expect(fs.readFileSync(existing, "utf8")).toBe("alt");
  expect(db.listAssets({ packIds: ["chip:demo"] })).toEqual([]);
  const confirmed = await post<{importedCount: number}>(batch + "/commit", {
    ...replace, previewId: stale.data.preview.previewId,
  });
  expect(confirmed.status).toBe(200);
  expect(confirmed.data.importedCount).toBe(2);
  expect(fs.readFileSync(existing, "utf8")).toBe("new");
  expect(db.listAssets({ packIds: ["chip:demo"] })).toHaveLength(2);
});

it("commits selected itemIds with keepRemaining and lets remaining items commit to another pack", async () => {
  const { baseUrl, vaultDir, vault, db } = await startTestServer();
  vault.createSharedPack({ kind: "chip", slug: "stm32f407", name: "STM32F407VG" });
  vault.createSharedPack({ kind: "component", slug: "mpu6050", name: "MPU6050 IMU" });

  const form = new FormData();
  form.append(
    "files",
    new Blob([
      zipSync({
        "package.xml": strToU8('<Package><PackDescription Release="FW.F4.1.28.0"/></Package>'),
        "Drivers/stm32f4xx_hal_spi.h": strToU8(HAL_SPI_HEADER),
        "Debug/build.o": strToU8("obj"),
      }),
    ]),
    "STM32Cube_FW_F4_V1.28.0.zip",
  );
  form.append(
    "files",
    new Blob([Buffer.from("int mpu6050_read_accel(void);\n", "utf8")]),
    "mpu6050.h",
  );

  const staged = await fetchJson<StagedBatch>(`${baseUrl}/api/ingest/stage-upload`, {
    method: "POST",
    body: form,
  });
  expect(staged.status).toBe(200);

  const stmItem = staged.data.items.find((i) => i.relPath === "Drivers/stm32f4xx_hal_spi.h")!;
  const mpuItem = staged.data.items.find((i) => i.relPath === "mpu6050.h")!;
  const debugItem = staged.data.ignoredItems.find((i) => i.relPath === "Debug/build.o")!;
  expect(stmItem).toBeDefined();
  expect(mpuItem).toBeDefined();
  expect(debugItem).toBeDefined();

  const endpoint = `${baseUrl}/api/ingest/batches/${staged.data.batchId}`;
  const post = <T>(route: string, body: unknown) =>
    fetchJson<T>(endpoint + route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const emptyErr = await post<{ error: string }>("/commit", {
    packKind: "chip",
    packSlug: "stm32f407",
    itemIds: [],
  });
  expect(emptyErr.status).toBe(400);

  const unknownErr = await post<{ error: string }>("/commit", {
    packKind: "chip",
    packSlug: "stm32f407",
    itemIds: ["item-9999"],
  });
  expect(unknownErr.status).toBe(400);

  const scopedPreview = await post<{ items: Array<{ id: string }> }>("/preview", {
    packKind: "chip",
    packSlug: "stm32f407",
    itemIds: [stmItem.id],
  });
  expect(scopedPreview.status).toBe(200);
  expect(scopedPreview.data.items.map((i) => i.id)).toEqual([stmItem.id]);

  const stmGroupIdx = staged.data.metadataGroups.findIndex((g) => g.itemIds.includes(stmItem.id));
  expect(stmGroupIdx).toBeGreaterThanOrEqual(0);

  const firstCommit = await post<{
    packId: string;
    importedCount: number;
    skippedCount: number;
    remainingBatch?: StagedBatch;
  }>("/commit", {
    packKind: "chip",
    packSlug: "stm32f407",
    itemIds: [stmItem.id],
    keepRemaining: true,
    confirmations: [
      {
        group: stmGroupIdx,
        values: { vendor: "ST", series: "STM32F4", model: "", sdk: "STM32CubeF4", version: "1.28.0" },
      },
    ],
  });
  expect(firstCommit.status).toBe(200);
  expect(firstCommit.data.packId).toBe("chip:stm32f407");
  expect(firstCommit.data.importedCount).toBe(1);
  expect(firstCommit.data.skippedCount).toBe(0);
  expect(firstCommit.data.remainingBatch).toBeDefined();
  expect(firstCommit.data.remainingBatch!.items.map((i) => i.id)).toEqual([mpuItem.id]);
  expect(firstCommit.data.remainingBatch!.ignoredItems.map((i) => i.id)).toContain(debugItem.id);
  expect(
    firstCommit.data.remainingBatch!.metadataGroups.every(
      (g) => g.itemIds.length > 0 && !g.itemIds.includes(stmItem.id),
    ),
  ).toBe(true);

  const batchDir = path.join(vaultDir, ".staging", staged.data.batchId);
  expect(fs.existsSync(path.join(batchDir, "batch.json"))).toBe(true);
  const persistedBatch = JSON.parse(
    fs.readFileSync(path.join(batchDir, "batch.json"), "utf8"),
  ) as StagedBatch;
  expect(persistedBatch.items.map((i) => i.id)).toEqual([mpuItem.id]);
  expect(fs.existsSync(stmItem.stagedAbsPath)).toBe(false);
  expect(fs.existsSync(mpuItem.stagedAbsPath)).toBe(true);

  expect(db.getAssetByPath("chip:stm32f407", "sdk/Drivers/stm32f4xx_hal_spi.h")).not.toBeNull();
  expect(db.getAssetByPath("chip:stm32f407", "sdk/mpu6050.h")).toBeNull();
  expect(db.getAssetByPath("component:mpu6050", "sdk/mpu6050.h")).toBeNull();

  const remainingIds = [
    ...firstCommit.data.remainingBatch!.items.map((i) => i.id),
    ...firstCommit.data.remainingBatch!.ignoredItems.map((i) => i.id),
  ];
  const secondCommit = await post<{
    packId: string;
    importedCount: number;
    skippedCount: number;
    remainingBatch?: StagedBatch;
  }>("/commit", {
    packKind: "component",
    packSlug: "mpu6050",
    itemIds: remainingIds,
    keepRemaining: true,
  });
  expect(secondCommit.status).toBe(200);
  expect(secondCommit.data.packId).toBe("component:mpu6050");
  expect(secondCommit.data.importedCount).toBe(1);
  expect(secondCommit.data.skippedCount).toBe(remainingIds.length - 1);
  expect(secondCommit.data.remainingBatch).toBeUndefined();
  expect(fs.existsSync(batchDir)).toBe(false);
  expect(db.getAssetByPath("component:mpu6050", "sdk/mpu6050.h")).not.toBeNull();
});
