import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPanelServer } from "../src/panel/server.js";
import {
  UpdateManager,
  compareSemver,
  isTrustedGitHubUrl,
  parseSha256Sums,
  pickReleaseAssets,
} from "../src/panel/updater.js";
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
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GitHub release updater", () => {
  it("compares semver versions and validates trusted GitHub HTTPS hosts", () => {
    expect(compareSemver("v0.3.0", "0.2.0")).toBe(1);
    expect(compareSemver("0.2.1", "0.2.0")).toBe(1);
    expect(compareSemver("0.2.0", "0.2.0")).toBe(0);
    expect(compareSemver("0.2.0", "0.2.0-rc.1")).toBe(1);
    expect(compareSemver("0.2.0-rc.2", "0.2.0-rc.1")).toBe(1);
    expect(compareSemver("0.1.9", "0.2.0")).toBe(-1);

    expect(isTrustedGitHubUrl("https://api.github.com/repos/a/b/releases/latest")).toBe(true);
    expect(isTrustedGitHubUrl("https://github.com/a/b/releases/download/v0.3.0/app.exe")).toBe(true);
    expect(isTrustedGitHubUrl("https://objects.githubusercontent.com/file.exe")).toBe(true);
    expect(isTrustedGitHubUrl("http://github.com/a/b")).toBe(false);
    expect(isTrustedGitHubUrl("https://evil.example.com/Setup.exe")).toBe(false);
    expect(isTrustedGitHubUrl("file:///C:/Windows/calc.exe")).toBe(false);
  });

  it("prefers lite Windows Setup.exe and parses SHA256SUMS.txt", () => {
    const picked = pickReleaseAssets(
      [
        { name: "Embedded-Vault-0.3.0-windows-x64.zip", browser_download_url: "https://github.com/z/r/releases/download/v0.3.0/a.zip" },
        { name: "Embedded-Vault-0.3.0-windows-x64-Setup.exe", browser_download_url: "https://github.com/z/r/releases/download/v0.3.0/legacy.exe" },
        { name: "Embedded-Vault-0.3.0-lite-win-x64-Setup.exe", browser_download_url: "https://github.com/z/r/releases/download/v0.3.0/lite.exe", size: 3_800_000 },
        { name: "Embedded-Vault-lite-win-x64-SHA256SUMS.txt", browser_download_url: "https://github.com/z/r/releases/download/v0.3.0/sums.txt" },
      ],
      "win32",
    );
    expect(picked.installer?.name).toBe("Embedded-Vault-0.3.0-lite-win-x64-Setup.exe");
    expect(picked.checksum?.name).toBe("Embedded-Vault-lite-win-x64-SHA256SUMS.txt");

    const hash = "a".repeat(64);
    expect(parseSha256Sums(`${hash}  Embedded-Vault-0.3.0-lite-win-x64-Setup.exe\n`, "Embedded-Vault-0.3.0-lite-win-x64-Setup.exe")).toBe(hash);
    expect(parseSha256Sums(`${hash}  other.exe\n`, "Embedded-Vault-0.3.0-lite-win-x64-Setup.exe")).toBeNull();
  });

  it("checks GitHub release, verifies SHA-256 checksum, launches installer, and handles tampered or offline errors", async () => {
    const installerPayload = Buffer.from("MZ-fake-setup-installer-payload");
    const goodHash = crypto.createHash("sha256").update(installerPayload).digest("hex");
    const launched: string[] = [];
    const downloadDir = makeTempDir("updater-dl-");

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/releases/latest")) {
        return new Response(
          JSON.stringify({
            tag_name: "v0.3.0",
            name: "Embedded Vault v0.3.0",
            body: "Added fast built-in PDF engine.",
            html_url: "https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.3.0",
            published_at: "2026-12-16T08:00:00Z",
            assets: [
              {
                name: "Embedded-Vault-0.3.0-lite-win-x64-Setup.exe",
                browser_download_url:
                  "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.3.0/Embedded-Vault-0.3.0-lite-win-x64-Setup.exe",
                size: installerPayload.length,
              },
              {
                name: "Embedded-Vault-lite-win-x64-SHA256SUMS.txt",
                browser_download_url:
                  "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.3.0/Embedded-Vault-lite-win-x64-SHA256SUMS.txt",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("SHA256SUMS.txt")) {
        return new Response(`${goodHash}  Embedded-Vault-0.3.0-lite-win-x64-Setup.exe\n`, { status: 200 });
      }
      return new Response(installerPayload, { status: 200 });
    };

    const updater = new UpdateManager({
      currentVersion: "0.2.0",
      platform: "win32",
      downloadDir,
      fetchImpl: mockFetch,
      launchInstaller: (p) => launched.push(p),
    });

    const check = await updater.checkForUpdate({ force: true });
    expect(check.hasUpdate).toBe(true);
    expect(check.latestVersion).toBe("0.3.0");
    expect(check.canAutoInstall).toBe(true);

    const applied = await updater.applyUpdate();
    expect(applied.action).toBe("launched_installer");
    expect(applied.sha256Verified).toBe(true);
    expect(launched).toHaveLength(1);
    expect(fs.existsSync(launched[0]!)).toBe(true);

    // Tampered checksum must fail and refuse to launch installer
    const tamperedLaunched: string[] = [];
    const badUpdater = new UpdateManager({
      currentVersion: "0.2.0",
      platform: "win32",
      downloadDir,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("SHA256SUMS.txt")) {
          return new Response(`${"b".repeat(64)}  Embedded-Vault-0.3.0-lite-win-x64-Setup.exe\n`, { status: 200 });
        }
        return mockFetch(input);
      },
      launchInstaller: (p) => tamperedLaunched.push(p),
    });
    await expect(badUpdater.applyUpdate()).rejects.toThrow(/SHA-256/);
    expect(tamperedLaunched).toHaveLength(0);

    // Offline failure degrades cleanly without crashing
    const offlineUpdater = new UpdateManager({
      currentVersion: "0.2.0",
      fetchImpl: async () => {
        throw new Error("ENOTFOUND api.github.com");
      },
    });
    const offlineCheck = await offlineUpdater.checkForUpdate({ force: true });
    expect(offlineCheck.hasUpdate).toBe(false);
    expect(offlineCheck.error).toContain("无法连接 GitHub");
  });

  it("exposes /api/update/check, /api/update/apply, and appVersion on Panel API", async () => {
    const vaultDir = makeTempDir("updater-panel-vault-");
    const vault = new VaultManager(vaultDir);
    vault.ensureLayout();
    const db = new VaultDb(vault.dbPath);
    const openedUrls: string[] = [];
    const updater = new UpdateManager({
      currentVersion: "0.2.0",
      platform: "linux",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            tag_name: "v0.3.1",
            name: "v0.3.1",
            body: "Release notes",
            html_url: "https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.3.1",
            assets: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      openExternalUrl: (u) => openedUrls.push(u),
    });

    const { server, close } = createPanelServer({ vault, db, updater });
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

    const overview = (await (await fetch(`${baseUrl}/api/overview`)).json()) as { appVersion: string };
    expect(overview.appVersion).toBe("0.2.0");

    const checkRes = await fetch(`${baseUrl}/api/update/check?force=1`);
    expect(checkRes.status).toBe(200);
    const checkData = (await checkRes.json()) as { hasUpdate: boolean; latestVersion: string };
    expect(checkData.hasUpdate).toBe(true);
    expect(checkData.latestVersion).toBe("0.3.1");

    const applyRes = await fetch(`${baseUrl}/api/update/apply`, { method: "POST" });
    expect(applyRes.status).toBe(200);
    const applyData = (await applyRes.json()) as { action: string };
    expect(applyData.action).toBe("opened_release_page");
    expect(openedUrls).toEqual(["https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.3.1"]);

    const progRes = await fetch(`${baseUrl}/api/update/progress`);
    expect(progRes.status).toBe(200);
    const progData = (await progRes.json()) as { phase: string; percent: number | null };
    expect(progData.phase).toBe("done");
    expect(progData.percent).toBe(100);
  });

  it("tracks streaming chunked download progress through downloading -> done", async () => {
    const chunkA = Buffer.alloc(1024, 0x41);
    const chunkB = Buffer.alloc(1024, 0x42);
    const fullSize = chunkA.length + chunkB.length;
    const expectedHash = crypto
      .createHash("sha256")
      .update(Buffer.concat([chunkA, chunkB]))
      .digest("hex");
    const downloadDir = makeTempDir("updater-stream-dl-");
    const observedPercents: number[] = [];

    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const updater = new UpdateManager({
      currentVersion: "0.2.0",
      platform: "win32",
      downloadDir,
      launchInstaller: () => {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/releases/latest")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.3.0",
              name: "v0.3.0",
              html_url: "https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.3.0",
              assets: [
                {
                  name: "Embedded-Vault-0.3.0-lite-win-x64-Setup.exe",
                  browser_download_url:
                    "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.3.0/Embedded-Vault-0.3.0-lite-win-x64-Setup.exe",
                  size: fullSize,
                },
                {
                  name: "Embedded-Vault-0.3.0-lite-win-x64-SHA256SUMS.txt",
                  browser_download_url:
                    "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.3.0/Embedded-Vault-0.3.0-lite-win-x64-SHA256SUMS.txt",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("SHA256SUMS.txt")) {
          return new Response(
            `${expectedHash}  Embedded-Vault-0.3.0-lite-win-x64-Setup.exe\n`,
            { status: 200 },
          );
        }
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(chunkA);
            await secondChunkGate;
            controller.enqueue(chunkB);
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Length": String(fullSize) },
        });
      },
    });

    const applyPromise = updater.applyUpdate();
    for (let i = 0; i < 40; i += 1) {
      const p = updater.getProgress();
      if (p.phase === "downloading" && p.downloadedBytes >= chunkA.length) {
        observedPercents.push(p.percent ?? -1);
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    releaseSecondChunk();
    const res = await applyPromise;
    expect(res.action).toBe("launched_installer");
    expect(observedPercents).toEqual([50]);
    expect(updater.getProgress().phase).toBe("done");
    expect(updater.getProgress().percent).toBe(100);
    expect(updater.getProgress().downloadedBytes).toBe(fullSize);
  });
});
