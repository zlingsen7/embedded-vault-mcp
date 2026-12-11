import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { SymbolKindSchema } from "../domain/types.js";
import { VaultDb } from "../storage/db.js";
import { VaultManager } from "../vault/layout.js";
import { QueryScopeOverride, QueryService } from "./query_service.js";

export const MCP_SERVER_INSTRUCTIONS = [
  "Embedded Knowledge Vault MCP (scoped & anti-bloat).",
  "1. Call get_platform_overview first for active scope, mounted packs, peripherals, note headings, and PDF paths.",
  "2. Use lookup_symbol for C/C++ functions, structs, enums, and macros (returns line refs, not full files).",
  "3. Use lookup_register for CMSIS-SVD peripherals, register offsets, and bit fields.",
  "4. Use search_examples for L2 example cards (no code) and get_board_notes for pinout/errata notes.",
  "5. Use search_code for regex/literal matches, then read_source (<packId>:<relPath> or symbol) for bounded line-numbered slices.",
  "6. For PDFs (datasheets, manuals, schematics, errata), pass absPath from get_platform_overview to pdf-mcp.",
  "7. Shared packs are read-only; use save_project_note for pinouts/pitfalls in the active private project's notes/.",
].join("\n");

export interface EmbeddedMcpServerOptions {
  vault: VaultManager;
  db: VaultDb;
  defaultScope?: QueryScopeOverride;
}

export interface ParsedMcpCliOptions {
  vaultDir?: string;
  defaultScope: QueryScopeOverride;
  helpRequested: boolean;
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
} as const;

const WRITE_NOTE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
} as const;

