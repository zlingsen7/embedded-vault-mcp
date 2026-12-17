import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AssetCategory, PdfSubtype } from "../domain/types.js";
import {
  type ArchiveLimits,
  extractArchiveSafe,
  isJunkArchivePath,
  isSupportedArchive,
  isUnsupportedArchive,
  resolveArchiveLimits,
  stripArchiveExtension,
  unsupportedArchiveWarning,
  validateArchiveEntryPath,
} from "../ingest/archive.js";
import { BatchClassifyInput, classifyBatch, classifyFile } from "../ingest/classifier.js";
import { detectMetadata, MetadataGroup } from "../ingest/metadata.js";
import { readTextSnippet, toPosix } from "../vault/fs_utils.js";
import { resolveSafePath } from "../vault/layout.js";

const NOTABLE_OTHER_EXTENSIONS = new Set([
  ".ioc", ".dts", ".dtsi", ".csv", ".tsv", ".xlsx", ".xls", ".docx", ".doc",
  ".schdoc", ".pcbdoc", ".kicad_sch", ".kicad_pcb", ".asc", ".net", ".bom",
]);

export interface ScannedFileSummary {
  relPath: string;
  absPath: string;
  sizeBytes: number;
  category: AssetCategory | "ignore";
  pdfSubtype?: PdfSubtype;
  peripheral: string | null;
}

export interface ScanGroupReport {
  name: string;
  counts: Record<AssetCategory | "ignore", number>;
  detectedMetadata: Record<string, string>;
  pdfs: Array<{ relPath: string; absPath: string; sizeBytes: number; subtype: PdfSubtype }>;
  svds: Array<{ relPath: string; absPath: string; sizeBytes: number }>;
  notes: Array<{ relPath: string; absPath: string; sizeBytes: number }>;
  sdkDirs: string[];
  exampleDirs: string[];
  notableFiles: Array<{ relPath: string; absPath: string; sizeBytes: number }>;
}

export interface ScanSourceOptions {
  extractArchives?: boolean;
  extractDir?: string;
  limits?: Partial<ArchiveLimits>;
}

export interface ScanSourceReport {
  sourcePath: string;
  extractedDir: string | null;
  totalFiles: number;
  keptFiles: number;
  ignoredFiles: number;
  archiveCount: number;
  warnings: string[];
  groups: ScanGroupReport[];
}

interface RawEntry {
  relPath: string;
  absPath: string;
  sizeBytes: number;
  sourceName: string;
  topGroup: string;
}

function joinPosix(prefix: string, rel: string): string {
  return prefix ? `${prefix}/${rel}` : rel;
}

function summarizeDirectories(relPaths: readonly string[], maxDirs = 20): string[] {
  const dirs = new Set<string>();
  for (const rel of relPaths) {
    const parts = rel.split("/");
    if (parts.length <= 1) {
      dirs.add(".");
    } else if (parts.length <= 3) {
      dirs.add(parts.slice(0, -1).join("/"));
    } else {
      dirs.add(parts.slice(0, 3).join("/"));
    }
  }
  return Array.from(dirs).sort().slice(0, maxDirs);
}

function metadataSummaryForGroup(
  metadataGroups: readonly MetadataGroup[],
  groupItemIds: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const mg of metadataGroups) {
    if (!mg.itemIds.some((id) => groupItemIds.has(id))) continue;
    for (const key of ["vendor", "series", "model", "sdk", "version"] as const) {
      const val = mg.fields[key]?.value;
      if (val && !out[key]) {
        out[key] = val;
      }
    }
  }
  return out;
}

const DEFAULT_SCAN_TEMP_TTL_MS = 24 * 60 * 60 * 1000;
const SCAN_TEMP_DIR_RE = /^emb-vault-scan-[a-z0-9-]+$/i;

