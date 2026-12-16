import {
  AssetRecord,
  ExampleRecord,
  NoteSectionRecord,
  PackId,
  RegisterRecord,
  SymbolRecord,
} from "../domain/types.js";
import { OVERVIEW_PDF_COLLAPSE_THRESHOLD } from "./anti_bloat.js";
import type { CodeMatch } from "./code_search.js";
import { isPrivatePack } from "./scope_and_refs.js";

export function clampBounded(val: number | undefined, fallback: number, min: number, max: number): number {
  if (val === undefined || !Number.isFinite(val)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.floor(val)));
}

export function escapeMarkdownCell(raw: string | null | undefined): string {
  if (!raw) {
    return "";
  }
  return raw.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

export function truncateText(raw: string, maxChars: number): string {
  const cleaned = raw.trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

export function formatPdfRow(pdf: AssetRecord): string {
  return `- [${pdf.pdfSubtype ?? "general"}] (${pdf.packId}) ${pdf.absPath}`;
}

export function formatPreviewLines(preview: string, maxLines = 12, maxChars = 600): string {
  const lines = preview.split("\n").slice(0, maxLines).join("\n");
  return truncateText(lines, maxChars);
}

export function formatBitRange(bitOffset: number, bitWidth: number): string {
  if (bitWidth <= 1) {
    return `[${bitOffset}]`;
  }
  return `[${bitOffset + bitWidth - 1}:${bitOffset}]`;
}

export function formatExampleKeyFileRef(ex: ExampleRecord, keyFile: string): string {
  if (ex.relDir === ".") {
    return `${ex.packId}:examples/${keyFile}`;
  }
  if (ex.relDir.startsWith("local/")) {
    return `${ex.packId}:${ex.relDir}/${keyFile}`;
  }
  return `${ex.packId}:examples/${ex.relDir}/${keyFile}`;
}

export function formatRegisterDetail(reg: RegisterRecord): string {
  const lines: string[] = [
    `### ${reg.peripheral}.${reg.registerName} (${reg.packId})`,
    `Offset: ${reg.addressOffset} | Reset: ${reg.resetValue ?? "n/a"} | Size: ${reg.sizeBits ?? "?"}b | Access: ${reg.access ?? "n/a"}`,
  ];
  if (reg.description) {
    lines.push(escapeMarkdownCell(reg.description));
  }
  if (reg.fields.length === 0) {
    lines.push("(no bit fields defined)");
    return lines.join("\n");
  }
  lines.push("| Bits | Name | Access | Description |");
  lines.push("| --- | --- | --- | --- |");
  for (const field of reg.fields) {
    lines.push(
      `| ${formatBitRange(field.bitOffset, field.bitWidth)} | ${escapeMarkdownCell(field.name)} | ${escapeMarkdownCell(field.access ?? reg.access ?? "n/a")} | ${escapeMarkdownCell(field.description ?? "")} |`,
    );
  }
  return lines.join("\n");
}

export function formatCompactSymbolRow(s: SymbolRecord): string {
  const name = s.signature.includes(s.name) ? "" : s.name + " ";
  return `${s.packId}:${s.relPath}:${s.startLine}-${s.endLine} ${s.kind} ${name}${s.signature}`;
}

export function formatSymbolCard(sym: SymbolRecord): string {
  const metaTags = [sym.kind, ...(sym.peripheral ? [sym.peripheral] : [])].join(", ");
  const itemLines = [
    `### ${sym.name} (${metaTags})`,
    `Ref: ${sym.packId}:${sym.relPath}:${sym.startLine}-${sym.endLine}`,
    `Sig: ${sym.signature}`,
  ];
  if (sym.docComment) {
    itemLines.push(`Doc: ${truncateText(sym.docComment, 220)}`);
  }
  if (sym.bodyPreview) {
    itemLines.push("Preview:");
    itemLines.push("```c");
    itemLines.push(formatPreviewLines(sym.bodyPreview));
    itemLines.push("```");
  }
  return itemLines.join("\n");
}

export function formatCompactRegisterRow(reg: RegisterRecord): string {
  const fields = reg.fields
    .map(
      (f) =>
        f.name +
        formatBitRange(f.bitOffset, f.bitWidth) +
        (f.access && f.access !== reg.access ? " " + f.access : ""),
    )
    .join(" ");
  return (
    `${reg.packId} ${reg.peripheral}.${reg.registerName} offset=${reg.addressOffset}` +
    ` reset=${reg.resetValue ?? "?"} ${reg.sizeBits ?? "?"}b ${reg.access ?? "?"} ${fields}`
  );
}

export function formatPeripheralRegistersTable(peripheralLabel: string, regs: RegisterRecord[]): string {
  const lines = [
    `## ${peripheralLabel} Registers (${regs.length})`,
    "| Register | Offset | Reset | Pack | Description |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const reg of regs) {
    lines.push(
      `| ${escapeMarkdownCell(reg.registerName)} | ${escapeMarkdownCell(reg.addressOffset)} | ${escapeMarkdownCell(reg.resetValue ?? "n/a")} | ${reg.packId} | ${escapeMarkdownCell(truncateText(reg.description ?? "", 90))} |`,
    );
  }
  return lines.join("\n");
}

export function formatMatchedRegistersTable(query: string, regs: RegisterRecord[]): string {
  const lines = [
    `Matched ${regs.length} register(s) for "${query}":`,
    "| Peripheral | Register | Offset | Reset | Description |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const reg of regs) {
    lines.push(
      `| ${escapeMarkdownCell(reg.peripheral)} | ${escapeMarkdownCell(reg.registerName)} | ${escapeMarkdownCell(reg.addressOffset)} | ${escapeMarkdownCell(reg.resetValue ?? "n/a")} | ${escapeMarkdownCell(truncateText(reg.description ?? "", 90))} |`,
    );
  }
  return lines.join("\n");
}

export function formatRegisterPeripheralsTable(
  peripherals: { peripheral: string; packId: PackId; registerCount: number }[],
): string {
  const lines = [
    `Available SVD Peripherals (${peripherals.length}):`,
    "| Peripheral | Pack | Registers |",
    "| --- | --- | --- |",
  ];
  for (const p of peripherals) {
    lines.push(`| ${escapeMarkdownCell(p.peripheral)} | ${p.packId} | ${p.registerCount} |`);
  }
  return lines.join("\n");
}

export function formatExampleCard(ex: ExampleRecord): string {
  const refs = ex.keyFiles.slice(0, 8).map((kf) => formatExampleKeyFileRef(ex, kf));
  return [
    `- **${ex.name}** (${ex.packId} | dir: ${ex.relDir} | peripheral: ${ex.peripheral ?? "general"})`,
    `  Summary: ${truncateText(ex.summary, 280)}`,
    `  Tags: ${ex.tags.length > 0 ? ex.tags.join(", ") : "none"}`,
    `  Key files: ${refs.length > 0 ? refs.join(", ") : "none"}`,
  ].join("\n");
}

export function formatCodeMatchesOutput(
  pattern: string,
  matches: CodeMatch[],
  hasMore: boolean,
  isRegex: boolean,
  skippedLarge: number,
): string {
  const out: string[] = [
    `Code matches for "${pattern}" (${matches.length}${hasMore ? "+" : ""}, mode: ${isRegex ? "regex" : "literal"}):`,
  ];
  for (const m of matches) {
    out.push(`- ${m.packId}:${m.relPath}:${m.lineNo}`);
    if (m.prevLine !== undefined) {
      out.push(`  L${m.lineNo - 1}: ${truncateText(m.prevLine, 180)}`);
    }
    out.push(`> L${m.lineNo}: ${truncateText(m.line, 200)}`);
    if (m.nextLine !== undefined) {
      out.push(`  L${m.lineNo + 1}: ${truncateText(m.nextLine, 180)}`);
    }
  }
  if (skippedLarge > 0) {
    out.push(`Note: skipped ${skippedLarge} file(s) larger than 2MB.`);
  }
  return out.join("\n");
}

export function formatBoardNoteCard(sec: NoteSectionRecord): string {
  const headingPrefix = "#".repeat(Math.max(1, Math.min(4, sec.level)));
  return [
    `### [${sec.packId}] ${sec.relPath}:${sec.startLine}-${sec.endLine} ${headingPrefix} ${sec.heading}`,
    truncateText(sec.content || "(empty section)", 1200),
  ].join("\n");
}

export function formatBoardNotesToc(sections: NoteSectionRecord[]): string[] {
  const grouped = new Map<
    string,
    { packId: PackId; relPath: string; items: NoteSectionRecord[] }
  >();
  for (const sec of sections) {
    const key = `${sec.packId}:${sec.relPath}`;
    let group = grouped.get(key);
    if (!group) {
      group = { packId: sec.packId, relPath: sec.relPath, items: [] };
      grouped.set(key, group);
    }
    group.items.push(sec);
  }

  const ordered = Array.from(grouped.values()).sort((a, b) => {
    const privDiff = Number(isPrivatePack(b.packId)) - Number(isPrivatePack(a.packId));
    if (privDiff !== 0) return privDiff;
    return `${a.packId}:${a.relPath}`.localeCompare(`${b.packId}:${b.relPath}`);
  });

  const lines: string[] = [
    `Board & pack notes TOC (${sections.length} section(s) in scope; pass \`query\` to read content):`,
  ];
  for (const group of ordered) {
    lines.push(`- ${group.packId}:${group.relPath}`);
    for (const sec of group.items) {
      const indent = "  ".repeat(Math.max(1, sec.level));
      lines.push(`${indent}- L${sec.startLine}: ${sec.heading}`);
    }
  }
  return lines;
}

export function formatOverviewNotesSection(noteSections: NoteSectionRecord[]): string[] {
  const lines: string[] = ["", "## Cleaned Knowledge Cards & Notes"];
  if (noteSections.length === 0) {
    lines.push("(no indexed notes in scope)");
    return lines;
  }
  const grouped = new Map<string, { packId: PackId; relPath: string; headings: string[] }>();
  for (const sec of noteSections) {
    const key = `${sec.packId}:${sec.relPath}`;
    let group = grouped.get(key);
    if (!group) {
      group = { packId: sec.packId, relPath: sec.relPath, headings: [] };
      grouped.set(key, group);
    }
    if (group.headings.length < 6) {
      group.headings.push(sec.heading);
    }
  }
  const orderedGroups = Array.from(grouped.values()).sort((a, b) => {
    const privDiff = Number(isPrivatePack(b.packId)) - Number(isPrivatePack(a.packId));
    if (privDiff !== 0) return privDiff;
    return `${a.packId}:${a.relPath}`.localeCompare(`${b.packId}:${b.relPath}`);
  });
  let notesRemaining = 1400;
  let shownGroups = 0;
  for (const group of orderedGroups) {
    const row = `- ${group.packId}:${group.relPath}: ${group.headings.join("; ")}`;
    if (shownGroups > 0 && row.length + 1 > notesRemaining) {
      lines.push(`... +${orderedGroups.length - shownGroups} more note file(s). Use vault_query(action="notes").`);
      break;
    }
    lines.push(row);
    notesRemaining -= row.length + 1;
    shownGroups += 1;
  }
  return lines;
}

export function formatOverviewPdfCatalog(pdfAssets: AssetRecord[], catalogBudget: number): string[] {
  const lines: string[] = ["", "## PDF Catalog"];
  const pdfRows = pdfAssets.length <= OVERVIEW_PDF_COLLAPSE_THRESHOLD
    ? pdfAssets.map(formatPdfRow)
    : null;
  if (pdfAssets.length === 0) {
    lines.push("(no PDFs in scope)");
  } else if (pdfRows && pdfRows.join("\n").length < catalogBudget) {
    lines.push(...pdfRows);
  } else {
    const subtypeCounts = new Map<string, number>();
    for (const pdf of pdfAssets) {
      const subtype = pdf.pdfSubtype ?? "general";
      subtypeCounts.set(subtype, (subtypeCounts.get(subtype) ?? 0) + 1);
    }
    const breakdown = Array.from(subtypeCounts.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([subtype, cnt]) => `${subtype}: ${cnt}`)
      .join(", ");
    lines.push(
      `Collapsed ${pdfAssets.length} PDFs by subtype: ${breakdown}.`,
      'Use vault_query(action="overview", query="datasheet") to find paths by pack, subtype or filename.',
    );
  }
  return lines;
}
