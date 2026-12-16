export const OVERVIEW_PDF_COLLAPSE_THRESHOLD = 15;

const DEFAULT_MAX_LINES = 120;
const HARD_MAX_LINES = 150;
const DEFAULT_MAX_CHARS = 6800;
const LICENSE_SCAN_LINE_LIMIT = 120;

const CJK_CHAR_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

const LICENSE_KEYWORD_PATTERN =
  /\b(?:copyright|license|spdx|redistribution|all\s+rights\s+reserved|stmicroelectronics|espressif|gigadevice|apache|bsd|mit)\b/i;

export interface NumberedSourceLine {
  lineNo: number;
  text: string;
}

export interface StripLicenseResult {
  lines: NumberedSourceLine[];
  strippedHeaderLines: number;
}

export interface SliceSourceOptions {
  startLine?: number;
  endLine?: number;
  maxLines?: number;
  maxChars?: number;
  stripLicense?: boolean;
}

export interface SourceSliceResult {
  text: string;
  linesReturned: number;
  strippedHeaderLines: number;
  truncated: boolean;
  nextStartLine?: number;
  estimatedTokens: number;
}

export interface CappedTextResult {
  text: string;
  truncated: boolean;
  estimatedTokens: number;
}

export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const cjkMatches = text.match(CJK_CHAR_PATTERN);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const asciiCount = text.length - cjkCount;
  return Math.ceil(cjkCount / 1.5 + asciiCount / 3.8);
}

function matchLicenseBannerAt(
  rawLines: readonly string[],
  startIdx: number,
  scanLimit: number,
): number | null {
  const firstTrimmed = (rawLines[startIdx] ?? "").replace(/^\uFEFF/, "").trim();

  if (firstTrimmed.startsWith("/*")) {
    let endIdx = -1;
    for (let idx = startIdx; idx < scanLimit; idx += 1) {
      const line = idx === startIdx ? firstTrimmed : (rawLines[idx] ?? "");
      const searchFrom = idx === startIdx ? 2 : 0;
      if (line.indexOf("*/", searchFrom) !== -1) {
        endIdx = idx;
        break;
      }
    }
    if (endIdx === -1) {
      return null;
    }
    const blockText = rawLines.slice(startIdx, endIdx + 1).join("\n");
    return LICENSE_KEYWORD_PATTERN.test(blockText) ? endIdx : null;
  }

  if (firstTrimmed.startsWith("//")) {
    let endIdx = startIdx;
    while (endIdx + 1 < scanLimit) {
      const nextTrimmed = (rawLines[endIdx + 1] ?? "").trim();
      if (!nextTrimmed.startsWith("//")) {
        break;
      }
      endIdx += 1;
    }
    const bannerText = rawLines.slice(startIdx, endIdx + 1).join("\n");
    return LICENSE_KEYWORD_PATTERN.test(bannerText) ? endIdx : null;
  }

  return null;
}

export function stripLicenseBanner(rawLines: string[]): StripLicenseResult {
  const scanLimit = Math.min(rawLines.length, LICENSE_SCAN_LINE_LIMIT);
  let cursor = 0;
  let stripThroughIdx = -1;

  while (cursor < scanLimit) {
    while (
      cursor < scanLimit &&
      (rawLines[cursor] ?? "").replace(/^\uFEFF/, "").trim() === ""
    ) {
      cursor += 1;
    }
    if (cursor >= scanLimit) {
      break;
    }
    const endIdx = matchLicenseBannerAt(rawLines, cursor, scanLimit);
    if (endIdx === null) {
      break;
    }
    stripThroughIdx = endIdx;
    cursor = endIdx + 1;
  }

  const strippedHeaderLines = stripThroughIdx >= 0 ? stripThroughIdx + 1 : 0;
  const lines: NumberedSourceLine[] = [];
  for (let idx = strippedHeaderLines; idx < rawLines.length; idx += 1) {
    lines.push({
      lineNo: idx + 1,
      text: rawLines[idx] ?? "",
    });
  }

  return { lines, strippedHeaderLines };
}

