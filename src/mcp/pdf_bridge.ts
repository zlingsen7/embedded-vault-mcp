import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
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
  const command = setting || path.join(os.homedir(), ".local", "bin",
    process.platform === "win32" ? "pdf-mcp.exe" : "pdf-mcp");
  if (!path.isAbsolute(command) || /^[/\\]{2}/.test(command) || !fs.existsSync(command)) return null;
  return { command, args: [] };
}

// Each server keeps at most one idle child. Concurrent requests never share cancellation or a busy client.
export class LocalPdfSessions {
  private idle?: { client: Client; key: string; timer: NodeJS.Timeout };
  private readonly active = new Set<Client>();
  private closed = false;

  constructor(private readonly idleMs = 30_000) {}

  private takeIdle() {
    const idle = this.idle;
    this.idle = undefined;
    if (idle) clearTimeout(idle.timer);
    return idle;
  }

  async close() {
    this.closed = true;
    const idle = this.takeIdle();
    const clients = [...this.active];
    if (idle) clients.push(idle.client);
    await Promise.allSettled(clients.map(client => client.close()));
  }

  readonly run: PdfSession = async (work, signal) => {
    signal.throwIfAborted();
    const command = localPdfCommand();
    const key = JSON.stringify(command);
    const idle = this.takeIdle();
    if (idle && idle.key !== key) await idle.client.close();
    if (!command || this.closed) throw new PdfFailure("PDF-MCP 未启用或未安装");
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
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 15000, signal })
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
      if (this.idle?.client !== client) await client.close();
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

const contents = /^(?:table of contents|contents|index|目\s*录|索引)(?:\s|$)/im;
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();

function evidence(text: string, term: string) {
  if (contents.test(text.trim())) return;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const exact = new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "i");
  const lines = text.split(/\r?\n/);
  const line = lines.find(l => exact.test(l) && !/(?:\.{3,}|…+|·{3,})\s*\d+\s*$/.test(l));
  if (!line) return;
  const at = Math.max(0, line.search(exact) - 55);
  const heading = lines.slice(0, lines.indexOf(line) + 1).reverse()
    .find(l => /^\s*\d{1,3}(?:\.\d{1,3}){1,4}\s+\S.{1,95}$/.test(l) && !/\.{3,}|…/.test(l));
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
    const { matches } = matchSchema.parse(await run("pdf_search", { ...args, granularity: "page" }));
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
      const section = sections.find(s => s.start_page <= hit.page && s.end_page >= hit.page &&
        !contents.test(s.title) && (s.title_source === "toc" || clean(page.text).includes(clean(s.title))));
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
