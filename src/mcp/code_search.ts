import fs from "node:fs";
import { AssetRecord, PackId } from "../domain/types.js";
import { detectPeripheral } from "../ingest/classifier.js";

export const MAX_CODE_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_CODE_REGEX_LENGTH = 500;

const WORD_CHAR_RE = /^[A-Za-z0-9_]$/;
const QUANTIFIER_BRACE_RE = /^\{(\d+)(?:,(\d*))?\}/;

export interface CodeMatch {
  packId: PackId;
  relPath: string;
  lineNo: number;
  prevLine?: string;
  line: string;
  nextLine?: string;
}

export interface CodeScanResult {
  matches: CodeMatch[];
  hasMore: boolean;
  skippedLarge: number;
}

function skipRegexEscape(pattern: string, slashIdx: number): number {
  const nextIdx = slashIdx + 1;
  if (nextIdx >= pattern.length) {
    return pattern.length;
  }
  const esc = pattern[nextIdx]!;
  if (esc === "x" && /^[0-9A-Fa-f]{2}/.test(pattern.slice(nextIdx + 1))) {
    return nextIdx + 3;
  }
  if (esc === "u") {
    if (pattern[nextIdx + 1] === "{") {
      const closeBrace = pattern.indexOf("}", nextIdx + 2);
      if (closeBrace !== -1) {
        return closeBrace + 1;
      }
    } else if (/^[0-9A-Fa-f]{4}/.test(pattern.slice(nextIdx + 1))) {
      return nextIdx + 5;
    }
  }
  if ((esc === "p" || esc === "P") && pattern[nextIdx + 1] === "{") {
    const closeBrace = pattern.indexOf("}", nextIdx + 2);
    if (closeBrace !== -1) {
      return closeBrace + 1;
    }
  }
  if (esc === "k" && pattern[nextIdx + 1] === "<") {
    const closeAngle = pattern.indexOf(">", nextIdx + 2);
    if (closeAngle !== -1) {
      return closeAngle + 1;
    }
  }
  if (esc === "c" && nextIdx + 1 < pattern.length) {
    return nextIdx + 2;
  }
  if (esc >= "0" && esc <= "9") {
    let end = nextIdx + 1;
    while (end < pattern.length && pattern[end]! >= "0" && pattern[end]! <= "9") {
      end += 1;
    }
    return end;
  }
  return nextIdx + 1;
}

function readRepeatingQuantifier(pattern: string, idx: number): number {
  const ch = pattern[idx];
  if (ch === "+" || ch === "*") {
    return pattern[idx + 1] === "?" ? 2 : 1;
  }
  if (ch === "{") {
    const match = pattern.slice(idx).match(QUANTIFIER_BRACE_RE);
    if (match && match[1] !== undefined) {
      const min = Number.parseInt(match[1], 10);
      const hasComma = match[0].includes(",");
      const max = match[2] ? Number.parseInt(match[2], 10) : Number.POSITIVE_INFINITY;
      if (min > 1 || (hasComma && max > 1)) {
        const len = match[0].length;
        return pattern[idx + len] === "?" ? len + 1 : len;
      }
    }
  }
  return 0;
}

export function hasNestedQuantifier(pattern: string): boolean {
  const stack: boolean[] = [false];
  let inCharClass = false;
  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i = skipRegexEscape(pattern, i);
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      i += 1;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      i += 1;
      continue;
    }
    if (ch === "(") {
      stack.push(false);
      i += 1;
      continue;
    }
    if (ch === ")") {
      const innerHadQuant = stack.length > 1 ? stack.pop()! : false;
      i += 1;
      const q = readRepeatingQuantifier(pattern, i);
      if (q > 0) {
        if (innerHadQuant) return true;
        stack[stack.length - 1] = true;
        i += q;
      } else if (innerHadQuant) {
        stack[stack.length - 1] = true;
      }
      continue;
    }
    const q = readRepeatingQuantifier(pattern, i);
    if (q > 0) {
      stack[stack.length - 1] = true;
      i += q;
      continue;
    }
    i += 1;
  }
  return false;
}

export function compileSearchRegex(pattern: string): {
  regex: RegExp | null;
  lineMatches: (line: string) => boolean;
} {
  if (pattern.length > MAX_CODE_REGEX_LENGTH) {
    throw new Error(`Search pattern exceeds maximum length of ${MAX_CODE_REGEX_LENGTH} characters.`);
  }
  if (hasNestedQuantifier(pattern)) {
    throw new Error("Search pattern rejected: nested quantifiers are not allowed.");
  }

  let regex: RegExp | null = null;
  try {
    regex = new RegExp(pattern, "i");
  } catch {
    regex = null;
  }
  const literalLower = pattern.toLowerCase();
  const lineMatches = (line: string): boolean =>
    regex ? regex.test(line) : line.toLowerCase().includes(literalLower);
  return { regex, lineMatches };
}

