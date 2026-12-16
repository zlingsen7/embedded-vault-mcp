import fs from "node:fs";
import path from "node:path";
import {
  AssetCategory,
  AssetRecord,
  ExampleRecord,
  NoteSectionRecord,
  PackId,
  PackIdSchema,
  RegisterRecord,
  ResolvedScope,
  ScopeMode,
  SymbolKind,
  SymbolRecord,
  makePackId,
  parsePackId,
} from "../domain/types.js";
import { detectPeripheral } from "../ingest/classifier.js";
import { VaultDb } from "../storage/db.js";
import type { MetadataFilter } from "../vault/confirmed.js";
import { resolveSafePath, VaultManager } from "../vault/layout.js";
import { sha256File } from "../indexers/indexer.js";
import { manualHints, ManualRequest, rankManuals } from "./manual.js";
import { localPdfCommand, locatePages, type LocalPdfSessions, type PageFinding, type PdfSession } from "./pdf_bridge.js";
import { collectRelated, type Link } from "./related.js";
import { NoteWriteMode, writeVaultNote } from "../vault/notes_writer.js";
import {
  OVERVIEW_PDF_COLLAPSE_THRESHOLD,
  capTextBudget,
  estimateTokens,
  sliceSourceWithBudget,
} from "./anti_bloat.js";

const OVERVIEW_CHAR_BUDGET = 3800;
const SYMBOL_CHAR_BUDGET = 4800;
const REGISTER_CHAR_BUDGET = 4000;
const EXAMPLE_CHAR_BUDGET = 3200;
const SOURCE_CHAR_BUDGET = 6800;
const CODE_SEARCH_CHAR_BUDGET = 4000;
const NOTES_CHAR_BUDGET = 4800;
const MAX_CODE_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CODE_REGEX_LENGTH = 500;

export interface QueryScopeOverride {
  project?: string;
  workspaceDir?: string;
  packId?: string;
}

export interface QueryResultMeta {
  related?: { subject: string; links: Omit<Link, "rank">[] };
  manuals?: { ref: string; path: string; reason: string; revision: string; finding: string }[];
  scopeMode: ScopeMode;
  allowedPackIds: PackId[];
  estimatedTokens: number;
  truncated: boolean;
  strippedHeaderLines?: number;
  resultCount: number;
}

export interface QueryResult {
  text: string;
  meta: QueryResultMeta;
}

interface FilteredScope extends QueryScopeOverride {
  metadata?: MetadataFilter;
  compact?: boolean;
}

export interface GetPlatformOverviewOptions extends FilteredScope {
  pdfQuery?: string;
  limit?: number;
}

export interface LookupSymbolOptions extends FilteredScope {
  query: string;
  kind?: SymbolKind;
  peripheral?: string;
  limit?: number;
}

export interface LookupRegisterOptions extends FilteredScope {
  peripheral?: string;
  register?: string;
  query?: string;
  limit?: number;
}

export interface SearchExamplesOptions extends FilteredScope {
  query?: string;
  peripheral?: string;
  limit?: number;
}

export interface ReadSourceOptions extends QueryScopeOverride {
  ref: string;
  symbol?: string;
  startLine?: number;
  endLine?: number;
  maxLines?: number;
  stripLicense?: boolean;
}

export interface SearchCodeOptions extends FilteredScope {
  pattern: string;
  scope?: "sdk" | "example" | "all";
  peripheral?: string;
  limit?: number;
}

export interface GetBoardNotesOptions extends FilteredScope {
  topic?: string;
  limit?: number;
}

export interface SaveProjectNoteOptions {
  relPath: string;
  content: string;
  mode?: NoteWriteMode;
  heading?: string;
  project?: string;
}

function isSameDir(a: string, b: string): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (resolvedA === resolvedB) {
    return true;
  }
  if (fs.existsSync(resolvedA) && fs.existsSync(resolvedB)) {
    return fs.realpathSync(resolvedA) === fs.realpathSync(resolvedB);
  }
  return false;
}

function clampBounded(val: number | undefined, fallback: number, min: number, max: number): number {
  if (val === undefined || !Number.isFinite(val)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.floor(val)));
}