export function createEmbeddedMcpServer(opts: EmbeddedMcpServerOptions): McpServer {
  const server = new McpServer(
    { name: "embedded-vault-mcp", version: "0.1.0" },
    { instructions: MCP_SERVER_INSTRUCTIONS },
  );

  const queryService = new QueryService(opts.vault, opts.db, opts.defaultScope);

  server.registerTool(
    "get_platform_overview",
    {
      description:
        "Mounted packs, counts, peripherals, note outline, and PDF absPaths for pdf-mcp.",
      inputSchema: {
        project: z.string().optional(),
        packId: z.string().optional(),
        workspaceDir: z.string().optional(),
        pdfQuery: z.string().optional().describe("Filter PDFs when >15"),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const res = queryService.getPlatformOverview(args);
      return { content: [{ type: "text", text: res.text }] };
    },
  );

  server.registerTool(
    "lookup_symbol",
    {
      description: "Find C/C++ symbols (exact + FTS5) with line refs and concise previews.",
      inputSchema: {
        query: z.string().min(1),
        kind: SymbolKindSchema.optional(),
        peripheral: z.string().optional(),
        project: z.string().optional(),
        packId: z.string().optional(),
        limit: z.number().int().min(1).max(10).optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const res = queryService.lookupSymbol(args);
      return { content: [{ type: "text", text: res.text }] };
    },
  );

  server.registerTool(
    "lookup_register",
    {
      description: "Query SVD peripherals, register tables, or exact bit-field tables.",
      inputSchema: {
        peripheral: z.string().optional(),
        register: z.string().optional().describe("Exact register name"),
        query: z.string().optional().describe("FTS5 register/field query"),
        project: z.string().optional(),
        packId: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const res = queryService.lookupRegister(args);
      return { content: [{ type: "text", text: res.text }] };
    },
  );

  server.registerTool(
    "search_examples",
    {
      description: "Search examples as L2 summary cards only (no full source code).",
      inputSchema: {
        query: z.string().optional(),
        peripheral: z.string().optional(),
        project: z.string().optional(),
        packId: z.string().optional(),
        limit: z.number().int().min(1).max(10).optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const res = queryService.searchExamples(args);
      return { content: [{ type: "text", text: res.text }] };
    },
  );

  server.registerTool(
    "read_source",
    {
      description:
        "Read bounded, line-numbered lines from an in-scope ref (<packId>:<relPath> or symbol).",
      inputSchema: {
        ref: z.string().min(1).describe("<packId>:<relPath> or unique relPath"),
        symbol: z.string().optional().describe("Jump to symbol lines"),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
        maxLines: z.number().int().min(1).max(150).optional(),
        stripLicense: z.boolean().optional(),
        project: z.string().optional(),
        packId: z.string().optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const res = queryService.readSource(args);
      return { content: [{ type: "text", text: res.text }] };
    },
  );

  server.registerTool(
    "search_code",
    {
      description: "Search indexed SDK/example files by regex or literal match with 1-line context.",
      inputSchema: {
        pattern: z.string().min(1),
        scope: z.enum(["sdk", "example", "all"]).optional(),
        peripheral: z.string().optional(),
        project: z.string().optional(),
        packId: z.string().optional(),
        limit: z.number().int().min(1).max(30).optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const res = queryService.searchCode(args);
      return { content: [{ type: "text", text: res.text }] };
    },
  );

  server.registerTool(
    "get_board_notes",
    {
      description: "Search board/pack notes by topic (private first) or omit topic for TOC.",
      inputSchema: {
        topic: z.string().optional(),
        project: z.string().optional(),
        packId: z.string().optional(),
        limit: z.number().int().min(1).max(20).optional(),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      const res = queryService.getBoardNotes(args);
      return { content: [{ type: "text", text: res.text }] };
    },
  );

  server.registerTool(
    "save_project_note",
    {
      description:
        "Save or append a Markdown/CSV/TXT note inside the active private project's notes/ only (shared packs are read-only).",
      inputSchema: {
        relPath: z.string().min(1).describe("Path under notes/"),
        content: z.string().min(1),
        mode: z.enum(["overwrite", "append"]).optional(),
        heading: z.string().optional(),
        project: z.string().optional(),
      },
      annotations: WRITE_NOTE_ANNOTATIONS,
    },
    async (args) => {
      const res = queryService.saveProjectNote(args);
      return { content: [{ type: "text", text: res.text }] };
    },
  );

  return server;
}

export async function startStdioMcpServer(opts: EmbeddedMcpServerOptions): Promise<McpServer> {
  const server = createEmbeddedMcpServer(opts);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

export function parseMcpCliOptions(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedMcpCliOptions {
  let vaultDir: string | undefined;
  let project: string | undefined;
  let workspaceDir: string | undefined;
  let packId: string | undefined;
  let helpRequested = false;

  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx];
    if (!arg) {
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      helpRequested = true;
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const readValue = (): string => {
      if (eqIdx !== -1) {
        return arg.slice(eqIdx + 1);
      }
      const next = argv[idx + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing value for ${flag}`);
      }
      idx += 1;
      return next;
    };

    switch (flag) {
      case "--vault":
        vaultDir = readValue();
        break;
      case "--project":
        project = readValue();
        break;
      case "--workspace":
        workspaceDir = readValue();
        break;
      case "--pack":
        packId = readValue();
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    vaultDir: vaultDir ?? (env.EMB_VAULT_DIR || undefined),
    defaultScope: {
      ...(project || env.EMB_PROJECT ? { project: project || env.EMB_PROJECT } : {}),
      ...(workspaceDir || env.EMB_WORKSPACE
        ? { workspaceDir: workspaceDir || env.EMB_WORKSPACE }
        : {}),
      ...(packId || env.EMB_PACK ? { packId: packId || env.EMB_PACK } : {}),
    },
    helpRequested,
  };
}

export async function runStdioMcpFromArgs(argv: readonly string[]): Promise<void> {
  const parsed = parseMcpCliOptions(argv);
  if (parsed.helpRequested) {
    process.stderr.write(
      "Usage: emb-vault-mcp [--vault <dir>] [--project <slug>] [--workspace <dir>] [--pack <packId>]\n",
    );
    return;
  }

  const vault = new VaultManager(parsed.vaultDir);
  vault.ensureLayout();
  const db = new VaultDb(vault.dbPath);

  let closed = false;
  const closeDb = (): void => {
    if (!closed) {
      closed = true;
      db.close();
    }
  };

  try {
    const server = await startStdioMcpServer({
      vault,
      db,
      defaultScope: parsed.defaultScope,
    });

    server.server.onclose = () => {
      closeDb();
    };

    const shutdown = async (): Promise<void> => {
      try {
        await server.close();
      } finally {
        closeDb();
      }
      process.exit(0);
    };

    process.once("SIGINT", () => {
      void shutdown();
    });
    process.once("SIGTERM", () => {
      void shutdown();
    });
  } catch (err) {
    closeDb();
    throw err;
  }
}
