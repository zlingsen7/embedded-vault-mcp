import path from "node:path";
import { NoteSectionInput } from "../storage/db.js";

const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);
const HEADING_OPEN_PATTERN = /^(#{1,4})[ \t]+(.+)$/;
const FENCE_OPEN_PATTERN = /^[ \t]*(`{3,}|~{3,})/;

function parseHeadingLine(line: string): { level: number; heading: string } | null {
  const match = HEADING_OPEN_PATTERN.exec(line);
  if (!match || !match[1] || !match[2]) return null;
  const raw = match[2];
  let end = raw.length;
  while (end > 0 && (raw[end - 1] === " " || raw[end - 1] === "\t")) end -= 1;
  while (end > 0 && raw[end - 1] === "#") end -= 1;
  while (end > 0 && (raw[end - 1] === " " || raw[end - 1] === "\t")) end -= 1;
  const heading = raw.slice(0, end).trim();
  if (!heading) return null;
  return { level: match[1].length, heading };
}

function isClosingFenceLine(line: string, fence: { char: string; minLen: number }): boolean {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  let run = 0;
  while (i < line.length && line[i] === fence.char) {
    run += 1;
    i += 1;
  }
  if (run < fence.minLen) return false;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return i === line.length;
}

function trimTrailingBlankLineIndex(lines: readonly string[], startIdx: number, endIdx: number): number {
  let cursor = endIdx;
  while (cursor > startIdx && lines[cursor]?.trim() === "") {
    cursor -= 1;
  }
  return cursor;
}

export function parseNoteSections(content: string, relPath: string): NoteSectionInput[] {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.trim().length === 0) {
    return [];
  }

  const lines = normalized.split("\n");
  const baseTitle = path.posix.basename(relPath.replace(/\\/g, "/")) || relPath;
  const ext = path.posix.extname(baseTitle.toLowerCase());

  const isMarkdown = MARKDOWN_EXTENSIONS.has(ext);

  interface HeadingAnchor {
    lineIdx: number;
    level: number;
    heading: string;
  }

  const anchors: HeadingAnchor[] = [];
  let activeFence: { char: string; minLen: number } | null = null;

  for (let i = 0; isMarkdown && i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (activeFence) {
      if (isClosingFenceLine(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    const fenceMatch = line.match(FENCE_OPEN_PATTERN);
    if (fenceMatch && fenceMatch[1]) {
      activeFence = { char: fenceMatch[1][0]!, minLen: fenceMatch[1].length };
      continue;
    }

    const heading = parseHeadingLine(line);
    if (heading) {
      anchors.push({
        lineIdx: i,
        level: heading.level,
        heading: heading.heading,
      });
    }
  }

  if (anchors.length === 0) {
    const endIdx = trimTrailingBlankLineIndex(lines, 0, lines.length - 1);
    return [
      {
        relPath,
        heading: baseTitle,
        level: 1,
        content: normalized.trim(),
        startLine: 1,
        endLine: endIdx + 1,
      },
    ];
  }

  const sections: NoteSectionInput[] = [];
  const firstAnchor = anchors[0];
  if (firstAnchor && firstAnchor.lineIdx > 0) {
    const preambleText = lines.slice(0, firstAnchor.lineIdx).join("\n").trim();
    if (preambleText.length > 0) {
      const preambleEnd = trimTrailingBlankLineIndex(lines, 0, firstAnchor.lineIdx - 1);
      sections.push({
        relPath,
        heading: baseTitle,
        level: 1,
        content: preambleText,
        startLine: 1,
        endLine: preambleEnd + 1,
      });
    }
  }

  for (let i = 0; i < anchors.length; i += 1) {
    const current = anchors[i];
    if (!current) {
      continue;
    }
    const next = anchors[i + 1];
    const rawEndIdx = next ? next.lineIdx - 1 : lines.length - 1;
    const endIdx = trimTrailingBlankLineIndex(lines, current.lineIdx, rawEndIdx);
    const bodyText = lines
      .slice(current.lineIdx + 1, endIdx + 1)
      .join("\n")
      .trim();

    sections.push({
      relPath,
      heading: current.heading,
      level: current.level,
      content: bodyText,
      startLine: current.lineIdx + 1,
      endLine: endIdx + 1,
    });
  }

  return sections;
}
