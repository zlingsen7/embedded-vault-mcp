import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAppRoot } from "../runtime_paths.js";

export const DEFAULT_GITHUB_REPO = "zlingsen7/embedded-vault-mcp";
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000;
const CHECK_TIMEOUT_MS = 6_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_INSTALLER_BYTES = 200 * 1024 * 1024;

const TRUSTED_GITHUB_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

export interface GitHubReleasePayload {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  published_at?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  repo: string;
  releaseName: string | null;
  publishedAt: string | null;
  releaseNotes: string;
  releaseUrl: string;
  assetName: string | null;
  assetSizeBytes: number | null;
  downloadUrl: string | null;
  checksumUrl: string | null;
  canAutoInstall: boolean;
  checkedAt: string;
  error?: string;
}

export type UpdatePhase =
  | "idle"
  | "checking"
  | "downloading"
  | "verifying"
  | "launching"
  | "done"
  | "error";

export interface UpdateProgressState {
  phase: UpdatePhase;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  assetName: string | null;
  message: string;
  updatedAt: string;
}

export interface UpdateApplyResult {
  action: "up_to_date" | "launched_installer" | "opened_release_page";
  currentVersion: string;
  latestVersion: string | null;
  releaseUrl: string;
  installerPath?: string;
  assetName?: string;
  sha256Verified?: boolean;
}

export interface UpdateManagerOptions {
  currentVersion?: string;
  repo?: string;
  apiBaseUrl?: string;
  platform?: NodeJS.Platform;
  cacheTtlMs?: number;
  downloadDir?: string;
  fetchImpl?: typeof fetch;
  launchInstaller?: (installerPath: string) => void;
  openExternalUrl?: (url: string) => void;
  allowUntrustedUrls?: boolean;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^[vV]/, "");
}

function parseSemver(raw: string): ParsedSemver | null {
  const clean = normalizeVersion(raw);
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return normalizeVersion(a).localeCompare(normalizeVersion(b));
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const segA = pa.prerelease[i];
    const segB = pb.prerelease[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    const numA = /^\d+$/.test(segA) ? Number.parseInt(segA, 10) : null;
    const numB = /^\d+$/.test(segB) ? Number.parseInt(segB, 10) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA > numB ? 1 : -1;
    } else if (numA !== null) {
      return -1;
    } else if (numB !== null) {
      return 1;
    } else if (segA !== segB) {
      return segA > segB ? 1 : -1;
    }
  }
  return 0;
}

export function isTrustedGitHubUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    return TRUSTED_GITHUB_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function readAppVersion(metaUrl = import.meta.url): string {
  try {
    const pkgPath = path.join(resolveAppRoot(metaUrl), "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return normalizeVersion(parsed.version);
    }
  } catch {
    // Fallback to default version.
  }
  return "0.2.0";
}

export function pickReleaseAssets(
  assets: readonly GitHubReleaseAsset[],
  platform: NodeJS.Platform = process.platform,
): { installer: GitHubReleaseAsset | null; checksum: GitHubReleaseAsset | null } {
  const checksum =
    assets.find((a) => /sha256sums/i.test(a.name) && /\.txt$/i.test(a.name)) ?? null;

  if (platform === "win32") {
    const matchers = [
      (n: string) => /lite.*win.*setup\.exe$/i.test(n),
      (n: string) => /setup\.exe$/i.test(n),
      (n: string) => /\.exe$/i.test(n),
      (n: string) => /lite.*win.*\.zip$/i.test(n),
      (n: string) => /win.*\.zip$/i.test(n),
    ];
    for (const match of matchers) {
      const found = assets.find((a) => match(a.name));
      if (found) return { installer: found, checksum };
    }
  } else if (platform === "linux") {
    const found =
      assets.find((a) => /linux.*\.(AppImage|tar\.gz|deb|zip)$/i.test(a.name)) ?? null;
    if (found) return { installer: found, checksum };
  } else if (platform === "darwin") {
    const found = assets.find((a) => /(mac|darwin|arm64).*\.(dmg|zip)$/i.test(a.name)) ?? null;
    if (found) return { installer: found, checksum };
  }

  return { installer: null, checksum };
}

export function parseSha256Sums(content: string, assetName: string): string | null {
  const target = assetName.trim().toLowerCase();
  for (const rawLine of content.split(/\r?\n/)) {
    const match = rawLine.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const fileName = path.posix.basename(match[2]!.trim().replace(/\\/g, "/")).toLowerCase();
    if (fileName === target) return hash;
  }
  return null;
}

