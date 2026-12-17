import fs from "node:fs";
import {
  AssetCategory,
  AssetRecord,
  PackId,
  ResolvedScope,
  ScopeMode,
  SymbolKind,
  SymbolRecord,
} from "../domain/types.js";
import { VaultDb } from "../storage/db.js";
import type { MetadataFilter } from "../vault/confirmed.js";
import { VaultManager } from "../vault/layout.js";
import { NoteWriteMode, writeVaultNote } from "../vault/notes_writer.js";
import {
  OVERVIEW_PDF_COLLAPSE_THRESHOLD,
  capTextBudget,
  estimateTokens,
  sliceSourceWithBudget,
} from "./anti_bloat.js";
import {
  MAX_CODE_SEARCH_FILE_BYTES,
  compileSearchRegex,
  extractRequiredCodeTokens,
  mergeSortedAssets,
  scanCodeAssets,
} from "./code_search.js";
import {
  clampBounded,
  formatBoardNoteCard,
  formatBoardNotesToc,
  formatCodeMatchesOutput,
  formatCompactRegisterRow,
  formatCompactSymbolRow,
  formatExampleCard,
  formatMatchedRegistersTable,
  formatOverviewNotesSection,
  formatOverviewPdfCatalog,
  formatPdfRow,
  formatPeripheralRegistersTable,
  formatRegisterDetail,
  formatRegisterPeripheralsTable,
  formatSymbolCard,
  truncateText,
} from "./formatters.js";
import { manualHints, ManualRequest, rankManuals } from "./manual.js";
import { localPdfCommand, locatePages, type LocalPdfSessions, type PageFinding, type PdfSession } from "./pdf_bridge.js";
import { collectRelated, type Link } from "./related.js";
import {
  MAX_READ_SOURCE_BYTES,
  QueryScopeOverride,
  isPrivatePack,
  resolveCallScope,
  resolveScopedAssetRef,
  verifyAssetFileSafe,
} from "./scope_and_refs.js";

export { extractRequiredCodeTokens };
export type { QueryScopeOverride };

const OVERVIEW_CHAR_BUDGET = 3800;
const SYMBOL_CHAR_BUDGET = 4800;
const REGISTER_CHAR_BUDGET = 4000;
const EXAMPLE_CHAR_BUDGET = 3200;
const SOURCE_CHAR_BUDGET = 6800;
const CODE_SEARCH_CHAR_BUDGET = 4000;
const NOTES_CHAR_BUDGET = 4800;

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

interface RankedManualCandidate {
  asset: AssetRecord;
  reason: string;
  revision: string;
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
    return resolveCallScope(this.vault, this.defaultScope, opts);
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
      verifyAssetFileSafe(this.vault, asset, {
        requirePdf: true,
        verifyDigest: verifyContent ? "mtime_or_hash" : "mtime_only",
      });
      return true;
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

  private readCachedPageFindings(
    selected: RankedManualCandidate[],
    keys: (string | null)[],
  ): { findings: Map<AssetRecord, PageFinding>; pending: AssetRecord[] } {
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
    return { findings, pending };
  }

