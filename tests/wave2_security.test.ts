import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildAllMcpClientConfigs, runVaultSetup } from "../src/clean/setup.js";
import { PackSlugSchema } from "../src/domain/types.js";
import { VaultIndexer } from "../src/indexers/indexer.js";
import { validateArchiveEntryPath } from "../src/ingest/archive.js";
import { createPanelServer, startPanelServer } from "../src/panel/server.js";
import { UpdateManager } from "../src/panel/updater.js";
import { VaultDb } from "../src/storage/db.js";
import { exportVaultBundle } from "../src/vault/bundle.js";
import { VaultManager } from "../src/vault/layout.js";
import { normalizeNoteSubPath } from "../src/vault/notes_writer.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sendRawHttp(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(payload);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (c) => chunks.push(c));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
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

describe("Wave 2 security regressions", () => {
  it("validates updater repo slug, pins github.com URLs to repo, blocks redirect SSRF, caps checksum size, and uses unique installer path", async () => {
    expect(() => new UpdateManager({ repo: "../evil/repo" })).toThrow(/repo/i);

    const visited: string[] = [];
    const redirectUpdater = new UpdateManager({
      currentVersion: "0.2.0",
      platform: "win32",
      repo: "zlingsen7/embedded-vault-mcp",
      downloadDir: makeTempDir("w2-upd-redir-"),
      fetchImpl: async (input, init) => {
        const url = String(input);
        visited.push(url);
        expect(init?.redirect).toBe("manual");
        if (url.endsWith("/releases/latest")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://evil.example.com/fake-release" },
          });
        }
        return new Response("should not be fetched", { status: 200 });
      },
    });
    const redirCheck = await redirectUpdater.checkForUpdate({ force: true });
    expect(redirCheck.error).toBeTruthy();
    expect(visited).toEqual([
      "https://api.github.com/repos/zlingsen7/embedded-vault-mcp/releases/latest",
    ]);

    const crossRepoUpdater = new UpdateManager({
      currentVersion: "0.2.0",
      platform: "win32",
      repo: "zlingsen7/embedded-vault-mcp",
      downloadDir: makeTempDir("w2-upd-repo-"),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            tag_name: "v0.9.0",
            html_url: "https://github.com/attacker/evil/releases/tag/v0.9.0",
            assets: [
              {
                name: "Embedded-Vault-0.9.0-lite-win-x64-Setup.exe",
                browser_download_url:
                  "https://github.com/attacker/evil/releases/download/v0.9.0/Setup.exe",
                size: 16,
              },
              {
                name: "Embedded-Vault-0.9.0-lite-win-x64-SHA256SUMS.txt",
                browser_download_url:
                  "https://github.com/attacker/evil/releases/download/v0.9.0/SHA256SUMS.txt",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    const crossCheck = await crossRepoUpdater.checkForUpdate({ force: true });
    expect(crossCheck.canAutoInstall).toBe(false);

    const payload = Buffer.from("MZ-installer-bytes");
    const hash = crypto.createHash("sha256").update(payload).digest("hex");
    const launched: string[] = [];
    const dlDir = makeTempDir("w2-upd-ok-");

    const hugeSumUpdater = new UpdateManager({
      currentVersion: "0.2.0",
      platform: "win32",
      repo: "zlingsen7/embedded-vault-mcp",
      downloadDir: dlDir,
      launchInstaller: (p) => launched.push(p),
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/releases/latest")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.4.0",
              html_url: "https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.4.0",
              assets: [
                {
                  name: "Embedded-Vault-0.4.0-lite-win-x64-Setup.exe",
                  browser_download_url:
                    "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.4.0/Embedded-Vault-0.4.0-lite-win-x64-Setup.exe",
                  size: payload.length,
                },
                {
                  name: "Embedded-Vault-0.4.0-lite-win-x64-SHA256SUMS.txt",
                  browser_download_url:
                    "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.4.0/Embedded-Vault-0.4.0-lite-win-x64-SHA256SUMS.txt",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("SHA256SUMS.txt")) {
          return new Response(`${hash}  Embedded-Vault-0.4.0-lite-win-x64-Setup.exe\n${"x".repeat(100_000)}`, {
            status: 200,
          });
        }
        return new Response(payload, { status: 200 });
      },
    });
    await expect(hugeSumUpdater.applyUpdate()).rejects.toThrow(/size|limit|体积|大小/i);
    expect(launched).toHaveLength(0);

    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const sumsText = `${hash}  Embedded-Vault-0.4.0-lite-win-x64-Setup.exe\n`;
    const sigBase64 = crypto.sign(null, Buffer.from(sumsText, "utf8"), privateKey).toString("base64");

    const signedUpdater = new UpdateManager({
      currentVersion: "0.2.0",
      platform: "win32",
      repo: "zlingsen7/embedded-vault-mcp",
      downloadDir: dlDir,
      signaturePublicKeyPem: pubPem,
      launchInstaller: (p) => launched.push(p),
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/releases/latest")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.4.0",
              html_url: "https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.4.0",
              assets: [
                {
                  name: "Embedded-Vault-0.4.0-lite-win-x64-Setup.exe",
                  browser_download_url:
                    "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.4.0/Embedded-Vault-0.4.0-lite-win-x64-Setup.exe",
                  size: payload.length,
                },
                {
                  name: "Embedded-Vault-0.4.0-lite-win-x64-SHA256SUMS.txt",
                  browser_download_url:
                    "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.4.0/Embedded-Vault-0.4.0-lite-win-x64-SHA256SUMS.txt",
                },
                {
                  name: "Embedded-Vault-0.4.0-lite-win-x64-SHA256SUMS.txt.sig",
                  browser_download_url:
                    "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.4.0/Embedded-Vault-0.4.0-lite-win-x64-SHA256SUMS.txt.sig",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("SHA256SUMS.txt.sig")) {
          return new Response(sigBase64, { status: 200 });
        }
        if (url.endsWith("SHA256SUMS.txt")) {
          return new Response(sumsText, { status: 200 });
        }
        return new Response(payload, { status: 200 });
      },
    });
    const applied = await signedUpdater.applyUpdate();
    expect(applied.action).toBe("launched_installer");
    expect(launched).toHaveLength(1);
    expect(path.basename(launched[0]!)).not.toBe("Embedded-Vault-0.4.0-lite-win-x64-Setup.exe");
  });

  it("blocks HTTP/1.0 missing Host, requires token for remote bind, avoids write-lock Slowloris, caps staging, and checks preview symlinks", async () => {
    const vaultDir = makeTempDir("w2-panel-vault-");
    const outsideDir = makeTempDir("w2-panel-outside-");
    fs.writeFileSync(path.join(outsideDir, "a.c"), "int secret_preview = 1;\n", "utf8");

    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createSharedPack({ kind: "chip", slug: "stm32", name: "STM32" });
    const subDir = path.join(vault.categoryDir("chip", "stm32", "sdk"), "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "a.c"), "int ok = 1;\n", "utf8");

    const db = new VaultDb(vault.dbPath);
    new VaultIndexer(vault, db).indexPack("chip", "stm32");

    const { server, close } = createPanelServer({ vault, db });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
    const port = addr.port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await close();
      db.close();
    });

    // 1. HTTP/1.0 without Host header must be rejected.
    const rawResp = await sendRawHttp(port, "GET /api/overview HTTP/1.0\r\n\r\n");
    expect(rawResp).toMatch(/^HTTP\/1\.1 403 /);

    // 2. Slow POST body must NOT block concurrent mutating requests on jobs.serialize.
    const slowReq = http.request({
      host: "127.0.0.1",
      port,
      path: "/api/index",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "100",
      },
    });
    slowReq.on("error", () => {});
    slowReq.write('{"force":');
    await new Promise((r) => setTimeout(r, 30));

    const fastRes = await Promise.race([
      fetch(`${baseUrl}/api/shared`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "component", slug: "fast-comp", name: "Fast Comp" }),
      }),
      new Promise<null>((r) => setTimeout(() => r(null), 1500)),
    ]);
    slowReq.destroy();
    expect(fastRes).not.toBeNull();
    expect(fastRes!.status).toBe(201);

    // 3. .staging/ must be capped to at most 5 bundle files.
    const exported = exportVaultBundle(vault, { mode: "full" });
    for (let i = 0; i < 6; i += 1) {
      const form = new FormData();
      form.append("file", new Blob([exported.buffer]), `bundle-${i}.zip`);
      const res = await fetch(`${baseUrl}/api/bundle/inspect`, { method: "POST", body: form });
      expect(res.status).toBe(200);
    }
    const stagingDir = path.join(vault.vaultDir, ".staging");
    const stagedFiles = fs
      .readdirSync(stagingDir)
      .filter((name) => /^bundle-.*\.zip$/i.test(name));
    expect(stagedFiles.length).toBeLessThanOrEqual(5);

    // 4. GET /api/assets/content must reject an asset swapped for a symlink/junction.
    fs.rmSync(subDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, subDir, process.platform === "win32" ? "junction" : "dir");
    const previewRes = await fetch(
      `${baseUrl}/api/assets/content?packId=chip:stm32&relPath=sdk/sub/a.c`,
    );
    expect(previewRes.status).toBeGreaterThanOrEqual(400);
    const previewText = await previewRes.text();
    expect(previewText).not.toContain("secret_preview");

    // 5. Remote bind requires EMB_PANEL_TOKEN when EMB_ALLOW_REMOTE_PANEL=1.
    const prevAllow = process.env.EMB_ALLOW_REMOTE_PANEL;
    const prevToken = process.env.EMB_PANEL_TOKEN;
    process.env.EMB_ALLOW_REMOTE_PANEL = "1";
    delete process.env.EMB_PANEL_TOKEN;
    cleanups.push(() => {
      if (prevAllow === undefined) delete process.env.EMB_ALLOW_REMOTE_PANEL;
      else process.env.EMB_ALLOW_REMOTE_PANEL = prevAllow;
      if (prevToken === undefined) delete process.env.EMB_PANEL_TOKEN;
      else process.env.EMB_PANEL_TOKEN = prevToken;
    });
    await expect(
      startPanelServer({ vaultDir: makeTempDir("w2-remote-"), host: "0.0.0.0", port: 0 }),
    ).rejects.toThrow(/EMB_PANEL_TOKEN/i);
  });

  it("blocks NTFS ADS, trailing dots, control chars, DOS names, prototype slugs, and normalizes indexSingleNote relPath", () => {
    expect(() => validateArchiveEntryPath("evil.exe:note.md")).toThrow(/invalid|windows|path/i);
    expect(() => validateArchiveEntryPath("dir/file.txt.")).toThrow(/invalid|windows|path/i);
    expect(() => validateArchiveEntryPath("dir/CON.txt")).toThrow(/invalid|windows|path/i);
    expect(() => validateArchiveEntryPath("dir/a\x01b.txt")).toThrow(/invalid|windows|path/i);

    expect(() => normalizeNoteSubPath("evil.exe:note.md")).toThrow(/invalid|windows|path/i);
    expect(() => normalizeNoteSubPath("NUL.md")).toThrow(/invalid|windows|path/i);

    expect(PackSlugSchema.safeParse("stm32.").success).toBe(false);
    expect(PackSlugSchema.safeParse("con").success).toBe(false);
    expect(PackSlugSchema.safeParse("nul").success).toBe(false);
    expect(PackSlugSchema.safeParse("constructor").success).toBe(false);
    expect(PackSlugSchema.safeParse("tostring").success).toBe(true);

    const vaultDir = makeTempDir("w2-note-norm-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    vault.createSharedPack({ kind: "chip", slug: "demo", name: "Demo" });
    const notePath = path.join(vault.categoryDir("chip", "demo", "note"), "a.md");
    fs.writeFileSync(notePath, "# Title\nbody\n", "utf8");

    const db = new VaultDb(vault.dbPath);
    try {
      new VaultIndexer(vault, db).indexSingleNote("chip", "demo", "notes/sub/../a.md");
      const assets = db.listAssets({ packIds: ["chip:demo"] });
      expect(assets).toHaveLength(1);
      expect(assets[0]!.relPath).toBe("notes/a.md");
    } finally {
      db.close();
    }
  });

  it("quotes setup commands safely against PowerShell/shell expansion and rejects newlines in paths", () => {
    expect(() =>
      buildAllMcpClientConfigs("/tmp/bad\nrm -rf /", [], { mcpBinPath: "/tmp/mcp.js", nodeCommand: "node" }),
    ).toThrow(/newline|control|invalid/i);

    const tmp = makeTempDir("w2-setup-");
    const evilVault = path.join(tmp, "vault-$(whoami)");
    const homeDir = path.join(tmp, "home");
    const setupRes = runVaultSetup({ vaultDir: evilVault, homeDir });
    if (process.platform === "win32") {
      expect(setupRes.mcpConfigs.claudeCommand).toContain(`'${evilVault}'`);
    }
    const skillText = fs.readFileSync(setupRes.installedSkills[0]!.path, "utf8");
    expect(skillText).not.toContain(`--vault "${evilVault}"`);
  });
});
