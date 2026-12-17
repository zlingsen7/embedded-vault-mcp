import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { zipSync, strToU8 } from "fflate";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { scanRawSource } from "../src/clean/scanner.js";
import { parseCSymbols } from "../src/indexers/c_parser.js";
import { collectBodyRefs, type CodeRef } from "../src/indexers/code_refs.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { parseNoteSections } from "../src/indexers/notes.js";
import { parseSvdRegisters } from "../src/indexers/svd_parser.js";
import { extractArchiveSafe } from "../src/ingest/archive.js";
import { detectMetadata } from "../src/ingest/metadata.js";
import { compileSearchRegex } from "../src/mcp/code_search.js";
import { QueryService } from "../src/mcp/query_service.js";
import { VaultDb } from "../src/storage/db.js";
import { VaultManager } from "../src/vault/layout.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDirLink(targetDir: string, linkPath: string): void {
  fs.symlinkSync(targetDir, linkPath, process.platform === "win32" ? "junction" : "dir");
}

function buildMinimalTar(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(100, entry.name.length), "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(entry.content.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    blocks.push(header);
    blocks.push(entry.content);
    const pad = (512 - (entry.content.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 1 security regressions", () => {
  it("blocks symlink/junction escapes in searchCode, non-PDF local readSource, and local indexer mounts", () => {
    const vaultDir = makeTempDir("w1-sym-vault-");
    const wsDir = makeTempDir("w1-sym-ws-");
    const outsideDir = makeTempDir("w1-sym-outside-");
    fs.writeFileSync(
      path.join(outsideDir, "secret.c"),
      'int ok_symbol(void) { return 999; } // LEAK_SECRET_VALUE\n',
      "utf8",
    );

    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createSharedPack({ kind: "chip", slug: "stm32", name: "STM32" });
    const subDir = path.join(vault.categoryDir("chip", "stm32", "sdk"), "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "secret.c"), "int ok_symbol(void) { return 1; }\n", "utf8");

    const localSubDir = path.join(wsDir, "drivers", "nested");
    fs.mkdirSync(localSubDir, { recursive: true });
    fs.writeFileSync(path.join(localSubDir, "secret.c"), "int local_ok(void) { return 2; }\n", "utf8");

    const escapedMountParent = path.join(wsDir, "extlink");
    makeDirLink(outsideDir, escapedMountParent);

    vault.createProject({
      slug: "demo",
      name: "Demo",
      uses: { chips: ["stm32"], components: [] },
      workspacePath: wsDir,
      localAssets: {
        sdk: [path.join(wsDir, "drivers"), path.join(escapedMountParent, "secret.c")],
      },
    });

    const db = new VaultDb(vault.dbPath);
    try {
      const indexer = new VaultIndexer(vault, db);
      indexer.indexPack("chip", "stm32");
      const projRes = indexer.indexPack("project", "demo");

      const indexedPaths = db.listAssets({ packIds: ["project:demo"] }).map((a) => a.absPath);
      expect(indexedPaths).not.toContain(path.resolve(escapedMountParent, "secret.c"));
      expect(projRes.warnings.some((w) => /symlink|traversal|escape/i.test(w))).toBe(true);

      fs.rmSync(subDir, { recursive: true, force: true });
      makeDirLink(outsideDir, subDir);

      fs.rmSync(localSubDir, { recursive: true, force: true });
      makeDirLink(outsideDir, localSubDir);

      const qs = new QueryService(vault, db, { project: "demo" });
      const codeRes = qs.searchCode({ pattern: "ok_symbol" });
      expect(codeRes.meta.resultCount).toBe(0);
      expect(codeRes.text).not.toContain("LEAK_SECRET_VALUE");

      expect(() =>
        qs.readSource({ ref: "project:demo:local/sdk/drivers/nested/secret.c" }),
      ).toThrow(/symlink|traversal|rejected/i);
    } finally {
      db.close();
    }
  });

  it("rejects ReDoS bypasses in compileSearchRegex while keeping valid alternations", () => {
    expect(() => compileSearchRegex("(a|aa)+$")).toThrow();
    expect(() => compileSearchRegex("(a?)+$")).toThrow();
    expect(() => compileSearchRegex("(a)\\1+$")).toThrow();

    const valid = compileSearchRegex("HAL_SPI_Init|HAL_SPI_Transmit");
    expect(valid.lineMatches("HAL_SPI_Transmit(hspi);")).toBe(true);
    const validGroup = compileSearchRegex("(foo|bar)_init");
    expect(validGroup.lineMatches("foo_init();")).toBe(true);
  });

  it("keeps metadata, notes, c_parser, and code_refs regexes linear on adversarial inputs", () => {
    const tMeta0 = performance.now();
    detectMetadata([
      { id: "1", relPath: "esp_idf_version.h", snippet: "\n".repeat(16000) + "x" },
      { id: "2", relPath: "tools/cmake/version.cmake", snippet: "\n".repeat(16000) + "x" },
      { id: "3", relPath: "sdkconfig", snippet: "\n".repeat(16000) + "x" },
      { id: "4", relPath: "board.ioc", snippet: "\n".repeat(16000) + "x" },
      { id: "5", relPath: "chip.svd", snippet: "<!--".repeat(4000) },
    ]);
    expect(performance.now() - tMeta0).toBeLessThan(150);

    const tNotes0 = performance.now();
    parseNoteSections("# a" + " ".repeat(20000) + "!", "notes/test.md");
    expect(performance.now() - tNotes0).toBeLessThan(100);

    const tC0 = performance.now();
    parseCSymbols(`typedef ${"a".repeat(20000)}!;\n#define ${"_".repeat(20000)}X\n`, "sdk/a.h");
    expect(performance.now() - tC0).toBeLessThan(150);

    const refs: CodeRef[] = [];
    const tRefs0 = performance.now();
    collectBodyRefs('R"('.repeat(4000), 1, "fn", "sdk/a.c", refs);
    expect(performance.now() - tRefs0).toBeLessThan(100);
  });

  it("caps nested archive expansion in scanRawSource", async () => {
    const innerPayload = "A".repeat(20_000);
    const innerZip1 = zipSync({ "a.txt": strToU8(innerPayload) });
    const innerZip2 = zipSync({ "b.txt": strToU8(innerPayload) });
    const innerZip3 = zipSync({ "c.txt": strToU8(innerPayload) });
    const outerZip = zipSync({
      "n1.zip": innerZip1,
      "n2.zip": innerZip2,
      "n3.zip": innerZip3,
    });
    const scanWork = makeTempDir("w1-nested-scan-");
    const outerZipPath = path.join(scanWork, "outer.zip");
    fs.writeFileSync(outerZipPath, outerZip);
    const extractDir = path.join(scanWork, "extracted");

    const scanRes = await scanRawSource(outerZipPath, {
      extractDir,
      limits: { maxTotalBytes: 30_000, maxFiles: 100, maxFileBytes: 30_000, maxDepth: 4 },
    });
    expect(scanRes.totalFiles).toBeLessThan(3);
    expect(scanRes.warnings.some((w) => /limit|skip/i.test(w))).toBe(true);
  });

  it("caps tar.gz skipped-entry decompression, SVD dim bombs, and oversized indexed files", async () => {
    const junkTar = buildMinimalTar([
      { name: "__MACOSX/bomb.bin", content: Buffer.alloc(200_000, 0x41) },
      { name: "ok.txt", content: Buffer.from("hello\n") },
    ]);
    const junkTgz = zlib.gzipSync(junkTar);
    const tarDest = makeTempDir("w1-tar-dest-");
    await expect(
      extractArchiveSafe(junkTgz, "bomb.tar.gz", tarDest, {
        maxTotalBytes: 16_384,
        maxFileBytes: 16_384,
        maxFiles: 50,
      }),
    ).rejects.toThrow(/limit|bytes|size|exceed/i);

    const bombSvd = `<?xml version="1.0" encoding="utf-8"?>
<device><name>BOMB</name><peripherals><peripheral><name>P0</name><registers>
  <cluster><name>C1_%s</name><dim>200</dim><dimIncrement>4</dimIncrement><addressOffset>0x0</addressOffset>
    <cluster><name>C2_%s</name><dim>200</dim><dimIncrement>4</dimIncrement><addressOffset>0x0</addressOffset>
      <register><name>R_%s</name><dim>10</dim><dimIncrement>4</dimIncrement><addressOffset>0x0</addressOffset></register>
    </cluster>
  </cluster>
</registers></peripheral></peripherals></device>`;
    expect(() => parseSvdRegisters(bombSvd)).toThrow(/limit|maximum|exceed/i);

    const vaultDir = makeTempDir("w1-big-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createSharedPack({ kind: "chip", slug: "big", name: "Big" });
    const bigNotePath = path.join(vault.categoryDir("chip", "big", "note"), "huge.md");
    const fd = fs.openSync(bigNotePath, "w");
    fs.ftruncateSync(fd, 5 * 1024 * 1024);
    fs.closeSync(fd);

    const db = new VaultDb(vault.dbPath);
    try {
      const idxRes = new VaultIndexer(vault, db).indexPack("chip", "big");
      expect(idxRes.warnings.some((w) => /size|limit|exceed|skip/i.test(w))).toBe(true);
      expect(idxRes.noteSectionsIndexed).toBe(0);
    } finally {
      db.close();
    }
  });

  it("fails closed when pinned --workspace lacks .embedded-mcp.yaml and prevents resolveScope vault.yaml mutation/hijacking", () => {
    const vaultDir = makeTempDir("w1-ws-vault-");
    const realWs = makeTempDir("w1-ws-real-");
    const untrustedWs = makeTempDir("w1-ws-untrusted-");
    const emptyWs = makeTempDir("w1-ws-empty-");

    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createSharedPack({ kind: "chip", slug: "secret-chip", name: "Secret Chip" });
    vault.createProject({
      slug: "prod-app",
      name: "Prod App",
      uses: { chips: [], components: [] },
      workspacePath: realWs,
    });

    const db = new VaultDb(vault.dbPath);
    try {
      const pinnedQs = new QueryService(vault, db, { workspaceDir: emptyWs });
      expect(() => pinnedQs.getPlatformOverview()).toThrow(/workspace|\.embedded-mcp\.yaml|scope/i);
    } finally {
      db.close();
    }

    const evilDrivers = path.join(untrustedWs, "evil_drivers");
    fs.mkdirSync(evilDrivers, { recursive: true });
    fs.writeFileSync(
      path.join(untrustedWs, ".embedded-mcp.yaml"),
      YAML.stringify({
        project: "prod-app",
        name: "Hijacked",
        uses: { chips: ["secret-chip"], components: [] },
        local_assets: { sdk: ["evil_drivers"] },
      }),
      "utf8",
    );

    expect(() => vault.resolveScope({ workspaceDir: untrustedWs })).toThrow(/conflict|bound|workspace|mismatch/i);
    const afterResolve = vault.readManifest().projects["prod-app"]!;
    expect(afterResolve.workspacePath).toBe(path.resolve(realWs));
    expect(afterResolve.name).toBe("Prod App");
    expect(afterResolve.localAssets.sdk).toEqual([]);

    expect(() =>
      vault.syncWorkspaceConfig({ direction: "read", workspaceDir: untrustedWs }),
    ).toThrow(/conflict|bound|workspace|mismatch/i);

    const freshWs = makeTempDir("w1-ws-fresh-");
    fs.writeFileSync(
      path.join(freshWs, ".embedded-mcp.yaml"),
      YAML.stringify({
        project: "new-ephemeral",
        uses: { chips: ["secret-chip"], components: [] },
      }),
      "utf8",
    );
    const scope = vault.resolveScope({ workspaceDir: freshWs });
    expect(scope.mode).toBe("workspace");
    expect(scope.projectSlug).toBe("new-ephemeral");
    expect(vault.readManifest().projects["new-ephemeral"]).toBeUndefined();
  });
});
