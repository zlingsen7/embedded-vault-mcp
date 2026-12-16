import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPanelServer } from "../src/panel/server.js";
import {
  UPDATE_SHUTDOWN_SIGNAL_PREFIX,
  UpdateManager,
  WINDOWS_SILENT_INSTALLER_ARGS,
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
    expect(
      isTrustedGitHubUrl(
        "https://release-assets.githubusercontent.com/github-production-release-asset/1493078970/5087908d-bbd9-4638-9728-38726ace392f?sp=r&sv=2018-11-09&se=2026-12-16T13%3A04%3A01Z&rscd=attachment%3B+filename%3DEmbedded-Vault-0.3.2-lite-win-x64-Setup.exe&sig=abc%2Bdef%3D",
      ),
    ).toBe(true);
    expect(isTrustedGitHubUrl("http://github.com/a/b")).toBe(false);
    expect(isTrustedGitHubUrl("https://evil.example.com/Setup.exe")).toBe(false);
    expect(isTrustedGitHubUrl("https://user:pass@github.com/a/b")).toBe(false);
    expect(isTrustedGitHubUrl("https://github.com:8443/a/b")).toBe(false);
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
    const launched: Array<{ path: string; args: readonly string[] }> = [];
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
      launchInstaller: (p, args) => launched.push({ path: p, args }),
    });

    const check = await updater.checkForUpdate({ force: true });
    expect(check.hasUpdate).toBe(true);
    expect(check.latestVersion).toBe("0.3.0");
    expect(check.canAutoInstall).toBe(true);

    const applied = await updater.applyUpdate();
    expect(applied.action).toBe("launched_installer");
    expect(applied.sha256Verified).toBe(true);
    expect(launched).toHaveLength(1);
    expect(fs.existsSync(launched[0]!.path)).toBe(true);
    expect(launched[0]!.args).toEqual([
      "/SILENT",
      "/SP-",
      "/SUPPRESSMSGBOXES",
      "/NORESTART",
      "/CLOSEAPPLICATIONS",
      "/FORCECLOSEAPPLICATIONS",
      "/RELAUNCH=1",
    ]);
    expect(launched[0]!.args).toEqual(WINDOWS_SILENT_INSTALLER_ARGS);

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
    const applyData = (await applyRes.json()) as { action: string; willRestart: boolean };
    expect(applyData.action).toBe("opened_release_page");
    expect(applyData.willRestart).toBe(false);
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

  it("signals desktop shutdown after /api/update/apply response when installer launches and desktop hook is active", async () => {
    const installerPayload = Buffer.from("MZ-silent-installer-payload");
    const goodHash = crypto.createHash("sha256").update(installerPayload).digest("hex");

    const makeWinFetch = (): typeof fetch => async (input) => {
      const url = String(input);
      if (url.endsWith("/releases/latest")) {
        return new Response(
          JSON.stringify({
            tag_name: "v0.3.2",
            name: "v0.3.2",
            html_url: "https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.3.2",
            assets: [
              {
                name: "Embedded-Vault-0.3.2-lite-win-x64-Setup.exe",
                browser_download_url:
                  "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.3.2/Embedded-Vault-0.3.2-lite-win-x64-Setup.exe",
                size: installerPayload.length,
              },
              {
                name: "Embedded-Vault-lite-win-x64-SHA256SUMS.txt",
                browser_download_url:
                  "https://github.com/zlingsen7/embedded-vault-mcp/releases/download/v0.3.2/Embedded-Vault-lite-win-x64-SHA256SUMS.txt",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("SHA256SUMS.txt")) {
        return new Response(`${goodHash}  Embedded-Vault-0.3.2-lite-win-x64-Setup.exe\n`, { status: 200 });
      }
      return new Response(installerPayload, { status: 200 });
    };

    const startTestServer = async (
      updater: UpdateManager,
      onUpdateShutdown?: () => void,
    ): Promise<string> => {
      const vaultDir = makeTempDir("updater-shutdown-vault-");
      const vault = new VaultManager(vaultDir);
      vault.ensureLayout();
      const db = new VaultDb(vault.dbPath);
      const { server, close } = createPanelServer({ vault, db, updater, onUpdateShutdown });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
      cleanups.push(async () => {
        await close();
        db.close();
      });
      return `http://127.0.0.1:${addr.port}`;
    };

    let shutdownCount = 0;
    let resolveShutdown!: () => void;
    const shutdownFired = new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });

    const hookedBase = await startTestServer(
      new UpdateManager({
        currentVersion: "0.3.1",
        platform: "win32",
        downloadDir: makeTempDir("updater-dl-hooked-"),
        fetchImpl: makeWinFetch(),
        launchInstaller: () => {},
      }),
      () => {
        shutdownCount += 1;
        resolveShutdown();
      },
    );

    const hookedRes = await fetch(`${hookedBase}/api/update/apply`, { method: "POST" });
    expect(hookedRes.status).toBe(200);
    const hookedBody = (await hookedRes.json()) as { action: string; willRestart: boolean };
    expect(hookedBody.action).toBe("launched_installer");
    expect(hookedBody.willRestart).toBe(true);
    expect(shutdownCount).toBe(0);

    await Promise.race([
      shutdownFired,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Expected onUpdateShutdown to fire")), 1000),
      ),
    ]);
    expect(shutdownCount).toBe(1);

    const prevToken = process.env.EMB_PANEL_SHUTDOWN_TOKEN;
    try {
      delete process.env.EMB_PANEL_SHUTDOWN_TOKEN;
      const standaloneBase = await startTestServer(
        new UpdateManager({
          currentVersion: "0.3.1",
          platform: "win32",
          downloadDir: makeTempDir("updater-dl-standalone-"),
          fetchImpl: makeWinFetch(),
          launchInstaller: () => {},
        }),
      );
      const standaloneRes = await fetch(`${standaloneBase}/api/update/apply`, { method: "POST" });
      expect(standaloneRes.status).toBe(200);
      const standaloneBody = (await standaloneRes.json()) as { action: string; willRestart: boolean };
      expect(standaloneBody.action).toBe("launched_installer");
      expect(standaloneBody.willRestart).toBe(false);

      process.env.EMB_PANEL_SHUTDOWN_TOKEN = "tok-update-42";
      const written: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        if (text.includes(UPDATE_SHUTDOWN_SIGNAL_PREFIX)) {
          written.push(text);
          const cb = rest.find((arg) => typeof arg === "function") as (() => void) | undefined;
          cb?.();
          return true;
        }
        return origWrite(chunk as string, ...(rest as []));
      }) as typeof process.stdout.write;
      try {
        const tokenBase = await startTestServer(
          new UpdateManager({
            currentVersion: "0.3.1",
            platform: "win32",
            downloadDir: makeTempDir("updater-dl-token-"),
            fetchImpl: makeWinFetch(),
            launchInstaller: () => {},
          }),
        );
        const tokenRes = await fetch(`${tokenBase}/api/update/apply`, { method: "POST" });
        expect(tokenRes.status).toBe(200);
        const tokenBody = (await tokenRes.json()) as { action: string; willRestart: boolean };
        expect(tokenBody.action).toBe("launched_installer");
        expect(tokenBody.willRestart).toBe(true);
        await new Promise((r) => setTimeout(r, 250));
        expect(written).toEqual([`${UPDATE_SHUTDOWN_SIGNAL_PREFIX}tok-update-42\n`]);
      } finally {
        process.stdout.write = origWrite;
      }
    } finally {
      if (prevToken === undefined) {
        delete process.env.EMB_PANEL_SHUTDOWN_TOKEN;
      } else {
        process.env.EMB_PANEL_SHUTDOWN_TOKEN = prevToken;
      }
    }

    let releasePageShutdowns = 0;
    const releasePageBase = await startTestServer(
      new UpdateManager({
        currentVersion: "0.3.1",
        platform: "linux",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              tag_name: "v0.3.2",
              name: "v0.3.2",
              html_url: "https://github.com/zlingsen7/embedded-vault-mcp/releases/tag/v0.3.2",
              assets: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        openExternalUrl: () => {},
      }),
      () => {
        releasePageShutdowns += 1;
      },
    );
    const releasePageRes = await fetch(`${releasePageBase}/api/update/apply`, { method: "POST" });
    expect(releasePageRes.status).toBe(200);
    const releasePageBody = (await releasePageRes.json()) as { action: string; willRestart: boolean };
    expect(releasePageBody.action).toBe("opened_release_page");
    expect(releasePageBody.willRestart).toBe(false);
    await new Promise((r) => setTimeout(r, 250));
    expect(releasePageShutdowns).toBe(0);
  });
});
