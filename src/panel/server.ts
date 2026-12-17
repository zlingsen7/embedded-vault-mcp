import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import YAML from "yaml";
import { ZodError, z } from "zod";
import {
  AssetCategorySchema,
  LocalAssetBindingsSchema,
  PackId,
  PackIdSchema,
  PackKind,
  PackKindSchema,
  PackSlugSchema,
  PdfSubtypeSchema,
  ProjectUsesSchema,
  SharedPackKindSchema,
  makePackId,
  parsePackId,
} from "../domain/types.js";
import { IndexJobs } from "./index_jobs.js";
import { estimateTokens } from "../mcp/anti_bloat.js";
import { QueryResult, QueryService } from "../mcp/query_service.js";
import { verifyAssetFileSafe } from "../mcp/scope_and_refs.js";
import { LocalPdfSessions } from "../mcp/pdf_bridge.js";
import {
  MCP_SERVER_INSTRUCTIONS,
  VAULT_TOOL_SCHEMAS,
  VaultToolName,
  createEmbeddedMcpServer,
  executeVaultQuery,
} from "../mcp/server.js";
import { VaultDb } from "../storage/db.js";
import {
  ConflictStrategySchema,
  exportVaultBundle,
  inspectVaultBundle,
} from "../vault/bundle.js";
import { VaultManager, buildWorkspaceLinkConfig, resolveSafePath } from "../vault/layout.js";
import { buildAllMcpClientConfigs } from "../clean/setup.js";
import { UPDATE_SHUTDOWN_SIGNAL_PREFIX, UpdateManager } from "./updater.js";
import { resolveMcpBin, resolvePublicDir } from "../runtime_paths.js";

const DEFAULT_JSON_BODY_LIMIT = 4 * 1024 * 1024;
const MAX_UPLOAD_BODY_LIMIT = 128 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 200 * 1024;

const DEFAULT_PUBLIC_DIR = resolvePublicDir(import.meta.url);
const RESOLVED_MCP_BIN = resolveMcpBin(import.meta.url);

const STATIC_ASSETS: Record<string, { file: string; mime: string }> = {
  "/": { file: "index.html", mime: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", mime: "text/html; charset=utf-8" },
  "/styles.css": { file: "styles.css", mime: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", mime: "application/javascript; charset=utf-8" },
  "/ui.js": { file: "ui.js", mime: "application/javascript; charset=utf-8" },
  "/pack-view.js": { file: "pack-view.js", mime: "application/javascript; charset=utf-8" },
  "/modals.js": { file: "modals.js", mime: "application/javascript; charset=utf-8" },
};

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface PanelServerOptions {
  vault: VaultManager;
  db: VaultDb;
  publicDir?: string;
  openDir?: (dir: string) => void | Promise<void>;
  updater?: UpdateManager;
  onUpdateShutdown?: () => void;
}

export interface PanelServerHandle {
  server: http.Server;
  close: () => Promise<void>;
}

export interface StartPanelServerOptions {
  vaultDir?: string;
  vault?: VaultManager;
  host?: string;
  port?: number;
  publicDir?: string;
  openDir?: (dir: string) => void | Promise<void>;
}

export interface StartedPanelServer {
  server: http.Server;
  url: string;
  port: number;
  vaultDir: string;
  close: () => Promise<void>;
}

const CreateSharedSchema = z.object({
  kind: SharedPackKindSchema,
  slug: PackSlugSchema,
  name: z.string().trim().min(1),
  description: z.string().optional(),
});

const UpdateSharedSchema = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().optional(),
});

const CreateProjectSchema = z.object({
  slug: PackSlugSchema,
  name: z.string().trim().min(1),
  description: z.string().optional(),
  uses: ProjectUsesSchema.partial().optional(),
  workspacePath: z.string().trim().min(1).optional(),
  localAssets: LocalAssetBindingsSchema.partial().optional(),
});

const UpdateProjectSchema = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  uses: ProjectUsesSchema.partial().optional(),
  workspacePath: z.union([z.string().trim().min(1), z.null()]).optional(),
  localAssets: LocalAssetBindingsSchema.partial().optional(),
});

const SyncWorkspaceBodySchema = z.object({
  workspaceDir: z.string().trim().min(1).optional(),
  direction: z.enum(["read", "write"]).optional(),
});

const UpsertNoteSchema = z.object({
  relPath: z.string().trim().min(1),
  content: z.string(),
});

const ReclassifyAssetSchema = z.object({
  packId: PackIdSchema,
  relPath: z.string().min(1),
  targetCategory: AssetCategorySchema,
  targetPackId: PackIdSchema.optional(),
  targetRelPath: z.string().min(1).optional(),
  pdfSubtype: PdfSubtypeSchema.optional(),
});

const DeleteAssetSchema = z.object({
  packId: PackIdSchema,
  relPath: z.string().min(1),
});

