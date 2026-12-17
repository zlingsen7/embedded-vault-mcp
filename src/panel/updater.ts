import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAppRoot } from "../runtime_paths.js";

export const DEFAULT_GITHUB_REPO = "zlingsen7/embedded-vault-mcp";
export const UPDATE_SHUTDOWN_SIGNAL_PREFIX = "EMB_PANEL_CONTROL:SHUTDOWN_FOR_UPDATE:";
export const WINDOWS_SILENT_INSTALLER_ARGS = [
  "/SILENT",
  "/SP-",
  "/SUPPRESSMSGBOXES",
  "/NORESTART",
  "/CLOSEAPPLICATIONS",
  "/FORCECLOSEAPPLICATIONS",
  "/RELAUNCH=1",
] as const;
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000;
const CHECK_TIMEOUT_MS = 6_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_INSTALLER_BYTES = 200 * 1024 * 1024;
const MAX_CHECKSUM_BYTES = 64 * 1024;
const MAX_SIGNATURE_BYTES = 4 * 1024;
const MAX_REDIRECT_HOPS = 5;
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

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
  signatureUrl?: string | null;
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
  willRestart?: boolean;
}

export interface UpdateManagerOptions {
  currentVersion?: string;
  repo?: string;
  apiBaseUrl?: string;
  platform?: NodeJS.Platform;
  cacheTtlMs?: number;
  downloadDir?: string;
  fetchImpl?: typeof fetch;
  launchInstaller?: (installerPath: string, args: readonly string[]) => void;
  openExternalUrl?: (url: string) => void;
  allowUntrustedUrls?: boolean;
  signaturePublicKeyPem?: string;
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

export function isTrustedGitHubUrl(rawUrl: string, expectedRepo?: string): boolean {
  if (/[\x00-\x1f\x7f|^<>!`\s]/.test(rawUrl) || /%(?![0-9a-fA-F]{2})/.test(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    if (parsed.pathname.includes("&")) return false;
    const host = parsed.hostname.toLowerCase();
    if (!TRUSTED_GITHUB_HOSTS.has(host)) return false;
    if (expectedRepo) {
      const repoLower = expectedRepo.toLowerCase();
      const pathLower = parsed.pathname.toLowerCase();
      if (host === "github.com" && !pathLower.startsWith(`/${repoLower}/`)) {
        return false;
      }
      if (host === "api.github.com" && !pathLower.startsWith(`/repos/${repoLower}/`)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function defaultUpdateDownloadDir(platform: NodeJS.Platform): string {
  if (platform === "win32" && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, "EmbeddedVault", "Updates");
  }
  return path.join(os.homedir(), ".embedded-vault", "updates");
}

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  label: string,
): Promise<string> {
  const headerLength = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  if (Number.isFinite(headerLength) && headerLength > maxBytes) {
    throw new Error(`${label}体积超出安全限制（${maxBytes} bytes limit）`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`${label}体积超出安全限制（${maxBytes} bytes limit）`);
    }
    return buf.toString("utf8");
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`${label}体积超出安全限制（${maxBytes} bytes limit）`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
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
  return "0.3.3";
}

function pickChecksumAsset(
  assets: readonly GitHubReleaseAsset[],
  installer: GitHubReleaseAsset | null,
  platform: NodeJS.Platform,
): GitHubReleaseAsset | null {
  const checksums = assets.filter((a) => /sha256sums/i.test(a.name) && /\.txt$/i.test(a.name));
  if (checksums.length === 0) return null;
  if (checksums.length === 1) return checksums[0]!;

  if (installer) {
    const lowerInstaller = installer.name.toLowerCase();
    if (lowerInstaller.includes("lite")) {
      const liteMatch = checksums.find((a) => /lite/i.test(a.name));
      if (liteMatch) return liteMatch;
    }
    if (lowerInstaller.includes("standalone")) {
      const standaloneMatch = checksums.find((a) => /standalone/i.test(a.name));
      if (standaloneMatch) return standaloneMatch;
    }
  }

  const platformRegex =
    platform === "win32"
      ? /(win|windows)/i
      : platform === "linux"
        ? /linux/i
        : /(mac|darwin|arm64)/i;
  const platformMatch = checksums.find((a) => platformRegex.test(a.name));
  if (platformMatch) return platformMatch;

  return checksums.find((a) => /^sha256sums\.txt$/i.test(a.name)) ?? checksums[0]!;
}

export function pickReleaseAssets(
  assets: readonly GitHubReleaseAsset[],
  platform: NodeJS.Platform = process.platform,
): { installer: GitHubReleaseAsset | null; checksum: GitHubReleaseAsset | null } {
  let installer: GitHubReleaseAsset | null = null;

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
      if (found) {
        installer = found;
        break;
      }
    }
  } else if (platform === "linux") {
    installer =
      assets.find((a) => /linux.*\.(AppImage|tar\.gz|deb|zip)$/i.test(a.name)) ?? null;
  } else if (platform === "darwin") {
    installer =
      assets.find((a) => /(mac|darwin|arm64).*\.(dmg|zip)$/i.test(a.name)) ?? null;
  }

  const checksum = pickChecksumAsset(assets, installer, platform);
  return { installer, checksum };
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

function defaultLaunchInstaller(installerPath: string, args: readonly string[]): void {
  const child = spawn(installerPath, [...args], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.on("error", () => {});
  child.unref();
}

function defaultOpenExternalUrl(url: string): void {
  if (!isTrustedGitHubUrl(url)) {
    throw new Error(`Refusing to open untrusted external URL: "${url}"`);
  }
  if (process.platform === "win32") {
    const child = spawn("explorer.exe", [url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    return;
  }
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(cmd, [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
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
  private readonly launchInstaller: (installerPath: string, args: readonly string[]) => void;
  private readonly openExternalUrl: (url: string) => void;
  private readonly allowUntrustedUrls: boolean;
  private readonly signaturePublicKeyPem: string | null;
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
    const rawRepo = (opts?.repo ?? process.env.EMB_UPDATE_REPO?.trim() ?? DEFAULT_GITHUB_REPO).replace(
      /^\/+|\/+$/g,
      "",
    );
    if (!GITHUB_REPO_RE.test(rawRepo) || rawRepo.includes("..")) {
      throw new Error(`Invalid GitHub update repo "${rawRepo}"`);
    }
    this.repo = rawRepo;
    this.apiBaseUrl = (opts?.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.platform = opts?.platform ?? process.platform;
    this.cacheTtlMs = opts?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.downloadDir = opts?.downloadDir ?? defaultUpdateDownloadDir(this.platform);
    this.fetchImpl = opts?.fetchImpl ?? fetch;
    this.launchInstaller = opts?.launchInstaller ?? defaultLaunchInstaller;
    this.openExternalUrl = opts?.openExternalUrl ?? defaultOpenExternalUrl;
    this.allowUntrustedUrls = opts?.allowUntrustedUrls === true;
    const rawKey = (opts?.signaturePublicKeyPem ?? process.env.EMB_UPDATE_PUBLIC_KEY ?? "").trim();
    this.signaturePublicKeyPem = rawKey || null;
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
    if (!isTrustedGitHubUrl(rawUrl, this.repo)) {
      throw new Error(`拒绝访问非 GitHub 官方下载地址：${rawUrl}`);
    }
  }

  private async fetchTrusted(rawUrl: string, init: RequestInit): Promise<Response> {
    let currentUrl = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      this.assertUrlAllowed(currentUrl);
      const res = await this.fetchImpl(currentUrl, { ...init, redirect: "manual" });
      if (res.url) {
        this.assertUrlAllowed(res.url);
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) {
          throw new Error(`更新请求重定向缺少 Location（HTTP ${res.status}）`);
        }
        if (hop === MAX_REDIRECT_HOPS) {
          throw new Error("更新请求重定向次数过多");
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      return res;
    }
    throw new Error("更新请求重定向次数过多");
  }

  async checkForUpdate(opts?: { force?: boolean }): Promise<UpdateCheckResult> {
    const now = Date.now();
    if (!opts?.force && this.cached && this.cached.until > now) {
      return structuredClone(this.cached.result);
    }

    const checkedAt = new Date().toISOString();
    const apiUrl = `${this.apiBaseUrl}/repos/${this.repo}/releases/latest`;
    try {
      const res = await this.fetchTrusted(apiUrl, {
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
      const sigAsset = checksum
        ? assets.find((a) => a.name.toLowerCase() === `${checksum.name.toLowerCase()}.sig`) ?? null
        : null;
      const releaseUrl =
        payload.html_url && (this.allowUntrustedUrls || isTrustedGitHubUrl(payload.html_url, this.repo))
          ? payload.html_url
          : this.defaultReleaseUrl;
      const downloadUrl =
        installer?.browser_download_url &&
        (this.allowUntrustedUrls || isTrustedGitHubUrl(installer.browser_download_url, this.repo))
          ? installer.browser_download_url
          : null;
      const checksumUrl =
        checksum?.browser_download_url &&
        (this.allowUntrustedUrls || isTrustedGitHubUrl(checksum.browser_download_url, this.repo))
          ? checksum.browser_download_url
          : null;
      const signatureUrl =
        sigAsset?.browser_download_url &&
        (this.allowUntrustedUrls || isTrustedGitHubUrl(sigAsset.browser_download_url, this.repo))
          ? sigAsset.browser_download_url
          : null;
      const canAutoInstall = Boolean(
        hasUpdate &&
          this.platform === "win32" &&
          downloadUrl &&
          checksumUrl &&
          (!this.signaturePublicKeyPem || signatureUrl) &&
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
        signatureUrl,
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

      const res = await this.fetchTrusted(info.downloadUrl, {
        headers: { "User-Agent": `embedded-vault/${this.currentVersion}` },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`下载更新安装包失败（HTTP ${res.status}）`);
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

      if (!info.checksumUrl) {
        throw new Error("未找到 SHA-256 校验文件，已拒绝自动执行安装包");
      }
      if (this.signaturePublicKeyPem && !info.signatureUrl) {
        throw new Error("未找到数字签名文件，已拒绝自动执行安装包");
      }

      const safeFileName = path.basename(info.assetName).replace(/[^a-zA-Z0-9._-]/g, "_");
      fs.mkdirSync(this.downloadDir, { recursive: true, mode: 0o700 });
      const dirStat = fs.lstatSync(this.downloadDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error("更新下载目录不可用或为符号链接");
      }
      const tmpPath = path.join(
        this.downloadDir,
        `.${safeFileName}.tmp.${process.pid}.${crypto.randomUUID()}`,
      );
      let installerPath = "";
      const hasher = crypto.createHash("sha256");
      let downloaded = 0;

      const writeStream = fs.createWriteStream(tmpPath, { flags: "wx", mode: 0o700 });
      let streamError: Error | null = null;
      writeStream.on("error", (err) => {
        streamError = err;
      });
      const closeStream = (): Promise<void> =>
        new Promise((resolve, reject) => {
          if (streamError) {
            reject(streamError);
            return;
          }
          const onError = (err: Error): void => reject(err);
          writeStream.once("error", onError);
          writeStream.end(() => {
            writeStream.off("error", onError);
            if (streamError) reject(streamError);
            else resolve();
          });
        });
      const writeChunk = (chunk: Uint8Array): Promise<void> =>
        new Promise((resolve, reject) => {
          if (streamError) {
            reject(streamError);
            return;
          }
          const ok = writeStream.write(chunk, (err) => {
            if (err) {
              streamError = err;
              reject(err);
            }
          });
          if (ok) {
            resolve();
          } else {
            const onDrain = (): void => {
              writeStream.off("error", onError);
              resolve();
            };
            const onError = (err: Error): void => {
              writeStream.off("drain", onDrain);
              reject(err);
            };
            writeStream.once("drain", onDrain);
            writeStream.once("error", onError);
          }
        });

      try {
        if (res.body) {
          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            downloaded += value.byteLength;
            if (downloaded > MAX_INSTALLER_BYTES) {
              await reader.cancel().catch(() => {});
              throw new Error("更新安装包体积超出安全限制");
            }
            hasher.update(value);
            await writeChunk(value);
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
        } else {
          const buf = Buffer.from(await res.arrayBuffer());
          downloaded = buf.byteLength;
          if (downloaded > MAX_INSTALLER_BYTES) {
            throw new Error("更新安装包体积超出安全限制");
          }
          hasher.update(buf);
          await writeChunk(buf);
          this.setProgress({
            phase: "downloading",
            downloadedBytes: downloaded,
            totalBytes: totalBytes ?? downloaded,
            percent: 100,
            assetName: info.assetName,
            message: "下载完成（100%）",
          });
        }

        await closeStream();

        if (downloaded === 0 || downloaded > MAX_INSTALLER_BYTES) {
          throw new Error("下载的更新安装包大小异常");
        }

        this.setProgress({
          phase: "verifying",
          downloadedBytes: downloaded,
          totalBytes: downloaded,
          percent: 100,
          assetName: info.assetName,
          message: "正在校验安装包 SHA-256 完整性...",
        });
        const sumRes = await this.fetchTrusted(info.checksumUrl, {
          headers: { "User-Agent": `embedded-vault/${this.currentVersion}` },
          signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
        });
        if (!sumRes.ok) {
          throw new Error(`下载 SHA-256 校验文件失败（HTTP ${sumRes.status}），已中止安装`);
        }
        const sumsText = await readBoundedResponseText(sumRes, MAX_CHECKSUM_BYTES, "SHA-256 校验文件");
        if (this.signaturePublicKeyPem) {
          if (!info.signatureUrl) {
            throw new Error("未找到数字签名文件，已中止安装");
          }
          const sigRes = await this.fetchTrusted(info.signatureUrl, {
            headers: { "User-Agent": `embedded-vault/${this.currentVersion}` },
            signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
          });
          if (!sigRes.ok) {
            throw new Error(`下载数字签名文件失败（HTTP ${sigRes.status}），已中止安装`);
          }
          const rawSig = (await readBoundedResponseText(sigRes, MAX_SIGNATURE_BYTES, "数字签名文件")).trim();
          const sigBuf = Buffer.from(rawSig, "base64");
          const verified = crypto.verify(
            null,
            Buffer.from(sumsText, "utf8"),
            this.signaturePublicKeyPem,
            sigBuf,
          );
          if (!verified) {
            throw new Error("更新包数字签名校验失败，已中止安装");
          }
        }
        const expected = parseSha256Sums(sumsText, info.assetName);
        if (!expected) {
          throw new Error(`SHA-256 校验文件中未包含 "${info.assetName}"，已中止安装`);
        }
        const actual = hasher.digest("hex");
        if (actual !== expected) {
          throw new Error("更新安装包 SHA-256 校验失败，已中止安装");
        }

        this.setProgress({
          phase: "launching",
          downloadedBytes: downloaded,
          totalBytes: downloaded,
          percent: 100,
          assetName: info.assetName,
          message: "正在启动安装程序...",
        });

        const ext = path.extname(safeFileName);
        const stem = ext ? safeFileName.slice(0, -ext.length) : safeFileName;
        installerPath = path.join(
          this.downloadDir,
          `${stem}-${actual.slice(0, 12)}-${crypto.randomUUID().slice(0, 8)}${ext}`,
        );
        fs.renameSync(tmpPath, installerPath);
      } catch (innerErr) {
        writeStream.destroy();
        fs.rmSync(tmpPath, { force: true });
        throw innerErr;
      }

      const launchArgs = this.platform === "win32" ? WINDOWS_SILENT_INSTALLER_ARGS : [];
      this.launchInstaller(installerPath, launchArgs);
      this.setProgress({
        phase: "done",
        downloadedBytes: downloaded,
        totalBytes: downloaded,
        percent: 100,
        assetName: info.assetName,
        message: "已启动静默更新程序，安装完成后将自动重启",
      });
      return {
        action: "launched_installer",
        currentVersion: info.currentVersion,
        latestVersion: info.latestVersion,
        releaseUrl: info.releaseUrl,
        installerPath,
        assetName: info.assetName,
        sha256Verified: true,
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
