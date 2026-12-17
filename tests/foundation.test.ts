import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import {
  PackSlugSchema,
  VaultManifestSchema,
  WorkspaceLinkConfigSchema,
  makePackId,
  parsePackId,
} from "../src/domain/types.js";
import { VaultDb, sanitizeFtsQuery } from "../src/storage/db.js";
import { VaultManager, resolveSafePath } from "../src/vault/layout.js";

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

describe("domain validation and path safety", () => {
  it("validates slugs, pack ids, and rejects malformed inputs", () => {
    expect(PackSlugSchema.parse("stm32f407")).toBe("stm32f407");
    expect(PackSlugSchema.parse("bme280-i2c_v1.2")).toBe("bme280-i2c_v1.2");

    expect(() => PackSlugSchema.parse("")).toThrow();
    expect(() => PackSlugSchema.parse(".hidden")).toThrow();
    expect(() => PackSlugSchema.parse("../escape")).toThrow();
    expect(() => PackSlugSchema.parse("UpperCase")).toThrow();
    expect(() => PackSlugSchema.parse("a/b")).toThrow();

    const id = makePackId("chip", "stm32f407");
    expect(id).toBe("chip:stm32f407");
    expect(parsePackId(id)).toEqual({ kind: "chip", slug: "stm32f407" });

    expect(() => parsePackId("invalid-without-colon")).toThrow();
    expect(() => parsePackId("unknown:stm32")).toThrow();
    expect(() => parsePackId("chip:../bad")).toThrow();
  });

  it("rejects mismatched manifest entries and validates workspace configs", () => {
    const now = "2026-01-01T00:00:00.000Z";
    expect(() =>
      VaultManifestSchema.parse({
        version: 1,
        chips: {
          stm32: {
            kind: "component",
            slug: "stm32",
            name: "STM32",
            description: "",
            createdAt: now,
            updatedAt: now,
          },
        },
        components: {},
        projects: {},
      }),
    ).toThrow();

    const wsConfig = WorkspaceLinkConfigSchema.parse({
      project: "motor-board",
      uses: { chips: ["stm32g4"] },
      local_assets: { sdk: ["./drivers"] },
    });
    expect(wsConfig.uses).toEqual({ chips: ["stm32g4"], components: [] });
    expect(wsConfig.local_assets).toEqual({ sdk: ["./drivers"] });
  });

  it("enforces resolveSafePath boundaries against traversal, null bytes, and symlinks", () => {
    const base = makeTempDir("safe-path-base-");
    const outside = makeTempDir("safe-path-outside-");

    const okPath = resolveSafePath(base, "sdk/inc/hal.h");
    expect(okPath).toBe(path.join(path.resolve(base), "sdk", "inc", "hal.h"));

    expect(() => resolveSafePath(base, "../outside.txt")).toThrow(/traversal/i);
    expect(() => resolveSafePath(base, "sdk/../../outside.txt")).toThrow(/traversal/i);
    expect(() => resolveSafePath(base, "/etc/passwd")).toThrow(/absolute/i);
    expect(() => resolveSafePath(base, "sdk/bad\0file.h")).toThrow(/null byte/i);

    const symlinkPath = path.join(base, "escape-link");
    fs.symlinkSync(outside, symlinkPath, process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveSafePath(base, "escape-link/secret.txt")).toThrow(/symlink/i);
  });
});

