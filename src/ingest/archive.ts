import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import zlib from "node:zlib";
import { type UnzipFileInfo, unzipSync } from "fflate";
import { Parser } from "tar";
import { assertValidWindowsTargetPath } from "../domain/types.js";
import { resolveSafePath } from "../vault/layout.js";
import { METADATA_FILE } from "../vault/confirmed.js";

export interface ArchiveLimits {
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  maxDepth: number;
}

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxFiles: 5000,
  maxTotalBytes: 250 * 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  maxDepth: 4,
};

export interface ExtractArchiveResult {
  extractedFiles: string[];
  skippedJunk: number;
  warnings: string[];
}

const SUPPORTED_ARCHIVE_SUFFIXES = [".tar.gz", ".tgz", ".tar", ".zip"] as const;
const UNSUPPORTED_ARCHIVE_SUFFIXES = [
  ".tar.bz2",
  ".tar.xz",
  ".tbz2",
  ".tbz",
  ".txz",
  ".rar",
  ".7z",
  ".bz2",
  ".xz",
] as const;

const ZIP_FILE_TYPE_MASK = 0o170000;
const ZIP_SYMLINK_TYPE = 0o120000;
const ZIP_DIR_TYPE = 0o040000;
const DOS_DIR_ATTR = 0x10;

export function isSupportedArchive(filename: string): boolean {
  const lower = filename.trim().toLowerCase();
  return SUPPORTED_ARCHIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function isUnsupportedArchive(filename: string): boolean {
  const lower = filename.trim().toLowerCase();
  return UNSUPPORTED_ARCHIVE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function unsupportedArchiveWarning(filename: string): string {
  const name = path.basename(filename.trim() || filename);
  return `Unsupported archive "${name}": .rar, .7z, .bz2, and .xz require external tools and are skipped. Repackage as .zip, .tar.gz, .tgz, or .tar.`;
}

export function stripArchiveExtension(relPath: string): string {
  const normalized = relPath.trim().replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  const dir = lastSlash >= 0 ? normalized.slice(0, lastSlash + 1) : "";
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const lowerBase = base.toLowerCase();

  for (const suffix of SUPPORTED_ARCHIVE_SUFFIXES) {
    if (lowerBase.endsWith(suffix)) {
      const stripped = base.slice(0, base.length - suffix.length);
      if (!stripped.trim() || stripped === "." || stripped === "..") {
        return normalized;
      }
      return `${dir}${stripped}`;
    }
  }
  return normalized;
}

export function validateArchiveEntryPath(rawPath: string): string {
  if (rawPath.includes("\0")) {
    throw new Error(`Archive entry rejected (null byte): "${rawPath}"`);
  }
  const normalized = rawPath.replace(/\\/g, "/");
  if (/^[a-zA-Z]:/.test(normalized) || normalized.startsWith("/")) {
    throw new Error(`Archive entry rejected (absolute or drive path): "${rawPath}"`);
  }
  const parts = normalized.split("/").filter((part) => part.length > 0);
  const cleanParts: string[] = [];
  for (const part of parts) {
    if (part === "..") {
      throw new Error(`Archive entry rejected (path traversal): "${rawPath}"`);
    }
    if (part !== ".") {
      cleanParts.push(part);
    }
  }
  const clean = cleanParts.join("/");
  if (clean) {
    assertValidWindowsTargetPath(clean);
  }
  return clean;
}

export function isJunkArchivePath(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, "/").split("/").filter((p) => p.length > 0);
  for (const part of parts) {
    if (
      part === "__MACOSX" ||
      part === ".git" ||
      part === ".DS_Store" ||
      part.toLowerCase() === METADATA_FILE ||
      part.toLowerCase() === "thumbs.db" ||
      part.startsWith("._")
    ) {
      return true;
    }
  }
  return false;
}

function assertSafeSymlinkTarget(destDir: string, entryRelPath: string, linkTarget: string): void {
  if (linkTarget.includes("\0")) {
    throw new Error(`Archive symlink rejected (null byte): "${entryRelPath}"`);
  }
  const normalized = linkTarget.replace(/\\/g, "/");
  if (/^[a-zA-Z]:/.test(normalized) || normalized.startsWith("/")) {
    throw new Error(
      `Archive symlink rejected (escapes destination): "${entryRelPath}" -> "${linkTarget}"`,
    );
  }
  const resolvedDest = path.resolve(destDir);
  const entryDir = path.dirname(path.resolve(resolvedDest, entryRelPath));
  const resolvedTarget = path.resolve(entryDir, normalized);
  const rel = path.relative(resolvedDest, resolvedTarget);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `Archive symlink rejected (escapes destination): "${entryRelPath}" -> "${linkTarget}"`,
    );
  }
}

