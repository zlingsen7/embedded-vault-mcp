import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { resolvePdfJsDir } from "../runtime_paths.js";

export interface PdfOutlineItem {
  title: string;
  page: number | null;
  level: number;
}

export interface PdfPageText {
  page: number;
  text: string;
  truncated?: boolean;
}

export interface PdfInspectResult {
  path: string;
  fileName: string;
  sizeBytes: number;
  pageCount: number;
  outline: PdfOutlineItem[];
  textCoverage: {
    sampledPages: number;
    pagesWithText: number;
    likelyScanned: boolean;
  };
  previewPages: PdfPageText[];
}

export interface PdfReadPagesResult {
  path: string;
  pageCount: number;
  pages: PdfPageText[];
}

export interface PdfSearchMatch {
  page: number;
  snippet: string;
}

export interface PdfSearchResult {
  path: string;
  pageCount: number;
  query: string;
  matches: PdfSearchMatch[];
  truncated: boolean;
}

type PdfDocument = Awaited<ReturnType<typeof pdfjsLib.getDocument>["promise"]>;
type PdfOutlineNode = {
  title?: string;
  dest?: string | unknown[] | null;
  items?: PdfOutlineNode[];
};

let workerConfigured = false;
function ensurePdfWorkerConfigured(): void {
  if (workerConfigured) return;
  workerConfigured = true;
  try {
    const workerPath = path.join(
      resolvePdfJsDir(import.meta.url),
      "legacy",
      "build",
      "pdf.worker.mjs",
    );
    if (fs.existsSync(workerPath)) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;
    }
  } catch {
    // Fallback to pdfjs-dist default worker resolution.
  }
}

const MAX_PDF_DOCUMENT_BYTES = 256 * 1024 * 1024;