describe("VaultManager layout, workspace sync, and scope isolation", () => {
  it("creates, updates, and deletes shared packs and prunes project references", () => {
    const vaultDir = makeTempDir("vault-crud-");
    const manager = new VaultManager(vaultDir);

    const chip = manager.createSharedPack({
      kind: "chip",
      slug: "stm32f407",
      name: "STM32F407VG",
      description: "ARM Cortex-M4 MCU",
    });
    expect(chip.slug).toBe("stm32f407");
    expect(fs.existsSync(manager.categoryDir("chip", "stm32f407", "svd"))).toBe(true);
    expect(fs.existsSync(manager.categoryDir("chip", "stm32f407", "sdk"))).toBe(true);

    const comp = manager.createSharedPack({
      kind: "component",
      slug: "bme280",
      name: "Bosch BME280",
    });
    expect(comp.kind).toBe("component");

    const updated = manager.updateSharedPack({
      kind: "chip",
      slug: "stm32f407",
      description: "Updated STM32F407 description",
    });
    expect(updated.description).toBe("Updated STM32F407 description");

    manager.createProject({
      slug: "weather-node",
      name: "Weather Node",
      uses: { chips: ["stm32f407"], components: ["bme280"] },
    });

    expect(manager.deleteSharedPack("component", "bme280")).toBe(true);
    expect(manager.deleteSharedPack("component", "bme280")).toBe(false);
    expect(fs.existsSync(manager.packRootDir("component", "bme280"))).toBe(false);

    const manifestAfter = manager.readManifest();
    expect(manifestAfter.projects["weather-node"]?.uses).toEqual({
      chips: ["stm32f407"],
      components: [],
    });
  });

  it("syncs .embedded-mcp.yaml and isolates project scopes", () => {
    const vaultDir = makeTempDir("vault-scope-");
    const wsA = makeTempDir("workspace-a-");
    const wsB = makeTempDir("workspace-b-");
    fs.mkdirSync(path.join(wsA, "drivers"), { recursive: true });

    const manager = new VaultManager(vaultDir);
    manager.createSharedPack({ kind: "chip", slug: "stm32f4", name: "STM32F4" });
    manager.createSharedPack({ kind: "chip", slug: "nrf52840", name: "nRF52840" });
    manager.createSharedPack({ kind: "chip", slug: "unmounted-esp32", name: "ESP32" });
    manager.createSharedPack({ kind: "component", slug: "mpu6050", name: "MPU6050" });
    manager.createSharedPack({ kind: "component", slug: "sx1262", name: "SX1262" });

    manager.createProject({
      slug: "drone-fc",
      name: "Drone FC",
      uses: { chips: ["stm32f4"], components: ["mpu6050"] },
      workspacePath: wsA,
      localAssets: { sdk: [path.join(wsA, "drivers")] },
    });
    manager.createProject({
      slug: "lora-tracker",
      name: "LoRa Tracker",
      uses: { chips: ["nrf52840"], components: ["sx1262"] },
      workspacePath: wsB,
    });

    manager.syncWorkspaceConfig("drone-fc");
    const linkRaw = fs.readFileSync(path.join(wsA, ".embedded-mcp.yaml"), "utf8");
    const parsedLink = WorkspaceLinkConfigSchema.parse(YAML.parse(linkRaw));
    expect(parsedLink.project).toBe("drone-fc");
    expect(parsedLink.local_assets).toEqual({ sdk: ["drivers"] });

    const updatedProj = manager.updateProject({
      slug: "drone-fc",
      description: "Flight controller v2",
      uses: { chips: ["stm32f4"], components: ["mpu6050", "sx1262"] },
    });
    expect(updatedProj.description).toBe("Flight controller v2");
    expect(updatedProj.uses.components).toEqual(["mpu6050", "sx1262"]);

    const scopeA = manager.resolveScope({ project: "drone-fc" });
    expect(scopeA.mode).toBe("project");
    expect(scopeA.allowedPackIds).toEqual([
      "project:drone-fc",
      "chip:stm32f4",
      "component:mpu6050",
      "component:sx1262",
    ]);
    expect(scopeA.allowedPackIds).not.toContain("project:lora-tracker");
    expect(scopeA.allowedPackIds).not.toContain("chip:nrf52840");
    expect(scopeA.allowedPackIds).not.toContain("chip:unmounted-esp32");

    const prevEnv = process.env.EMB_VAULT_DIR;
    const freshVaultDir = makeTempDir("vault-fresh-");
    process.env.EMB_VAULT_DIR = freshVaultDir;
    try {
      const freshManager = new VaultManager();
      expect(freshManager.vaultDir).toBe(path.resolve(freshVaultDir));
      const wsScope = freshManager.resolveScope({ workspaceDir: wsA });
      expect(wsScope.mode).toBe("workspace");
      expect(wsScope.projectSlug).toBe("drone-fc");
      expect(wsScope.allowedPackIds).toEqual([
        "project:drone-fc",
        "chip:stm32f4",
        "component:mpu6050",
      ]);
      expect(wsScope.localAssets.sdk).toEqual([path.resolve(wsA, "drivers")]);
      expect(freshManager.readManifest().projects["drone-fc"]).toBeUndefined();
      freshManager.syncWorkspaceConfig({ direction: "read", workspaceDir: wsA });
      expect(freshManager.readManifest().projects["drone-fc"]).toBeDefined();
    } finally {
      if (prevEnv === undefined) {
        delete process.env.EMB_VAULT_DIR;
      } else {
        process.env.EMB_VAULT_DIR = prevEnv;
      }
    }

    expect(manager.deleteProject("lora-tracker")).toBe(true);
    expect(manager.deleteProject("lora-tracker")).toBe(false);
    expect(fs.existsSync(manager.packRootDir("project", "lora-tracker"))).toBe(false);

    const explicitScope = manager.resolveScope({ packId: "chip:unmounted-esp32" });
    expect(explicitScope.mode).toBe("pack");
    expect(explicitScope.allowedPackIds).toEqual(["chip:unmounted-esp32"]);

    const unscoped = manager.resolveScope();
    expect(unscoped.mode).toBe("all");
    expect(unscoped.allowedPackIds).toHaveLength(6);
    expect(unscoped.description.toLowerCase()).toContain("unscoped");

    const wsWithBadPath = makeTempDir("workspace-bad-");
    fs.writeFileSync(
      path.join(wsWithBadPath, ".embedded-mcp.yaml"),
      YAML.stringify({
        project: "bad-proj",
        uses: { chips: [], components: [] },
        local_assets: { sdk: ["../../etc/passwd"] },
      }),
      "utf8",
    );
    expect(() => manager.resolveScope({ workspaceDir: wsWithBadPath })).toThrow(/traversal/i);
  });
});