function assertTargetDirInsideDest(realDest: string, targetAbs: string, relPath: string): void {
  const realParent = fs.realpathSync(path.dirname(targetAbs));
  const rel = path.relative(realDest, realParent);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Symlink traversal rejected: "${relPath}" escapes destination`);
  }
}

export function resolveArchiveLimits(limits?: Partial<ArchiveLimits>): ArchiveLimits {
  const merged: ArchiveLimits = {
    maxFiles: limits?.maxFiles ?? DEFAULT_ARCHIVE_LIMITS.maxFiles,
    maxTotalBytes: limits?.maxTotalBytes ?? DEFAULT_ARCHIVE_LIMITS.maxTotalBytes,
    maxFileBytes: limits?.maxFileBytes ?? DEFAULT_ARCHIVE_LIMITS.maxFileBytes,
    maxDepth: limits?.maxDepth ?? DEFAULT_ARCHIVE_LIMITS.maxDepth,
  };
  if (
    !Number.isInteger(merged.maxFiles) ||
    !Number.isInteger(merged.maxTotalBytes) ||
    !Number.isInteger(merged.maxFileBytes) ||
    !Number.isInteger(merged.maxDepth) ||
    merged.maxFiles < 1 ||
    merged.maxTotalBytes < 1 ||
    merged.maxFileBytes < 1 ||
    merged.maxDepth < 1
  ) {
    throw new Error("Archive limits must be positive integers");
  }
  return merged;
}

function isZipDirectory(info: UnzipFileInfo, cleanRel: string): boolean {
  if (cleanRel === "" || info.name.endsWith("/") || info.name.endsWith("\\")) {
    return true;
  }
  const unixMode = (info.attrs >>> 16) & ZIP_FILE_TYPE_MASK;
  if (unixMode === ZIP_DIR_TYPE) {
    return true;
  }
  return unixMode === 0 && (info.attrs & DOS_DIR_ATTR) !== 0 && info.originalSize === 0;
}

function isZipSymlink(info: UnzipFileInfo): boolean {
  return ((info.attrs >>> 16) & ZIP_FILE_TYPE_MASK) === ZIP_SYMLINK_TYPE;
}

async function extractZipSafe(
  source: Buffer | string,
  destDir: string,
  limits: ArchiveLimits,
): Promise<ExtractArchiveResult> {
  const rawBuffer =
    typeof source === "string" ? await fs.promises.readFile(source) : source;
  const u8 = new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength);

  let fileCount = 0;
  let totalSeenEntries = 0;
  let declaredTotalBytes = 0;
  let skippedJunk = 0;
  const warnings: string[] = [];
  const symlinkEntries = new Map<string, string>();
  const cleanPathsByRaw = new Map<string, string>();
  const seenCleanPaths = new Set<string>();
  const maxRawEntries = Math.max(limits.maxFiles * 10, 50_000);
  const MAX_SYMLINK_TARGET_BYTES = 4096;

  const unzipped = unzipSync(u8, {
    filter(info) {
      totalSeenEntries += 1;
      if (totalSeenEntries > maxRawEntries) {
        throw new Error(`Archive exceeds maximum raw entry limit (${maxRawEntries})`);
      }

      const cleanRel = validateArchiveEntryPath(info.name);
      if (isZipDirectory(info, cleanRel)) {
        if (cleanRel !== "" && isJunkArchivePath(cleanRel)) {
          skippedJunk += 1;
        }
        return false;
      }

      if (isJunkArchivePath(cleanRel)) {
        skippedJunk += 1;
        return false;
      }

      fileCount += 1;
      if (fileCount > limits.maxFiles) {
        throw new Error(`Archive exceeds maxFiles limit (${limits.maxFiles})`);
      }

      if (isZipSymlink(info)) {
        if (Math.max(info.originalSize, info.size) > Math.min(limits.maxFileBytes, MAX_SYMLINK_TARGET_BYTES)) {
          throw new Error(
            `Archive symlink "${cleanRel}" exceeds safe symlink size limit`,
          );
        }
        declaredTotalBytes += Math.max(info.originalSize, info.size);
        if (declaredTotalBytes > limits.maxTotalBytes) {
          throw new Error(`Archive exceeds maxTotalBytes limit (${limits.maxTotalBytes})`);
        }
        symlinkEntries.set(info.name, cleanRel);
        return true;
      }

      const declaredMax = Math.max(info.originalSize, info.size);
      if (declaredMax > limits.maxFileBytes) {
        throw new Error(
          `Archive entry "${cleanRel}" exceeds maxFileBytes limit (${limits.maxFileBytes})`,
        );
      }

      declaredTotalBytes += Math.max(info.originalSize, info.size);
      if (declaredTotalBytes > limits.maxTotalBytes) {
        throw new Error(`Archive exceeds maxTotalBytes limit (${limits.maxTotalBytes})`);
      }

      const dedupKey = cleanRel.toLowerCase();
      if (seenCleanPaths.has(dedupKey)) {
        throw new Error(`Invalid archive: duplicate file entry "${cleanRel}"`);
      }
      seenCleanPaths.add(dedupKey);
      cleanPathsByRaw.set(info.name, cleanRel);
      return true;
    },
  });

  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });
  const realDest = fs.realpathSync(resolvedDest);

  let actualTotalBytes = 0;
  const extractedSet = new Set<string>();

  for (const [rawName, data] of Object.entries(unzipped)) {
    const symlinkRel = symlinkEntries.get(rawName);
    if (symlinkRel !== undefined) {
      const targetText = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        .toString("utf8")
        .trim();
      assertSafeSymlinkTarget(resolvedDest, symlinkRel, targetText);
      warnings.push(`Skipped symlink entry "${symlinkRel}" -> "${targetText}"`);
      continue;
    }

    const cleanRel = cleanPathsByRaw.get(rawName) ?? validateArchiveEntryPath(rawName);
    if (data.byteLength > limits.maxFileBytes) {
      throw new Error(
        `Archive entry "${cleanRel}" exceeds maxFileBytes limit (${limits.maxFileBytes})`,
      );
    }
    actualTotalBytes += data.byteLength;
    if (actualTotalBytes > limits.maxTotalBytes) {
      throw new Error(`Archive exceeds maxTotalBytes limit (${limits.maxTotalBytes})`);
    }

    const targetAbs = resolveSafePath(resolvedDest, cleanRel);
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    assertTargetDirInsideDest(realDest, targetAbs, cleanRel);
    fs.writeFileSync(targetAbs, data, { flag: "wx" });
    extractedSet.add(cleanRel);
  }

  return {
    extractedFiles: Array.from(extractedSet),
    skippedJunk,
    warnings,
  };
}

async function extractTarSafe(
  source: Buffer | string,
  filename: string,
  destDir: string,
  limits: ArchiveLimits,
): Promise<ExtractArchiveResult> {
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });
  const realDest = fs.realpathSync(resolvedDest);

  const lower = filename.trim().toLowerCase();
  const isGzipped = lower.endsWith(".tar.gz") || lower.endsWith(".tgz");

  let fileCount = 0;
  let totalSeenEntries = 0;
  let totalBytes = 0;
  let skippedJunk = 0;
  let openFd: number | null = null;
  let partialPath: string | null = null;
  let currentCleanRel: string | null = null;
  let currentEntryBytes = 0;
  let fatalError: Error | null = null;

  const warnings: string[] = [];
  const extractedSet = new Set<string>();
  const maxRawEntries = Math.max(limits.maxFiles * 10, 50_000);
  const maxStreamBytes =
    limits.maxTotalBytes + Math.max(64 * 1024, Math.min(maxRawEntries * 1024, 32 * 1024 * 1024));

  const cleanupPartial = (): void => {
    if (openFd !== null) {
      const fd = openFd;
      openFd = null;
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
    if (partialPath) {
      const target = partialPath;
      partialPath = null;
      fs.rmSync(target, { force: true });
    }
    currentCleanRel = null;
  };

  const parser = new Parser({
    strict: false,
    onwarn(code, message) {
      if (code === "TAR_BAD_ARCHIVE") {
        fatalError = new Error(String(message));
        return;
      }
      warnings.push(`${code}: ${String(message)}`);
    },
  });

  const drainParser = (): void => {
    for (let ev = parser.next(); ev; ev = parser.next()) {
      if (fatalError) {
        throw fatalError;
      }
      if (ev.type === "entry") {
        const entry = ev.entry;
        totalSeenEntries += 1;
        if (totalSeenEntries > maxRawEntries) {
          throw new Error(`Archive exceeds maximum raw entry limit (${maxRawEntries})`);
        }

        const cleanRel = validateArchiveEntryPath(entry.path);
        const accountSkippedEntrySize = (): void => {
          const declaredSize = typeof entry.size === "number" && entry.size > 0 ? entry.size : 0;
          if (declaredSize > limits.maxFileBytes) {
            throw new Error(
              `Archive entry "${cleanRel}" exceeds maxFileBytes limit (${limits.maxFileBytes})`,
            );
          }
          if (totalBytes + declaredSize > limits.maxTotalBytes) {
            throw new Error(`Archive exceeds maxTotalBytes limit (${limits.maxTotalBytes})`);
          }
          totalBytes += declaredSize;
        };

        if (entry.type === "Directory" || cleanRel === "") {
          accountSkippedEntrySize();
          if (cleanRel !== "" && isJunkArchivePath(cleanRel)) {
            skippedJunk += 1;
          }
          entry.ignore = true;
          continue;
        }

        if (isJunkArchivePath(cleanRel)) {
          accountSkippedEntrySize();
          skippedJunk += 1;
          entry.ignore = true;
          continue;
        }

        if (entry.type === "SymbolicLink" || entry.type === "Link") {
          accountSkippedEntrySize();
          const target = entry.linkpath ?? "";
          if (entry.type === "SymbolicLink") {
            assertSafeSymlinkTarget(resolvedDest, cleanRel, target);
          } else {
            const cleanTarget = validateArchiveEntryPath(target);
            resolveSafePath(resolvedDest, cleanTarget);
          }
          warnings.push(`Skipped link entry "${cleanRel}" -> "${target}"`);
          entry.ignore = true;
          continue;
        }

        if (
          entry.type !== "File" &&
          entry.type !== "OldFile" &&
          entry.type !== "ContiguousFile"
        ) {
          accountSkippedEntrySize();
          warnings.push(`Skipped special tar entry "${cleanRel}" (type: ${entry.type})`);
          entry.ignore = true;
          continue;
        }

        fileCount += 1;
        if (fileCount > limits.maxFiles) {
          throw new Error(`Archive exceeds maxFiles limit (${limits.maxFiles})`);
        }

        if (entry.size > limits.maxFileBytes) {
          throw new Error(
            `Archive entry "${cleanRel}" exceeds maxFileBytes limit (${limits.maxFileBytes})`,
          );
        }

        if (totalBytes + entry.size > limits.maxTotalBytes) {
          throw new Error(`Archive exceeds maxTotalBytes limit (${limits.maxTotalBytes})`);
        }

        const targetAbs = resolveSafePath(resolvedDest, cleanRel);
        fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
        assertTargetDirInsideDest(realDest, targetAbs, cleanRel);
        openFd = fs.openSync(targetAbs, "wx");
        partialPath = targetAbs;
        currentCleanRel = cleanRel;
        currentEntryBytes = 0;
        continue;
      }

      if (ev.type === "body") {
        if (openFd === null || currentCleanRel === null) {
          continue;
        }
        currentEntryBytes += ev.data.byteLength;
        totalBytes += ev.data.byteLength;
        if (currentEntryBytes > limits.maxFileBytes) {
          throw new Error(
            `Archive entry "${currentCleanRel}" exceeds maxFileBytes limit (${limits.maxFileBytes})`,
          );
        }
        if (totalBytes > limits.maxTotalBytes) {
          throw new Error(`Archive exceeds maxTotalBytes limit (${limits.maxTotalBytes})`);
        }
        fs.writeSync(openFd, ev.data);
        continue;
      }

      if (ev.type === "entryEnd") {
        if (openFd !== null) {
          const fd = openFd;
          openFd = null;
          fs.closeSync(fd);
        }
        partialPath = null;
        if (currentCleanRel !== null) {
          extractedSet.add(currentCleanRel);
          currentCleanRel = null;
        }
        continue;
      }

      if (ev.type === "end") {
        break;
      }
    }
    if (fatalError) {
      throw fatalError;
    }
  };

  let streamBytes = 0;
  const byteLimiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      streamBytes += chunk.length;
      if (streamBytes > maxStreamBytes) {
        callback(
          new Error(
            `Archive decompressed stream exceeds maxTotalBytes limit (${limits.maxTotalBytes})`,
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });

  const inputStream: Readable =
    typeof source === "string" ? fs.createReadStream(source) : Readable.from([source]);
  let gunzipStream: zlib.Gunzip | null = null;
  const outputStream: Readable = isGzipped
    ? inputStream.pipe((gunzipStream = zlib.createGunzip())).pipe(byteLimiter)
    : inputStream.pipe(byteLimiter);

  const forwardError = (err: Error): void => {
    byteLimiter.destroy(err);
  };
  inputStream.on("error", forwardError);
  if (gunzipStream) {
    gunzipStream.on("error", forwardError);
  }

  try {
    for await (const chunk of outputStream) {
      parser.push(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk as string));
      drainParser();
    }
    parser.end();
    drainParser();
    return {
      extractedFiles: Array.from(extractedSet),
      skippedJunk,
      warnings,
    };
  } catch (err) {
    cleanupPartial();
    throw err;
  } finally {
    inputStream.destroy();
    gunzipStream?.destroy();
    byteLimiter.destroy();
  }
}

export async function extractArchiveSafe(
  source: Buffer | string,
  filename: string,
  destDir: string,
  limits?: Partial<ArchiveLimits>,
): Promise<ExtractArchiveResult> {
  if (isUnsupportedArchive(filename)) {
    return {
      extractedFiles: [],
      skippedJunk: 0,
      warnings: [unsupportedArchiveWarning(filename)],
    };
  }
  if (!isSupportedArchive(filename)) {
    throw new Error(`Unsupported file type for archive extraction: "${filename}"`);
  }

  const effectiveLimits = resolveArchiveLimits(limits);
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith(".zip")) {
    return extractZipSafe(source, destDir, effectiveLimits);
  }
  return extractTarSafe(source, filename, destDir, effectiveLimits);
}
