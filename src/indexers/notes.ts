import path from "node:path";
import { NoteSectionInput } from "../storage/db.js";

const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);
const HEADING_PATTERN = /^(#{1,4})\s+(.+?)\s*#*$/;
const FENCE_OPEN_PATTERN = /^\s*(`{3,}|~{3,})/;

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

  if (!MARKDOWN_EXTENSIONS.has(ext)) {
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

  interface HeadingAnchor {
    lineIdx: number;
    level: number;
    heading: string;
  }

  const anchors: HeadingAnchor[] = [];
  let activeFence: { char: string; len: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (activeFence) {
      const trimmed = line.trim();
      if (
        trimmed.startsWith(activeFence.char.repeat(activeFence.len)) &&
        new RegExp(`^${activeFence.char}{${activeFence.len},}\\s*$`).test(trimmed)
      ) {
        activeFence = null;
      }
      continue;
    }

    const fenceMatch = line.match(FENCE_OPEN_PATTERN);
    if (fenceMatch && fenceMatch[1]) {
      activeFence = { char: fenceMatch[1][0] ?? "`", len: fenceMatch[1].length };
      continue;
    }

    const headingMatch = line.match(HEADING_PATTERN);
    if (headingMatch && headingMatch[1] && headingMatch[2]) {
      anchors.push({
        lineIdx: i,
        level: headingMatch[1].length,
        heading: headingMatch[2].trim(),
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