function escapeMarkdownCell(raw: string | null | undefined): string {
  if (!raw) {
    return "";
  }
  return raw.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function truncateText(raw: string, maxChars: number): string {
  const cleaned = raw.trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function formatPdfRow(pdf: AssetRecord): string {
  return `- [${pdf.pdfSubtype ?? "general"}] (${pdf.packId}) ${pdf.absPath}`;
}

function formatPreviewLines(preview: string, maxLines = 12, maxChars = 600): string {
  const lines = preview.split("\n").slice(0, maxLines).join("\n");
  return truncateText(lines, maxChars);
}

function formatBitRange(bitOffset: number, bitWidth: number): string {
  if (bitWidth <= 1) {
    return `[${bitOffset}]`;
  }
  return `[${bitOffset + bitWidth - 1}:${bitOffset}]`;
}

function isPrivatePack(packId: PackId): boolean {
  return packId.startsWith("project:");
}

function formatExampleKeyFileRef(ex: ExampleRecord, keyFile: string): string {
  if (ex.relDir === ".") {
    return `${ex.packId}:examples/${keyFile}`;
  }
  if (ex.relDir.startsWith("local/")) {
    return `${ex.packId}:${ex.relDir}/${keyFile}`;
  }
  return `${ex.packId}:examples/${ex.relDir}/${keyFile}`;
}

function normalizeRelPathCandidate(raw: string): string {
  const posix = raw.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (!posix || posix.includes("\0")) {
    throw new Error(`Invalid source ref "${raw}"`);
  }
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) {
    throw new Error(`Absolute paths are not allowed in source ref "${raw}"`);
  }
  if (posix.split("/").some((seg) => seg === "..")) {
    throw new Error(`Path traversal rejected in source ref "${raw}"`);
  }
  return posix;
}

const WORD_CHAR_RE = /^[A-Za-z0-9_]$/;
const QUANTIFIER_BRACE_RE = /^\{(\d+)(?:,(\d*))?\}/;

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

function hasNestedQuantifier(pattern: string): boolean {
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

function* mergeSortedAssets(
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

export class QueryService {
  // Only verified short excerpts are retained. Authorization and the file digest are checked on every request.
  private readonly pageCache = new Map<string, { until: number; finding: PageFinding }>();
  private lastOverview?: { key: string; value: QueryResult };
  private lastCodeSearch?: { key: string; ids: number[]; nonFtsPacks: PackId[]; skipped: number };

  constructor(
    private readonly vault: VaultManager,
    private readonly db: VaultDb,
    private readonly defaultScope?: QueryScopeOverride,
    private readonly pdfSession?: PdfSession | LocalPdfSessions,
  ) {}

  private resolveCallScope(opts?: QueryScopeOverride): ResolvedScope {
    const packId = opts?.packId?.trim() || undefined;
    const project = opts?.project?.trim() || undefined;
    const workspaceDir = opts?.workspaceDir?.trim() || undefined;

    const pinned = this.defaultScope;
    if (!pinned?.packId && !pinned?.project && !pinned?.workspaceDir) {
      return this.vault.resolveScope({ packId, project, workspaceDir });
    }
    const baseScope = this.vault.resolveScope(pinned);

    if (!packId && !project && !workspaceDir) {
      return baseScope;
    }

    if (baseScope.mode === "all") {
      return this.vault.resolveScope({ packId, project, workspaceDir });
    }

    if (project && project !== baseScope.projectSlug) {
      throw new Error(
        `Scope violation: server is pinned to ${baseScope.mode} scope; cannot switch to project "${project}".`,
      );
    }

    if (
      workspaceDir &&
      (!baseScope.workspaceDir || !isSameDir(workspaceDir, baseScope.workspaceDir))
    ) {
      throw new Error("Scope violation: server is pinned; cannot switch workspace.");
    }

    if (packId) {
      const parsed = parsePackId(packId);
      const normalizedPackId = makePackId(parsed.kind, parsed.slug);
      if (!baseScope.allowedPackIds.includes(normalizedPackId)) {
        throw new Error(
          `Scope violation: pack "${packId}" is outside the active pinned scope.`,
        );
      }
      return this.vault.resolveScope({ packId: normalizedPackId });
    }

    if (baseScope.mode === "pack") {
      return baseScope;
    }

    if (workspaceDir) {
      const wsScope = this.vault.resolveScope({ workspaceDir });
      if (wsScope.mode !== "workspace" || wsScope.projectSlug !== baseScope.projectSlug) {
        throw new Error("Scope violation: server is pinned; cannot switch workspace.");
      }
      return wsScope;
    }

    return baseScope;
  }

  private buildResult(
    text: string,
    maxChars: number,
    scope: ResolvedScope,
    resultCount: number,
  ): QueryResult {
    const capped = capTextBudget(text, maxChars);
    return {
      text: capped.text,
      meta: {
        scopeMode: scope.mode,
        allowedPackIds: scope.allowedPackIds,
        estimatedTokens: capped.estimatedTokens,
        truncated: capped.truncated,
        resultCount,
      },
    };
  }

  private searchPdfCatalog(
    scope: ResolvedScope,
    pdfAssets: AssetRecord[],
    pdfQuery: string,
    requestedLimit?: number,
  ): QueryResult {
    const terms = pdfQuery.toLowerCase().split(/\s+/);
    const matches = pdfAssets.filter((pdf) => {
      const metadata = [
        pdf.packId, pdf.relPath, pdf.absPath, pdf.pdfSubtype ?? "general", pdf.summary,
      ].join(" ").toLowerCase();
      return terms.every((term) => metadata.includes(term));
    });
    if (!matches.length) {
      return this.buildResult(
        `No PDFs matching "${truncateText(pdfQuery, 160)}" (${pdfAssets.length} total in scope).`,
        OVERVIEW_CHAR_BUDGET, scope, 0,
      );
    }

    const maxRows = OVERVIEW_PDF_COLLAPSE_THRESHOLD;
    const limit = clampBounded(requestedLimit, maxRows, 1, maxRows);
    const title = `## PDF Catalog (for pdf-mcp, scope: ${scope.mode})`;
    const hint = "Refine `query` by pack, subtype or filename to narrow the results.";
    const rows: string[] = [];
    // Reserve room for the count and hint so a path is never cut in half.
    const count = (shown: number) => `Showing ${shown} of ${matches.length} PDFs.`;
    let remaining = OVERVIEW_CHAR_BUDGET - title.length - count(limit).length - hint.length - 2;
    for (const pdf of matches) {
      if (rows.length === limit) break;
      const row = formatPdfRow(pdf);
      if (row.length + 1 > remaining) continue;
      rows.push(row);
      remaining -= row.length + 1;
    }
    const lines = [title, count(rows.length), ...rows];
    const omitted = rows.length < matches.length;
    if (omitted) {
      lines.push(rows.length ? hint : "Matching paths exceed the response budget.");
    }
    const result = this.buildResult(lines.join("\n"), OVERVIEW_CHAR_BUDGET, scope, rows.length);
    result.meta.truncated ||= omitted;
    return result;
  }

  async lookupRelated(opts: FilteredScope & ManualRequest & { depth?: number }, signal?: AbortSignal): Promise<QueryResult> {
    const scope = this.resolveCallScope(opts);
    const limit = clampBounded(opts.limit, 5, 1, 10);
    const budget = 4000;
    const unavailable = () => this.buildResult(
      "关联索引暂不可用，请重新建立索引。可先用 symbol、register、examples 或 code 查询。",
      budget, scope, 0);
    const indexVersion = this.db.getChangeVersion();
    let related;
    try {
      if (scope.allowedPackIds.some(id => this.db.missingRefFiles(id, indexVersion).size)) return unavailable();
      related = this.db.queryCache.compute(["related-v2", scope, opts.metadata, opts.query, opts.peripheral, opts.register, opts.depth],
        () => collectRelated(this.db, { packIds: scope.allowedPackIds, metadata: opts.metadata }, opts),
        value => value.links.length > 0);
    } catch (err) {
      if (/no such table: code_ref/.test(String(err))) return unavailable();
      throw err;
    }
    const request = related.manual;
    const pdfs = request && limit > 1 ? this.db.listAssets({
      packIds: scope.allowedPackIds.filter(id => request.packIds.includes(id)),
      category: "pdf", metadata: opts.metadata,
    }) : [];
    if (request && pdfs.length) {
      const result = await this.lookupScopedManual(scope, pdfs, { ...opts, query: undefined, peripheral: request.peripheral,
        register: request.register, limit: 1 }, signal);
      const latest = this.resolveCallScope(opts);
      if (indexVersion !== this.db.getChangeVersion() ||
          JSON.stringify(latest.allowedPackIds) !== JSON.stringify(scope.allowedPackIds)) {
        return this.buildResult("查询期间范围或索引已变更，请重新查询。", budget, latest, 0);
      }
      const item = result.meta.manuals?.[0];
      if (item) {
        const terms = manualHints(request).terms.join(" / ");
        const manual = { ref: item.ref, reason: "同包手册候选 · " + item.reason + " · 检索词 " + terms,
          rank: 25, finding: item.finding };
        // Reserve one slot for a manual at the default limit, after the strongest source evidence.
        const position = related.links.filter(link => link.rank < manual.rank).length;
        related.links.splice(limit >= 5 ? Math.min(position, limit - 1) : position, 0, manual);
      }
    }
    const subject = truncateText(related.subject, 260);
    const lines = ["关联查询 · " + subject];
    const links: Omit<Link, "rank">[] = [];
    const refs = new Map<string, number>();
    for (const link of related.links) {
      if (links.length >= limit) break;
      const number = links.length + 1;
      const via = link.via?.map(ref => opts.compact && refs.has(ref) ? "#" + refs.get(ref) : ref);
      const block = (opts.compact ? "#" + number + " " : "- ") + link.reason + "\n  " + link.ref +
        (via?.length ? "\n  关联行 " + via.join(" · ") : "") + (link.finding ? "\n  " + link.finding : "");
      if (lines.join("\n").length + block.length + 85 > budget) continue;
      lines.push(block);
      refs.set(link.ref, number);
      links.push({ ref: link.ref, reason: link.reason, line: link.line, finding: link.finding, via: link.via });
    }
    const count = links.length;
    if (related.limited) lines.push("路径较多，已限制展开范围。可改查中间函数。");
    else if (count < related.links.length) lines.push("部分结果已省略，可缩小范围或提高 limit（最多 10 条）。");
    if (!related.links.length) lines.push("未找到可核实的关联。");
    const result = this.buildResult(lines.join("\n"), budget, scope, count);
    result.meta.related = { subject, links };
    result.meta.truncated ||= !!related.limited || count < related.links.length;
    return result;
  }

  private currentPdf(
    asset: AssetRecord,
    opts: FilteredScope,
    verifyContent: boolean,
    resolvedScope?: ResolvedScope,
  ): boolean {
    try {
      const scope = resolvedScope ?? this.resolveCallScope(opts);
      if (!scope.allowedPackIds.includes(asset.packId)) return false;
      const current = this.db.getAssetByPath(asset.packId, asset.relPath);
      if (current?.category !== "pdf" || current.contentHash !== asset.contentHash ||
          current.absPath !== asset.absPath || current.origin !== asset.origin) return false;
      const file = asset.absPath;
      if (!path.isAbsolute(file) || /^[/\\]{2}/.test(file) || !/\.pdf$/i.test(file) || /[\r\n]/.test(file)) return false;
      const { kind, slug } = parsePackId(asset.packId);
      if (asset.origin === "vault") {
        if (!asset.relPath.startsWith("pdfs/") ||
            resolveSafePath(this.vault.packRootDir(kind, slug), asset.relPath) !== file) return false;
      } else {
        if (asset.origin !== "local" || kind !== "project") return false;
        const bindings = this.vault.readManifest().projects[slug]?.localAssets.pdfs ?? [];
        if (!bindings.some(root => {
          const rel = path.relative(root, file);
          return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)
            && resolveSafePath(root, rel) === file;
        })) return false;
      }
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) return false;
      if (stat.size === asset.sizeBytes && Math.abs(stat.mtimeMs - asset.mtimeMs) < 1 && asset.contentHash) {
        return true;
      }
      if (!verifyContent) return false;
      return stat.size === asset.sizeBytes && sha256File(file) === asset.contentHash;
    } catch {
      return false;
    }
  }

  async lookupManual(opts: FilteredScope & ManualRequest, signal?: AbortSignal, restrict?: PackId[]): Promise<QueryResult> {
    const scope = this.resolveCallScope(opts);
    const packIds = restrict ? scope.allowedPackIds.filter(id => restrict.includes(id)) : scope.allowedPackIds;
    const pdfs = this.db.listAssets({ packIds, category: "pdf", metadata: opts.metadata });
    return this.lookupScopedManual(scope, pdfs, opts, signal);
  }

  private async lookupScopedManual(
    scope: ResolvedScope, pdfs: AssetRecord[], opts: FilteredScope & ManualRequest, signal?: AbortSignal,
  ): Promise<QueryResult> {
    if (!pdfs.length) return this.buildResult("当前范围内没有匹配的 PDF 手册。", OVERVIEW_CHAR_BUDGET, scope, 0);
    const packIds = [...new Set(pdfs.map(asset => asset.packId))];
    const names = this.vault.packNames(packIds);
    const labels = new Map(this.db.listConfirmed(packIds, "pdf").map(r => [r.id, r.values]));
    const hints = manualHints(opts);
    const ranked = rankManuals(pdfs, labels, names, hints);
    const selected = ranked.slice(0, clampBounded(opts.limit, 3, 1, 5))
      .filter(({ asset }) => this.currentPdf(asset, opts, true, scope));
    if (!selected.length) {
      return this.buildResult(ranked.length ? "手册已变化或不可读，请重新索引。" : "当前范围内没有匹配的 PDF 手册。",
        OVERVIEW_CHAR_BUDGET, scope, 0);
    }
    const command = typeof this.pdfSession !== "function" && !signal?.aborted && hints.terms.length ? localPdfCommand() : null;
    const keys = selected.map(({ asset }) => command && this.db.queryCache.pageKey([
      "page", scope, opts.metadata, command, asset.packId, asset.relPath, asset.absPath, asset.contentHash, hints.terms,
    ]));
    const pending: AssetRecord[] = [];
    const findings = new Map<AssetRecord, PageFinding>();
    const now = performance.now();
    for (const [i, { asset }] of selected.entries()) {
      const key = keys[i];
      const cached = key && this.pageCache.get(key);
      const saved = cached && cached.until > now ? cached.finding : key ? this.db.queryCache.read<PageFinding>(key) : undefined;
      if (saved?.verified) findings.set(asset, saved);
      else pending.push(asset);
    }
    const stale = new Set<AssetRecord>();
    if (pending.length) {
      const session = typeof this.pdfSession === "function" ? this.pdfSession : this.pdfSession?.run;
      const fresh = await locatePages(pending, hints.terms,
        asset => {
          const ok = this.currentPdf(asset, opts, false);
          if (!ok) stale.add(asset);
          return ok;
        }, session, signal);
      for (const [i, asset] of pending.entries()) findings.set(asset, fresh[i]);
    }
    const lines = ["候选手册 · 仅引用已核实的 PDF 页序（从 1 开始），修订信息来自文件名。"];
    if (hints.terms.length) lines.push("建议检索词 " + hints.terms.join(" / "));
    const manuals: NonNullable<QueryResultMeta["manuals"]> = [];
    const postScope = pending.length ? this.resolveCallScope(opts) : scope;
    for (const [i, { asset, reason, revision }] of selected.entries()) {
      // A fully cached lookup is synchronous and has already verified each selected file above.
      if (stale.has(asset) || (pending.length && !this.currentPdf(asset, opts, true, postScope))) continue;
      const finding = findings.get(asset);
      if (!finding) continue;
      const key = keys[i];
      if (key && finding.verified && pending.includes(asset) && !signal?.aborted) {
        this.pageCache.delete(key);
        if (this.pageCache.size >= 128) this.pageCache.delete(this.pageCache.keys().next().value!);
        this.pageCache.set(key, { until: performance.now() + 300_000, finding });
        this.db.queryCache.write(key, finding);
      }
      const block = [
        `Ref: ${asset.packId}:${asset.relPath}`, `Path: ${asset.absPath}`,
        `修订版 ${revision} · ${reason}`, finding.text,
      ].join("\n");
      if (lines.join("\n").length + block.length + 90 > OVERVIEW_CHAR_BUDGET) continue;
      lines.push("", block);
      manuals.push({ ref: `${asset.packId}:${asset.relPath}`, path: asset.absPath, reason, revision, finding: finding.text });
    }
    const count = manuals.length;
    if (count < ranked.length) lines.push("部分候选已省略或有变更，请缩小范围或重新索引。");
    if (!count) lines.push("无可返回的完整引用。");
    const result = this.buildResult(lines.join("\n"), OVERVIEW_CHAR_BUDGET, this.resolveCallScope(opts), count);
    result.meta.manuals = manuals;
    result.meta.truncated ||= count < ranked.length;
    return result;
  }

  getPlatformOverview(opts?: GetPlatformOverviewOptions): QueryResult {
    const scope = this.resolveCallScope(opts);
    const pdfQuery = opts?.pdfQuery?.trim();
    const names = pdfQuery ? new Map<PackId, string>() : this.vault.packNames(scope.allowedPackIds);
    const key = pdfQuery ? "" : JSON.stringify([
      this.db.getChangeVersion(), scope, opts?.metadata, [...names.values()],
    ]);
    if (key && this.lastOverview?.key === key) return structuredClone(this.lastOverview.value);
    const pdfAssets = this.db.listAssets({
      packIds: scope.allowedPackIds, metadata: opts?.metadata,
      category: "pdf",
    });
    if (pdfQuery) {
      // A long notes outline must not displace an explicitly requested PDF path.
      return this.searchPdfCatalog(scope, pdfAssets, pdfQuery, opts?.limit);
    }

    const stats = this.db.getStats(scope.allowedPackIds, opts?.metadata);
    if (opts?.metadata && !stats.assets) {
      return this.buildResult("No files match the confirmed metadata in scope.", OVERVIEW_CHAR_BUDGET, scope, 0);
    }
    const peripherals = this.db.listDistinctPeripherals(scope.allowedPackIds, opts?.metadata);
    const noteSections = this.db.listNoteSections({
      packIds: scope.allowedPackIds, metadata: opts?.metadata,
      limit: 200,
    });
    const privateLabels: string[] = [];
    const sharedLabels: string[] = [];
    for (const packId of scope.allowedPackIds) {
      if (opts?.metadata && !stats.packs[packId]) continue;
      const name = names.get(packId);
      const labels = isPrivatePack(packId) ? privateLabels : sharedLabels;
      labels.push(name ? `${packId} (${name})` : packId);
    }

    const lines: string[] = [];
    lines.push(`# Embedded Platform Overview (scope: ${scope.mode})`);
    lines.push(scope.description);
    lines.push(`Private packs: ${privateLabels.length > 0 ? privateLabels.join(", ") : "none"}`);
    lines.push(`Shared packs: ${sharedLabels.length > 0 ? sharedLabels.join(", ") : "none"}`);
    lines.push(
      `Indexed: ${stats.assets} assets, ${stats.symbols} symbols, ${stats.registers} registers, ${stats.examples} examples, ${stats.noteSections} note sections`,
    );
    lines.push(
      `Peripherals (${peripherals.length}): ${peripherals.length > 0 ? peripherals.join(", ") : "none"}`,
    );

    const confirmed = this.db.confirmedSummary(scope.allowedPackIds, opts?.metadata);
    if (confirmed.length) {
      lines.push("", "## Confirmed SDK metadata");
      let remaining = 1000;
      for (const { packId, values } of confirmed) {
        const fields = Object.entries(values).filter(([, value]) => value)
          .map(([key, value]) => `${key}=${value}`);
        const line = `- ${packId} ${fields.join(" · ")}`;
        if ((remaining -= line.length + 1) < 0) {
          lines.push("More matches. Filter by sdk, version, series or model.");
          break;
        }
        lines.push(line);
      }
    }
    lines.push("", "## Cleaned Knowledge Cards & Notes");
    if (noteSections.length === 0) {
      lines.push("(no indexed notes in scope)");
    } else {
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
    }

    lines.push("", "## PDF Catalog");
    // Leave room for the truncation marker after the last path.
    const catalogBudget = OVERVIEW_CHAR_BUDGET - lines.join("\n").length - 64;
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

    const result = this.buildResult(
      lines.join("\n"),
      OVERVIEW_CHAR_BUDGET,
      scope,
      privateLabels.length + sharedLabels.length,
    );
    this.lastOverview = { key, value: structuredClone(result) };
    return result;
  }

  lookupSymbol(opts: LookupSymbolOptions): QueryResult {
    const scope = this.resolveCallScope(opts);
    return this.db.queryCache.compute(["symbol", scope, opts], () => this.findSymbol(scope, opts), r => r.meta.resultCount > 0);
  }

  private findSymbol(scope: ResolvedScope, opts: LookupSymbolOptions): QueryResult {
    const query = opts.query.trim();
    if (!query) {
      return this.buildResult(
        "Provide a non-empty symbol `query`.",
        SYMBOL_CHAR_BUDGET,
        scope,
        0,
      );
    }

    const limit = clampBounded(opts.limit, 5, 1, 10);
    const exactMatches = this.db.findSymbolsExact({
      name: query,
      packIds: scope.allowedPackIds, metadata: opts?.metadata,
      kind: opts.kind,
      peripheral: opts.peripheral,
      limit,
    });

    const results: SymbolRecord[] = [];
    const seenIds = new Set<number>();
    for (const sym of exactMatches) {
      if (!seenIds.has(sym.id)) {
        seenIds.add(sym.id);
        results.push(sym);
      }
    }

    if (results.length < limit) {
      const ftsMatches = this.db.searchSymbols({
        query,
        packIds: scope.allowedPackIds, metadata: opts?.metadata,
        kind: opts.kind,
        peripheral: opts.peripheral,
        limit: limit * 2,
      });
      for (const sym of ftsMatches) {
        if (results.length >= limit) {
          break;
        }
        if (!seenIds.has(sym.id)) {
          seenIds.add(sym.id);
          results.push(sym);
        }
      }
    }

    if (results.length === 0) {
      return this.buildResult(
        `No symbols found matching "${query}" (scope: ${scope.mode}).`,
        SYMBOL_CHAR_BUDGET,
        scope,
        0,
      );
    }

    if (opts.compact) {
      return this.compactRows(results.map(s => {
        const name = s.signature.includes(s.name) ? "" : s.name + " ";
        return `${s.packId}:${s.relPath}:${s.startLine}-${s.endLine} ${s.kind} ${name}${s.signature}`;
      }), SYMBOL_CHAR_BUDGET, scope);
    }
    const blocks: string[] = [
      `Found ${results.length} symbol(s) for "${query}" (scope: ${scope.mode}):`,
    ];
    for (const sym of results) {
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
      blocks.push(itemLines.join("\n"));
    }

    return this.buildResult(blocks.join("\n\n"), SYMBOL_CHAR_BUDGET, scope, results.length);
  }

  lookupRegister(opts?: LookupRegisterOptions): QueryResult {
    const scope = this.resolveCallScope(opts);
    return this.db.queryCache.compute(["register", scope, opts], () => this.findRegister(scope, opts), r => r.meta.resultCount > 0);
  }

  private findRegister(scope: ResolvedScope, opts?: LookupRegisterOptions): QueryResult {
    const peripheral = opts?.peripheral?.trim() || undefined;
    const register = opts?.register?.trim() || undefined;
    const query = opts?.query?.trim() || undefined;

    if (peripheral && register) {
      const limit = clampBounded(opts?.limit, 5, 1, 10);
      const regs = this.db.listRegistersForPeripheral({
        peripheral,
        registerName: register,
        packIds: scope.allowedPackIds, metadata: opts?.metadata,
        limit,
      });

      if (regs.length === 0) {
        return this.buildResult(
          `No register "${register}" found in peripheral "${peripheral}" (scope: ${scope.mode}).`,
          REGISTER_CHAR_BUDGET,
          scope,
          0,
        );
      }

      if (opts?.compact) {
        return this.compactRows(regs.map(reg => {
          const fields = reg.fields.map(f => f.name + formatBitRange(f.bitOffset, f.bitWidth) +
            (f.access && f.access !== reg.access ? " " + f.access : "")).join(" ");
          return `${reg.packId} ${reg.peripheral}.${reg.registerName} offset=${reg.addressOffset}` +
            ` reset=${reg.resetValue ?? "?"} ${reg.sizeBits ?? "?"}b ${reg.access ?? "?"} ${fields}`;
        }), REGISTER_CHAR_BUDGET, scope);
      }
      const sections = regs.map((reg) => formatRegisterDetail(reg));
      return this.buildResult(
        sections.join("\n\n"),
        REGISTER_CHAR_BUDGET,
        scope,
        regs.length,
      );
    }

    if (peripheral && !query) {
      const limit = clampBounded(opts?.limit, 50, 1, 100);
      const regs = this.db.listRegistersForPeripheral({
        peripheral,
        packIds: scope.allowedPackIds, metadata: opts?.metadata,
        limit,
      });

      if (regs.length === 0) {
        return this.buildResult(
          `No registers found for peripheral "${peripheral}" (scope: ${scope.mode}).`,
          REGISTER_CHAR_BUDGET,
          scope,
          0,
        );
      }

      const lines = [
        `## ${regs[0]?.peripheral ?? peripheral} Registers (${regs.length})`,
        "| Register | Offset | Reset | Pack | Description |",
        "| --- | --- | --- | --- | --- |",
      ];
      for (const reg of regs) {
        lines.push(
          `| ${escapeMarkdownCell(reg.registerName)} | ${escapeMarkdownCell(reg.addressOffset)} | ${escapeMarkdownCell(reg.resetValue ?? "n/a")} | ${reg.packId} | ${escapeMarkdownCell(truncateText(reg.description ?? "", 90))} |`,
        );
      }
      return this.buildResult(lines.join("\n"), REGISTER_CHAR_BUDGET, scope, regs.length);
    }

    const effectiveQuery = query ?? register;
    if (effectiveQuery) {
      const limit = clampBounded(opts?.limit, 10, 1, 25);
      const regs = this.db.searchRegisters({
        query: effectiveQuery,
        peripheral,
        packIds: scope.allowedPackIds, metadata: opts?.metadata,
        limit,
      });

      if (regs.length === 0) {
        return this.buildResult(
          `No registers matched "${effectiveQuery}" (scope: ${scope.mode}).`,
          REGISTER_CHAR_BUDGET,
          scope,
          0,
        );
      }

      if (regs.length <= 3) {
        return this.buildResult(
          regs.map((reg) => formatRegisterDetail(reg)).join("\n\n"),
          REGISTER_CHAR_BUDGET,
          scope,
          regs.length,
        );
      }

      const lines = [
        `Matched ${regs.length} register(s) for "${effectiveQuery}":`,
        "| Peripheral | Register | Offset | Reset | Description |",
        "| --- | --- | --- | --- | --- |",
      ];
      for (const reg of regs) {
        lines.push(
          `| ${escapeMarkdownCell(reg.peripheral)} | ${escapeMarkdownCell(reg.registerName)} | ${escapeMarkdownCell(reg.addressOffset)} | ${escapeMarkdownCell(reg.resetValue ?? "n/a")} | ${escapeMarkdownCell(truncateText(reg.description ?? "", 90))} |`,
        );
      }
      return this.buildResult(lines.join("\n"), REGISTER_CHAR_BUDGET, scope, regs.length);
    }

    const peripherals = this.db.listRegisterPeripherals(scope.allowedPackIds, opts?.metadata);
    if (peripherals.length === 0) {
      return this.buildResult(
        `No SVD register peripherals indexed in active scope (${scope.mode}).`,
        REGISTER_CHAR_BUDGET,
        scope,
        0,
      );
    }

    const lines = [
      `Available SVD Peripherals (${peripherals.length}):`,
      "| Peripheral | Pack | Registers |",
      "| --- | --- | --- |",
    ];
    for (const p of peripherals) {
      lines.push(`| ${escapeMarkdownCell(p.peripheral)} | ${p.packId} | ${p.registerCount} |`);
    }
    return this.buildResult(lines.join("\n"), REGISTER_CHAR_BUDGET, scope, peripherals.length);
  }

  searchExamples(opts?: SearchExamplesOptions): QueryResult {
    const scope = this.resolveCallScope(opts);
    return this.db.queryCache.compute(["examples", scope, opts], () => this.findExamples(scope, opts), r => r.meta.resultCount > 0);
  }

  private findExamples(scope: ResolvedScope, opts?: SearchExamplesOptions): QueryResult {
    const limit = clampBounded(opts?.limit, 5, 1, 10);
    const query = opts?.query?.trim() || undefined;
    const peripheral = opts?.peripheral?.trim() || undefined;

    const examples = query
      ? this.db.searchExamples({
          query,
          packIds: scope.allowedPackIds, metadata: opts?.metadata,
          peripheral,
          limit,
        })
      : this.db.listExamples({
          packIds: scope.allowedPackIds, metadata: opts?.metadata,
          peripheral,
          limit,
        });

    if (examples.length === 0) {
      return this.buildResult(
        `No examples found${query ? ` for "${query}"` : ""} (scope: ${scope.mode}).`,
        EXAMPLE_CHAR_BUDGET,
        scope,
        0,
      );
    }

    const cards: string[] = [
      `Examples (${examples.length}, L2 summary cards; use vault_read with a key file ref for code):`,
    ];
    for (const ex of examples) {
      const refs = ex.keyFiles.slice(0, 8).map((kf) => formatExampleKeyFileRef(ex, kf));
      cards.push(
        [
          `- **${ex.name}** (${ex.packId} | dir: ${ex.relDir} | peripheral: ${ex.peripheral ?? "general"})`,
          `  Summary: ${truncateText(ex.summary, 280)}`,
          `  Tags: ${ex.tags.length > 0 ? ex.tags.join(", ") : "none"}`,
          `  Key files: ${refs.length > 0 ? refs.join(", ") : "none"}`,
        ].join("\n"),
      );
    }

    return this.buildResult(cards.join("\n"), EXAMPLE_CHAR_BUDGET, scope, examples.length);
  }

  readSource(opts: ReadSourceOptions): QueryResult {
    const scope = this.resolveCallScope(opts);
    const assetAndRange = this.resolveScopedAssetRef(opts.ref, scope);
    const { asset } = assetAndRange;

    if (asset.category === "pdf") {
      throw new Error(
        `Cannot read binary PDF "${asset.packId}:${asset.relPath}" as source; pass "${asset.absPath}" to pdf-mcp.`,
      );
    }
    const MAX_READ_SOURCE_BYTES = 10 * 1024 * 1024;
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(asset.absPath);
    } catch {
      throw new Error(`Source file missing on disk for "${asset.packId}:${asset.relPath}"`);
    }
    if (lstat.isSymbolicLink()) {
      throw new Error(`Symlink traversal rejected for "${asset.packId}:${asset.relPath}"`);
    }
    if (!lstat.isFile()) {
      throw new Error(`Source file missing on disk for "${asset.packId}:${asset.relPath}"`);
    }
    if (lstat.size > MAX_READ_SOURCE_BYTES) {
      throw new Error(
        `Source file "${asset.packId}:${asset.relPath}" exceeds ${MAX_READ_SOURCE_BYTES} byte read limit (${lstat.size} bytes)`,
      );
    }
    if (asset.origin === "vault") {
      const parsedPack = parsePackId(asset.packId);
      const packRoot = this.vault.packRootDir(parsedPack.kind, parsedPack.slug);
      const realPackRoot = fs.realpathSync.native(packRoot);
      const realFile = fs.realpathSync.native(asset.absPath);
      const relCheck = path.relative(realPackRoot, realFile);
      if (relCheck === ".." || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
        throw new Error(`Path traversal rejected for "${asset.packId}:${asset.relPath}"`);
      }
    }

    let startLine = opts.startLine ?? assetAndRange.startLine;
    let endLine = opts.endLine ?? assetAndRange.endLine;
    let matchedSymbol: SymbolRecord | undefined;

    if (opts.symbol?.trim()) {
      const symQuery = opts.symbol.trim();
      const exactCandidates = this.db
        .findSymbolsExact({
          name: symQuery,
          packIds: [asset.packId],
          limit: 25,
        })
        .filter((s) => s.assetId === asset.id || s.relPath === asset.relPath);
      const candidates =
        exactCandidates.length > 0
          ? exactCandidates
          : this.db
              .searchSymbols({
                query: symQuery,
                packIds: [asset.packId],
                limit: 25,
              })
              .filter((s) => s.assetId === asset.id || s.relPath === asset.relPath);

      matchedSymbol = candidates[0];
      if (!matchedSymbol) {
        throw new Error(
          `Symbol "${symQuery}" not found in "${asset.packId}:${asset.relPath}"`,
        );
      }
      if (startLine === undefined) {
        startLine = matchedSymbol.startLine;
      }
      if (endLine === undefined) {
        endLine = matchedSymbol.endLine;
      }
    }

    const rawText = fs.readFileSync(asset.absPath, "utf8");
    const header = `Source: ${asset.packId}:${asset.relPath}${
      matchedSymbol ? ` (${matchedSymbol.kind} ${matchedSymbol.name})` : ""
    }`;

    const slice = sliceSourceWithBudget(rawText, {
      startLine,
      endLine,
      maxLines: opts.maxLines,
      maxChars: Math.max(200, SOURCE_CHAR_BUDGET - header.length - 1),
      stripLicense: opts.stripLicense,
    });

    const fullText = slice.text ? `${header}\n${slice.text}` : `${header}\n(no lines in requested range)`;
    return {
      text: fullText,
      meta: {
        scopeMode: scope.mode,
        allowedPackIds: scope.allowedPackIds,
        estimatedTokens: estimateTokens(fullText),
        truncated: slice.truncated,
        strippedHeaderLines: slice.strippedHeaderLines,
        resultCount: slice.linesReturned,
      },
    };
  }

  private compactRows(rows: string[], budget: number, scope: ResolvedScope, more = false, suffix = "") {
    const shown: string[] = [];
    let remaining = budget - suffix.length - 40;
    for (const row of rows) {
      if (row.length + 1 > remaining) break;
      shown.push(row);
      remaining -= row.length + 1;
    }
    const truncated = more || shown.length < rows.length;
    const result = this.buildResult(shown.join("\n") + (truncated ? "\n… more results omitted" : "") + suffix,
      budget, scope, shown.length);
    result.meta.truncated ||= truncated;
    return result;
  }

  searchCode(opts: SearchCodeOptions): QueryResult {
    const scope = this.resolveCallScope(opts);
    const pattern = opts.pattern.trim();
    if (!pattern) {
      return this.buildResult(
        "Provide a non-empty search `query`.",
        CODE_SEARCH_CHAR_BUDGET,
        scope,
        0,
      );
    }

    const codeScope = opts.scope ?? "all";
    const limit = clampBounded(opts.limit, 15, 1, 30);
    const targetPeripheral = opts.peripheral?.trim().toLowerCase() || undefined;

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

    const categories: AssetCategory[] =
      codeScope === "sdk"
        ? ["sdk"]
        : codeScope === "example"
          ? ["example"]
          : ["sdk", "example"];

    const loadScopedCodeAssets = (packIds: PackId[] = scope.allowedPackIds): AssetRecord[] =>
      codeScope === "all"
        ? this.db
            .listAssets({ packIds, metadata: opts?.metadata })
            .filter((asset) => asset.category === "sdk" || asset.category === "example")
        : this.db.listAssets({ packIds, metadata: opts?.metadata, category: codeScope });

    const searchScope = { packIds: scope.allowedPackIds, metadata: opts?.metadata };
    const requiredTokens = extractRequiredCodeTokens(pattern);
    let candidates: typeof this.lastCodeSearch;
    if (requiredTokens?.length) {
      const ftsQuery = requiredTokens.map(t => `"${t}"`).join(" ");
      const key = JSON.stringify([this.db.getChangeVersion(), searchScope, categories, ftsQuery]);
      if (key === this.lastCodeSearch?.key) {
        candidates = this.lastCodeSearch;
      } else {
        const packs = this.db.listPackIdsWithCodeAssetsMaxSize({
          packIds: scope.allowedPackIds, categories, maxSizeInclusive: MAX_CODE_SEARCH_FILE_BYTES,
        });
        const ftsPacks: PackId[] = [];
        const nonFtsPacks: PackId[] = [];
        for (const pid of packs) {
          if (this.db.hasAnyCodeFts([pid])) ftsPacks.push(pid as PackId);
          else nonFtsPacks.push(pid as PackId);
        }
        if (packs.length === 0 || ftsPacks.length > 0) {
          const ids = ftsPacks.length
            ? this.db.searchCodeCandidateAssetIds({ packIds: ftsPacks, metadata: opts?.metadata, categories, ftsQuery })
            : [];
          const skipped = this.db.countLargeCodeAssets({
            ...searchScope, categories, minSizeExclusive: MAX_CODE_SEARCH_FILE_BYTES,
          });
          candidates = { key, ids, nonFtsPacks, skipped };
          // Cache only a bounded list of candidate IDs. Source text is always read from disk.
          if (ids.length <= 8192 && key.length <= 8192) this.lastCodeSearch = candidates;
        }
      }
    }
    const assets: Iterable<AssetRecord> = candidates
      ? candidates.nonFtsPacks.length > 0
        ? mergeSortedAssets(
            this.db.codeCandidates(candidates.ids, searchScope),
            loadScopedCodeAssets(candidates.nonFtsPacks).filter((a) => a.sizeBytes <= MAX_CODE_SEARCH_FILE_BYTES),
          )
        : this.db.codeCandidates(candidates.ids, searchScope)
      : loadScopedCodeAssets();
    let skippedLarge = candidates?.skipped ?? 0;

    interface CodeMatch {
      packId: PackId;
      relPath: string;
      lineNo: number;
      prevLine?: string;
      line: string;
      nextLine?: string;
    }

    const matches: CodeMatch[] = [];
    let hasMore = false;

    for (const asset of assets) {
      if (asset.sizeBytes > MAX_CODE_SEARCH_FILE_BYTES) {
        if (!candidates) {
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

      if (targetPeripheral) {
        const detected = detectPeripheral(asset.relPath, content.slice(0, 4096));
        if (!detected || detected.toLowerCase() !== targetPeripheral) {
          continue;
        }
      }

      const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
      for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx] ?? "";
        if (!lineMatches(line)) {
          continue;
        }
        if (matches.length >= limit) {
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

    if (matches.length === 0) {
      const skippedNote = skippedLarge > 0 ? ` (skipped ${skippedLarge} file(s) >2MB)` : "";
      return this.buildResult(
        `No code matches for "${pattern}" in ${codeScope} scope.${skippedNote}`,
        CODE_SEARCH_CHAR_BUDGET,
        scope,
        0,
      );
    }

    if (opts.compact) {
      return this.compactRows(matches.map(m =>
        `${m.packId}:${m.relPath}:${m.lineNo}-${m.lineNo} ${truncateText(m.line.trim(), 200)}`),
        CODE_SEARCH_CHAR_BUDGET, scope, hasMore, skippedLarge ? `\nSkipped ${skippedLarge} file(s) >2MB` : "");
    }
    const out: string[] = [
      `Code matches for "${pattern}" (${matches.length}${hasMore ? "+" : ""}, mode: ${regex ? "regex" : "literal"}):`,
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

    const capped = capTextBudget(out.join("\n"), CODE_SEARCH_CHAR_BUDGET);
    return {
      text: capped.text,
      meta: {
        scopeMode: scope.mode,
        allowedPackIds: scope.allowedPackIds,
        estimatedTokens: capped.estimatedTokens,
        truncated: capped.truncated || hasMore,
        resultCount: matches.length,
      },
    };
  }

  getBoardNotes(opts?: GetBoardNotesOptions): QueryResult {
    const scope = this.resolveCallScope(opts);
    const hasPrivateScope = scope.allowedPackIds.some((id) => id.startsWith("project:"));
    if (opts?.topic?.trim() || hasPrivateScope) {
      return this.findBoardNotes(scope, opts);
    }
    return this.db.queryCache.compute(
      ["notes", scope, opts],
      () => this.findBoardNotes(scope, opts),
      (r) => r.meta.resultCount > 0,
    );
  }

  private findBoardNotes(scope: ResolvedScope, opts?: GetBoardNotesOptions): QueryResult {
    const topic = opts?.topic?.trim() || undefined;

    if (topic) {
      const limit = clampBounded(opts?.limit, 8, 1, 20);
      const rawMatches = this.db.searchNoteSections({
        query: topic,
        packIds: scope.allowedPackIds, metadata: opts?.metadata,
        limit: limit * 2,
      });

      const ranked = rawMatches
        .map((sec, idx) => ({ sec, idx }))
        .sort((a, b) => {
          const privDiff = Number(isPrivatePack(b.sec.packId)) - Number(isPrivatePack(a.sec.packId));
          if (privDiff !== 0) return privDiff;
          return a.idx - b.idx;
        })
        .slice(0, limit)
        .map((entry) => entry.sec);

      if (ranked.length === 0) {
        return this.buildResult(
          `No board/pack notes matched "${topic}" (scope: ${scope.mode}).`,
          NOTES_CHAR_BUDGET,
          scope,
          0,
        );
      }

      const blocks: string[] = [
        `Matched ${ranked.length} note section(s) for "${topic}" (private project notes prioritized):`,
      ];
      for (const sec of ranked) {
        const headingPrefix = "#".repeat(Math.max(1, Math.min(4, sec.level)));
        blocks.push(
          [
            `### [${sec.packId}] ${sec.relPath}:${sec.startLine}-${sec.endLine} ${headingPrefix} ${sec.heading}`,
            truncateText(sec.content || "(empty section)", 1200),
          ].join("\n"),
        );
      }
      return this.buildResult(blocks.join("\n\n"), NOTES_CHAR_BUDGET, scope, ranked.length);
    }

    const sections = this.db.listNoteSections({
      packIds: scope.allowedPackIds, metadata: opts?.metadata,
      limit: 200,
    });

    if (sections.length === 0) {
      return this.buildResult(
        `No indexed notes found in active scope (${scope.mode}).`,
        NOTES_CHAR_BUDGET,
        scope,
        0,
      );
    }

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

    return this.buildResult(lines.join("\n"), NOTES_CHAR_BUDGET, scope, sections.length);
  }

  saveProjectNote(opts: SaveProjectNoteOptions): QueryResult {
    const requestedProject = opts.project?.trim() || undefined;
    const scope = this.resolveCallScope(requestedProject ? { project: requestedProject } : undefined);

    if (scope.mode === "pack") {
      const packId = scope.allowedPackIds[0];
      if (!packId || !isPrivatePack(packId)) {
        throw new Error(
          "Write denied: shared chip/component/board packs are read-only; notes may only be written to a private project.",
        );
      }
    }

    if (scope.mode === "all") {
      throw new Error(
        "Write denied: specify an existing private project slug (or pin the server with --project) before writing notes.",
      );
    }

    const targetSlug =
      scope.projectSlug ??
      (scope.allowedPackIds[0]?.startsWith("project:")
        ? scope.allowedPackIds[0].slice("project:".length)
        : undefined);

    if (!targetSlug) {
      throw new Error(
        "Write denied: specify an existing private project slug (or pin the server with --project) before writing notes.",
      );
    }

    const manifest = this.vault.readManifest();
    if (!manifest.projects[targetSlug]) {
      throw new Error(`Write denied: private project "${targetSlug}" does not exist in vault.`);
    }

    const written = writeVaultNote({
      vault: this.vault,
      db: this.db,
      kind: "project",
      slug: targetSlug,
      relPath: opts.relPath,
      content: opts.content,
      mode: opts.mode ?? "overwrite",
      heading: opts.heading,
      allowEmpty: false,
    });

    const summary = [
      `Saved private note: ${written.packId}:${written.relPath}`,
      `Mode: ${written.mode} | Size: ${written.sizeBytes} bytes | Indexed sections: ${written.noteSections.length}`,
    ].join("\n");

    return this.buildResult(summary, NOTES_CHAR_BUDGET, scope, written.noteSections.length);
  }

  private resolveScopedAssetRef(
    rawRef: string,
    scope: ResolvedScope,
  ): { asset: AssetRecord; startLine?: number; endLine?: number } {
    const trimmed = rawRef.trim();
    if (!trimmed || trimmed.includes("\0")) {
      throw new Error(`Invalid source ref "${rawRef}"`);
    }
    if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
      throw new Error(`Absolute paths are not allowed in source ref "${rawRef}"`);
    }

    const firstColon = trimmed.indexOf(":");
    const secondColon = firstColon > 0 ? trimmed.indexOf(":", firstColon + 1) : -1;

    const parsedPack = secondColon > firstColon + 1
      ? PackIdSchema.safeParse(trimmed.slice(0, secondColon))
      : null;
    if (parsedPack && !parsedPack.success) {
      throw new Error(`Invalid source ref "${rawRef}"`);
    }
    const packId = parsedPack?.success ? parsedPack.data : undefined;
    if (packId && !scope.allowedPackIds.includes(packId)) {
      throw new Error(`Access denied: pack "${packId}" is outside active scope (${scope.mode})`);
    }

    const find = (rel: string, suffix = false) => {
      if (packId) return this.db.getAssetByPath(packId, rel);
      const hits = this.db.findSourceAssets(scope.allowedPackIds, rel, suffix);
      if (hits.length > 1) {
        const refs = hits.slice(0, 3).map(a => `${a.packId}:${a.relPath}`).join(", ");
        throw new Error(`Ambiguous source ref "${rawRef}": matches ${refs}${hits.length > 3 ? ", ..." : ""}`);
      }
      return hits[0];
    };

    const clean = normalizeRelPathCandidate(packId ? trimmed.slice(secondColon + 1) : trimmed);
    const exact = find(clean);
    if (exact) return { asset: exact };

    const range = clean.match(/^(.+?):(\d+)(?:-(\d+))?$/);
    const rel = range ? normalizeRelPathCandidate(range[1]) : clean;
    const asset = (range && find(rel)) || (!packId && find(rel, true));
    if (asset) {
      return { asset, startLine: range ? Number(range[2]) : undefined, endLine: range?.[3] ? Number(range[3]) : undefined };
    }
    if (packId) throw new Error(`Asset "${clean}" not found in "${packId}"`);
    throw new Error(`Source ref "${rawRef}" not found in active scope (${scope.mode})`);
  }
}

function formatRegisterDetail(reg: RegisterRecord): string {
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