const ReindexSchema = z.object({
  packId: PackIdSchema.optional(),
  force: z.boolean().optional(),
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BundleIdSchema = z.string().regex(UUID_PATTERN, "Invalid bundleId");

const BundleInspectJsonSchema = z.object({
  contentBase64: z.string().min(1),
});

const BundleImportSchema = z.object({
  bundleId: BundleIdSchema,
  conflictStrategy: ConflictStrategySchema.optional(),
  selectedPackIds: z.array(PackIdSchema).optional(),
});

type ToolRunner = (queryService: QueryService, rawParams: unknown, signal?: AbortSignal) => QueryResult | Promise<QueryResult>;

const TOOL_DISPATCH: Record<VaultToolName, ToolRunner> = {
  vault_query: (qs, raw, signal) => executeVaultQuery(qs, VAULT_TOOL_SCHEMAS.vault_query.parse(raw), signal),
  vault_read: (qs, raw) => qs.readSource(VAULT_TOOL_SCHEMAS.vault_read.parse(raw)),
  vault_save_note: (qs, raw) => qs.saveProjectNote(VAULT_TOOL_SCHEMAS.vault_save_note.parse(raw)),
};

const QueryBodySchema = z.object({
  tool: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

const gzipAsync = promisify(zlib.gzip);
let cachedSchemaTokenEstimate: number | null = null;
let cachedSchemaTokenPromise: Promise<number> | null = null;

async function getSchemaTokenEstimate(vault: VaultManager, db: VaultDb): Promise<number> {
  if (cachedSchemaTokenEstimate !== null) {
    return cachedSchemaTokenEstimate;
  }
  if (cachedSchemaTokenPromise) {
    return cachedSchemaTokenPromise;
  }
  cachedSchemaTokenPromise = (async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpServer = createEmbeddedMcpServer({ vault, db });
    const client = new Client({ name: "panel-schema-probe", version: "0.3.4" });
    try {
      await mcpServer.connect(serverTransport);
      await client.connect(clientTransport);
      const listed = await client.listTools();
      cachedSchemaTokenEstimate =
        estimateTokens(JSON.stringify(listed.tools)) + estimateTokens(MCP_SERVER_INSTRUCTIONS);
      return cachedSchemaTokenEstimate;
    } finally {
      cachedSchemaTokenPromise = null;
      await client.close().catch(() => {});
      await mcpServer.close().catch(() => {});
    }
  })();
  return cachedSchemaTokenPromise;
}

function assertPackExistsInManifest(vault: VaultManager, kind: PackKind, slug: string): void {
  const manifest = vault.readManifest();
  if (!vault.getPackEntry(manifest, kind, slug)) {
    throw new HttpError(404, `Pack "${makePackId(kind, slug)}" not found`);
  }
}

function buildMcpClientConfig(
  vaultDir: string,
  scopeArgs: readonly string[],
): { mcpConfigJson: string; cliCommand: string; claudeCommand: string; codexCommand: string } {
  const cfg = buildAllMcpClientConfigs(vaultDir, scopeArgs, { mcpBinPath: RESOLVED_MCP_BIN });
  return {
    mcpConfigJson: cfg.mcpConfigJson,
    cliCommand: cfg.cliCommand,
    claudeCommand: cfg.claudeCommand,
    codexCommand: cfg.codexCommand,
  };
}

function readAssetPreview(absPath: string, category: string): {
  isBinary: boolean;
  truncated: boolean;
  content: string | null;
} {
  if (category === "pdf") {
    return { isBinary: true, truncated: false, content: null };
  }
  const lstat = fs.lstatSync(absPath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new HttpError(403, "Refusing to preview symlink or non-regular file");
  }
  const fd = fs.openSync(absPath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new HttpError(403, "Refusing to preview non-regular file");
    }
    const readLen = Math.min(stat.size, MAX_PREVIEW_BYTES);
    const buf = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const n = fs.readSync(fd, buf, offset, readLen - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const slice = buf.subarray(0, offset);
    if (slice.subarray(0, 4096).includes(0)) {
      return { isBinary: true, truncated: false, content: null };
    }
    return {
      isBinary: false,
      truncated: stat.size > MAX_PREVIEW_BYTES,
      content: slice.toString("utf8"),
    };
  } finally {
    fs.closeSync(fd);
  }
}

const preReadBodies = new WeakMap<http.IncomingMessage, Buffer>();

function readBodyWithLimit(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const cached = preReadBodies.get(req);
  if (cached !== undefined) {
    if (cached.length > maxBytes) {
      return Promise.reject(
        new HttpError(413, `Request body exceeds limit of ${maxBytes} bytes`),
      );
    }
    return Promise.resolve(cached);
  }
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return Promise.reject(
        new HttpError(413, `Request body exceeds limit of ${maxBytes} bytes`),
      );
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      req.removeAllListeners("error");
      req.removeAllListeners("aborted");
      reject(err);
    };

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        fail(new HttpError(413, `Request body exceeds limit of ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on("aborted", () => {
      fail(new HttpError(400, "Request aborted"));
    });

    req.on("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

function isLoopbackHostHeader(rawHost: string): boolean {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 0) return false;
    const hostPart = trimmed.slice(0, closeIdx + 1);
    const portPart = trimmed.slice(closeIdx + 1);
    if (hostPart !== "[::1]") return false;
    return portPart === "" || /^:\d+$/.test(portPart);
  }
  const colonIdx = trimmed.lastIndexOf(":");
  const hostPart = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
  const portPart = colonIdx >= 0 ? trimmed.slice(colonIdx) : "";
  if (hostPart !== "127.0.0.1" && hostPart !== "localhost") return false;
  return portPart === "" || /^:\d+$/.test(portPart);
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function assertLocalRequestSecurity(
  req: http.IncomingMessage,
  method: string,
  allowRemoteHost: boolean,
): void {
  const hostHeader = req.headers.host;
  if (!allowRemoteHost && (!hostHeader || !isLoopbackHostHeader(hostHeader))) {
    throw new HttpError(403, `Forbidden or missing Host header: "${hostHeader ?? ""}"`);
  }

  const secFetchSite = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    throw new HttpError(403, "Cross-site requests are not allowed");
  }

  const originHeader = req.headers.origin;
  if (originHeader) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(originHeader);
    } catch {
      throw new HttpError(403, "Invalid Origin header");
    }
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
      throw new HttpError(403, "Forbidden Origin protocol");
    }
    if (!allowRemoteHost && !isLoopbackHostHeader(parsedOrigin.host)) {
      throw new HttpError(403, `Cross-origin request blocked: "${originHeader}"`);
    }
    if (hostHeader && parsedOrigin.host.toLowerCase() !== hostHeader.trim().toLowerCase()) {
      throw new HttpError(403, `Origin mismatch: "${originHeader}"`);
    }
  }

  if (method !== "GET" && method !== "HEAD" && secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    throw new HttpError(403, `Cross-site mutating request blocked (${secFetchSite})`);
  }
}

const SECURITY_HEADERS: http.OutgoingHttpHeaders = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

const STATIC_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

function assertJsonContentType(req: http.IncomingMessage): void {
  const contentType = String(req.headers["content-type"] ?? "").trim().toLowerCase();
  const isBrowserRequest = Boolean(req.headers.origin || req.headers["sec-fetch-site"]);
  if (
    contentType.startsWith("application/x-www-form-urlencoded") ||
    contentType.startsWith("multipart/form-data") ||
    (isBrowserRequest &&
      contentType &&
      !contentType.startsWith("application/json") &&
      !contentType.includes("+json"))
  ) {
    throw new HttpError(415, "Expected Content-Type: application/json");
  }
}

async function readJsonBody(
  req: http.IncomingMessage,
  opts?: { maxBytes?: number; allowEmpty?: boolean },
): Promise<unknown> {
  assertJsonContentType(req);
  const buf = await readBodyWithLimit(req, opts?.maxBytes ?? DEFAULT_JSON_BODY_LIMIT);
  const raw = buf.toString("utf8").trim();
  if (!raw) {
    if (opts?.allowEmpty) {
      return {};
    }
    throw new HttpError(400, "Expected non-empty JSON request body");
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, "Invalid JSON request body");
  }
}

async function readMultipartUploadedFiles(
  req: http.IncomingMessage,
  routeLabel: string,
): Promise<Array<{ name: string; content: Buffer }>> {
  const contentType = req.headers["content-type"] ?? "";
  const rawBody = await readBodyWithLimit(req, MAX_UPLOAD_BODY_LIMIT);
  const headers = new Headers();
  headers.set("content-type", contentType);
  const fetchReq = new Request(`http://127.0.0.1${routeLabel}`, {
    method: "POST",
    headers,
    body: new Uint8Array(rawBody.buffer as ArrayBuffer, rawBody.byteOffset, rawBody.byteLength),
  });
  let formData: FormData;
  try {
    formData = await fetchReq.formData();
  } catch {
    throw new HttpError(400, "Invalid multipart/form-data upload");
  }

  const inputs: Array<{ name: string; content: Buffer }> = [];
  for (const [, value] of formData.entries()) {
    if (value instanceof File) {
      if (!value.name) {
        throw new HttpError(400, "Uploaded file must have a non-empty name");
      }
      inputs.push({ name: value.name, content: Buffer.from(await value.arrayBuffer()) });
    }
  }
  if (inputs.length === 0) {
    throw new HttpError(400, "No files found in multipart upload");
  }
  return inputs;
}

const BUNDLE_STAGING_TTL_MS = 60 * 60 * 1000;
const MAX_STAGED_BUNDLE_FILES = 5;
const MAX_STAGED_BUNDLE_TOTAL_BYTES = 256 * 1024 * 1024;

function cleanupExpiredStagedBundles(stagingRoot: string, incomingBytes = 0): void {
  if (!fs.existsSync(stagingRoot)) return;
  const cutoff = Date.now() - BUNDLE_STAGING_TTL_MS;
  const live: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
  for (const entry of fs.readdirSync(stagingRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !/^bundle-.*\.zip$/i.test(entry.name)) continue;
    const filePath = path.join(stagingRoot, entry.name);
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || stat.mtimeMs < cutoff) {
      fs.rmSync(filePath, { force: true });
      continue;
    }
    live.push({ filePath, mtimeMs: stat.mtimeMs, size: stat.size });
  }
  live.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let totalBytes = live.reduce((sum, item) => sum + item.size, 0);
  const maxExistingFiles = incomingBytes > 0 ? Math.max(0, MAX_STAGED_BUNDLE_FILES - 1) : MAX_STAGED_BUNDLE_FILES;
  while (
    live.length > 0 &&
    (live.length > maxExistingFiles || totalBytes + incomingBytes > MAX_STAGED_BUNDLE_TOTAL_BYTES)
  ) {
    const oldest = live.shift()!;
    fs.rmSync(oldest.filePath, { force: true });
    totalBytes -= oldest.size;
  }
}

async function stageInspectedBundle(
  vault: VaultManager,
  stagingRoot: string,
  zipBuffer: Buffer,
) {
  const inspectResult = await inspectVaultBundle(zipBuffer, vault);
  if (!inspectResult.isBundle) {
    return null;
  }
  vault.ensureLayout();
  cleanupExpiredStagedBundles(stagingRoot, zipBuffer.length);
  fs.mkdirSync(stagingRoot, { recursive: true });
  const bundleId = crypto.randomUUID();
  const stagedPath = resolveSafePath(stagingRoot, `bundle-${bundleId}.zip`);
  await fs.promises.writeFile(stagedPath, zipBuffer);
  return { bundleId, ...inspectResult };
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const MAX_RESPONSE_CACHE_ENTRIES = 32;
const GZIP_MIN_BYTES = 2048;

interface CachedPayload {
  raw: Buffer;
  gzip?: Buffer;
  etag: string;
}

interface StaticAssetCacheEntry extends CachedPayload {
  mtimeMs: number;
  size: number;
  gzip: Buffer;
  contentType: string;
}

interface ApiResponseCacheEntry extends CachedPayload {
  versionKey: string;
}

function createEtag(buf: Buffer): string {
  return `"${crypto.createHash("sha256").update(buf).digest("base64url").slice(0, 22)}"`;
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) {
    return false;
  }
  const raw = Array.isArray(header) ? header.join(",") : header;
  for (const part of raw.split(",")) {
    const tag = part.trim();
    if (!tag) continue;
    if (tag === "*") {
      return true;
    }
    const normalized = tag.startsWith("W/") ? tag.slice(2).trim() : tag;
    if (normalized === etag) {
      return true;
    }
  }
  return false;
}

function acceptsGzip(req: http.IncomingMessage): boolean {
  const header = req.headers["accept-encoding"];
  if (!header) {
    return false;
  }
  const raw = Array.isArray(header) ? header.join(",") : header;
  return /\bgzip\b/i.test(raw) && !/\bgzip\s*;\s*q=0(?:\.0+)?(?:\s|,|$)/i.test(raw);
}

async function sendCachedPayload(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  entry: CachedPayload,
  contentType: string,
): Promise<void> {
  if (etagMatches(req.headers["if-none-match"], entry.etag)) {
    res.writeHead(304, {
      ...SECURITY_HEADERS,
      "Content-Security-Policy": STATIC_CSP,
      ETag: entry.etag,
      "Cache-Control": "no-cache",
      Vary: "Accept-Encoding",
    });
    res.end();
    return;
  }

  let useGzip = false;
  if (acceptsGzip(req) && entry.raw.length >= GZIP_MIN_BYTES) {
    if (!entry.gzip) {
      entry.gzip = await gzipAsync(entry.raw, { level: 1 });
    }
    useGzip = true;
  }
  const payload = useGzip ? entry.gzip! : entry.raw;
  const headers: http.OutgoingHttpHeaders = {
    ...SECURITY_HEADERS,
    "Content-Security-Policy": STATIC_CSP,
    "Content-Type": contentType,
    "Content-Length": payload.length,
    ETag: entry.etag,
    "Cache-Control": "no-cache",
    Vary: "Accept-Encoding",
  };
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  res.writeHead(200, headers);
  res.end(payload);
}

function getManifestStatKey(vault: VaultManager): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(vault.manifestPath);
  } catch {
    vault.ensureLayout();
    stat = fs.statSync(vault.manifestPath);
  }
  return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
}