export function cleanupExpiredScanDirs(
  tmpRoot: string = os.tmpdir(),
  ttlMs: number = DEFAULT_SCAN_TEMP_TTL_MS,
): number {
  if (!fs.existsSync(tmpRoot)) return 0;
  const cutoff = Date.now() - ttlMs;
  let removed = 0;
  for (const entry of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !SCAN_TEMP_DIR_RE.test(entry.name)) {
      continue;
    }
    const dirPath = path.join(tmpRoot, entry.name);
    const stat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    if (stat && stat.isDirectory() && !stat.isSymbolicLink() && stat.mtimeMs < cutoff) {
      fs.rmSync(dirPath, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

export async function scanRawSource(
  sourcePath: string,
  opts?: ScanSourceOptions,
): Promise<ScanSourceReport> {
  if (!opts?.extractDir) {
    cleanupExpiredScanDirs();
  }
  const resolvedSource = path.resolve(sourcePath);
  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`Source path not found: "${resolvedSource}"`);
  }
  const topStat = fs.lstatSync(resolvedSource);
  if (topStat.isSymbolicLink()) {
    throw new Error(`Refusing to scan top-level symlink: "${resolvedSource}"`);
  }
  if (!topStat.isFile() && !topStat.isDirectory()) {
    throw new Error(`Unsupported source path type: "${resolvedSource}"`);
  }

  const extractArchives = opts?.extractArchives !== false;
  const limits = resolveArchiveLimits(opts?.limits);
  const warnings: string[] = [];
  const rawEntries: RawEntry[] = [];
  let archiveCount = 0;
  let archiveSeq = 0;
  let extractedDir: string | null = null;
  let createdTempExtractDir = false;
  let remainingFiles = limits.maxFiles;
  let remainingBytes = limits.maxTotalBytes;
  let warnedMaxFiles = false;
  let warnedMaxBytes = false;

  const ensureExtractDir = (): string => {
    if (extractedDir) return extractedDir;
    if (opts?.extractDir) {
      extractedDir = path.resolve(opts.extractDir);
      fs.mkdirSync(extractedDir, { recursive: true });
    } else {
      extractedDir = fs.mkdtempSync(path.join(os.tmpdir(), "emb-vault-scan-"));
      createdTempExtractDir = true;
    }
    return extractedDir;
  };

  const recordFile = (relPath: string, absPath: string, sizeBytes: number, sourceName: string): void => {
    const cleanRel = validateArchiveEntryPath(relPath);
    if (!cleanRel || isJunkArchivePath(cleanRel)) return;
    if (remainingFiles <= 0) {
      if (!warnedMaxFiles) {
        warnedMaxFiles = true;
        warnings.push(`Reached maxFiles scan limit (${limits.maxFiles}); remaining files skipped.`);
      }
      return;
    }
    if (remainingBytes < 0 || remainingBytes - sizeBytes < 0) {
      remainingBytes = -1;
      if (!warnedMaxBytes) {
        warnedMaxBytes = true;
        warnings.push(`Reached maxTotalBytes scan limit (${limits.maxTotalBytes}); remaining files skipped.`);
      }
      return;
    }
    remainingFiles -= 1;
    remainingBytes -= sizeBytes;
    const firstSeg = cleanRel.split("/")[0] || path.basename(resolvedSource);
    const topGroup = cleanRel.includes("/") ? firstSeg : path.basename(resolvedSource);
    rawEntries.push({ relPath: cleanRel, absPath, sizeBytes, sourceName, topGroup });
  };

  const unpackArchive = async (
    archiveAbs: string,
    logicalPath: string,
    prefix: string,
    depth: number,
  ): Promise<void> => {
    if (!extractArchives) {
      warnings.push(`Archive "${logicalPath}" not unpacked (extractArchives=false).`);
      return;
    }
    if (remainingFiles < 1 || remainingBytes < 1) {
      warnings.push(`Skipped archive "${logicalPath}" due to scan size/file limits.`);
      return;
    }
    const baseDir = ensureExtractDir();
    const destDir = path.join(baseDir, `archive_${archiveSeq}_${stripArchiveExtension(path.basename(archiveAbs)).replace(/[^a-zA-Z0-9._-]/g, "_")}`);
    archiveSeq += 1;

    let res: Awaited<ReturnType<typeof extractArchiveSafe>>;
    try {
      res = await extractArchiveSafe(archiveAbs, path.basename(archiveAbs), destDir, {
        maxFiles: remainingFiles,
        maxTotalBytes: Math.max(1, remainingBytes),
        maxFileBytes: limits.maxFileBytes,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (depth > 0 && /exceeds max(?:TotalBytes|Files|FileBytes) limit/i.test(msg)) {
        fs.rmSync(destDir, { recursive: true, force: true });
        warnings.push(`Skipped nested archive "${logicalPath}" due to scan size/file limits: ${msg}`);
        return;
      }
      throw err;
    }
    archiveCount += 1;
    warnings.push(...res.warnings);

    const nestedArchives: Array<{ extractedAbs: string; logicalRel: string; nestedPrefix: string; sizeBytes: number }> = [];
    for (const rel of res.extractedFiles) {
      const extractedAbs = resolveSafePath(destDir, rel);
      const stat = fs.lstatSync(extractedAbs, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }
      const logicalRel = validateArchiveEntryPath(joinPosix(prefix, rel));
      if (isUnsupportedArchive(rel)) {
        remainingFiles = Math.max(0, remainingFiles - 1);
        remainingBytes = Math.max(0, remainingBytes - stat.size);
        warnings.push(unsupportedArchiveWarning(logicalRel));
        continue;
      }
      if (isSupportedArchive(rel)) {
        const nestedPrefix = validateArchiveEntryPath(joinPosix(prefix, stripArchiveExtension(rel)));
        nestedArchives.push({ extractedAbs, logicalRel, nestedPrefix, sizeBytes: stat.size });
        continue;
      }
      recordFile(logicalRel, extractedAbs, stat.size, path.basename(archiveAbs));
    }

    for (const nested of nestedArchives) {
      remainingFiles = Math.max(0, remainingFiles - 1);
      remainingBytes = Math.max(0, remainingBytes - nested.sizeBytes);
      if (depth + 1 >= limits.maxDepth) {
        warnings.push(`Nested archive "${nested.logicalRel}" reached max depth (${limits.maxDepth}).`);
        fs.rmSync(nested.extractedAbs, { force: true });
        continue;
      }
      if (remainingFiles < 1 || remainingBytes < 1) {
        warnings.push(`Skipped nested archive "${nested.logicalRel}" due to scan size/file limits.`);
        fs.rmSync(nested.extractedAbs, { force: true });
        continue;
      }
      try {
        await unpackArchive(nested.extractedAbs, nested.logicalRel, nested.nestedPrefix, depth + 1);
      } finally {
        fs.rmSync(nested.extractedAbs, { force: true });
      }
    }
  };

  try {
    if (topStat.isFile()) {
      const fileName = path.basename(resolvedSource);
      if (isUnsupportedArchive(fileName)) {
        warnings.push(unsupportedArchiveWarning(fileName));
      } else if (isSupportedArchive(fileName)) {
        await unpackArchive(resolvedSource, fileName, stripArchiveExtension(fileName), 0);
      } else {
        recordFile(fileName, resolvedSource, topStat.size, fileName);
      }
    } else {
      const realRoot = fs.realpathSync(resolvedSource);
      const stack: string[] = [resolvedSource];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current) continue;
        const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          const full = path.join(current, entry.name);
          if (entry.isSymbolicLink()) {
            warnings.push(`Skipped symlink: "${full}"`);
            continue;
          }
          const rel = toPosix(path.relative(resolvedSource, full));
          if (isJunkArchivePath(rel)) continue;
          if (entry.isDirectory()) {
            const lowerName = entry.name.toLowerCase();
            if (lowerName === "node_modules" || lowerName === ".git" || lowerName === "_done") continue;
            const realChild = fs.realpathSync(full);
            const relReal = path.relative(realRoot, realChild);
            if (relReal === ".." || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
              warnings.push(`Skipped directory escaping source root: "${full}"`);
              continue;
            }
            stack.push(full);
          } else if (entry.isFile()) {
            if (isUnsupportedArchive(rel)) {
              warnings.push(unsupportedArchiveWarning(rel));
              continue;
            }
            if (isSupportedArchive(rel)) {
              await unpackArchive(full, rel, stripArchiveExtension(rel), 0);
              continue;
            }
            const stat = fs.statSync(full);
            recordFile(rel, full, stat.size, path.basename(resolvedSource));
          }
        }
      }
    }
  } catch (err) {
    if (createdTempExtractDir && extractedDir) {
      fs.rmSync(extractedDir, { recursive: true, force: true });
    }
    throw err;
  }

  const batchInputs: BatchClassifyInput[] = rawEntries.map((entry) => ({
    relPath: entry.relPath,
    snippet: readTextSnippet(entry.relPath, entry.absPath),
  }));
  const classifications = classifyBatch(batchInputs);
  const metadataGroups = detectMetadata(
    rawEntries.map((entry, idx) => ({
      ...batchInputs[idx]!,
      id: `item-${idx}`,
      container: entry.sourceName,
    })),
  );

  const grouped = new Map<string, { entries: Array<{ entry: RawEntry; idx: number; item: ScannedFileSummary }> }>();
  let keptFiles = 0;
  let ignoredFiles = 0;

  for (const [idx, entry] of rawEntries.entries()) {
    const cls = classifications.get(entry.relPath) ?? classifyFile(entry.relPath);
    const summary: ScannedFileSummary = {
      relPath: entry.relPath,
      absPath: entry.absPath,
      sizeBytes: entry.sizeBytes,
      category: cls.category,
      ...(cls.pdfSubtype ? { pdfSubtype: cls.pdfSubtype } : {}),
      peripheral: cls.peripheral,
    };
    if (cls.category === "ignore") {
      ignoredFiles += 1;
    } else {
      keptFiles += 1;
    }
    const bucket = grouped.get(entry.topGroup) ?? { entries: [] };
    bucket.entries.push({ entry, idx, item: summary });
    grouped.set(entry.topGroup, bucket);
  }

  const groups: ScanGroupReport[] = [];
  for (const [name, bucket] of Array.from(grouped.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    const counts: Record<AssetCategory | "ignore", number> = {
      sdk: 0,
      svd: 0,
      example: 0,
      note: 0,
      pdf: 0,
      ignore: 0,
    };
    const pdfs: ScanGroupReport["pdfs"] = [];
    const svds: ScanGroupReport["svds"] = [];
    const notes: ScanGroupReport["notes"] = [];
    const sdkRels: string[] = [];
    const exampleRels: string[] = [];
    const notableFiles: ScanGroupReport["notableFiles"] = [];
    const groupItemIds = new Set<string>();

    for (const { idx, item } of bucket.entries) {
      groupItemIds.add(`item-${idx}`);
      counts[item.category] += 1;
      if (item.category === "pdf") {
        pdfs.push({
          relPath: item.relPath,
          absPath: item.absPath,
          sizeBytes: item.sizeBytes,
          subtype: item.pdfSubtype ?? "general",
        });
      } else if (item.category === "svd") {
        svds.push({ relPath: item.relPath, absPath: item.absPath, sizeBytes: item.sizeBytes });
      } else if (item.category === "note") {
        notes.push({ relPath: item.relPath, absPath: item.absPath, sizeBytes: item.sizeBytes });
      } else if (item.category === "sdk") {
        sdkRels.push(item.relPath);
      } else if (item.category === "example") {
        exampleRels.push(item.relPath);
      } else {
        const ext = path.extname(item.relPath).toLowerCase();
        if (NOTABLE_OTHER_EXTENSIONS.has(ext)) {
          notableFiles.push({
            relPath: item.relPath,
            absPath: item.absPath,
            sizeBytes: item.sizeBytes,
          });
        }
      }
    }

    groups.push({
      name,
      counts,
      detectedMetadata: metadataSummaryForGroup(metadataGroups, groupItemIds),
      pdfs,
      svds,
      notes,
      sdkDirs: summarizeDirectories(sdkRels),
      exampleDirs: summarizeDirectories(exampleRels),
      notableFiles,
    });
  }

  return {
    sourcePath: resolvedSource,
    extractedDir,
    totalFiles: rawEntries.length,
    keptFiles,
    ignoredFiles,
    archiveCount,
    warnings,
    groups,
  };
}

export function formatScanReportText(report: ScanSourceReport): string {
  const lines: string[] = [
    `# 原始资料扫描报告`,
    `- 源路径: ${report.sourcePath}`,
    ...(report.extractedDir ? [`- 压缩包解压目录: ${report.extractedDir}`] : []),
    `- 总计文件: ${report.totalFiles}（有效 ${report.keptFiles}，忽略编译产物/无关文件 ${report.ignoredFiles}，拆包 ${report.archiveCount} 个压缩包）`,
  ];

  if (report.warnings.length > 0) {
    lines.push("", "## 注意事项");
    for (const w of report.warnings.slice(0, 20)) {
      lines.push(`- ${w}`);
    }
    if (report.warnings.length > 20) {
      lines.push(`- ... 另有 ${report.warnings.length - 20} 条提示`);
    }
  }

  for (const group of report.groups) {
    lines.push("", `## 分组: ${group.name}`);
    const metaPairs = Object.entries(group.detectedMetadata).map(([k, v]) => `${k}=${v}`);
    if (metaPairs.length > 0) {
      lines.push(`- 自动识别线索: ${metaPairs.join(", ")}`);
    }
    lines.push(
      `- 统计: PDF=${group.counts.pdf}, SVD=${group.counts.svd}, SDK源码=${group.counts.sdk}, 例程=${group.counts.example}, 笔记/文档=${group.counts.note}, 已忽略=${group.counts.ignore}`,
    );

    if (group.pdfs.length > 0) {
      lines.push(`- PDF 手册 (${group.pdfs.length}):`);
      for (const pdf of group.pdfs) {
        lines.push(
          `  - [${pdf.subtype}] ${pdf.relPath} (${(pdf.sizeBytes / 1024).toFixed(1)} KB) -> ${pdf.absPath}`,
        );
      }
    }
    if (group.svds.length > 0) {
      lines.push(`- SVD 寄存器文件 (${group.svds.length}):`);
      for (const svd of group.svds) {
        lines.push(`  - ${svd.relPath} -> ${svd.absPath}`);
      }
    }
    if (group.notes.length > 0) {
      lines.push(`- 文本/说明文档 (${group.notes.length}):`);
      for (const note of group.notes.slice(0, 30)) {
        lines.push(`  - ${note.relPath} -> ${note.absPath}`);
      }
      if (group.notes.length > 30) {
        lines.push(`  - ... 另有 ${group.notes.length - 30} 个文档`);
      }
    }
    if (group.sdkDirs.length > 0) {
      lines.push(`- SDK 目录: ${group.sdkDirs.join(", ")}`);
    }
    if (group.exampleDirs.length > 0) {
      lines.push(`- 例程目录: ${group.exampleDirs.join(", ")}`);
    }
    if (group.notableFiles.length > 0) {
      lines.push(`- 其他值得关注的工程/表格/原理图文件 (${group.notableFiles.length}):`);
      for (const nf of group.notableFiles.slice(0, 20)) {
        lines.push(`  - ${nf.relPath} -> ${nf.absPath}`);
      }
    }
  }

  return lines.join("\n");
}
