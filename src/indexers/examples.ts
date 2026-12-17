import fs from "node:fs";
import path from "node:path";
import { detectPeripheral, isIgnoredDir } from "../ingest/classifier.js";
import { UpsertExampleInput } from "../storage/db.js";
import { toPosix } from "../vault/fs_utils.js";

const SOURCE_EXTENSIONS = new Set([".c", ".cpp", ".cc", ".cxx", ".h", ".hpp", ".hh"]);
const C_ENTRY_FILES = new Set(["main.c", "main.cpp", "app_main.c", "app_main.cpp"]);
const PROJECT_MARKER_FILES = new Set([
  "readme.md",
  "readme.txt",
  "readme",
  "cmakelists.txt",
  "makefile",
  "prj.conf",
  ...C_ENTRY_FILES,
]);

const DRIVER_CALL_PATTERNS: readonly RegExp[] = [
  /\b(HAL_[A-Z0-9]+_[A-Za-z0-9_]+)\s*\(/g,
  /\b(LL_[A-Z0-9]+_[A-Za-z0-9_]+)\s*\(/g,
  /\b((?:spi|i2c|uart|usart|lpuart|adc|dac|gpio|tim|pwm|ledc|rmt|twai|can|fdcan|usb|eth|sdmmc|qspi|ospi|i2s|sai|rtc|dma|wifi|ble|esp|nrfx?|nrf_drv)_[a-zA-Z0-9_]+)\s*\(/g,
];

const TAG_RULES: readonly { tag: string; pattern: RegExp }[] = [
  { tag: "DMA", pattern: /(?:^|[^a-z0-9])DMA(?:[^a-z0-9]|$)|_DMA\b|\bdma_/i },
  { tag: "IT", pattern: /_IT\b|\b(?:IRQ|ISR|EXTI|interrupt)\b/i },
  { tag: "Polling", pattern: /\b(?:polling|HAL_MAX_DELAY)\b/i },
  { tag: "RTOS", pattern: /\b(?:FreeRTOS|xTaskCreate|vTaskDelay|osThread|Zephyr|k_thread)\b/i },
  {
    tag: "LowPower",
    pattern: /\b(?:low[_\s-]?power|stop[_\s-]?mode|standby|deep[_\s-]?sleep|light[_\s-]?sleep|PWR_Enter)\b/i,
  },
];

function collectFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        if (!isIgnoredDir(entry.name)) {
          stack.push(path.join(current, entry.name));
        }
      } else if (entry.isFile()) {
        out.push(path.join(current, entry.name));
      }
    }
  }
  out.sort();
  return out;
}

function hasEntryFile(dirPath: string): boolean {
  const subEntries = fs.readdirSync(dirPath, { withFileTypes: true });
  return subEntries.some((s) => s.isFile() && C_ENTRY_FILES.has(s.name.toLowerCase()));
}