describe("VaultDb SQLite FTS5 storage", () => {
  it("indexes assets, symbols, registers, examples, notes and cleans FTS5 on deletion", () => {
    const dir = makeTempDir("vault-db-");
    const dbPath = path.join(dir, "vault.db");
    const db = new VaultDb(dbPath);

    try {
      const chipPack = "chip:stm32f4";
      const projPack = "project:alpha";

      const headerAsset = db.upsertAsset({
        packId: chipPack,
        category: "sdk",
        relPath: "inc/stm32f4xx_hal_gpio.h",
        absPath: "/vault/shared/chips/stm32f4/sdk/inc/stm32f4xx_hal_gpio.h",
        sizeBytes: 1024,
        mtimeMs: 1000,
        contentHash: "hash1",
        origin: "vault",
      });

      const updatedHeader = db.upsertAsset({
        packId: chipPack,
        category: "sdk",
        relPath: "inc/stm32f4xx_hal_gpio.h",
        absPath: "/vault/shared/chips/stm32f4/sdk/inc/stm32f4xx_hal_gpio.h",
        sizeBytes: 2048,
        mtimeMs: 2000,
        contentHash: "hash2",
        summary: "GPIO HAL driver header",
        origin: "vault",
      });
      expect(updatedHeader.id).toBe(headerAsset.id);
      expect(updatedHeader.sizeBytes).toBe(2048);

      db.replaceSymbolsForAsset(headerAsset.id, chipPack, [
        {
          name: "HAL_GPIO_Init",
          kind: "function",
          peripheral: "GPIO",
          signature: "void HAL_GPIO_Init(GPIO_TypeDef *GPIOx, GPIO_InitTypeDef *GPIO_Init)",
          docComment: "Initializes GPIOx peripheral according to specified parameters",
          bodyPreview: null,
          relPath: headerAsset.relPath,
          startLine: 40,
          endLine: 42,
        },
        {
          name: "HAL_GPIO_TogglePin",
          kind: "function",
          peripheral: "GPIO",
          signature: "void HAL_GPIO_TogglePin(GPIO_TypeDef *GPIOx, uint16_t GPIO_Pin)",
          docComment: "Toggles the specified GPIO pin",
          bodyPreview: null,
          relPath: headerAsset.relPath,
          startLine: 50,
          endLine: 52,
        },
      ]);

      const svdAsset = db.upsertAsset({
        packId: chipPack,
        category: "svd",
        relPath: "stm32f407.svd",
        absPath: "/vault/shared/chips/stm32f4/svd/stm32f407.svd",
        sizeBytes: 4096,
        mtimeMs: 1500,
        contentHash: "svdhash",
        origin: "vault",
      });

      db.replaceRegistersForAsset(svdAsset.id, chipPack, [
        {
          peripheral: "USART1",
          registerName: "CR1",
          addressOffset: "0x0C",
          resetValue: "0x00000000",
          sizeBits: 32,
          access: "read-write",
          description: "Control register 1 for UART framing and parity",
          fields: [
            { name: "UE", bitOffset: 13, bitWidth: 1, access: "read-write", description: "USART enable" },
            { name: "M", bitOffset: 12, bitWidth: 1, access: "read-write", description: "Word length" },
          ],
        },
      ]);

      const noteAsset = db.upsertAsset({
        packId: projPack,
        category: "note",
        relPath: "bringup.md",
        absPath: "/vault/projects/alpha/notes/bringup.md",
        sizeBytes: 512,
        mtimeMs: 3000,
        contentHash: "notehash",
        origin: "vault",
      });

      db.replaceNoteSectionsForAsset(noteAsset.id, projPack, [
        {
          relPath: "bringup.md",
          heading: "Clock Tree Errata",
          level: 2,
          content: "Enable HSE bypass before switching PLL source on Rev A silicon.",
          startLine: 10,
          endLine: 15,
        },
      ]);

      db.upsertExample({
        packId: chipPack,
        name: "GPIO_EXTI",
        relDir: "GPIO/GPIO_EXTI",
        peripheral: "GPIO",
        summary: "Configures external interrupt line on PA0 rising edge",
        keyFiles: ["Src/main.c", "Inc/main.h"],
        tags: ["gpio", "exti", "interrupt"],
      });

      expect(sanitizeFtsQuery("HAL_GPIO_Init(GPIOx)")).toBe('"HAL_GPIO_Init" "GPIOx"');
      expect(sanitizeFtsQuery("USART1:CR1")).toBe('"USART1" "CR1"');
      expect(sanitizeFtsQuery("---()***")).toBe("");

      const symHits = db.searchSymbols({ query: "HAL_GPIO_Init(GPIOx)", packIds: [chipPack] });
      expect(symHits).toHaveLength(1);
      expect(symHits[0]?.name).toBe("HAL_GPIO_Init");

      const prefixHits = db.searchSymbols({ query: "HAL_GPIO*", packIds: [chipPack] });
      expect(prefixHits).toHaveLength(2);

      expect(db.searchSymbols({ query: "HAL_GPIO_Init", packIds: [projPack] })).toEqual([]);
      expect(db.searchSymbols({ query: "HAL_GPIO_Init", packIds: [] })).toEqual([]);

      const regHits = db.searchRegisters({ query: "USART1:CR1", packIds: [chipPack] });
      expect(regHits).toHaveLength(1);
      expect(regHits[0]?.fields.map((f) => f.name)).toEqual(["UE", "M"]);

      const noteHits = db.searchNoteSections({ query: "HSE bypass", packIds: [projPack] });
      expect(noteHits).toHaveLength(1);
      expect(noteHits[0]?.heading).toBe("Clock Tree Errata");

      const exHits = db.searchExamples({ query: "exti interrupt", packIds: [chipPack] });
      expect(exHits).toHaveLength(1);
      expect(exHits[0]?.keyFiles).toEqual(["Src/main.c", "Inc/main.h"]);

      const stats = db.getStats();
      expect(stats.assets).toBe(3);
      expect(stats.symbols).toBe(2);
      expect(stats.registers).toBe(1);
      expect(stats.examples).toBe(1);
      expect(stats.noteSections).toBe(1);

      db.replaceSymbolsForAsset(headerAsset.id, chipPack, [
        {
          name: "HAL_GPIO_Init",
          kind: "function",
          peripheral: "GPIO",
          signature: "void HAL_GPIO_Init(GPIO_TypeDef *GPIOx, GPIO_InitTypeDef *GPIO_Init)",
          docComment: "Initializes GPIOx peripheral",
          bodyPreview: null,
          relPath: headerAsset.relPath,
          startLine: 40,
          endLine: 42,
        },
      ]);
      expect(db.searchSymbols({ query: "TogglePin" })).toEqual([]);
      expect(db.searchSymbols({ query: "HAL_GPIO_Init" })).toHaveLength(1);
      db.checkFtsIntegrity();

      expect(db.deleteAssetById(headerAsset.id)).toBe(true);
      expect(db.deleteAssetById(headerAsset.id)).toBe(false);
      expect(db.searchSymbols({ query: "HAL_GPIO_Init" })).toEqual([]);
      db.checkFtsIntegrity();

      const deletedPack = db.deletePackData(chipPack);
      expect(deletedPack).toEqual({ assetsDeleted: 1, examplesDeleted: 1 });
      expect(db.searchRegisters({ query: "USART1" })).toEqual([]);
      expect(db.searchExamples({ query: "GPIO_EXTI" })).toEqual([]);

      const statsAfter = db.getStats();
      expect(statsAfter.assets).toBe(1);
      expect(statsAfter.symbols).toBe(0);
      expect(statsAfter.registers).toBe(0);
      expect(statsAfter.examples).toBe(0);
      expect(statsAfter.noteSections).toBe(1);
      db.checkFtsIntegrity();
    } finally {
      db.close();
    }

    const reopened = new VaultDb(dbPath);
    try {
      expect(reopened.listAssets()).toHaveLength(1);
      reopened.checkFtsIntegrity();
    } finally {
      reopened.close();
    }
  });

  it("migrates v1 databases idempotently to v2 and supports re-entrant transactions", () => {
    const dir = makeTempDir("vdb-migrate-");
    const dbPath = path.join(dir, "legacy_v1.db");

    const seed = new VaultDb(dbPath);
    seed.upsertAsset({
      packId: "chip:stm32f407",
      category: "sdk",
      relPath: "sdk/hal_spi.h",
      absPath: path.join(dir, "hal_spi.h"),
      sizeBytes: 32,
      mtimeMs: 1000,
      contentHash: "hash1",
      origin: "vault",
    });
    seed.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec("DROP TABLE code_fts;");
    raw.prepare("UPDATE schema_meta SET value = '1' WHERE key = 'schema_version'").run();
    raw.close();

    const migrated = new VaultDb(dbPath);
    try {
      expect(migrated.listAssets()).toHaveLength(1);
      expect(migrated.hasAnyCodeFts()).toBe(false);
      migrated.checkFtsIntegrity();

      migrated.runInTransaction(() => {
        migrated.runInTransaction(() => {
          migrated.replaceCodeContentForAsset(1, "chip:stm32f407", "sdk", "HAL_SPI_Init();");
        });
      });
      expect(migrated.hasAnyCodeFts(["chip:stm32f407"])).toBe(true);
      expect(
        migrated.searchCodeCandidateAssetIds({
          ftsQuery: '"HAL_SPI_Init"',
          packIds: ["chip:stm32f407"],
          categories: ["sdk"],
        }),
      ).toEqual([1]);
      migrated.checkFtsIntegrity();
    } finally {
      migrated.close();
    }
  });
});