export function sliceSourceWithBudget(
  rawText: string,
  opts: SliceSourceOptions = {},
): SourceSliceResult {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = normalized.split("\n");
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const stripLicense = opts.stripLicense ?? true;
  const maxLines = Math.max(
    1,
    Math.min(HARD_MAX_LINES, Math.floor(opts.maxLines ?? DEFAULT_MAX_LINES)),
  );
  const maxChars = Math.max(100, Math.floor(opts.maxChars ?? DEFAULT_MAX_CHARS));

  const stripped: StripLicenseResult = stripLicense
    ? stripLicenseBanner(rawLines)
    : {
        lines: rawLines.map((text, idx) => ({ lineNo: idx + 1, text })),
        strippedHeaderLines: 0,
      };

  const reqStart =
    opts.startLine !== undefined ? Math.max(1, Math.floor(opts.startLine)) : 1;
  const reqEnd =
    opts.endLine !== undefined
      ? Math.max(reqStart, Math.floor(opts.endLine))
      : Number.POSITIVE_INFINITY;

  const effectiveStripped =
    stripped.strippedHeaderLines > 0 && reqStart <= stripped.strippedHeaderLines
      ? Math.max(
          0,
          Math.min(stripped.strippedHeaderLines, reqEnd) - reqStart + 1,
        )
      : 0;

  const windowLines = stripped.lines.filter(
    (entry) => entry.lineNo >= reqStart && entry.lineNo <= reqEnd,
  );

  const parts: string[] = [];
  let usedChars = 0;

  if (effectiveStripped > 0) {
    const note = `// [stripped ${effectiveStripped} license header line(s); pass stripLicense=false to view]`;
    parts.push(note);
    usedChars += note.length;
  }

  const footerReserve = 64;
  let linesReturned = 0;
  let truncated = false;
  let nextStartLine: number | undefined;

  for (let idx = 0; idx < windowLines.length; idx += 1) {
    const entry = windowLines[idx];
    if (!entry) {
      continue;
    }
    if (linesReturned >= maxLines) {
      truncated = true;
      nextStartLine = entry.lineNo;
      break;
    }

    const formatted = `L${entry.lineNo}: ${entry.text}`;
    const sepLen = parts.length > 0 ? 1 : 0;
    const hasMoreAfter = idx + 1 < windowLines.length;
    const reserve = hasMoreAfter ? footerReserve : 0;

    if (usedChars + sepLen + formatted.length > maxChars - reserve) {
      if (linesReturned === 0) {
        const lineSuffix = "... [line truncated]";
        const available = maxChars - usedChars - sepLen - reserve - lineSuffix.length;
        let emitted: string;
        if (available >= 1) {
          emitted = `${formatted.slice(0, available)}${lineSuffix}`;
        } else {
          const hardAvail = Math.max(0, maxChars - usedChars - sepLen);
          emitted = hardAvail > lineSuffix.length
            ? `${formatted.slice(0, hardAvail - lineSuffix.length)}${lineSuffix}`
            : formatted.slice(0, hardAvail);
        }
        if (emitted.length > 0) {
          parts.push(emitted);
          usedChars += sepLen + emitted.length;
          linesReturned = 1;
        }
        truncated = true;
        nextStartLine = windowLines[idx + 1]?.lineNo;
      } else {
        truncated = true;
        nextStartLine = entry.lineNo;
      }
      break;
    }

    parts.push(formatted);
    usedChars += sepLen + formatted.length;
    linesReturned += 1;
  }

  if (truncated) {
    const footer =
      nextStartLine !== undefined
        ? `... [truncated; pass startLine=${nextStartLine} to continue]`
        : "... [truncated]";
    if (usedChars + (parts.length > 0 ? 1 : 0) + footer.length <= maxChars) {
      parts.push(footer);
    }
  }

  const text = parts.join("\n");
  return {
    text,
    linesReturned,
    strippedHeaderLines: effectiveStripped,
    truncated,
    ...(nextStartLine !== undefined ? { nextStartLine } : {}),
    estimatedTokens: estimateTokens(text),
  };
}

export function capTextBudget(text: string, maxChars: number): CappedTextResult {
  const budget = Math.max(1, Math.floor(maxChars));
  if (text.length <= budget) {
    return {
      text,
      truncated: false,
      estimatedTokens: estimateTokens(text),
    };
  }

  const suffix = "\n... [truncated]";
  if (budget <= suffix.length) {
    const hardCapped = text.slice(0, budget);
    return {
      text: hardCapped,
      truncated: true,
      estimatedTokens: estimateTokens(hardCapped),
    };
  }

  const cutLimit = budget - suffix.length;
  const slice = text.slice(0, cutLimit);
  const lastNewline = slice.lastIndexOf("\n");
  const cutAt = lastNewline >= Math.floor(cutLimit * 0.5) ? lastNewline : cutLimit;
  const capped = `${text.slice(0, cutAt).trimEnd()}${suffix}`;

  return {
    text: capped,
    truncated: true,
    estimatedTokens: estimateTokens(capped),
  };
}