function defaultLaunchInstaller(installerPath: string): void {
  const child = spawn(installerPath, [], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();
}

function defaultOpenExternalUrl(url: string): void {
  if (process.platform === "win32") {
    const child = spawn("cmd.exe", ["/c", "start", "", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return;
  }
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(cmd, [url], { detached: true, stdio: "ignore" });
  child.unref();
}

export class UpdateManager {
  readonly currentVersion: string;
  readonly repo: string;
  private readonly apiBaseUrl: string;
  private readonly platform: NodeJS.Platform;
  private readonly cacheTtlMs: number;
  private readonly downloadDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly launchInstaller: (installerPath: string) => void;
  private readonly openExternalUrl: (url: string) => void;
  private readonly allowUntrustedUrls: boolean;
  private cached?: { until: number; result: UpdateCheckResult };
  private activeApply?: Promise<UpdateApplyResult>;
  private progress: UpdateProgressState = {
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    percent: null,
    assetName: null,
    message: "",
    updatedAt: new Date(0).toISOString(),
  };

  constructor(opts?: UpdateManagerOptions) {
    this.currentVersion = normalizeVersion(opts?.currentVersion ?? readAppVersion());
    this.repo = (opts?.repo ?? process.env.EMB_UPDATE_REPO?.trim() ?? DEFAULT_GITHUB_REPO).replace(
      /^\/+|\/+$/g,
      "",
    );
    this.apiBaseUrl = (opts?.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.platform = opts?.platform ?? process.platform;
    this.cacheTtlMs = opts?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.downloadDir = opts?.downloadDir ?? path.join(os.tmpdir(), "EmbeddedVault-Updates");
    this.fetchImpl = opts?.fetchImpl ?? fetch;
    this.launchInstaller = opts?.launchInstaller ?? defaultLaunchInstaller;
    this.openExternalUrl = opts?.openExternalUrl ?? defaultOpenExternalUrl;
    this.allowUntrustedUrls = opts?.allowUntrustedUrls === true;
  }

  private get defaultReleaseUrl(): string {
    return `https://github.com/${this.repo}/releases`;
  }

  getProgress(): UpdateProgressState {
    return { ...this.progress };
  }

  private setProgress(patch: Partial<UpdateProgressState>): void {
    this.progress = {
      ...this.progress,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
  }

  private assertUrlAllowed(rawUrl: string): void {
    if (this.allowUntrustedUrls) return;
    if (!isTrustedGitHubUrl(rawUrl)) {
      throw new Error(`拒绝访问非 GitHub 官方下载地址：${rawUrl}`);
    }
  }

  async checkForUpdate(opts?: { force?: boolean }): Promise<UpdateCheckResult> {
    const now = Date.now();
    if (!opts?.force && this.cached && this.cached.until > now) {
      return structuredClone(this.cached.result);
    }

    const checkedAt = new Date().toISOString();
    const apiUrl = `${this.apiBaseUrl}/repos/${this.repo}/releases/latest`;
    try {
      this.assertUrlAllowed(apiUrl);
      const res = await this.fetchImpl(apiUrl, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `embedded-vault/${this.currentVersion}`,
        },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });

      if (res.status === 404) {
        const result: UpdateCheckResult = {
          currentVersion: this.currentVersion,
          latestVersion: null,
          hasUpdate: false,
          repo: this.repo,
          releaseName: null,
          publishedAt: null,
          releaseNotes: "",
          releaseUrl: this.defaultReleaseUrl,
          assetName: null,
          assetSizeBytes: null,
          downloadUrl: null,
          checksumUrl: null,
          canAutoInstall: false,
          checkedAt,
          error: "GitHub 仓库尚未发布正式 Release",
        };
        this.cached = { until: now + this.cacheTtlMs, result };
        return structuredClone(result);
      }

      if (!res.ok) {
        const msg =
          res.status === 403
            ? "GitHub API 访问受限或触发频率限制，请稍后重试"
            : `GitHub 返回状态码 ${res.status}`;
        return {
          currentVersion: this.currentVersion,
          latestVersion: null,
          hasUpdate: false,
          repo: this.repo,
          releaseName: null,
          publishedAt: null,
          releaseNotes: "",
          releaseUrl: this.defaultReleaseUrl,
          assetName: null,
          assetSizeBytes: null,
          downloadUrl: null,
          checksumUrl: null,
          canAutoInstall: false,
          checkedAt,
          error: msg,
        };
      }

      const payload = (await res.json()) as GitHubReleasePayload;
      const latestVersion = payload.tag_name ? normalizeVersion(payload.tag_name) : null;
      const hasUpdate = Boolean(
        latestVersion &&
          !payload.draft &&
          compareSemver(latestVersion, this.currentVersion) > 0,
      );
      const assets = Array.isArray(payload.assets) ? payload.assets : [];
      const { installer, checksum } = pickReleaseAssets(assets, this.platform);
      const releaseUrl =
        payload.html_url && (this.allowUntrustedUrls || isTrustedGitHubUrl(payload.html_url))
          ? payload.html_url
          : this.defaultReleaseUrl;
      const downloadUrl =
        installer?.browser_download_url &&
        (this.allowUntrustedUrls || isTrustedGitHubUrl(installer.browser_download_url))
          ? installer.browser_download_url
          : null;
      const checksumUrl =
        checksum?.browser_download_url &&
        (this.allowUntrustedUrls || isTrustedGitHubUrl(checksum.browser_download_url))
          ? checksum.browser_download_url
          : null;
      const canAutoInstall = Boolean(
        hasUpdate &&
          this.platform === "win32" &&
          downloadUrl &&
          installer &&
          /\.exe$/i.test(installer.name),
      );

      const result: UpdateCheckResult = {
        currentVersion: this.currentVersion,
        latestVersion,
        hasUpdate,
        repo: this.repo,
        releaseName: payload.name?.trim() || (latestVersion ? `v${latestVersion}` : null),
        publishedAt: payload.published_at ?? null,
        releaseNotes: (payload.body ?? "").trim().slice(0, 4000),
        releaseUrl,
        assetName: installer?.name ?? null,
        assetSizeBytes: typeof installer?.size === "number" ? installer.size : null,
        downloadUrl,
        checksumUrl,
        canAutoInstall,
        checkedAt,
      };
      this.cached = { until: now + this.cacheTtlMs, result };
      return structuredClone(result);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const friendly = /timeout|abort/i.test(detail)
        ? "连接 GitHub 超时（离线时可正常使用本地功能）"
        : `无法连接 GitHub 检查更新（${detail}）`;
      return {
        currentVersion: this.currentVersion,
        latestVersion: null,
        hasUpdate: false,
        repo: this.repo,
        releaseName: null,
        publishedAt: null,
        releaseNotes: "",
        releaseUrl: this.defaultReleaseUrl,
        assetName: null,
        assetSizeBytes: null,
        downloadUrl: null,
        checksumUrl: null,
        canAutoInstall: false,
        checkedAt,
        error: friendly,
      };
    }
  }

  async applyUpdate(): Promise<UpdateApplyResult> {
    if (this.activeApply) {
      return this.activeApply;
    }
    const job = this.runApplyUpdate().finally(() => {
      this.activeApply = undefined;
    });
    this.activeApply = job;
    return job;
  }

  private async runApplyUpdate(): Promise<UpdateApplyResult> {
    this.setProgress({
      phase: "checking",
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      assetName: null,
      message: "正在检查最新版本...",
    });

    try {
      const info = await this.checkForUpdate({ force: !this.cached });
      if (info.error) {
        throw new Error(info.error);
      }
      if (!info.hasUpdate) {
        this.setProgress({
          phase: "idle",
          downloadedBytes: 0,
          totalBytes: null,
          percent: null,
          assetName: null,
          message: "当前已是最新版本",
        });
        return {
          action: "up_to_date",
          currentVersion: info.currentVersion,
          latestVersion: info.latestVersion,
          releaseUrl: info.releaseUrl,
        };
      }

      if (!info.canAutoInstall || !info.downloadUrl || !info.assetName) {
        this.assertUrlAllowed(info.releaseUrl);
        this.openExternalUrl(info.releaseUrl);
        this.setProgress({
          phase: "done",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          assetName: info.assetName,
          message: "已打开 GitHub 发布页",
        });
        return {
          action: "opened_release_page",
          currentVersion: info.currentVersion,
          latestVersion: info.latestVersion,
          releaseUrl: info.releaseUrl,
        };
      }

      this.assertUrlAllowed(info.downloadUrl);
      this.setProgress({
        phase: "downloading",
        downloadedBytes: 0,
        totalBytes: info.assetSizeBytes,
        percent: info.assetSizeBytes ? 0 : null,
        assetName: info.assetName,
        message: "正在连接 GitHub 下载安装包...",
      });

      const res = await this.fetchImpl(info.downloadUrl, {
        headers: { "User-Agent": `embedded-vault/${this.currentVersion}` },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`下载更新安装包失败（HTTP ${res.status}）`);
      }
      if (res.url) {
        this.assertUrlAllowed(res.url);
      }
      const headerLength = Number.parseInt(res.headers.get("content-length") ?? "", 10);
      const totalBytes =
        Number.isFinite(headerLength) && headerLength > 0
          ? headerLength
          : info.assetSizeBytes;
      if (totalBytes !== null && totalBytes > MAX_INSTALLER_BYTES) {
        throw new Error("更新安装包体积超出安全限制");
      }

      this.setProgress({
        phase: "downloading",
        downloadedBytes: 0,
        totalBytes,
        percent: totalBytes ? 0 : null,
        assetName: info.assetName,
        message: "正在下载更新安装包...",
      });

      let buf: Buffer;
      if (res.body) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let downloaded = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          downloaded += value.byteLength;
          if (downloaded > MAX_INSTALLER_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error("更新安装包体积超出安全限制");
          }
          chunks.push(value);
          const pct = totalBytes ? Math.min(100, Math.round((downloaded / totalBytes) * 100)) : null;
          this.setProgress({
            phase: "downloading",
            downloadedBytes: downloaded,
            totalBytes,
            percent: pct,
            assetName: info.assetName,
            message: pct !== null ? `正在下载更新安装包（${pct}%）...` : "正在下载更新安装包...",
          });
        }
        buf = Buffer.concat(chunks);
      } else {
        buf = Buffer.from(await res.arrayBuffer());
        this.setProgress({
          phase: "downloading",
          downloadedBytes: buf.byteLength,
          totalBytes: totalBytes ?? buf.byteLength,
          percent: 100,
          assetName: info.assetName,
          message: "下载完成（100%）",
        });
      }

      if (buf.byteLength === 0 || buf.byteLength > MAX_INSTALLER_BYTES) {
        throw new Error("下载的更新安装包大小异常");
      }

      let sha256Verified = false;
      if (info.checksumUrl) {
        this.setProgress({
          phase: "verifying",
          downloadedBytes: buf.byteLength,
          totalBytes: buf.byteLength,
          percent: 100,
          assetName: info.assetName,
          message: "正在校验安装包 SHA-256 完整性...",
        });
        this.assertUrlAllowed(info.checksumUrl);
        const sumRes = await this.fetchImpl(info.checksumUrl, {
          headers: { "User-Agent": `embedded-vault/${this.currentVersion}` },
          signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
        });
        if (sumRes.ok) {
          const expected = parseSha256Sums(await sumRes.text(), info.assetName);
          if (expected) {
            const actual = crypto.createHash("sha256").update(buf).digest("hex");
            if (actual !== expected) {
              throw new Error("更新安装包 SHA-256 校验失败，已中止安装");
            }
            sha256Verified = true;
          }
        }
      }

      this.setProgress({
        phase: "launching",
        downloadedBytes: buf.byteLength,
        totalBytes: buf.byteLength,
        percent: 100,
        assetName: info.assetName,
        message: "正在启动安装程序...",
      });

      const safeFileName = path.basename(info.assetName).replace(/[^a-zA-Z0-9._-]/g, "_");
      fs.mkdirSync(this.downloadDir, { recursive: true });
      const installerPath = path.join(this.downloadDir, safeFileName);
      fs.writeFileSync(installerPath, buf);

      this.launchInstaller(installerPath);
      this.setProgress({
        phase: "done",
        downloadedBytes: buf.byteLength,
        totalBytes: buf.byteLength,
        percent: 100,
        assetName: info.assetName,
        message: "已启动安装程序，请按向导完成更新",
      });
      return {
        action: "launched_installer",
        currentVersion: info.currentVersion,
        latestVersion: info.latestVersion,
        releaseUrl: info.releaseUrl,
        installerPath,
        assetName: info.assetName,
        sha256Verified,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setProgress({
        phase: "error",
        message: msg,
      });
      throw err;
    }
  }
}
