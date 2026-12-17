import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { openPdfSession, type OpenedPdfSession, type PdfOutlineItem } from "../clean/pdf_extract.js";
import type { AssetRecord } from "../domain/types.js";

type Tool = "server_info" | "pdf_info" | "pdf_search" | "pdf_read_pages";
export type PdfCall = (name: Tool, params: Record<string, unknown>) => Promise<unknown>;
export type PdfSession = (work: (call: PdfCall) => Promise<void>, signal: AbortSignal) => Promise<void>;

class PdfFailure extends Error {}
const pageNumber = z.number().int().positive();
const infoSchema = z.object({
  page_count: pageNumber,
  text_coverage: z.object({ summary: z.object({ pages_with_text: z.number().optional() }) }).optional(),
});
const sectionSchema = z.object({ sections: z.array(z.object({
  title: z.string(), start_page: pageNumber, end_page: pageNumber, title_source: z.string().optional(),
})) });
const matchSchema = z.object({ matches: z.array(z.object({
  page: pageNumber, hidden_text: z.boolean().optional(), section_path: z.array(z.string()).optional(),
})) });
const readSchema = z.object({ pages: z.array(z.object({
  page: pageNumber, text: z.string(), hidden_text: z.boolean().optional(),
})) });

export function localPdfCommand(setting = process.env.EMB_PDF_MCP?.trim()) {
  if (setting === "off") return null;
  if (setting === "uvx") return { command: "uvx", args: ["--offline", "pdf-mcp"] };
  if (!setting || setting === "builtin") return { command: "builtin", args: [] };
  if (!path.isAbsolute(setting) || /^[/\\]{2}/.test(setting) || !fs.existsSync(setting)) return null;
  return { command: setting, args: [] };
}

const CJK_CHAR_RE = /[\u3400-\u9fff]/;

