import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AssetCategory } from "../domain/types.js";
import { validateArchiveEntryPath } from "../ingest/archive.js";

const SNIPPET_BYTES = 16 * 1024;
const TEXT_SNIPPET_EXTENSIONS = new Set([
  ".h", ".hpp", ".hh", ".hxx", ".c", ".cpp", ".cc", ".cxx", ".inc", ".s",
  ".xml", ".svd", ".md", ".markdown", ".txt", ".csv", ".tsv", ".yaml", ".yml", ".json", ".ioc",
]);

const CATEGORY_DIR_ALIASES: Record<AssetCategory, readonly string[]> = {
  sdk: ["sdk"],
  svd: ["svd"],
  example: ["example", "examples"],
  note: ["note", "notes"],
  pdf: ["pdf", "pdfs"],
};

export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

const SLEEP_SIGNAL = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms > 0) {
    Atomics.wait(SLEEP_SIGNAL, 0, 0, ms);
  }
}

function renameWithRetrySync(srcPath: string, destPath: string): void {
  const maxAttempts = process.platform === "win32" ? 4 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt < maxAttempts - 1 && (code === "EPERM" || code === "EBUSY")) {
        sleepSyncMs(15);
        continue;
      }
      throw err;
    }
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  opts?: { timeoutMs?: number; staleMs?: number },
): T {
  const timeoutMs = opts?.timeoutMs ?? 5000;
  const staleMs = opts?.staleMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomUUID();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }),
          "utf8",
        );
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
      try {
        const raw = fs.readFileSync(lockPath, "utf8");
        const meta = JSON.parse(raw) as { pid?: number; createdAt?: number };
        const expired =
          typeof meta.createdAt === "number" && Date.now() - meta.createdAt > staleMs;
        const deadOwner =
          typeof meta.pid === "number" && meta.pid !== process.pid && !isPidAlive(meta.pid);
        if (expired || deadOwner) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
        if (!stat) continue;
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for file lock "${lockPath}"`);
      }
      sleepSyncMs(15);
    }
  }

  try {
    return fn();
  } finally {
    try {
      const current = fs.readFileSync(lockPath, "utf8");
      if (current.includes(token)) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // Lock already removed or unreadable; nothing left to release.
    }
  }
}

export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
    renameWithRetrySync(tmpPath, targetPath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

export function copyFileAtomicReplace(srcAbs: string, destAbs: string): void {
  const dir = path.dirname(destAbs);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(destAbs)}.tmp.${process.pid}.${crypto.randomUUID()}`);
  try {
    fs.copyFileSync(srcAbs, tmpPath, fs.constants.COPYFILE_EXCL);
    renameWithRetrySync(tmpPath, destAbs);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

export function moveFileAcrossDevices(srcAbs: string, destAbs: string): void {
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  try {
    fs.renameSync(srcAbs, destAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    fs.cpSync(srcAbs, destAbs, { recursive: true });
    fs.rmSync(srcAbs, { recursive: true, force: true });
  }
}

export function pruneEmptyParentDirs(startDir: string, stopDir: string): void {
  const resolvedStop = path.resolve(stopDir);
  let current = path.resolve(startDir);
  while (current !== resolvedStop) {
    const rel = path.relative(resolvedStop, current);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      break;
    }
    const entries = fs.readdirSync(current);
    if (entries.length > 0) break;
    fs.rmdirSync(current);
    current = path.dirname(current);
  }
}

export function stripCategoryPrefix(relPath: string, category: AssetCategory): string {
  const clean = validateArchiveEntryPath(relPath);
  const parts = clean.split("/").filter((p) => p.length > 0);
  const first = parts[0]?.toLowerCase();
  if (parts.length >= 2 && first && CATEGORY_DIR_ALIASES[category].includes(first)) {
    return parts.slice(1).join("/");
  }
  return clean;
}

export function stripAnyCategoryPrefix(relPath: string): string {
  const clean = validateArchiveEntryPath(relPath);
  const parts = clean.split("/").filter((p) => p.length > 0);
  const first = parts[0]?.toLowerCase();
  if (parts.length >= 2 && first) {
    for (const aliases of Object.values(CATEGORY_DIR_ALIASES)) {
      if (aliases.includes(first)) {
        return parts.slice(1).join("/");
      }
    }
  }
  return clean;
}

export function readTextSnippet(relPath: string, source: string | Buffer): string | undefined {
  const ext = path.extname(relPath).toLowerCase();
  const base = path.basename(relPath);
  if (
    !TEXT_SNIPPET_EXTENSIONS.has(ext) &&
    !/^(?:sdkconfig(?:\.defaults(?:\.[\w-]+)?)?|version\.cmake|readme(?:\.\w+)?)$/i.test(base)
  ) {
    return undefined;
  }
  if (Buffer.isBuffer(source)) {
    return source.subarray(0, SNIPPET_BYTES).toString("utf8");
  }
  try {
    const fd = fs.openSync(source, "r");
    const buf = Buffer.allocUnsafe(SNIPPET_BYTES);
    try {
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function assertValidWindowsTargetPath(rel: string): void {
  if (
    process.platform === "win32" &&
    rel.split("/").some((part) => /[:<>"|?*]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))
  ) {
    throw new Error(`Invalid Windows target path "${rel}"`);
  }
}

export function inspectSafeTargetPath(root: string, rel: string): "blocked" | "file" | "missing" {
  let current = root;
  const parts = rel.split("/").filter(Boolean);
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (stat.isSymbolicLink()) return "blocked";
    if (i === parts.length - 1) return stat.isFile() ? "file" : "blocked";
    if (!stat.isDirectory()) return "blocked";
  }
  return "blocked";
}
