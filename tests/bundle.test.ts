import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { copyAssetIntoPack } from "../src/clean/ingest_plan.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { VaultDb } from "../src/storage/db.js";
import {
  VAULT_BUNDLE_FORMAT,
  VAULT_BUNDLE_VERSION,
  exportVaultBundle,
  importVaultBundle,
  inspectVaultBundle,
  isVaultBundleZip,
} from "../src/vault/bundle.js";
import { VaultManager } from "../src/vault/layout.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DIST_CLI_BIN = path.join(REPO_ROOT, "dist/cli.js");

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

const CHIP_HAL_H = `#ifndef __STM32_SPI_H
#define __STM32_SPI_H
#define SPI_CR1_SPE (0x0040U)
int HAL_SPI_Init(void *hspi);
int HAL_SPI_Transmit(void *hspi, const unsigned char *data, int len) {
  return len;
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

const EXAMPLE_MAIN_C = `/**
 * @brief SPI DMA demo on STM32F407.
 */
int main(void) {
  return 0;
}
`;

const COMP_DRIVER_H = `#ifndef __MPU6050_H
#define __MPU6050_H
int mpu6050_read_accel(int *x, int *y, int *z);
#endif
`;

function buildPopulatedSourceVault(): {
  vaultDir: string;
  workspaceDir: string;
  externalPdfPath: string;
  vault: VaultManager;
  db: VaultDb;
} {
  const vaultDir = makeTempDir("bundle-src-vault-");
  const workspaceDir = makeTempDir("bundle-src-ws-");
  const externalDir = makeTempDir("bundle-src-ext-");

  fs.mkdirSync(path.join(workspaceDir, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, "docs/ws_pinout.md"),
    "# Workspace Pinout\n\n## I2C1\n\nPB6 SCL, PB7 SDA.\n",
    "utf8",
  );
  const externalPdfPath = path.join(externalDir, "Drone_Schematic_RevA.pdf");
  fs.writeFileSync(externalPdfPath, "%PDF-1.4 schematic stub\n", "utf8");

  const vault = new VaultManager(vaultDir);
  vault.ensureLayout();
  const db = new VaultDb(vault.dbPath);

  vault.createSharedPack({
    kind: "chip",
    slug: "stm32f407",
    name: "STM32F407VG",
    description: "Cortex-M4 MCU",
  });
  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "stm32f407", "sdk"), "stm32f4xx_hal_spi.h"),
    CHIP_HAL_H,
    "utf8",
  );
  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "stm32f407", "svd"), "STM32F407.svd"),
    CHIP_SVD_XML,
    "utf8",
  );
  const exDir = path.join(vault.categoryDir("chip", "stm32f407", "example"), "SPI_Demo");
  fs.mkdirSync(exDir, { recursive: true });
  fs.writeFileSync(path.join(exDir, "main.c"), EXAMPLE_MAIN_C, "utf8");
  fs.writeFileSync(
    path.join(exDir, "README.md"),
    "# SPI Demo\n\nInitializes SPI1 master.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "stm32f407", "note"), "errata.md"),
    "# Errata\n\n## Clock\n\nKeep APB2 <= 84MHz.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "stm32f407", "pdf"), "STM32F407_Datasheet.pdf"),
    "%PDF-1.4 datasheet stub\n",
    "utf8",
  );

  vault.createSharedPack({
    kind: "component",
    slug: "mpu6050",
    name: "MPU6050 IMU",
    description: "6-axis IMU",
  });
  fs.writeFileSync(
    path.join(vault.categoryDir("component", "mpu6050", "sdk"), "mpu6050.h"),
    COMP_DRIVER_H,
    "utf8",
  );

  vault.createSharedPack({
    kind: "chip",
    slug: "nrf52840",
    name: "nRF52840",
    description: "Unmounted chip",
  });
  fs.writeFileSync(
    path.join(vault.categoryDir("chip", "nrf52840", "sdk"), "nrf_radio.h"),
    "int nrf_radio_init(void);\n",
    "utf8",
  );

  vault.createProject({
    slug: "drone-fc",
    name: "Drone Flight Controller",
    description: "Quadcopter FC board",
    uses: { chips: ["stm32f407"], components: ["mpu6050"] },
    workspacePath: workspaceDir,
    localAssets: {
      notes: [path.join(workspaceDir, "docs/ws_pinout.md")],
      pdfs: [externalPdfPath],
    },
  });
  fs.writeFileSync(
    path.join(vault.categoryDir("project", "drone-fc", "note"), "bringup.md"),
    "# Bringup\n\n## Power\n\n3V3 rail verified.\n",
    "utf8",
  );

  fs.writeFileSync(
    path.join(vault.categoryDir("project", "drone-fc", "note"), ".DS_Store"),
    "mac-junk",
    "utf8",
  );
  fs.mkdirSync(path.join(vaultDir, ".staging", "leftover-dir"), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, ".staging", "leftover-dir", "junk.txt"), "junk", "utf8");

  const wsSecretOutside = path.join(externalDir, "secret_symlink_target.txt");
  fs.writeFileSync(wsSecretOutside, "should not be exported", "utf8");
  try {
    fs.symlinkSync(
      wsSecretOutside,
      path.join(vault.categoryDir("project", "drone-fc", "note"), "escape_link.md"),
    );
  } catch {
  }

  new VaultIndexer(vault, db).indexAll();
  return { vaultDir, workspaceDir, externalPdfPath, vault, db };
}

describe("Vault bundle export, inspection, and import", () => {
  it("round-trips only confirmed, hash-matched pack files and rejects invalid references before import", async () => {
    const src = buildPopulatedSourceVault();
    const dst = new VaultManager(makeTempDir("confirmed-bundle-"));
    const db = new VaultDb(dst.dbPath);
    const packId = "chip:stm32f407";
    try {
      const tmpSrc = makeTempDir("bundle-confirmed-src-");
      const srcFile = path.join(tmpSrc, "driver.h");
      fs.writeFileSync(srcFile, CHIP_HAL_H, "utf8");
      const values = { vendor: "ST", series: "STM32F4", model: "", sdk: "CubeF4", version: "1.28.2" };
      copyAssetIntoPack(src.vault, src.db, {
        kind: "chip",
        slug: "stm32f407",
        entry: { source: srcFile, category: "sdk", targetRel: "v2/driver.h", metadata: values },
      });
      const { buffer } = exportVaultBundle(src.vault, { packId });
      const raw = unzipSync(buffer);
      const json = strFromU8(raw["bundle.json"]);
      expect(json).not.toContain(src.vaultDir);
      expect(json).not.toContain(".staging");
      expect(JSON.parse(json).confirmed[packId][0].files[0].path).toBe("sdk/v2/driver.h");
      expect((await inspectVaultBundle(buffer, dst)).isBundle).toBe(true);
      for (const badPath of ["../other", "sdk/../other", "C:/private", "sdk/missing.h"]) {
        const invalid = JSON.parse(json);
        invalid.confirmed[packId][0].files[0].path = badPath;
        const zip = Buffer.from(zipSync({ ...raw, "bundle.json": strToU8(JSON.stringify(invalid)) }));
        await expect(importVaultBundle(zip, dst, db)).rejects.toThrow(/metadata/i);
      }
      const tampered = Buffer.from(zipSync({ ...raw, "shared/chips/stm32f407/sdk/v2/driver.h": strToU8("other") }));
      await expect(inspectVaultBundle(tampered, dst)).rejects.toThrow(/metadata/i);
      await expect(importVaultBundle(tampered, dst, db)).rejects.toThrow(/metadata/i);
      expect(dst.readManifest().chips.stm32f407).toBeUndefined();
      for (const conflictStrategy of ["merge", "skip", "merge", "overwrite"] as const) {
        await importVaultBundle(buffer, dst, db, { conflictStrategy });
        expect(db.listConfirmed([packId]).map(row => row.values)).toEqual([values]);
        expect(db.listAssets({ metadata: { version: "1.28.2" } }).map(a => a.relPath)).toEqual(["sdk/v2/driver.h"]);
      }
    } finally {
      db.close();
      src.db.close();
    }
  });

  it("exports full vault, strips machine paths/junk/symlinks, and restores into a fresh vault with FTS integrity", async () => {
    const src = buildPopulatedSourceVault();
    try {
      const exported = exportVaultBundle(src.vault);
      expect(exported.summary.scope).toBe("vault");
      expect(exported.summary.packCount).toBe(4);
      expect(exported.summary.packs).toEqual([
        "chip:nrf52840",
        "chip:stm32f407",
        "component:mpu6050",
        "project:drone-fc",
      ]);
      expect(exported.filename).toMatch(/^embedded-vault-backup-\d{4}-\d{2}-\d{2}\.zip$/);
      expect(isVaultBundleZip(exported.buffer)).toBe(true);

      const rawEntries = unzipSync(new Uint8Array(exported.buffer));
      const entryNames = Object.keys(rawEntries);
      expect(entryNames).toContain("bundle.json");
      expect(entryNames.some((n) => n.startsWith(".index/"))).toBe(false);
      expect(entryNames.some((n) => n.startsWith(".staging/"))).toBe(false);
      expect(entryNames.some((n) => n.endsWith(".DS_Store"))).toBe(false);
      expect(entryNames.some((n) => n.includes("escape_link.md"))).toBe(false);
      expect(entryNames).toContain("projects/drone-fc/notes/local/docs/ws_pinout.md");
      expect(entryNames).toContain("projects/drone-fc/pdfs/local/0-Drone_Schematic_RevA.pdf");

      const parsedBundleJson = JSON.parse(strFromU8(rawEntries["bundle.json"]!)) as {
        format: string;
        version: number;
        projects: Record<string, { workspacePath?: string; localAssets: Record<string, string[]> }>;
      };
      expect(parsedBundleJson.format).toBe(VAULT_BUNDLE_FORMAT);
      expect(parsedBundleJson.version).toBe(VAULT_BUNDLE_VERSION);
      expect(parsedBundleJson.projects["drone-fc"]?.workspacePath).toBeUndefined();
      expect(parsedBundleJson.projects["drone-fc"]?.localAssets.notes).toEqual([]);
      expect(parsedBundleJson.projects["drone-fc"]?.localAssets.pdfs).toEqual([]);

      const dstDir = makeTempDir("bundle-dst-vault-");
      const dstVault = new VaultManager(dstDir);
      dstVault.ensureLayout();
      const dstDb = new VaultDb(dstVault.dbPath);

      try {
        const inspect = await inspectVaultBundle(exported.buffer, dstVault);
        expect(inspect.isBundle).toBe(true);
        if (!inspect.isBundle) throw new Error("Expected bundle");
        expect(inspect.totalFiles).toBe(exported.summary.fileCount);
        expect(inspect.totalBytes).toBe(exported.summary.totalBytes);
        expect(inspect.packs.every((p) => p.conflict === false)).toBe(true);

        const imported = await importVaultBundle(exported.buffer, dstVault, dstDb);
        expect(imported.importedPacks).toEqual([
          "chip:nrf52840",
          "chip:stm32f407",
          "component:mpu6050",
          "project:drone-fc",
        ]);
        expect(imported.skippedPacks).toEqual([]);
        expect(imported.filesImported).toBe(exported.summary.fileCount);

        const dstManifest = dstVault.readManifest();
        expect(dstManifest.projects["drone-fc"]?.uses).toEqual({
          chips: ["stm32f407"],
          components: ["mpu6050"],
        });
        expect(dstManifest.projects["drone-fc"]?.workspacePath).toBeUndefined();

        expect(dstDb.findSymbolsExact({ name: "HAL_SPI_Init", packIds: ["chip:stm32f407"] })).toHaveLength(1);
        expect(
          dstDb.findSymbolsExact({ name: "mpu6050_read_accel", packIds: ["component:mpu6050"] }),
        ).toHaveLength(1);
        expect(
          dstDb.listRegistersForPeripheral({ peripheral: "SPI1", packIds: ["chip:stm32f407"] }),
        ).toHaveLength(1);
        expect(dstDb.listExamples({ packIds: ["chip:stm32f407"] })).toHaveLength(1);
        expect(
          dstDb.searchNoteSections({ query: "PB6", packIds: ["project:drone-fc"] }),
        ).toHaveLength(1);
        expect(
          dstDb.listAssets({ packIds: ["project:drone-fc"], category: "pdf" }).map((a) => a.relPath),
        ).toContain("pdfs/local/0-Drone_Schematic_RevA.pdf");
        expect(
          dstDb.listAssets({ packIds: ["chip:stm32f407"], category: "pdf" }).map((a) => a.pdfSubtype),
        ).toEqual(["datasheet"]);

        dstDb.checkFtsIntegrity();
      } finally {
        dstDb.close();
      }
    } finally {
      src.db.close();
    }
  });

  it("supports single shared pack export and project export with includeMountedShared=true vs false", async () => {
    const src = buildPopulatedSourceVault();
    try {
      const singleComp = exportVaultBundle(src.vault, { packId: "component:mpu6050" });
      expect(singleComp.summary.scope).toBe("pack");
      expect(singleComp.summary.packs).toEqual(["component:mpu6050"]);

      const projWithShared = exportVaultBundle(src.vault, {
        packId: "project:drone-fc",
        includeMountedShared: true,
      });
      expect(projWithShared.summary.scope).toBe("project");
      expect(projWithShared.summary.packs).toEqual([
        "chip:stm32f407",
        "component:mpu6050",
        "project:drone-fc",
      ]);

      const projOnly = exportVaultBundle(src.vault, {
        packId: "project:drone-fc",
        includeMountedShared: false,
      });
      expect(projOnly.summary.scope).toBe("project");
      expect(projOnly.summary.packs).toEqual(["project:drone-fc"]);

      const dstVault = new VaultManager(makeTempDir("bundle-proj-only-"));
      dstVault.ensureLayout();
      const dstDb = new VaultDb(dstVault.dbPath);
      try {
        const res = await importVaultBundle(projOnly.buffer, dstVault, dstDb);
        expect(res.importedPacks).toEqual(["project:drone-fc"]);
        const manifest = dstVault.readManifest();
        expect(Object.keys(manifest.chips)).toEqual([]);
        expect(manifest.projects["drone-fc"]?.uses).toEqual({
          chips: ["stm32f407"],
          components: ["mpu6050"],
        });
      } finally {
        dstDb.close();
      }

      expect(() => exportVaultBundle(src.vault, { maxBytes: 100 })).toThrow(/maxBytes/i);
    } finally {
      src.db.close();
    }
  });

  it("handles merge, skip, and overwrite conflict strategies accurately on disk and SQLite", async () => {
    const bundleVaultDir = makeTempDir("bundle-conflict-src-");
    const bundleVault = new VaultManager(bundleVaultDir);
    bundleVault.ensureLayout();
    const bundleDb = new VaultDb(bundleVault.dbPath);
    bundleVault.createSharedPack({
      kind: "chip",
      slug: "stm32f407",
      name: "STM32F407 Bundle",
      description: "From bundle",
    });
    fs.writeFileSync(
      path.join(bundleVault.categoryDir("chip", "stm32f407", "sdk"), "new_api.h"),
      "int bundle_new_fn(void);\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(bundleVault.categoryDir("chip", "stm32f407", "note"), "shared.md"),
      "# Bundle Note\n\n## Update\n\nUpdated from bundle.\n",
      "utf8",
    );
    bundleVault.createProject({
      slug: "drone-fc",
      name: "Drone FC",
      uses: { chips: ["stm32f407"], components: [] },
    });
    fs.writeFileSync(
      path.join(bundleVault.categoryDir("project", "drone-fc", "note"), "bundle_only.md"),
      "# Bundle Project Note\n\n## Payload\n\nImported content.\n",
      "utf8",
    );
    new VaultIndexer(bundleVault, bundleDb).indexAll();
    const bundleZip = exportVaultBundle(bundleVault).buffer;
    bundleDb.close();

    const makeTargetVault = () => {
      const targetVault = new VaultManager(makeTempDir("bundle-conflict-dst-"));
      targetVault.ensureLayout();
      const targetDb = new VaultDb(targetVault.dbPath);
      targetVault.createSharedPack({
        kind: "chip",
        slug: "stm32f407",
        name: "STM32F407 Existing",
        description: "Local chip description",
      });
      targetVault.createSharedPack({
        kind: "component",
        slug: "bmp280",
        name: "BMP280 Barometer",
      });
      fs.writeFileSync(
        path.join(targetVault.categoryDir("chip", "stm32f407", "sdk"), "existing_only.h"),
        "int local_existing_fn(void);\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(targetVault.categoryDir("chip", "stm32f407", "note"), "shared.md"),
        "# Old Note\n\n## Legacy\n\nOld body.\n",
        "utf8",
      );
      targetVault.createProject({
        slug: "drone-fc",
        name: "Local Drone",
        uses: { chips: [], components: ["bmp280"] },
      });
      fs.writeFileSync(
        path.join(targetVault.categoryDir("project", "drone-fc", "note"), "local_only.md"),
        "# Local Only\n\n## Keep\n\nKeep me on merge.\n",
        "utf8",
      );
      new VaultIndexer(targetVault, targetDb).indexAll();
      return { targetVault, targetDb };
    };

    {
      const { targetVault, targetDb } = makeTargetVault();
      try {
        const inspect = await inspectVaultBundle(bundleZip, targetVault);
        expect(inspect.isBundle).toBe(true);
        if (!inspect.isBundle) throw new Error("Expected bundle");
        expect(inspect.packs.every((p) => p.conflict)).toBe(true);

        const skipRes = await importVaultBundle(bundleZip, targetVault, targetDb, {
          conflictStrategy: "skip",
        });
        expect(skipRes.importedPacks).toEqual([]);
        expect(skipRes.skippedPacks).toEqual(["chip:stm32f407", "project:drone-fc"]);
        expect(targetDb.findSymbolsExact({ name: "bundle_new_fn" })).toEqual([]);
        expect(targetDb.findSymbolsExact({ name: "local_existing_fn" })).toHaveLength(1);
        expect(
          fs.existsSync(path.join(targetVault.categoryDir("chip", "stm32f407", "sdk"), "new_api.h")),
        ).toBe(false);
        expect(targetVault.readManifest().projects["drone-fc"]?.uses).toEqual({
          chips: [],
          components: ["bmp280"],
        });
      } finally {
        targetDb.close();
      }
    }

    {
      const { targetVault, targetDb } = makeTargetVault();
      try {
        const mergeRes = await importVaultBundle(bundleZip, targetVault, targetDb, {
          conflictStrategy: "merge",
        });
        expect(mergeRes.importedPacks).toEqual(["chip:stm32f407", "project:drone-fc"]);
        expect(targetVault.readManifest().chips["stm32f407"]?.name).toBe("STM32F407 Existing");
        expect(targetVault.readManifest().projects["drone-fc"]?.uses).toEqual({
          chips: ["stm32f407"],
          components: ["bmp280"],
        });
        expect(targetDb.findSymbolsExact({ name: "local_existing_fn" })).toHaveLength(1);
        expect(targetDb.findSymbolsExact({ name: "bundle_new_fn" })).toHaveLength(1);
        expect(
          fs.existsSync(
            path.join(targetVault.categoryDir("project", "drone-fc", "note"), "local_only.md"),
          ),
        ).toBe(true);
        expect(
          fs.existsSync(
            path.join(targetVault.categoryDir("project", "drone-fc", "note"), "bundle_only.md"),
          ),
        ).toBe(true);
        expect(targetDb.searchNoteSections({ query: "Updated from bundle" })).toHaveLength(1);
        targetDb.checkFtsIntegrity();
      } finally {
        targetDb.close();
      }
    }

    {
      const { targetVault, targetDb } = makeTargetVault();
      try {
        const overRes = await importVaultBundle(bundleZip, targetVault, targetDb, {
          conflictStrategy: "overwrite",
        });
        expect(overRes.importedPacks).toEqual(["chip:stm32f407", "project:drone-fc"]);
        expect(targetVault.readManifest().chips["stm32f407"]?.name).toBe("STM32F407 Bundle");
        expect(targetVault.readManifest().projects["drone-fc"]?.uses).toEqual({
          chips: ["stm32f407"],
          components: [],
        });
        expect(targetDb.findSymbolsExact({ name: "local_existing_fn" })).toEqual([]);
        expect(targetDb.findSymbolsExact({ name: "bundle_new_fn" })).toHaveLength(1);
        expect(
          fs.existsSync(
            path.join(targetVault.categoryDir("chip", "stm32f407", "sdk"), "existing_only.h"),
          ),
        ).toBe(false);
        expect(
          fs.existsSync(
            path.join(targetVault.categoryDir("project", "drone-fc", "note"), "local_only.md"),
          ),
        ).toBe(false);
        targetDb.checkFtsIntegrity();
      } finally {
        targetDb.close();
      }
    }
  });

  it("rejects forged bundle manifests, zip-slip traversal, undeclared packs, and invalid entry paths cleanly", async () => {
    const vault = new VaultManager(makeTempDir("bundle-sec-vault-"));
    vault.ensureLayout();
    const db = new VaultDb(vault.dbPath);

    try {
      const nonBundleZip = Buffer.from(zipSync({ "sdk/foo.h": strToU8("int x;\n") }));
      expect(isVaultBundleZip(nonBundleZip)).toBe(false);
      expect(await inspectVaultBundle(nonBundleZip, vault)).toEqual({ isBundle: false });
      await expect(importVaultBundle(nonBundleZip, vault, db)).rejects.toThrow(/bundle\.json/i);

      expect(isVaultBundleZip(Buffer.from("not-a-zip"))).toBe(false);
      expect(
        isVaultBundleZip(Buffer.from(zipSync({ "bundle.json": strToU8('{"other":1}') }))),
      ).toBe(false);

      const traversalZip = Buffer.from(
        zipSync({
          "bundle.json": strToU8(
            JSON.stringify({
              format: VAULT_BUNDLE_FORMAT,
              version: VAULT_BUNDLE_VERSION,
              createdAt: "2026-01-01T00:00:00Z",
              scope: "vault",
              chips: {},
              components: {},
              projects: {},
            }),
          ),
          "../evil.txt": strToU8("pwn"),
        }),
      );
      await expect(inspectVaultBundle(traversalZip, vault)).rejects.toThrow(/traversal/i);
      await expect(importVaultBundle(traversalZip, vault, db)).rejects.toThrow(/traversal/i);

      const badFormatZip = Buffer.from(
        zipSync({
          "bundle.json": strToU8(
            JSON.stringify({
              format: "forged-format",
              version: 1,
              createdAt: "2026-01-01T00:00:00Z",
              scope: "vault",
            }),
          ),
        }),
      );
      await expect(inspectVaultBundle(badFormatZip, vault)).rejects.toThrow();

      const undeclaredPackZip = Buffer.from(
        zipSync({
          "bundle.json": strToU8(
            JSON.stringify({
              format: VAULT_BUNDLE_FORMAT,
              version: VAULT_BUNDLE_VERSION,
              createdAt: "2026-01-01T00:00:00Z",
              scope: "vault",
              chips: {},
              components: {},
              projects: {},
            }),
          ),
          "shared/chips/ghost/sdk/evil.h": strToU8("int ghost(void);\n"),
        }),
      );
      await expect(inspectVaultBundle(undeclaredPackZip, vault)).rejects.toThrow(/undeclared/i);
      await expect(importVaultBundle(undeclaredPackZip, vault, db)).rejects.toThrow(/undeclared/i);

      const badCategoryZip = Buffer.from(
        zipSync({
          "bundle.json": strToU8(
            JSON.stringify({
              format: VAULT_BUNDLE_FORMAT,
              version: VAULT_BUNDLE_VERSION,
              createdAt: "2026-01-01T00:00:00Z",
              scope: "pack",
              chips: {
                stm32: {
                  kind: "chip",
                  slug: "stm32",
                  name: "STM32",
                  description: "",
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                },
              },
              components: {},
              projects: {},
            }),
          ),
          "shared/chips/stm32/unknown_dir/file.txt": strToU8("bad"),
        }),
      );
      await expect(inspectVaultBundle(badCategoryZip, vault)).rejects.toThrow(/category/i);

      const smuggledLocalAssetsZip = Buffer.from(
        zipSync({
          "bundle.json": strToU8(
            JSON.stringify({
              format: VAULT_BUNDLE_FORMAT,
              version: VAULT_BUNDLE_VERSION,
              createdAt: "2026-01-01T00:00:00Z",
              scope: "project",
              chips: {},
              components: {},
              projects: {
                victim: {
                  kind: "project",
                  slug: "victim",
                  name: "Victim",
                  description: "",
                  uses: { chips: [], components: [] },
                  workspacePath: "/etc",
                  localAssets: { notes: ["/etc/passwd"] },
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                },
              },
            }),
          ),
        }),
      );
      const smuggleRes = await importVaultBundle(smuggledLocalAssetsZip, vault, db);
      expect(smuggleRes.warnings.some((w) => w.includes("workspacePath/localAssets"))).toBe(true);
      expect(vault.readManifest().projects["victim"]?.workspacePath).toBeUndefined();
      expect(vault.readManifest().projects["victim"]?.localAssets.notes).toEqual([]);
      expect(db.listAssets({ packIds: ["project:victim"] })).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("runs emb-vault export and emb-vault import CLI commands end-to-end", { timeout: 20000 }, () => {
    const src = buildPopulatedSourceVault();
    src.db.close();

    const helpOut = execFileSync("node", [DIST_CLI_BIN, "--help"], { encoding: "utf8" });
    expect(helpOut).toContain("export");
    expect(helpOut).toContain("import");

    const cliWorkDir = makeTempDir("bundle-cli-cwd-");
    const exportDefaultOut = execFileSync(
      "node",
      [DIST_CLI_BIN, "export", "--vault", src.vaultDir, "--pack", "project:drone-fc", "--no-shared"],
      { cwd: cliWorkDir, encoding: "utf8" },
    );
    expect(exportDefaultOut).toContain("Exported 1 pack(s)");
    const createdFiles = fs.readdirSync(cliWorkDir).filter((f) => f.endsWith(".zip"));
    expect(createdFiles).toHaveLength(1);

    const outZipPath = path.join(cliWorkDir, "full-vault.zip");
    const exportFullOut = execFileSync(
      "node",
      [DIST_CLI_BIN, "export", "--vault", src.vaultDir, "-o", outZipPath],
      { encoding: "utf8" },
    );
    expect(exportFullOut).toContain("Exported 4 pack(s)");
    expect(fs.existsSync(outZipPath)).toBe(true);

    const dstVaultDir = makeTempDir("bundle-cli-dst-");
    const importOut = execFileSync(
      "node",
      [DIST_CLI_BIN, "import", outZipPath, "--vault", dstVaultDir, "--conflict", "overwrite"],
      { encoding: "utf8" },
    );
    expect(importOut).toContain("Imported 4 pack(s)");

    const dstStatusOut = execFileSync(
      "node",
      [DIST_CLI_BIN, "status", "--vault", dstVaultDir],
      { encoding: "utf8" },
    );
    expect(dstStatusOut).toContain("2 chip(s), 1 component(s), 0 board(s), 1 project(s)");
    expect(dstStatusOut).toContain("chip:stm32f407");
    expect(dstStatusOut).toContain("project:drone-fc");
  });
});