async function openPdfDocument(pdfPath: string): Promise<{
  doc: PdfDocument;
  close: () => Promise<void>;
  absPath: string;
  sizeBytes: number;
}> {
  const absPath = path.resolve(pdfPath);
  const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
  if (!stat) {
    throw new Error(`PDF file not found: "${absPath}"`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Path is not a regular file: "${absPath}"`);
  }
  if (stat.size > MAX_PDF_DOCUMENT_BYTES) {
    throw new Error(
      `PDF file "${absPath}" exceeds maximum size limit (${MAX_PDF_DOCUMENT_BYTES} bytes)`,
    );
  }

  ensurePdfWorkerConfigured();
  const buf = await fs.promises.readFile(absPath);
  const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const pdfJsDir = resolvePdfJsDir(import.meta.url);
  const cMapDir = path.join(pdfJsDir, "cmaps");
  const standardFontDir = path.join(pdfJsDir, "standard_fonts");

  const task = pdfjsLib.getDocument({
    data,
    verbosity: 0,
    useSystemFonts: true,
    ...(fs.existsSync(cMapDir) ? { cMapUrl: `${pathToFileURL(cMapDir).href}/`, cMapPacked: true } : {}),
    ...(fs.existsSync(standardFontDir)
      ? { standardFontDataUrl: `${pathToFileURL(standardFontDir).href}/` }
      : {}),
  });

  let doc: PdfDocument;
  try {
    doc = await task.promise;
  } catch (err) {
    await task.destroy().catch(() => {});
    throw err;
  }
  return {
    doc,
    close: async () => {
      await task.destroy();
    },
    absPath,
    sizeBytes: stat.size,
  };
}

const CJK_OR_FULLWIDTH = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function shouldInsertSpace(prev: string, next: string): boolean {
  if (!prev || !next) return false;
  const lastChar = prev[prev.length - 1]!;
  const firstChar = next[0]!;
  if (/\s/.test(lastChar) || /\s/.test(firstChar)) return false;
  if (CJK_OR_FULLWIDTH.test(lastChar) && CJK_OR_FULLWIDTH.test(firstChar)) return false;
  if (/[([{\/-]/.test(lastChar) || /[)\]},.;:!?]/.test(firstChar)) return false;
  return true;
}

export interface OpenedPdfSession {
  absPath: string;
  sizeBytes: number;
  pageCount: number;
  getOutline(): Promise<PdfOutlineItem[]>;
  getPageText(pageNum: number): Promise<string>;
  isClosed(): boolean;
  close(): Promise<void>;
}

const MAX_SESSION_PAGE_CACHE = 64;

export async function openPdfSession(pdfPath: string): Promise<OpenedPdfSession> {
  const { doc, close, absPath, sizeBytes } = await openPdfDocument(pdfPath);
  const pageCache = new Map<number, string>();
  let outlineCache: PdfOutlineItem[] | null = null;
  let closed = false;

  return {
    absPath,
    sizeBytes,
    pageCount: doc.numPages,
    isClosed() {
      return closed;
    },
    async getOutline() {
      if (outlineCache) return outlineCache;
      const rawOutline = (await doc.getOutline()) as PdfOutlineNode[] | null;
      const outline: PdfOutlineItem[] = [];
      if (Array.isArray(rawOutline) && rawOutline.length > 0) {
        await collectOutline(doc, rawOutline, 1, outline, 500);
      }
      outlineCache = outline;
      return outline;
    },
    async getPageText(pageNum: number) {
      const cached = pageCache.get(pageNum);
      if (cached !== undefined) {
        pageCache.delete(pageNum);
        pageCache.set(pageNum, cached);
        return cached;
      }
      const text = await extractPageText(doc, pageNum);
      if (pageCache.size >= MAX_SESSION_PAGE_CACHE) {
        const oldest = pageCache.keys().next().value;
        if (oldest !== undefined) pageCache.delete(oldest);
      }
      pageCache.set(pageNum, text);
      return text;
    },
    async close() {
      if (closed) return;
      closed = true;
      pageCache.clear();
      await close();
    },
  };
}

async function extractPageText(doc: PdfDocument, pageNum: number): Promise<string> {
  const page = await doc.getPage(pageNum);
  try {
    const content = await page.getTextContent();
    const lines: string[] = [];
    let current = "";
    let lastY: number | null = null;

    for (const rawItem of content.items) {
      if (!rawItem || typeof rawItem !== "object" || !("str" in rawItem)) {
        continue;
      }
      const item = rawItem as {
        str: string;
        hasEOL?: boolean;
        transform?: number[];
      };
      const str = item.str;
      const y = Array.isArray(item.transform) && typeof item.transform[5] === "number"
        ? Math.round(item.transform[5])
        : null;

      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && current.trim().length > 0) {
        lines.push(current.trimEnd());
        current = "";
      }

      if (str.length > 0) {
        if (shouldInsertSpace(current, str)) {
          current += " ";
        }
        current += str;
      }

      if (item.hasEOL) {
        if (current.trim().length > 0) {
          lines.push(current.trimEnd());
        }
        current = "";
        lastY = null;
      } else if (y !== null) {
        lastY = y;
      }
    }

    if (current.trim().length > 0) {
      lines.push(current.trimEnd());
    }

    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  } finally {
    page.cleanup();
  }
}

async function resolveOutlinePage(doc: PdfDocument, dest: PdfOutlineNode["dest"]): Promise<number | null> {
  try {
    let explicit: unknown[] | null = null;
    if (typeof dest === "string") {
      explicit = (await doc.getDestination(dest)) as unknown[] | null;
    } else if (Array.isArray(dest)) {
      explicit = dest;
    }
    if (!explicit || explicit.length === 0) {
      return null;
    }
    const ref = explicit[0];
    if (typeof ref === "number" && Number.isInteger(ref) && ref >= 0) {
      return ref + 1;
    }
    if (ref && typeof ref === "object") {
      const idx = await doc.getPageIndex(ref as Parameters<PdfDocument["getPageIndex"]>[0]);
      return idx + 1;
    }
  } catch {
    return null;
  }
  return null;
}

async function collectOutline(
  doc: PdfDocument,
  nodes: readonly PdfOutlineNode[],
  level: number,
  out: PdfOutlineItem[],
  maxItems: number,
): Promise<void> {
  for (const node of nodes) {
    if (out.length >= maxItems) return;
    const title = (node.title ?? "").replace(/\s+/g, " ").trim();
    if (title) {
      const page = await resolveOutlinePage(doc, node.dest);
      out.push({ title, page, level });
    }
    if (Array.isArray(node.items) && node.items.length > 0 && out.length < maxItems) {
      await collectOutline(doc, node.items, level + 1, out, maxItems);
    }
  }
}

export function parsePageSpec(spec: string, maxPage: number): number[] {
  const cleaned = spec.trim();
  if (!cleaned) {
    throw new Error("Page specification cannot be empty (example: 1-5,12)");
  }
  const pages = new Set<number>();
  for (const rawPart of cleaned.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = Number.parseInt(rangeMatch[1]!, 10);
      const end = Number.parseInt(rangeMatch[2]!, 10);
      if (start < 1 || end < 1 || start > end) {
        throw new Error(`Invalid page range "${part}"`);
      }
      for (let p = start; p <= Math.min(end, maxPage); p += 1) {
        pages.add(p);
      }
      continue;
    }
    if (/^\d+$/.test(part)) {
      const page = Number.parseInt(part, 10);
      if (page < 1) {
        throw new Error(`Invalid page number "${part}"`);
      }
      if (page <= maxPage) {
        pages.add(page);
      }
      continue;
    }
    throw new Error(`Invalid page spec segment "${part}" (expected N or N-M)`);
  }
  return Array.from(pages).sort((a, b) => a - b);
}

export async function inspectPdf(
  pdfPath: string,
  opts?: { samplePages?: number; maxOutlineItems?: number; previewCharsPerPage?: number },
): Promise<PdfInspectResult> {
  const samplePages = Math.max(0, Math.min(opts?.samplePages ?? 3, 10));
  const maxOutlineItems = Math.max(10, Math.min(opts?.maxOutlineItems ?? 300, 1000));
  const previewChars = Math.max(200, opts?.previewCharsPerPage ?? 1800);

  const { doc, close, absPath, sizeBytes } = await openPdfDocument(pdfPath);
  try {
    const pageCount = doc.numPages;
    const rawOutline = (await doc.getOutline()) as PdfOutlineNode[] | null;
    const outline: PdfOutlineItem[] = [];
    if (Array.isArray(rawOutline) && rawOutline.length > 0) {
      await collectOutline(doc, rawOutline, 1, outline, maxOutlineItems);
    }

    const pagesToSample = new Set<number>();
    for (let p = 1; p <= Math.min(samplePages, pageCount); p += 1) {
      pagesToSample.add(p);
    }
    if (pageCount > 4) {
      pagesToSample.add(Math.ceil(pageCount / 2));
    }

    let pagesWithText = 0;
    const previewPages: PdfPageText[] = [];
    for (const p of Array.from(pagesToSample).sort((a, b) => a - b)) {
      const text = await extractPageText(doc, p);
      if (text.replace(/\s+/g, "").length >= 20) {
        pagesWithText += 1;
      }
      if (p <= samplePages) {
        const truncated = text.length > previewChars;
        previewPages.push({
          page: p,
          text: truncated ? `${text.slice(0, previewChars)}\n... [truncated]` : text,
          ...(truncated ? { truncated: true } : {}),
        });
      }
    }

    const sampledCount = pagesToSample.size;
    return {
      path: absPath,
      fileName: path.basename(absPath),
      sizeBytes,
      pageCount,
      outline,
      textCoverage: {
        sampledPages: sampledCount,
        pagesWithText,
        likelyScanned: sampledCount > 0 && pagesWithText === 0,
      },
      previewPages,
    };
  } finally {
    await close();
  }
}

export async function readPdfPages(
  pdfPath: string,
  pageSpec: string,
  opts?: { maxChars?: number },
): Promise<PdfReadPagesResult> {
  const maxChars = Math.max(500, opts?.maxChars ?? 24_000);
  const { doc, close, absPath } = await openPdfDocument(pdfPath);
  try {
    const pageCount = doc.numPages;
    const targetPages = parsePageSpec(pageSpec, pageCount);
    const pages: PdfPageText[] = [];
    let remaining = maxChars;

    for (const pageNum of targetPages) {
      if (remaining <= 0) break;
      const text = await extractPageText(doc, pageNum);
      if (text.length > remaining) {
        pages.push({
          page: pageNum,
          text: `${text.slice(0, remaining)}\n... [truncated]`,
          truncated: true,
        });
        remaining = 0;
      } else {
        pages.push({ page: pageNum, text });
        remaining -= text.length;
      }
    }

    return { path: absPath, pageCount, pages };
  } finally {
    await close();
  }
}

export async function searchPdf(
  pdfPath: string,
  query: string,
  opts?: { limit?: number; contextChars?: number; startPage?: number; endPage?: number },
): Promise<PdfSearchResult> {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new Error("Search query cannot be empty");
  }
  const limit = Math.max(1, Math.min(opts?.limit ?? 20, 100));
  const contextChars = Math.max(40, Math.min(opts?.contextChars ?? 160, 600));
  const terms = trimmed
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  const { doc, close, absPath } = await openPdfDocument(pdfPath);
  try {
    const pageCount = doc.numPages;
    const startPage = Math.max(1, opts?.startPage ?? 1);
    const endPage = Math.min(pageCount, opts?.endPage ?? pageCount);
    const matches: PdfSearchMatch[] = [];
    let truncated = false;

    for (let pageNum = startPage; pageNum <= endPage; pageNum += 1) {
      const text = await extractPageText(doc, pageNum);
      if (!text) continue;
      const lower = text.toLowerCase();
      if (!terms.every((t) => lower.includes(t))) continue;

      const firstIdx = lower.indexOf(terms[0]!);
      const snippetStart = Math.max(0, firstIdx - Math.floor(contextChars / 2));
      const snippetEnd = Math.min(text.length, firstIdx + terms[0]!.length + contextChars);
      const rawSnippet = text.slice(snippetStart, snippetEnd).replace(/\s+/g, " ").trim();
      const snippet = `${snippetStart > 0 ? "..." : ""}${rawSnippet}${snippetEnd < text.length ? "..." : ""}`;

      matches.push({ page: pageNum, snippet });
      if (matches.length >= limit) {
        truncated = pageNum < endPage;
        break;
      }
    }

    return {
      path: absPath,
      pageCount,
      query: trimmed,
      matches,
      truncated,
    };
  } finally {
    await close();
  }
}

export function formatPdfInspectText(info: PdfInspectResult): string {
  const lines: string[] = [
    `PDF: ${info.fileName} (${info.pageCount} 页, ${(info.sizeBytes / 1024).toFixed(1)} KB)`,
    `路径: ${info.path}`,
    `文本覆盖: 抽样 ${info.textCoverage.sampledPages} 页中 ${info.textCoverage.pagesWithText} 页可提取文本${info.textCoverage.likelyScanned ? "（疑似纯扫描版 PDF，需要 OCR 或图片识别）" : ""}`,
  ];

  if (info.outline.length > 0) {
    lines.push("", `## 目录 / 书签 (${info.outline.length} 项)`);
    for (const item of info.outline) {
      const indent = "  ".repeat(Math.max(0, item.level - 1));
      const pageStr = item.page !== null ? ` [p.${item.page}]` : "";
      lines.push(`${indent}- ${item.title}${pageStr}`);
    }
  } else {
    lines.push("", "目录 / 书签: 无内嵌书签（可用 --pages 1-5 查看前几页目录，或用 --search 按关键词定位）");
  }

  if (info.previewPages.length > 0) {
    lines.push("", "## 前几页预览");
    for (const page of info.previewPages) {
      lines.push(`### 第 ${page.page} 页`, page.text || "(无文本)", "");
    }
  }

  return lines.join("\n");
}