export function extractRequiredCodeTokens(pattern: string): string[] | null {
  if (!pattern) {
    return null;
  }

  let isRegex = pattern.length <= MAX_CODE_REGEX_LENGTH && !hasNestedQuantifier(pattern);
  if (isRegex) {
    try {
      new RegExp(pattern, "i");
    } catch {
      isRegex = false;
    }
  }

  if (!isRegex) {
    const matches = pattern.match(/[A-Za-z0-9_]{3,}/g);
    if (!matches || matches.length === 0) {
      return null;
    }
    return Array.from(new Set(matches));
  }

  const tokens: string[] = [];
  let current = "";
  let parenDepth = 0;
  let inCharClass = false;

  const flushCurrent = (): void => {
    if (current.length >= 3) {
      tokens.push(current);
    }
    current = "";
  };

  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i]!;

    if (inCharClass) {
      if (ch === "\\" && i + 1 < pattern.length) {
        i += 2;
        continue;
      }
      if (ch === "]") {
        inCharClass = false;
      }
      i += 1;
      continue;
    }

    if (ch === "\\") {
      flushCurrent();
      i = skipRegexEscape(pattern, i);
      continue;
    }

    if (parenDepth > 0) {
      if (ch === "[") {
        inCharClass = true;
      } else if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        parenDepth -= 1;
      }
      i += 1;
      continue;
    }

    if (ch === "|") {
      return null;
    }

    if (ch === "[") {
      flushCurrent();
      inCharClass = true;
      i += 1;
      continue;
    }

    if (ch === "(") {
      flushCurrent();
      parenDepth = 1;
      i += 1;
      continue;
    }

    if (WORD_CHAR_RE.test(ch)) {
      const next = pattern[i + 1];
      if (next === "?" || next === "*") {
        flushCurrent();
        i += 2;
        continue;
      }
      if (next === "+") {
        current += ch;
        flushCurrent();
        current = ch;
        i += 2;
        continue;
      }
      if (next === "{") {
        const qMatch = pattern.slice(i + 1).match(QUANTIFIER_BRACE_RE);
        if (qMatch && qMatch[1] !== undefined) {
          const min = Number.parseInt(qMatch[1], 10);
          const hasComma = qMatch[0].includes(",");
          if (min === 0) {
            flushCurrent();
            i += 1 + qMatch[0].length;
            continue;
          }
          if (min === 1 && !hasComma) {
            current += ch;
            i += 1 + qMatch[0].length;
            continue;
          }
          current += ch;
          flushCurrent();
          if (min >= 2 || hasComma) {
            current = ch;
          }
          i += 1 + qMatch[0].length;
          continue;
        }
      }
      current += ch;
      i += 1;
      continue;
    }

    flushCurrent();
    i += 1;
  }

  flushCurrent();
  if (tokens.length === 0) {
    return null;
  }
  return Array.from(new Set(tokens));
}

export function* mergeSortedAssets(
  first: Iterable<AssetRecord>,
  second: Iterable<AssetRecord>,
): Generator<AssetRecord> {
  const iterA = first[Symbol.iterator]();
  const iterB = second[Symbol.iterator]();
  let nextA = iterA.next();
  let nextB = iterB.next();
  while (!nextA.done && !nextB.done) {
    const a = nextA.value;
    const b = nextB.value;
    if (a.packId < b.packId || (a.packId === b.packId && a.relPath <= b.relPath)) {
      yield a;
      nextA = iterA.next();
    } else {
      yield b;
      nextB = iterB.next();
    }
  }
  while (!nextA.done) {
    yield nextA.value;
    nextA = iterA.next();
  }
  while (!nextB.done) {
    yield nextB.value;
    nextB = iterB.next();
  }
}

export function scanCodeAssets(
  assets: Iterable<AssetRecord>,
  opts: {
    lineMatches: (line: string) => boolean;
    limit: number;
    targetPeripheral?: string;
    initialSkippedLarge: number;
    countAssetRecordSizeSkips: boolean;
  },
): CodeScanResult {
  const matches: CodeMatch[] = [];
  let hasMore = false;
  let skippedLarge = opts.initialSkippedLarge;

  for (const asset of assets) {
    if (asset.sizeBytes > MAX_CODE_SEARCH_FILE_BYTES) {
      if (opts.countAssetRecordSizeSkips) {
        skippedLarge += 1;
      }
      continue;
    }
    const stat = fs.statSync(asset.absPath, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    if (stat.size > MAX_CODE_SEARCH_FILE_BYTES) {
      skippedLarge += 1;
      continue;
    }

    const buf = fs.readFileSync(asset.absPath);
    if (buf.subarray(0, 4096).includes(0)) {
      continue;
    }
    const content = buf.toString("utf8");

    if (opts.targetPeripheral) {
      const detected = detectPeripheral(asset.relPath, content.slice(0, 4096));
      if (!detected || detected.toLowerCase() !== opts.targetPeripheral) {
        continue;
      }
    }

    const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      if (!opts.lineMatches(line)) {
        continue;
      }
      if (matches.length >= opts.limit) {
        hasMore = true;
        break;
      }
      matches.push({
        packId: asset.packId,
        relPath: asset.relPath,
        lineNo: idx + 1,
        ...(idx > 0 ? { prevLine: lines[idx - 1] } : {}),
        line,
        ...(idx + 1 < lines.length ? { nextLine: lines[idx + 1] } : {}),
      });
    }

    if (hasMore) {
      break;
    }
  }

  return { matches, hasMore, skippedLarge };
}