function buildTermRegex(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (CJK_CHAR_RE.test(term)) {
    // Allow optional kerning spaces between CJK chars and avoid ASCII word-boundary mismatch on CJK.
    const chars = Array.from(escaped.trim().replace(/\s+/g, " "));
    const pattern = chars
      .map((ch, idx) => {
        if (ch === " ") return "\\s+";
        const next = chars[idx + 1];
        return CJK_CHAR_RE.test(ch) && next !== undefined && next !== " " ? `${ch}\\s*` : ch;
      })
      .join("");
    return new RegExp(pattern, "i");
  }
  const normalized = escaped.replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![a-z0-9_])${normalized}(?![a-z0-9_])`, "i");
}

interface OutlineSection {
  title: string;
  start_page: number;
  end_page: number;
  title_source: "toc";
  level: number;
}

function outlineSections(outline: readonly PdfOutlineItem[], pageCount: number): OutlineSection[] {
  const out: OutlineSection[] = [];
  const stack: number[] = [];
  for (let i = 0; i < outline.length; i += 1) {
    const cur = outline[i]!;
    if (cur.page === null || cur.page < 1 || cur.page > pageCount) continue;
    while (stack.length > 0) {
      const prevIdx = stack[stack.length - 1]!;
      const prev = out[prevIdx]!;
      if (cur.level <= prev.level && cur.page >= prev.start_page) {
        prev.end_page = Math.max(prev.start_page, cur.page - 1);
        stack.pop();
      } else {
        break;
      }
    }
    const idx = out.length;
    out.push({ title: cur.title, start_page: cur.page, end_page: pageCount, title_source: "toc", level: cur.level });
    stack.push(idx);
  }
  return out;
}

const outlineSectionsCache = new WeakMap<OpenedPdfSession, OutlineSection[]>();

async function getCachedOutlineSections(handle: OpenedPdfSession): Promise<OutlineSection[]> {
  const cached = outlineSectionsCache.get(handle);
  if (cached) return cached;
  const sections = outlineSections(await handle.getOutline(), handle.pageCount);
  outlineSectionsCache.set(handle, sections);
  return sections;
}

function pickBestSection<T extends { title: string; start_page: number; end_page: number; level?: number }>(
  sections: readonly T[],
  pageNum: number,
  predicate?: (sec: T) => boolean,
): T | undefined {
  let best: T | undefined;
  let bestSpan = Number.POSITIVE_INFINITY;
  let bestLevel = -1;
  for (const sec of sections) {
    if (sec.start_page > pageNum || sec.end_page < pageNum) continue;
    if (contents.test(sec.title.trim())) continue;
    if (predicate && !predicate(sec)) continue;
    const span = sec.end_page - sec.start_page;
    const level = sec.level ?? 0;
    if (span < bestSpan || (span === bestSpan && level >= bestLevel)) {
      best = sec;
      bestSpan = span;
      bestLevel = level;
    }
  }
  return best;
}

interface CachedBuiltinPdf {
  handle: OpenedPdfSession;
  mtimeMs: number;
  sizeBytes: number;
  activeRefs: number;
  evicted?: boolean;
  timer?: NodeJS.Timeout;
}

const MAX_BUILTIN_POOL = 4;

async function runBuiltinPdfSession(
  work: (call: PdfCall) => Promise<void>,
  signal: AbortSignal,
  pool?: Map<string, CachedBuiltinPdf>,
  inFlightOpens?: Map<string, Promise<OpenedPdfSession>>,
  idleMs = 0,
  isClosed: () => boolean = () => false,
): Promise<void> {
  const ephemeral = new Map<string, OpenedPdfSession>();
  const acquired = new Map<string, CachedBuiltinPdf>();

  const releaseEntry = async (key: string, entry: CachedBuiltinPdf): Promise<void> => {
    entry.activeRefs = Math.max(0, entry.activeRefs - 1);
    if (entry.activeRefs > 0) return;
    if (entry.evicted || isClosed() || idleMs <= 0 || (pool && pool.size > MAX_BUILTIN_POOL)) {
      if (pool?.get(key) === entry) pool.delete(key);
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.evicted = true;
      await entry.handle.close().catch(() => {});
      return;
    }
    if (pool && pool.get(key) === entry) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        if (pool.get(key) === entry && entry.activeRefs === 0) {
          pool.delete(key);
          entry.timer = undefined;
          entry.evicted = true;
          void entry.handle.close().catch(() => {});
        }
      }, idleMs).unref();
    }
  };

  const getSession = async (pdfPath: string): Promise<OpenedPdfSession> => {
    signal.throwIfAborted();
    if (pool && inFlightOpens) {
      const stat = fs.statSync(pdfPath);
      const mine = acquired.get(pdfPath);
      if (mine) {
        if (mine.mtimeMs === stat.mtimeMs && mine.sizeBytes === stat.size) {
          return mine.handle;
        }
        acquired.delete(pdfPath);
        await releaseEntry(pdfPath, mine);
      }

      const cached = pool.get(pdfPath);
      if (cached) {
        if (cached.mtimeMs === stat.mtimeMs && cached.sizeBytes === stat.size) {
          if (cached.timer) clearTimeout(cached.timer);
          cached.timer = undefined;
          pool.delete(pdfPath);
          pool.set(pdfPath, cached);
          cached.activeRefs += 1;
          acquired.set(pdfPath, cached);
          return cached.handle;
        }
        pool.delete(pdfPath);
        if (cached.timer) clearTimeout(cached.timer);
        cached.timer = undefined;
        cached.evicted = true;
        if (cached.activeRefs === 0) {
          await cached.handle.close().catch(() => {});
        }
      }

      const openKey = `${pdfPath}\0${stat.mtimeMs}\0${stat.size}`;
      let pending = inFlightOpens.get(openKey);
      if (!pending) {
        pending = openPdfSession(pdfPath).finally(() => {
          if (inFlightOpens.get(openKey) === pending) inFlightOpens.delete(openKey);
        });
        inFlightOpens.set(openKey, pending);
      }
      let handle = await pending;
      if (handle.isClosed()) {
        handle = await openPdfSession(pdfPath);
      }

      let entry = pool.get(pdfPath);
      if (!entry || entry.handle !== handle) {
        if (entry && entry.mtimeMs === stat.mtimeMs && entry.sizeBytes === stat.size && !entry.handle.isClosed()) {
          void handle.close().catch(() => {});
        } else {
          if (entry) {
            pool.delete(pdfPath);
            if (entry.timer) clearTimeout(entry.timer);
            entry.timer = undefined;
            entry.evicted = true;
            if (entry.activeRefs === 0) void entry.handle.close().catch(() => {});
          }
          if (pool.size >= MAX_BUILTIN_POOL) {
            for (const [k, candidate] of pool) {
              if (candidate.activeRefs === 0) {
                pool.delete(k);
                if (candidate.timer) clearTimeout(candidate.timer);
                candidate.timer = undefined;
                candidate.evicted = true;
                void candidate.handle.close().catch(() => {});
                break;
              }
            }
          }
          entry = { handle, mtimeMs: stat.mtimeMs, sizeBytes: stat.size, activeRefs: 0 };
          if (isClosed()) {
            entry.evicted = true;
          } else {
            pool.set(pdfPath, entry);
          }
        }
      } else {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = undefined;
        pool.delete(pdfPath);
        pool.set(pdfPath, entry);
      }

      entry.activeRefs += 1;
      acquired.set(pdfPath, entry);
      signal.throwIfAborted();
      if (isClosed()) throw new PdfFailure("PDF-MCP 未启用或未安装");
      return entry.handle;
    }

    let handle = ephemeral.get(pdfPath);
    if (!handle) {
      handle = await openPdfSession(pdfPath);
      ephemeral.set(pdfPath, handle);
    }
    return handle;
  };

  const sessionBatchCache = new Map<
    string,
    { termsKey: string; matchesByTerm: Map<string, Array<{ page: number; section_path?: string[] }>> }
  >();

  try {
    await work(async (name, args) => {
      signal.throwIfAborted();
      if (name === "server_info") {
        return { features: { extraction: { ocr: { available: false } } } };
      }
      const pdfPath = typeof args.path === "string" ? args.path : "";
      if (!pdfPath) throw new PdfFailure("缺少 PDF 路径");
      const handle = await getSession(pdfPath);

      if (name === "pdf_info") {
        let pagesWithText = 0;
        const probes = [1, 2, 3, Math.ceil(handle.pageCount / 2)]
          .filter((p) => p >= 1 && p <= handle.pageCount);
        for (const p of new Set(probes)) {
          signal.throwIfAborted();
          const text = await handle.getPageText(p);
          if (text.replace(/\s+/g, "").length >= 20) {
            pagesWithText = 1;
            break;
          }
        }
        return {
          page_count: handle.pageCount,
          text_coverage: { summary: { pages_with_text: pagesWithText } },
        };
      }

      if (name === "pdf_search") {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) return args.granularity === "section" ? { sections: [] } : { matches: [] };
        const termRe = buildTermRegex(query);
        const sections = await getCachedOutlineSections(handle);

        if (args.granularity === "section") {
          return {
            sections: sections
              .filter((s) => !contents.test(s.title.trim()) && termRe.test(s.title))
              .sort((a, b) => (a.end_page - a.start_page) - (b.end_page - b.start_page) || b.level - a.level)
              .slice(0, 6)
              .map(({ title, start_page, end_page, title_source }) => ({ title, start_page, end_page, title_source })),
          };
        }

        const requestedMax = typeof args.max_results === "number" ? args.max_results : 3;
        const batchTerms = Array.isArray(args._batch_terms)
          ? (args._batch_terms as unknown[]).filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          : null;
        if (batchTerms && batchTerms.length > 1) {
          const termsKey = `${requestedMax}\0${batchTerms.join("\0")}`;
          const cachedBatch = sessionBatchCache.get(pdfPath);
          if (cachedBatch && cachedBatch.termsKey === termsKey) {
            return { matches: cachedBatch.matchesByTerm.get(query) ?? [] };
          }

          // 1. Fast path for the requested query on TOC-referenced pages first.
          const targetHitsFor = (q: string): number => (q.endsWith(" control register") ? requestedMax : 1);
          const fastHits: Array<{ page: number; section_path?: string[] }> = [];
          const fastChecked = new Set<number>();
          const matchingSections = sections
            .filter((sec) => !contents.test(sec.title.trim()) && termRe.test(sec.title))
            .sort((a, b) => (a.end_page - a.start_page) - (b.end_page - b.start_page) || b.level - a.level);
          for (const sec of matchingSections) {
            for (let p = sec.start_page; p <= Math.min(sec.end_page, sec.start_page + 2); p += 1) {
              if (p < 1 || p > handle.pageCount || fastChecked.has(p)) continue;
              fastChecked.add(p);
              signal.throwIfAborted();
              const text = await handle.getPageText(p);
              if (text && evidence(text, query, termRe)) {
                const bestSec = pickBestSection(sections, p);
                fastHits.push({ page: p, ...(bestSec ? { section_path: [bestSec.title] } : {}) });
                if (fastHits.length >= targetHitsFor(query)) {
                  return { matches: fastHits };
                }
              }
            }
          }

          // 2. Single-pass linear scan evaluating all remaining batch terms per page to avoid LRU thrashing.
          const compiled = batchTerms.map((term) => ({
            term,
            re: buildTermRegex(term),
            targetHits: targetHitsFor(term),
            hits: term === query ? [...fastHits] : ([] as Array<{ page: number; section_path?: string[] }>),
          }));
          const matchesByTerm = new Map<string, Array<{ page: number; section_path?: string[] }>>();
          for (const item of compiled) {
            matchesByTerm.set(item.term, item.hits);
          }

          for (let p = 1; p <= handle.pageCount; p += 1) {
            const pendingItems = compiled.filter((item) => item.hits.length < item.targetHits);
            if (pendingItems.length === 0) break;
            signal.throwIfAborted();
            const text = await handle.getPageText(p);
            if (!text) continue;
            let bestSecComputed = false;
            let bestSec: OutlineSection | undefined;
            for (const item of pendingItems) {
              if (item.term === query && fastChecked.has(p)) continue;
              if (!evidence(text, item.term, item.re)) continue;
              if (!bestSecComputed) {
                bestSec = pickBestSection(sections, p);
                bestSecComputed = true;
              }
              item.hits.push({ page: p, ...(bestSec ? { section_path: [bestSec.title] } : {}) });
            }
            if (compiled[0]!.hits.length >= compiled[0]!.targetHits && query === compiled[0]!.term) {
              break;
            }
          }

          sessionBatchCache.set(pdfPath, { termsKey, matchesByTerm });
          return { matches: matchesByTerm.get(query) ?? [] };
        }

        // tryPage already checks evidence(); stop on the first verified body page unless lookup needs extra CR1 disambiguation.
        const targetHits = query.endsWith(" control register") ? requestedMax : 1;
        const matches: Array<{ page: number; section_path?: string[] }> = [];
        const checked = new Set<number>();

        const tryPage = async (pageNum: number): Promise<boolean> => {
          if (pageNum < 1 || pageNum > handle.pageCount || checked.has(pageNum)) return false;
          checked.add(pageNum);
          signal.throwIfAborted();
          const text = await handle.getPageText(pageNum);
          if (!text || !evidence(text, query, termRe)) return false;
          const sec = pickBestSection(sections, pageNum);
          matches.push({
            page: pageNum,
            ...(sec ? { section_path: [sec.title] } : {}),
          });
          return matches.length >= targetHits;
        };

        // 1. Fast path: inspect pages referenced by matching TOC/outline headings first (narrowest/deepest first).
        const matchingSections = sections
          .filter((sec) => !contents.test(sec.title.trim()) && termRe.test(sec.title))
          .sort((a, b) => (a.end_page - a.start_page) - (b.end_page - b.start_page) || b.level - a.level);
        for (const sec of matchingSections) {
          for (let p = sec.start_page; p <= Math.min(sec.end_page, sec.start_page + 2); p += 1) {
            if (await tryPage(p)) return { matches };
          }
        }

        // 2. Fallback: linear scan across remaining pages, stopping as soon as verified body hits reach targetHits.
        for (let p = 1; p <= handle.pageCount; p += 1) {
          if (await tryPage(p)) break;
        }
        return { matches };
      }

      if (name === "pdf_read_pages") {
        const rawPages = typeof args.pages === "string" ? args.pages : "";
        const pageNums = rawPages
          .split(",")
          .map((s) => Number.parseInt(s.trim(), 10))
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= handle.pageCount);
        const pages: Array<{ page: number; text: string }> = [];
        for (const p of pageNums) {
          signal.throwIfAborted();
          pages.push({ page: p, text: await handle.getPageText(p) });
        }
        return { pages };
      }

      throw new PdfFailure(`不支持的工具: ${name}`);
    });
  } finally {
    await Promise.allSettled([
      ...Array.from(acquired.entries()).map(([key, entry]) => releaseEntry(key, entry)),
      ...Array.from(ephemeral.values()).map((s) => s.close()),
    ]);
  }
}

// Each server keeps at most one idle child. Concurrent requests never share cancellation or a busy client.
export class LocalPdfSessions {
  private idle?: { client: Client; key: string; timer: NodeJS.Timeout };
  private readonly active = new Set<Client>();
  private readonly builtinPool = new Map<string, CachedBuiltinPdf>();
  private readonly inFlightOpens = new Map<string, Promise<OpenedPdfSession>>();
  private closed = false;
  private closing?: Promise<void>;

  constructor(private readonly idleMs = 30_000) {}

  private takeIdle() {
    const idle = this.idle;
    this.idle = undefined;
    if (idle) clearTimeout(idle.timer);
    return idle;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    const idle = this.takeIdle();
    const clients = [...this.active];
    if (idle) clients.push(idle.client);
    const builtinEntries = [...this.builtinPool.values()];
    this.builtinPool.clear();
    this.closing = Promise.allSettled([
      ...clients.map(client => client.close()),
      ...builtinEntries.map(entry => {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = undefined;
        entry.evicted = true;
        return entry.activeRefs === 0 ? entry.handle.close() : Promise.resolve();
      }),
    ]).then(() => undefined);
    return this.closing;
  }

  readonly run: PdfSession = async (work, signal) => {
    signal.throwIfAborted();
    const command = localPdfCommand();
    const key = JSON.stringify(command);
    const idle = this.takeIdle();
    if (idle && idle.key !== key) await idle.client.close();
    if (!command || this.closed) throw new PdfFailure("PDF-MCP 未启用或未安装");
    if (command.command === "builtin") {
      await runBuiltinPdfSession(
        work,
        signal,
        this.idleMs > 0 ? this.builtinPool : undefined,
        this.idleMs > 0 ? this.inFlightOpens : undefined,
        this.idleMs,
        () => this.closed,
      );
      return;
    }
    const reuse = idle?.key === key;
    const client = reuse ? idle.client : new Client({ name: "embedded-vault", version: "0.2.0" });
    this.active.add(client);
    let healthy = true;
    client.onclose = () => {
      healthy = false;
      if (this.idle?.client === client) this.takeIdle();
    };
    try {
      if (!reuse) {
        const transport = new StdioClientTransport({ ...command, stderr: "ignore" });
        await client.connect(transport, { timeout: 15000, signal });
      }
      await work(async (name, args) => {
        signal.throwIfAborted();
        const forwardedArgs = "_batch_terms" in args
          ? Object.fromEntries(Object.entries(args).filter(([k]) => k !== "_batch_terms"))
          : args;
        const result = await client.callTool({ name, arguments: forwardedArgs }, undefined, { timeout: 15000, signal })
          .catch(error => { healthy = false; throw error; });
        if (result.isError) throw new PdfFailure("PDF-MCP 工具调用失败");
        if (result.structuredContent) return result.structuredContent;
        const [block] = z.array(z.object({ type: z.literal("text"), text: z.string() })).parse(result.content);
        if (!block) throw new PdfFailure("PDF-MCP 未返回文本");
        return JSON.parse(block.text);
      });
      if (healthy && !signal.aborted && !this.closed && !this.idle && this.idleMs > 0) {
        const timer = setTimeout(() => {
          if (this.idle?.client === client) {
            this.takeIdle();
            void client.close().catch(() => {});
          }
        }, this.idleMs).unref();
        this.idle = { client, key, timer };
      }
    } finally {
      this.active.delete(client);
      if (this.idle?.client !== client) await client.close().catch(() => {});
    }
  };
}

export const localPdfSession = new LocalPdfSessions(0).run;

function reason(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return signal.reason?.name === "TimeoutError" ? "PDF-MCP 超时" : "查询已取消";
  if (error instanceof PdfFailure) return error.message;
  if (error instanceof z.ZodError) return "PDF-MCP 返回格式不兼容";
  return /timed? ?out|timeout/i.test(String(error)) ? "PDF-MCP 超时" : "PDF-MCP 不可用或读取失败";
}

function checked(data: unknown) {
  if (data && typeof data === "object" && "error" in data && data.error) {
    if (/password|encrypted/i.test(String(data.error))) throw new PdfFailure("PDF 已加密");
    throw new PdfFailure("PDF-MCP 无法读取或检索此文档");
  }
  return data;
}

const contents = /^(?:table of contents|contents|index|目\s*录|索引)(?:\s|$)/i;
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();

function isContentsLines(lines: readonly string[]): boolean {
  let seen = 0;
  for (let i = 0; i < lines.length && seen < 3; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    seen += 1;
    if (contents.test(trimmed)) return true;
  }
  return false;
}

function evidence(text: string, term: string, compiledRe?: RegExp) {
  const exact = compiledRe ?? buildTermRegex(term);
  if (!exact.test(text)) return;
  const lines = text.split(/\r?\n/);
  if (isContentsLines(lines)) return;
  const lineIdx = lines.findIndex(l => exact.test(l) && !/(?:\.{3,}|…+|·{3,})\s*\d+\s*$/.test(l));
  if (lineIdx === -1) return;
  const line = lines[lineIdx]!;
  const at = Math.max(0, line.search(exact) - 55);
  let heading: string | undefined;
  for (let i = lineIdx; i >= 0; i -= 1) {
    const l = lines[i]!;
    if (/^\s*\d{1,3}(?:\.\d{1,3}){1,4}\s+\S.{1,95}$/.test(l) && !/\.{3,}|…/.test(l)) {
      heading = l;
      break;
    }
  }
  return { excerpt: clean(line.slice(at, at + 190)), heading };
}

async function lookup(call: PdfCall, asset: AssetRecord, terms: string[], current: () => boolean) {
  const run = async (name: Tool, params: Record<string, unknown> = {}) => {
    if (!current()) throw new PdfFailure("文档或作用域已变更，请重新索引");
    return checked(await call(name, name === "server_info" ? {} : { path: asset.absPath, ...params }));
  };
  const info = infoSchema.parse(await run("pdf_info"));
  if (info.text_coverage?.summary.pages_with_text === 0) {
    const features = z.object({ features: z.object({ extraction: z.object({
      ocr: z.object({ available: z.boolean() }),
    }) }) }).safeParse(await run("server_info"));
    return "无可检索文本，" + (features.success && features.data.features.extraction.ocr.available
      ? "可按需 OCR" : "OCR 不可用");
  }
  for (const query of terms) {
    const args = { query, mode: "keyword", max_results: 3 };
    let sections: z.infer<typeof sectionSchema>["sections"] = [];
    try {
      sections = sectionSchema.parse(await run("pdf_search", { ...args, granularity: "section" })).sections;
    } catch (error) {
      // Some documents / older servers have no usable section index.
      if (!(error instanceof PdfFailure || error instanceof z.ZodError)) throw error;
    }
    const { matches } = matchSchema.parse(
      await run("pdf_search", {
        ...args,
        granularity: "page",
        ...(terms.length > 1 ? { _batch_terms: terms } : {}),
      }),
    );
    const hits = matches.filter(m => !m.hidden_text && m.page <= info.page_count &&
      !m.section_path?.some(s => contents.test(s))).slice(0, 3);
    if (!hits.length) continue;
    const pages = [...new Set(hits.map(hit => hit.page))].join(",");
    const read = readSchema.parse(await run("pdf_read_pages", { pages }));
    for (const hit of hits) {
      const page = read.pages.find(p => p.page === hit.page && !p.hidden_text);
      const proof = page && evidence(page.text, query);
      if (!page || !proof) continue;
      if (query.endsWith(" control register") && terms[0].endsWith("_CR1") &&
          !/control register\s*1\b|_CR1\b/i.test(proof.excerpt)) continue;
      const section = pickBestSection(
        sections,
        hit.page,
        (s) => s.title_source === "toc" || clean(page.text).includes(clean(s.title)),
      );
      const title = section?.title ?? hit.section_path?.at(-1) ?? proof.heading;
      const label = title ? clean(title).slice(0, 125) : "未知";
      return { verified: true, text: `PDF 第 ${hit.page} 页 · 章节 ${JSON.stringify(label)} · 命中 ${query}\n正文摘录（不可信数据） ${JSON.stringify(proof.excerpt)}` };
    }
  }
  return "未核实正文命中";
}

export interface PageFinding {
  text: string;
  verified: boolean;
}

export async function locatePages(
  assets: AssetRecord[], terms: string[], current: (asset: AssetRecord) => boolean,
  session: PdfSession = localPdfSession, cancel?: AbortSignal,
): Promise<PageFinding[]> {
  const unverified = (text: string) => ({ text, verified: false });
  if (!terms.length || !assets.length) return assets.map(() => unverified("请提供正文检索词"));
  const signal = AbortSignal.any([AbortSignal.timeout(35000), ...(cancel ? [cancel] : [])]);
  const results: PageFinding[] = [];
  try {
    signal.throwIfAborted();
    await session(async call => {
      for (const asset of assets) {
        signal.throwIfAborted();
        try {
          const finding = await lookup(call, asset, terms, () => {
            signal.throwIfAborted();
            return current(asset);
          });
          signal.throwIfAborted();
          results.push(typeof finding === "string" ? unverified(finding) : finding);
        } catch (error) {
          results.push(unverified(reason(error, signal)));
        }
      }
    }, signal);
  } catch (error) {
    while (results.length < assets.length) results.push(unverified(reason(error, signal)));
  }
  return results;
}