function isExampleProjectDir(dir: string): boolean {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile()) {
      const lower = entry.name.toLowerCase();
      if (
        PROJECT_MARKER_FILES.has(lower) ||
        lower.endsWith(".ioc") ||
        lower.endsWith(".uvprojx") ||
        lower.endsWith(".uvproj")
      ) {
        return true;
      }
    } else if (entry.isDirectory()) {
      if (/^(src|inc|main|user|app)$/i.test(entry.name)) {
        if (hasEntryFile(path.join(dir, entry.name))) {
          return true;
        }
      } else if (/^core$/i.test(entry.name)) {
        const coreDir = path.join(dir, entry.name);
        const coreSubEntries = fs.readdirSync(coreDir, { withFileTypes: true });
        if (
          coreSubEntries.some(
            (s) => s.isDirectory() && /^src$/i.test(s.name) && hasEntryFile(path.join(coreDir, s.name)),
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractReadmeParagraph(readmeText: string): string | null {
  const lines = readmeText.replace(/\r\n/g, "\n").split("\n");
  const paragraph: string[] = [];
  let inFence = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    if (!line) {
      if (paragraph.length > 0) {
        break;
      }
      continue;
    }
    if (
      line.startsWith("#") ||
      line.startsWith("<!--") ||
      line.startsWith("[![") ||
      /^[-=*]{3,}$/.test(line)
    ) {
      if (paragraph.length > 0) {
        break;
      }
      continue;
    }
    paragraph.push(line);
  }

  if (paragraph.length === 0) {
    return null;
  }
  const joined = paragraph.join(" ").replace(/\s+/g, " ").trim();
  return joined.length > 280 ? `${joined.slice(0, 277)}...` : joined;
}

function extractTopCComment(cText: string): string | null {
  const blockRegex = /\/\*[\s\S]*?\*\//g;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(cText)) !== null) {
    const block = match[0];
    if (/copyright|spdx|license|all rights reserved/i.test(block) && !/@brief/i.test(block)) {
      continue;
    }
    const cleaned = block
      .split("\n")
      .map((line) =>
        line
          .trim()
          .replace(/^\/\*\*?/, "")
          .replace(/\*\/$/, "")
          .replace(/^\*+\s?/, "")
          .replace(/^[@\\]brief\s+/i, "")
          .trim(),
      )
      .filter((l) => l.length > 0 && !/^[*=-]+$/.test(l) && !/^@(?:file|author|date|version)\b/i.test(l))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

    if (cleaned.length > 0) {
      return cleaned.length > 280 ? `${cleaned.slice(0, 277)}...` : cleaned;
    }
  }
  return null;
}

function detectDriverCalls(texts: readonly string[]): string[] {
  const calls = new Set<string>();
  for (const text of texts) {
    for (const pattern of DRIVER_CALL_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        const fnName = match[1];
        if (fnName) {
          calls.add(fnName);
        }
        if (calls.size >= 12) {
          return Array.from(calls);
        }
      }
    }
  }
  return Array.from(calls);
}

function sortKeyFiles(relFiles: readonly string[]): string[] {
  const score = (rel: string): number => {
    const base = path.posix.basename(rel).toLowerCase();
    if (base.startsWith("readme")) return 0;
    if (C_ENTRY_FILES.has(base)) return 1;
    if (base.endsWith(".c") || base.endsWith(".cpp")) return 2;
    if (base.endsWith(".h") || base.endsWith(".hpp")) return 3;
    return 4;
  };
  return [...relFiles]
    .sort((a, b) => score(a) - score(b) || a.localeCompare(b))
    .slice(0, 15);
}

const MAX_EXAMPLE_FILE_BYTES = 512 * 1024;
const MAX_EXAMPLE_TOTAL_BYTES = 2 * 1024 * 1024;

function readBoundedExampleText(abs: string, remainingBudget: number): { text: string; bytes: number } | null {
  if (remainingBudget <= 0) return null;
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  if (stat.size > MAX_EXAMPLE_FILE_BYTES || stat.size > remainingBudget) return null;
  return { text: fs.readFileSync(abs, "utf8"), bytes: stat.size };
}

function buildExampleEntry(
  packId: string,
  name: string,
  relDir: string,
  baseDir: string,
  absFiles: readonly string[],
): UpsertExampleInput {
  const relFiles = absFiles.map((abs) => toPosix(path.relative(baseDir, abs)));
  const keyFiles = sortKeyFiles(relFiles);

  let readmeSummary: string | null = null;
  let mainCommentSummary: string | null = null;
  const sourceTexts: string[] = [];
  let remainingBytes = MAX_EXAMPLE_TOTAL_BYTES;

  for (const abs of absFiles) {
    const base = path.basename(abs).toLowerCase();
    const ext = path.extname(base);
    if (base.startsWith("readme")) {
      const read = readBoundedExampleText(abs, remainingBytes);
      if (read) {
        remainingBytes -= read.bytes;
        readmeSummary ??= extractReadmeParagraph(read.text);
      }
    } else if (SOURCE_EXTENSIONS.has(ext)) {
      const read = readBoundedExampleText(abs, remainingBytes);
      if (read) {
        remainingBytes -= read.bytes;
        sourceTexts.push(read.text);
        if (C_ENTRY_FILES.has(base)) {
          mainCommentSummary ??= extractTopCComment(read.text);
        }
      }
    }
  }

  const calls = detectDriverCalls(sourceTexts);
  const prose = readmeSummary ?? mainCommentSummary ?? `${name} example (${keyFiles.join(", ")})`;
  const callSuffix = calls.length > 0 ? ` Calls: ${calls.slice(0, 6).join(", ")}.` : "";
  const summary = `${prose}${callSuffix}`.trim();

  const combinedContext = `${relDir} ${name} ${prose} ${calls.join(" ")} ${sourceTexts.join("\n")}`;
  const peripheral = detectPeripheral(relDir, `${name} ${calls.join(" ")} ${prose}`);

  const tags = new Set<string>();
  if (peripheral) {
    tags.add(peripheral);
  }
  for (const rule of TAG_RULES) {
    if (rule.pattern.test(combinedContext)) {
      tags.add(rule.tag);
    }
  }

  return {
    packId,
    name,
    relDir,
    peripheral,
    summary,
    keyFiles,
    tags: Array.from(tags),
  };
}

export function scanExamples(
  examplesRootDir: string, packId: string, onFile?: (abs: string, relDir: string) => void,
): UpsertExampleInput[] {
  const resolvedRoot = path.resolve(examplesRootDir);
  const rootStat = fs.lstatSync(resolvedRoot, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }

  const results: UpsertExampleInput[] = [];
  function add(name: string, relDir: string, dir: string, files: string[]) {
    results.push(buildExampleEntry(packId, name, relDir, dir, files));
    if (onFile) for (const file of files) onFile(file, relDir);
  }
  const rootEntries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
  const directFiles = rootEntries
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => path.join(resolvedRoot, e.name))
    .sort();

  if (directFiles.length > 0) {
    const mainFiles = directFiles.filter((abs) => {
      const ext = path.extname(abs).toLowerCase();
      if (ext !== ".c" && ext !== ".cpp") {
        return false;
      }
      const read = readBoundedExampleText(abs, MAX_EXAMPLE_FILE_BYTES);
      return read ? /\b(?:int\s+main|void\s+app_main)\s*\(/.test(read.text) : false;
    });

    const hasEntryFileName = directFiles.some((abs) =>
      C_ENTRY_FILES.has(path.basename(abs).toLowerCase()),
    );

    if (mainFiles.length >= 2 && !hasEntryFileName) {
      for (const mainFile of mainFiles) {
        const rel = toPosix(path.relative(resolvedRoot, mainFile));
        const name = path.basename(mainFile, path.extname(mainFile));
        add(name, rel, resolvedRoot, [mainFile]);
      }
    } else {
      add("examples", ".", resolvedRoot, directFiles);
    }
  }

  const walkDir = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const subDirs = entries.filter(
      (e) =>
        e.isDirectory() &&
        !e.isSymbolicLink() &&
        !isIgnoredDir(e.name),
    );

    if (dir !== resolvedRoot && isExampleProjectDir(dir)) {
      const files = collectFilesRecursive(dir);
      if (files.length > 0) {
        const relDir = toPosix(path.relative(resolvedRoot, dir));
        add(path.basename(dir), relDir, dir, files);
      }
      return;
    }

    if (dir !== resolvedRoot) {
      const hasDirectSources = entries.some(
        (e) => e.isFile() && SOURCE_EXTENSIONS.has(path.extname(e.name).toLowerCase()),
      );
      if (hasDirectSources && subDirs.length === 0) {
        const files = collectFilesRecursive(dir);
        const relDir = toPosix(path.relative(resolvedRoot, dir));
        add(path.basename(dir), relDir, dir, files);
        return;
      }
    }

    for (const sub of subDirs) {
      walkDir(path.join(dir, sub.name));
    }
  };

  walkDir(resolvedRoot);
  return results;
}