  private formatManualResult(
    scope: ResolvedScope,
    rankedCount: number,
    selected: RankedManualCandidate[],
    terms: string[],
    findings: Map<AssetRecord, PageFinding>,
    isUsable?: (asset: AssetRecord) => boolean,
    onVerified?: (i: number, asset: AssetRecord, finding: PageFinding) => void,
  ): QueryResult {
    const lines = ["候选手册 · 仅引用已核实的 PDF 页序（从 1 开始），修订信息来自文件名。"];
    if (terms.length) lines.push("建议检索词 " + terms.join(" / "));
    const manuals: NonNullable<QueryResultMeta["manuals"]> = [];
    for (const [i, { asset, reason, revision }] of selected.entries()) {
      if (isUsable && !isUsable(asset)) continue;
      const finding = findings.get(asset);
      if (!finding) continue;
      onVerified?.(i, asset, finding);
      const block = [
        `Ref: ${asset.packId}:${asset.relPath}`, `Path: ${asset.absPath}`,
        `修订版 ${revision} · ${reason}`, finding.text,
      ].join("\n");
      if (lines.join("\n").length + block.length + 90 > OVERVIEW_CHAR_BUDGET) continue;
      lines.push("", block);
      manuals.push({ ref: `${asset.packId}:${asset.relPath}`, path: asset.absPath, reason, revision, finding: finding.text });
    }
    const count = manuals.length;
    if (count < rankedCount) lines.push("部分候选已省略或有变更，请缩小范围或重新索引。");
    if (!count) lines.push("无可返回的完整引用。");
    const result = this.buildResult(lines.join("\n"), OVERVIEW_CHAR_BUDGET, scope, count);
    result.meta.manuals = manuals;
    result.meta.truncated ||= count < rankedCount;
    return result;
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
    const { findings, pending } = this.readCachedPageFindings(selected, keys);

    if (!pending.length) {
      return this.formatManualResult(scope, ranked.length, selected, hints.terms, findings);
    }

    const stale = new Set<AssetRecord>();
    const pendingSet = new Set(pending);
    const session = typeof this.pdfSession === "function" ? this.pdfSession : this.pdfSession?.run;
    const fresh = await locatePages(pending, hints.terms,
      asset => {
        const ok = this.currentPdf(asset, opts, false);
        if (!ok) stale.add(asset);
        return ok;
      }, session, signal);
    for (const [i, asset] of pending.entries()) findings.set(asset, fresh[i]);

    const postScope = this.resolveCallScope(opts);
    return this.formatManualResult(
      postScope,
      ranked.length,
      selected,
      hints.terms,
      findings,
      asset => !stale.has(asset) && this.currentPdf(asset, opts, true, postScope),
      (i, asset, finding) => {
        const key = keys[i];
        if (key && finding.verified && pendingSet.has(asset) && !signal?.aborted) {
          this.pageCache.delete(key);
          if (this.pageCache.size >= 128) this.pageCache.delete(this.pageCache.keys().next().value!);
          this.pageCache.set(key, { until: performance.now() + 300_000, finding });
          this.db.queryCache.write(key, finding);
        }
      },
    );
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
          .map(([k, value]) => `${k}=${value}`);
        const line = `- ${packId} ${fields.join(" · ")}`;
        if ((remaining -= line.length + 1) < 0) {
          lines.push("More matches. Filter by sdk, version, series or model.");
          break;
        }
        lines.push(line);
      }
    }
    lines.push(...formatOverviewNotesSection(noteSections));

    // Leave room for the truncation marker after the last path.
    const catalogBudget = OVERVIEW_CHAR_BUDGET - lines.join("\n").length - 64;
    lines.push(...formatOverviewPdfCatalog(pdfAssets, catalogBudget));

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
      return this.compactRows(results.map(formatCompactSymbolRow), SYMBOL_CHAR_BUDGET, scope);
    }
    const blocks: string[] = [
      `Found ${results.length} symbol(s) for "${query}" (scope: ${scope.mode}):`,
      ...results.map(formatSymbolCard),
    ];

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
        return this.compactRows(regs.map(formatCompactRegisterRow), REGISTER_CHAR_BUDGET, scope);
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

      return this.buildResult(
        formatPeripheralRegistersTable(regs[0]?.peripheral ?? peripheral, regs),
        REGISTER_CHAR_BUDGET,
        scope,
        regs.length,
      );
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

      return this.buildResult(
        formatMatchedRegistersTable(effectiveQuery, regs),
        REGISTER_CHAR_BUDGET,
        scope,
        regs.length,
      );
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

    return this.buildResult(
      formatRegisterPeripheralsTable(peripherals),
      REGISTER_CHAR_BUDGET,
      scope,
      peripherals.length,
    );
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
      ...examples.map(formatExampleCard),
    ];

    return this.buildResult(cards.join("\n"), EXAMPLE_CHAR_BUDGET, scope, examples.length);
  }

  readSource(opts: ReadSourceOptions): QueryResult {
    const scope = this.resolveCallScope(opts);
    const assetAndRange = resolveScopedAssetRef(this.db, opts.ref, scope);
    const { asset } = assetAndRange;

    if (asset.category === "pdf") {
      throw new Error(
        `Cannot read binary PDF "${asset.packId}:${asset.relPath}" as source; pass "${asset.absPath}" to pdf-mcp.`,
      );
    }
    verifyAssetFileSafe(this.vault, asset, { maxBytes: MAX_READ_SOURCE_BYTES });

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
    const { regex, lineMatches } = compileSearchRegex(pattern);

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

    const { matches, hasMore, skippedLarge } = scanCodeAssets(assets, {
      lineMatches,
      limit,
      targetPeripheral,
      initialSkippedLarge: candidates?.skipped ?? 0,
      countAssetRecordSizeSkips: !candidates,
      verifyAsset: (asset) => {
        try {
          return verifyAssetFileSafe(this.vault, asset);
        } catch {
          return null;
        }
      },
    });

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
    const formatted = formatCodeMatchesOutput(pattern, matches, hasMore, Boolean(regex), skippedLarge);
    const capped = capTextBudget(formatted, CODE_SEARCH_CHAR_BUDGET);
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
        ...ranked.map(formatBoardNoteCard),
      ];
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

    return this.buildResult(formatBoardNotesToc(sections).join("\n"), NOTES_CHAR_BUDGET, scope, sections.length);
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
}