function sendError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof HttpError) {
    sendJson(res, err.statusCode, {
      error: err.message,
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
    return;
  }
  if (err instanceof ZodError) {
    const issueText = err.issues
      .map((i) => `${i.path.length > 0 ? `${i.path.join(".")}: ` : ""}${i.message}`)
      .join("; ");
    sendJson(res, 400, {
      error: `Validation error: ${issueText}`,
      issues: err.issues,
    });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  let status = 500;
  if (/SQLITE_BUSY|database is locked/i.test(message)) {
    status = 503;
  } else if (/access denied|outside (?:the )?active(?: pinned)? scope|scope violation|write denied/i.test(message)) {
    status = 403;
  } else if (/not found|missing on disk/i.test(message)) {
    status = 404;
  } else if (/already exists/i.test(message)) {
    status = 409;
  } else if (
    /invalid|traversal|symlink|null byte|absolute|cannot be empty|missing value|unsupported|ambiguous|pdf-mcp|exceeds|undeclared|unexpected root|not a valid vault bundle|malformed|not declared in bundle|corrupt/i.test(
      message,
    )
  ) {
    status = 400;
  }
  sendJson(res, status, { error: message });
}

interface RouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: Record<string, string>;
}

interface RouteDef {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  segments: string[];
  handler: (ctx: RouteContext) => Promise<void> | void;
}

function compileRoute(
  method: RouteDef["method"],
  pattern: string,
  handler: RouteDef["handler"],
): RouteDef {
  const segments = pattern.split("/").filter((s) => s.length > 0);
  return { method, segments, handler };
}

function matchRoute(
  routes: readonly RouteDef[],
  method: string,
  pathname: string,
): { route: RouteDef; params: Record<string, string> } | null {
  const pathSegments = pathname.split("/").filter((s) => s.length > 0);
  for (const route of routes) {
    if (route.method !== method || route.segments.length !== pathSegments.length) {
      continue;
    }
    const params: Record<string, string> = {};
    let matched = true;
    for (let idx = 0; idx < route.segments.length; idx += 1) {
      const patternSeg = route.segments[idx]!;
      const actualSeg = pathSegments[idx]!;
      if (patternSeg.startsWith(":")) {
        try {
          params[patternSeg.slice(1)] = decodeURIComponent(actualSeg);
        } catch {
          throw new HttpError(400, `Malformed URL path segment "${actualSeg}"`);
        }
      } else if (patternSeg !== actualSeg) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return { route, params };
    }
  }
  return null;
}

function openFolderInFileManager(dir: string): void {
  if (process.env.EMB_DISABLE_OPEN_INBOX === "1") {
    return;
  }
  const cmd =
    process.platform === "win32"
      ? "explorer.exe"
      : process.platform === "darwin"
        ? "open"
        : "xdg-open";
  const child = spawn(cmd, [dir], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

export function createPanelServer(opts: PanelServerOptions): PanelServerHandle {
  const { vault, db } = opts;
  const publicDir = path.resolve(opts.publicDir ?? DEFAULT_PUBLIC_DIR);
  const openDir = opts.openDir ?? openFolderInFileManager;
  const updater = opts.updater ?? new UpdateManager();
  const jobs = new IndexJobs(vault.vaultDir);
  const stagingRoot = path.join(vault.vaultDir, ".staging");
  const pdf = new LocalPdfSessions();
  const queryService = new QueryService(vault, db, undefined, pdf);
  const staticCache = new Map<string, StaticAssetCacheEntry>();
  const apiResponseCache = new Map<string, ApiResponseCacheEntry>();

  const getCachedApiResponse = (
    routeKey: string,
    versionKey: string,
  ): ApiResponseCacheEntry | undefined => {
    const entry = apiResponseCache.get(routeKey);
    if (!entry) {
      return undefined;
    }
    if (entry.versionKey !== versionKey) {
      apiResponseCache.delete(routeKey);
      return undefined;
    }
    apiResponseCache.delete(routeKey);
    apiResponseCache.set(routeKey, entry);
    return entry;
  };

  const setCachedApiResponse = (
    routeKey: string,
    versionKey: string,
    payload: unknown,
  ): ApiResponseCacheEntry => {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const entry: ApiResponseCacheEntry = {
      versionKey,
      raw,
      etag: createEtag(raw),
    };
    if (apiResponseCache.has(routeKey)) {
      apiResponseCache.delete(routeKey);
    } else if (apiResponseCache.size >= MAX_RESPONSE_CACHE_ENTRIES) {
      const oldestKey = apiResponseCache.keys().next().value;
      if (oldestKey !== undefined) {
        apiResponseCache.delete(oldestKey);
      }
    }
    apiResponseCache.set(routeKey, entry);
    return entry;
  };

  function projectConfig(slug: string) {
    const project = vault.readManifest().projects[slug];
    if (!project) throw new HttpError(404, `Project "${slug}" not found`);
    return {
      ...buildMcpClientConfig(vault.vaultDir, ["--project", slug]),
      workspaceYaml: YAML.stringify(buildWorkspaceLinkConfig(project)),
      vaultDir: vault.vaultDir,
      binPath: RESOLVED_MCP_BIN,
    };
  }

  const shutdownToken = process.env.EMB_PANEL_SHUTDOWN_TOKEN?.trim() || null;
  let updateShutdownScheduled = false;
  const requestUpdateShutdown =
    opts.onUpdateShutdown ??
    (shutdownToken
      ? () => {
          process.stdout.write(`${UPDATE_SHUTDOWN_SIGNAL_PREFIX}${shutdownToken}\n`);
        }
      : undefined);

  const routes: readonly RouteDef[] = [
    compileRoute("GET", "/api/overview", async ({ req, res }) => {
      const schemaTokenEstimate = await getSchemaTokenEstimate(vault, db);
      const versionKey = `${getManifestStatKey(vault)}|${db.getChangeVersion()}`;
      const cached = getCachedApiResponse("overview", versionKey);
      if (cached) {
        await sendCachedPayload(req, res, cached, "application/json; charset=utf-8");
        return;
      }

      const manifest = vault.readManifest();
      const stats = db.getStats();
      const pdfCount = db.countAssetsByCategory("pdf");
      const dbSizeBytes = fs.existsSync(vault.dbPath) ? fs.statSync(vault.dbPath).size : 0;
      const entry = setCachedApiResponse("overview", versionKey, {
        appVersion: updater.currentVersion,
        vaultDir: vault.vaultDir,
        inboxDir: vault.inboxDir,
        manifest,
        stats,
        pdfCount,
        dbSizeBytes,
        schemaTokenEstimate,
      });
      await sendCachedPayload(req, res, entry, "application/json; charset=utf-8");
    }),

    compileRoute("GET", "/api/update/check", async ({ res, url }) => {
      const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
      const result = await updater.checkForUpdate({ force });
      sendJson(res, 200, result);
    }),

    compileRoute("GET", "/api/update/progress", ({ res }) => {
      sendJson(res, 200, updater.getProgress());
    }),

    compileRoute("POST", "/api/update/apply", async ({ res }) => {
      const result = await updater.applyUpdate();
      const willRestart = Boolean(result.action === "launched_installer" && requestUpdateShutdown);
      if (willRestart && requestUpdateShutdown) {
        res.once("finish", () => {
          if (updateShutdownScheduled) return;
          updateShutdownScheduled = true;
          const timer = setTimeout(() => {
            requestUpdateShutdown();
          }, 150);
          timer.unref?.();
        });
      }
      sendJson(res, 200, { ...result, willRestart });
    }),

    compileRoute("GET", "/api/config", ({ res, url }) => {
      const projectParam = url.searchParams.get("project")?.trim() || undefined;
      const packIdParam = url.searchParams.get("packId")?.trim() || undefined;
      if (projectParam) {
        const slug = PackSlugSchema.parse(projectParam);
        sendJson(res, 200, { ...projectConfig(slug), scope: "project", project: slug });
        return;
      }

      if (packIdParam) {
        const { kind, slug } = parsePackId(packIdParam);
        assertPackExistsInManifest(vault, kind, slug);
        const packId: PackId = makePackId(kind, slug);
        const cfg = buildMcpClientConfig(vault.vaultDir, ["--pack", packId]);
        sendJson(res, 200, {
          ...cfg,
          scope: "pack",
          packId,
          vaultDir: vault.vaultDir,
          binPath: RESOLVED_MCP_BIN,
        });
        return;
      }

      const cfg = buildMcpClientConfig(vault.vaultDir, []);
      sendJson(res, 200, {
        ...cfg,
        scope: "all",
        vaultDir: vault.vaultDir,
        binPath: RESOLVED_MCP_BIN,
      });
    }),

    compileRoute("POST", "/api/open-inbox", async ({ res }) => {
      fs.mkdirSync(vault.inboxDir, { recursive: true });
      await openDir(vault.inboxDir);
      sendJson(res, 200, { ok: true, inboxDir: vault.inboxDir });
    }),

    compileRoute("POST", "/api/shared", async ({ req, res }) => {
      const body = CreateSharedSchema.parse(await readJsonBody(req));
      const pack = vault.createSharedPack(body);
      sendJson(res, 201, { pack });
    }),

    compileRoute("PATCH", "/api/shared/:kind/:slug", async ({ req, res, params }) => {
      const kind = SharedPackKindSchema.parse(params.kind);
      const slug = PackSlugSchema.parse(params.slug);
      const body = UpdateSharedSchema.parse(await readJsonBody(req));
      const pack = vault.updateSharedPack({ kind, slug, ...body });
      sendJson(res, 200, { pack });
    }),

    compileRoute("DELETE", "/api/shared/:kind/:slug", ({ res, params }) => {
      const kind = SharedPackKindSchema.parse(params.kind);
      const slug = PackSlugSchema.parse(params.slug);
      const deleted = vault.deleteSharedPack(kind, slug);
      if (!deleted) {
        throw new HttpError(404, `Shared ${kind} "${slug}" not found`);
      }
      const dbCleaned = db.deletePackData(makePackId(kind, slug));
      sendJson(res, 200, { deleted: true, ...dbCleaned });
    }),

    compileRoute("POST", "/api/projects", async ({ req, res }) => {
      const body = CreateProjectSchema.parse(await readJsonBody(req));
      const project = vault.createProject(body);
      const indexResult = await jobs.run({ op: "index", packId: makePackId("project", project.slug) });
      sendJson(res, 201, { project, indexResult });
    }),

    compileRoute("PATCH", "/api/projects/:slug", async ({ req, res, params }) => {
      const slug = PackSlugSchema.parse(params.slug);
      const body = UpdateProjectSchema.parse(await readJsonBody(req));
      const project = vault.updateProject({ slug, ...body });
      const needsReindex =
        body.localAssets !== undefined || body.workspacePath !== undefined;
      const indexResult = needsReindex ? await jobs.run({ op: "index", packId: makePackId("project", slug) }) : undefined;
      sendJson(res, 200, {
        project,
        ...(indexResult ? { indexResult } : {}),
      });
    }),

    compileRoute("DELETE", "/api/projects/:slug", ({ res, params }) => {
      const slug = PackSlugSchema.parse(params.slug);
      const deleted = vault.deleteProject(slug);
      if (!deleted) {
        throw new HttpError(404, `Project "${slug}" not found`);
      }
      const dbCleaned = db.deletePackData(makePackId("project", slug));
      sendJson(res, 200, { deleted: true, ...dbCleaned });
    }),

    compileRoute("POST", "/api/projects/:slug/sync-workspace", async ({ req, res, params }) => {
      const slug = PackSlugSchema.parse(params.slug);
      const body = SyncWorkspaceBodySchema.parse(
        await readJsonBody(req, { allowEmpty: true }),
      );
      const manifest = vault.readManifest();
      const existing = manifest.projects[slug];
      const workspaceDir = body.workspaceDir ?? existing?.workspacePath;
      const project = vault.syncWorkspaceConfig({
        project: slug,
        ...(workspaceDir ? { workspaceDir } : {}),
        ...(body.direction ? { direction: body.direction } : {}),
      });
      const indexResult = await jobs.run({ op: "index", packId: makePackId("project", slug) });
      const configPath = project.workspacePath
        ? path.join(project.workspacePath, ".embedded-mcp.yaml")
        : null;
      sendJson(res, 200, { project, indexResult, configPath });
    }),

    compileRoute("GET", "/api/projects/:slug/config", ({ res, params }) => {
      sendJson(res, 200, projectConfig(PackSlugSchema.parse(params.slug)));
    }),

    compileRoute("GET", "/api/export", ({ res, url }) => {
      const packIdParam = url.searchParams.get("packId")?.trim() || undefined;
      const includeSharedParam = url.searchParams.get("includeShared")?.trim().toLowerCase();
      const includeMountedShared = includeSharedParam !== "false";

      if (packIdParam) {
        const { kind, slug } = parsePackId(packIdParam);
        assertPackExistsInManifest(vault, kind, slug);
      }

      const exported = exportVaultBundle(vault, {
        ...(packIdParam ? { packId: packIdParam } : {}),
        includeMountedShared,
      });
      const safeName = exported.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": exported.buffer.length,
        "Content-Disposition": `attachment; filename="${safeName}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(exported.buffer);
    }),

    compileRoute("POST", "/api/bundle/inspect", async ({ req, res }) => {
      const contentType = req.headers["content-type"] ?? "";
      let zipBuffer: Buffer;

      if (contentType.toLowerCase().includes("multipart/form-data")) {
        const files = await readMultipartUploadedFiles(req, "/api/bundle/inspect");
        if (files.length !== 1) {
          throw new HttpError(400, "Expected exactly one .zip file in multipart upload");
        }
        zipBuffer = files[0]!.content;
      } else {
        const parsed = BundleInspectJsonSchema.parse(
          await readJsonBody(req, { maxBytes: MAX_UPLOAD_BODY_LIMIT }),
        );
        zipBuffer = Buffer.from(parsed.contentBase64, "base64");
      }

      const staged = await stageInspectedBundle(vault, stagingRoot, zipBuffer);
      if (!staged) {
        throw new HttpError(
          400,
          "Uploaded .zip is not a valid Embedded Vault bundle (missing bundle.json)",
        );
      }
      sendJson(res, 200, staged);
    }),

    compileRoute("POST", "/api/bundle/import", async ({ req, res }) => {
      const body = BundleImportSchema.parse(await readJsonBody(req));
      const stagedPath = resolveSafePath(stagingRoot, `bundle-${body.bundleId}.zip`);
      if (!fs.existsSync(stagedPath)) {
        throw new HttpError(404, `Staged bundle "${body.bundleId}" not found`);
      }

      const result = await jobs.run({ op: "bundle", id: body.bundleId, options: body });
      sendJson(res, 200, result);
    }),

    compileRoute("DELETE", "/api/bundle/:bundleId", ({ res, params }) => {
      const bundleId = BundleIdSchema.parse(params.bundleId ?? "");
      const stagedPath = resolveSafePath(stagingRoot, `bundle-${bundleId}.zip`);
      fs.rmSync(stagedPath, { force: true });
      sendJson(res, 200, { discarded: true, bundleId });
    }),

    compileRoute("GET", "/api/packs/:packId/assets", async ({ req, res, params, url }) => {
      const { kind, slug } = parsePackId(params.packId ?? "");
      assertPackExistsInManifest(vault, kind, slug);
      const packId = makePackId(kind, slug);
      const categoryParam = url.searchParams.get("category")?.trim() || undefined;
      const category = categoryParam ? AssetCategorySchema.parse(categoryParam) : undefined;

      const routeKey = `packAssets|${packId}|${category ?? ""}`;
      const versionKey = `${getManifestStatKey(vault)}|${db.getChangeVersion()}`;
      const cached = getCachedApiResponse(routeKey, versionKey);
      if (cached) {
        await sendCachedPayload(req, res, cached, "application/json; charset=utf-8");
        return;
      }

      const rawAssets = db.listAssets({ packIds: [packId], category });
      const confirmed = new Map(db.listConfirmed([packId]).map(row => [row.id, row.values]));
      const countsByAsset = db.listPackAssetCounts(packId);
      const assets = rawAssets.map((asset) => {
        const counts = countsByAsset[asset.id] ?? {
          symbols: 0,
          registers: 0,
          noteSections: 0,
        };
        return {
          ...asset,
          metadata: confirmed.get(asset.id),
          symbolCount: counts.symbols,
          registerCount: counts.registers,
          noteSectionCount: counts.noteSections,
        };
      });
      const examples = db.listExamples({ packIds: [packId], limit: 200 });
      const entry = setCachedApiResponse(routeKey, versionKey, { packId, assets, examples });
      await sendCachedPayload(req, res, entry, "application/json; charset=utf-8");
    }),

    compileRoute("GET", "/api/assets/content", ({ res, url }) => {
      const rawPackId = url.searchParams.get("packId")?.trim() ?? "";
      const relPath = url.searchParams.get("relPath")?.trim() ?? "";
      if (!rawPackId || !relPath) {
        throw new HttpError(400, "Query parameters packId and relPath are required");
      }
      const packId = PackIdSchema.parse(rawPackId);
      const asset = db.getAssetByPath(packId, relPath);
      if (!asset) {
        throw new HttpError(404, `Asset "${relPath}" not found in "${packId}"`);
      }
      try {
        verifyAssetFileSafe(vault, asset);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/missing on disk/i.test(msg)) {
          throw new HttpError(404, msg);
        }
        throw new HttpError(403, msg);
      }

      const preview = readAssetPreview(asset.absPath, asset.category);
      const symbols = db.listSymbolsByAsset(asset.id);
      const registers = db.listRegistersByAsset(asset.id);
      const noteSections = db.listNoteSectionsByAsset(asset.id);
      sendJson(res, 200, {
        asset,
        ...preview,
        symbols,
        registers,
        noteSections,
      });
    }),

    compileRoute("PUT", "/api/packs/:packId/notes", async ({ req, res, params }) => {
      const { kind, slug } = parsePackId(params.packId ?? "");
      assertPackExistsInManifest(vault, kind, slug);
      const body = UpsertNoteSchema.parse(await readJsonBody(req));
      const result = await jobs.run({ op: "note", input: {
        kind,
        slug,
        relPath: body.relPath,
        content: body.content,
        mode: "overwrite",
        allowEmpty: true,
      } });
      sendJson(res, 200, result);
    }),

    compileRoute("POST", "/api/assets/reclassify", async ({ req, res }) => {
      const body = ReclassifyAssetSchema.parse(await readJsonBody(req));
      const result = await jobs.run({ op: "move", input: body });
      sendJson(res, 200, result);
    }),

    compileRoute("DELETE", "/api/assets", async ({ req, res }) => {
      const body = DeleteAssetSchema.parse(await readJsonBody(req));
      const result = await jobs.run({ op: "delete", input: body });
      if (!result || typeof result !== "object" || !("deleted" in result) || !result.deleted) {
        throw new HttpError(404, `Asset "${body.relPath}" not found in "${body.packId}"`);
      }
      sendJson(res, 200, result);
    }),

    compileRoute("GET", "/api/index/status", ({ res }) => sendJson(res, 200, jobs.status())),
    compileRoute("POST", "/api/index", async ({ req, res }) => {
      const body = ReindexSchema.parse(await readJsonBody(req, { allowEmpty: true }));
      if (body.packId) {
        const { kind, slug } = parsePackId(body.packId);
        assertPackExistsInManifest(vault, kind, slug);
      }
      const result = await jobs.run({ op: "index", ...body });
      sendJson(res, 200, result);
    }),

    compileRoute("POST", "/api/query", async ({ req, res }) => {
      const body = QueryBodySchema.parse(await readJsonBody(req));
      const runner = Object.hasOwn(TOOL_DISPATCH, body.tool)
        ? TOOL_DISPATCH[body.tool as VaultToolName]
        : undefined;
      if (!runner) {
        throw new HttpError(
          400,
          `Unknown tool "${body.tool}". Available: ${Object.keys(TOOL_DISPATCH).join(", ")}`,
        );
      }
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      const run = () => runner(queryService, body.params ?? {}, controller.signal);
      const result = await (body.tool === "vault_save_note" ? jobs.serialize(run) : run());
      sendJson(res, 200, result);
    }),
  ];

  const allowRemoteHost = process.env.EMB_ALLOW_REMOTE_PANEL === "1";
  const remoteAuthToken = allowRemoteHost ? (process.env.EMB_PANEL_TOKEN ?? "").trim() : "";

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      assertLocalRequestSecurity(req, method, allowRemoteHost);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (method === "POST" && url.pathname === "/api/internal/shutdown" && shutdownToken) {
        const provided = String(req.headers["x-shutdown-token"] ?? "");
        const expectedBuf = Buffer.from(shutdownToken, "utf8");
        const providedBuf = Buffer.from(provided, "utf8");
        if (
          expectedBuf.length !== providedBuf.length ||
          !crypto.timingSafeEqual(expectedBuf, providedBuf)
        ) {
          throw new HttpError(403, "Invalid shutdown token");
        }
        sendJson(res, 200, { ok: true });
        setImmediate(() => {
          process.emit("SIGTERM" as NodeJS.Signals);
        });
        return;
      }

      if (allowRemoteHost && url.pathname.startsWith("/api/")) {
        if (!remoteAuthToken) {
          throw new HttpError(403, "Remote panel access requires EMB_PANEL_TOKEN");
        }
        const authHeader = String(req.headers.authorization ?? "");
        const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const expectedBuf = Buffer.from(remoteAuthToken, "utf8");
        const providedBuf = Buffer.from(provided, "utf8");
        if (
          expectedBuf.length !== providedBuf.length ||
          !crypto.timingSafeEqual(expectedBuf, providedBuf)
        ) {
          throw new HttpError(401, "Missing or invalid Bearer token");
        }
      }

      if (method === "GET" && !url.pathname.startsWith("/api/")) {
        const staticMeta = STATIC_ASSETS[url.pathname];
        if (!staticMeta) {
          sendJson(res, 404, { error: "Not found" });
          return;
        }
        const fileAbs = path.join(publicDir, staticMeta.file);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(fileAbs);
        } catch {
          sendJson(res, 404, { error: `Static asset missing: ${staticMeta.file}` });
          return;
        }
        if (!stat.isFile()) {
          sendJson(res, 404, { error: `Static asset missing: ${staticMeta.file}` });
          return;
        }
        let cached = staticCache.get(fileAbs);
        if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
          const safeFileAbs = resolveSafePath(publicDir, staticMeta.file);
          const raw = fs.readFileSync(safeFileAbs);
          cached = {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            raw,
            gzip: zlib.gzipSync(raw),
            etag: createEtag(raw),
            contentType: staticMeta.mime,
          };
          staticCache.set(fileAbs, cached);
        }
        await sendCachedPayload(req, res, cached, cached.contentType);
        return;
      }

      const match = matchRoute(routes, method, url.pathname);
      if (!match) {
        sendJson(res, 404, { error: `Route not found: ${method} ${url.pathname}` });
        return;
      }

      const serve = () => {
        if (!req.destroyed || req.complete) return match.route.handler({ req, res, url, params: match.params });
      };
      if (
        url.pathname === "/api/query" ||
        url.pathname === "/api/open-inbox" ||
        url.pathname === "/api/update/apply" ||
        (method === "GET" && url.pathname !== "/api/export")
      ) {
        await serve();
      } else {
        if (method !== "GET" && method !== "HEAD") {
          const isBundleInspect = url.pathname === "/api/bundle/inspect";
          if (!isBundleInspect) {
            assertJsonContentType(req);
          }
          const maxBytes = isBundleInspect ? MAX_UPLOAD_BODY_LIMIT : DEFAULT_JSON_BODY_LIMIT;
          preReadBodies.set(req, await readBodyWithLimit(req, maxBytes));
        }
        await jobs.serialize(serve);
      }
    } catch (err) {
      if (!res.headersSent) {
        sendError(res, err);
      } else {
        res.end();
      }
    }
  });

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
      server.closeAllConnections?.();
    });
    await Promise.all([jobs.close(), pdf.close()]);
  };

  return { server, close };
}

export async function startPanelServer(
  opts: StartPanelServerOptions = {},
): Promise<StartedPanelServer> {
  const host = opts.host ?? "127.0.0.1";
  if (!isLoopbackBindHost(host)) {
    if (process.env.EMB_ALLOW_REMOTE_PANEL !== "1") {
      throw new Error(
        `Refusing to bind unauthenticated panel server to non-loopback host "${host}". Set EMB_ALLOW_REMOTE_PANEL=1 and EMB_PANEL_TOKEN to override.`,
      );
    }
    const remoteToken = (process.env.EMB_PANEL_TOKEN ?? "").trim();
    if (remoteToken.length < 16) {
      throw new Error(
        `Refusing to bind remote panel server to "${host}" without a strong EMB_PANEL_TOKEN (>= 16 chars).`,
      );
    }
  }
  const port = opts.port ?? 4173;
  const vault =
    opts.vault ??
    new VaultManager(opts.vaultDir ?? (process.env.EMB_VAULT_DIR || undefined));
  vault.ensureLayout();
  const db = new VaultDb(vault.dbPath);

  let closedDb = false;
  const closeDbOnce = (): void => {
    if (!closedDb) {
      closedDb = true;
      db.close();
    }
  };

  try {
    const handle = createPanelServer({
      vault,
      db,
      publicDir: opts.publicDir,
      openDir: opts.openDir,
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        handle.server.off("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        handle.server.off("error", onError);
        resolve();
      };
      handle.server.once("error", onError);
      handle.server.once("listening", onListening);
      handle.server.listen(port, host);
    });

    const addr = handle.server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    const urlHost = host.includes(":") ? `[${host}]` : host;
    const url = `http://${urlHost}:${actualPort}`;

    const close = async (): Promise<void> => {
      try {
        await handle.close();
      } finally {
        closeDbOnce();
      }
    };

    return {
      server: handle.server,
      url,
      port: actualPort,
      vaultDir: vault.vaultDir,
      close,
    };
  } catch (err) {
    closeDbOnce();
    throw err;
  }
}
