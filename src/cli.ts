#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import {
  AssetCategorySchema,
  PackKindSchema,
  PackSlugSchema,
  PdfSubtypeSchema,
  makePackId,
  parsePackId,
} from "./domain/types.js";
import {
  copyAssetIntoPack,
  ensureVaultPack,
  executeCleanIngestPlan,
} from "./clean/ingest_plan.js";
import {
  formatPdfInspectText,
  inspectPdf,
  readPdfPages,
  searchPdf,
} from "./clean/pdf_extract.js";
import { formatScanReportText, scanRawSource } from "./clean/scanner.js";
import { buildAllMcpClientConfigs, runVaultSetup } from "./clean/setup.js";
import { VaultIndexer } from "./indexers/indexer.js";
import { runStdioMcpFromArgs } from "./mcp/server.js";
import { startPanelServer } from "./panel/server.js";
import { VaultDb } from "./storage/db.js";
import {
  ConflictStrategySchema,
  exportVaultBundle,
  importVaultBundle,
} from "./vault/bundle.js";
import { VaultManager } from "./vault/layout.js";

function printUsage(stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(
    [
      "Usage: emb-vault <command> [options]",
      "",
      "AI Cleaning & Quick Setup:",
      "  setup       [--vault <dir>] [--home <dir>] [--claude-only|--codex-only]",
      "  scan        [path] [--vault <dir>] [--extract-to <dir>] [--no-extract] [--json]",
      "  extract-pdf <file.pdf> [--pages <1-5,12>] [--search <query>] [--limit <n>] [--json]",
      "  ingest      <plan.json|-> [--vault <dir>] [--archive-inbox] [--json]",
      "  pack        ensure|list [options]",
      "  put         --pack <kind:slug> --category <cat> --source <path> [--rel <subRel>] [--replace]",
      "  project     create|mount|list [options]",
      "  mcp-config  [--vault <dir>] [--project <slug>] [--pack <packId>] [--client all|claude|codex|json]",
      "",
      "Core Vault & Server:",
      "  mcp         [--vault <dir>] [--project <slug>] [--workspace <dir>] [--pack <packId>]",
      "  index       [--vault <dir>] [--pack <packId>] [--force]",
      "  status      [--vault <dir>]",
      "  panel       [--vault <dir>] [--port 4173] [--host 127.0.0.1]",
      "  export      [--vault <dir>] [--pack <packId>] [--no-shared] [-o|--out <file.zip>]",
      "  import      <file.zip> [--vault <dir>] [--conflict merge|skip|overwrite]",
      "",
    ].join("\n"),
  );
}

function parseOpts<T extends ParseArgsOptionsConfig>(
  argv: readonly string[],
  options: T,
  allowPositionals = false,
) {
  return parseArgs({
    args: [...argv],
    options: { help: { type: "boolean", short: "h" }, ...options },
    allowPositionals,
    strict: true,
  });
}

function resolveVaultDir(flag?: string): string | undefined {
  return flag ?? (process.env.EMB_VAULT_DIR || undefined);
}

function splitCsv(raw?: string | string[]): string[] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.flatMap((item) => item.split(",").map((s) => s.trim()).filter(Boolean));
}

function parsePositiveIntFlag(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${name} "${raw}" (expected a positive integer)`);
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`Invalid ${name} "${raw}" (expected a positive integer)`);
  }
  return n;
}

function runIndexCommand(argv: readonly string[]): void {
  const { values } = parseOpts(argv, {
    vault: { type: "string" },
    pack: { type: "string" },
    force: { type: "boolean" },
  });
  if (values.help) {
    console.log("Usage: emb-vault index [--vault <dir>] [--pack <packId>] [--force]");
    return;
  }

  const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
  vault.ensureLayout();
  const db = new VaultDb(vault.dbPath);
  try {
    const indexer = new VaultIndexer(vault, db);
    const force = Boolean(values.force);
    const packArg = values.pack as string | undefined;
    if (packArg) {
      const { kind, slug } = parsePackId(packArg);
      const res = indexer.indexPack(kind, slug, { force });
      console.log(
        `Indexed ${res.packId}: ${res.indexedAssets} indexed, ${res.skippedAssets} skipped, ${res.removedAssets} removed (${res.symbolsIndexed} symbols, ${res.registersIndexed} registers, ${res.examplesIndexed} examples, ${res.noteSectionsIndexed} note sections).`,
      );
      for (const w of res.warnings) console.warn(`Warning: ${w}`);
      return;
    }
    const res = indexer.indexAll({ force });
    console.log(
      `Indexed ${res.packs.length} pack(s): ${res.totalIndexedAssets} indexed, ${res.totalSkippedAssets} skipped, ${res.totalRemovedAssets} removed.`,
    );
    for (const p of res.packs) {
      console.log(
        `- ${p.packId}: +${p.indexedAssets} / ~${p.skippedAssets} / -${p.removedAssets} (sym=${p.symbolsIndexed}, reg=${p.registersIndexed}, ex=${p.examplesIndexed}, notes=${p.noteSectionsIndexed})`,
      );
    }
    for (const w of res.warnings) console.warn(`Warning: ${w}`);
  } finally {
    db.close();
  }
}

function requireExistingVault(vault: VaultManager): ReturnType<VaultManager["readManifest"]> {
  const manifest = vault.readExistingManifest();
  if (!manifest) {
    throw new Error(
      `Vault not initialized at "${vault.vaultDir}". Run "emb-vault setup" first or check --vault.`,
    );
  }
  return manifest;
}

function runStatusCommand(argv: readonly string[]): void {
  const { values } = parseOpts(argv, { vault: { type: "string" } });
  if (values.help) {
    console.log("Usage: emb-vault status [--vault <dir>]");
    return;
  }
  const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
  const manifest = requireExistingVault(vault);
  const db = new VaultDb(vault.dbPath);
  try {
    const stats = db.getStats();
    console.log(`Vault: ${vault.vaultDir}`);
    console.log(`Inbox: ${vault.inboxDir}`);
    console.log(
      `Packs: ${Object.keys(manifest.chips).length} chip(s), ${Object.keys(manifest.components).length} component(s), ${Object.keys(manifest.boards).length} board(s), ${Object.keys(manifest.projects).length} project(s)`,
    );
    console.log(
      `Indexed totals: ${stats.assets} assets, ${stats.symbols} symbols, ${stats.registers} registers, ${stats.examples} examples, ${stats.noteSections} note sections`,
    );
    for (const [packId, p] of Object.entries(stats.packs).sort((a, b) => a[0].localeCompare(b[0]))) {
      console.log(
        `- ${packId}: assets=${p.assets}, symbols=${p.symbols}, registers=${p.registers}, examples=${p.examples}, notes=${p.noteSections}`,
      );
    }
  } finally {
    db.close();
  }
}

async function runPanelCommand(argv: readonly string[]): Promise<void> {
  const { values } = parseOpts(argv, {
    vault: { type: "string" },
    port: { type: "string" },
    host: { type: "string" },
  });
  if (values.help) {
    console.log("Usage: emb-vault panel [--vault <dir>] [--port 4173] [--host 127.0.0.1]");
    return;
  }
  let port = 4173;
  if (values.port !== undefined) {
    port = Number.parseInt(values.port as string, 10);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid port "${values.port}"`);
    }
  }
  const started = await startPanelServer({
    vaultDir: resolveVaultDir(values.vault as string | undefined),
    host: (values.host as string | undefined) ?? "127.0.0.1",
    port,
  });
  console.log(`Embedded Vault Panel listening at ${started.url}`);
  console.log(`Vault: ${started.vaultDir}`);
  console.log("Press Ctrl+C to stop.");

  await new Promise<void>((resolve) => {
    let closing = false;
    const shutdown = (): void => {
      if (closing) return;
      closing = true;
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void started.close().finally(resolve);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}

function runExportCommand(argv: readonly string[]): void {
  const { values } = parseOpts(argv, {
    vault: { type: "string" },
    pack: { type: "string" },
    "no-shared": { type: "boolean" },
    out: { type: "string", short: "o" },
  });
  if (values.help) {
    console.log("Usage: emb-vault export [--vault <dir>] [--pack <packId>] [--no-shared] [-o|--out <file.zip>]");
    return;
  }
  const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
  requireExistingVault(vault);
  const packArg = values.pack as string | undefined;
  const result = exportVaultBundle(vault, {
    ...(packArg ? { packId: packArg } : {}),
    includeMountedShared: !values["no-shared"],
  });
  const outPath = path.resolve((values.out as string | undefined) ?? path.join(process.cwd(), result.filename));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, result.buffer);
  console.log(
    `Exported ${result.summary.packCount} pack(s), ${result.summary.fileCount} file(s) (${result.summary.totalBytes} bytes) to ${outPath}`,
  );
  for (const w of result.warnings) console.warn(`Warning: ${w}`);
}

async function runImportCommand(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseOpts(
    argv,
    { vault: { type: "string" }, conflict: { type: "string" } },
    true,
  );
  if (values.help) {
    console.log("Usage: emb-vault import <file.zip> [--vault <dir>] [--conflict merge|skip|overwrite]");
    return;
  }
  const [fileArg, extra] = positionals;
  if (extra) throw new Error(`Unexpected argument: ${extra}`);
  if (!fileArg) throw new Error("Missing bundle .zip file path");

  const conflictStrategy = ConflictStrategySchema.parse((values.conflict as string | undefined) ?? "merge");
  const bundlePath = path.resolve(fileArg);
  if (!fs.existsSync(bundlePath) || !fs.statSync(bundlePath).isFile()) {
    throw new Error(`Bundle file not found: "${bundlePath}"`);
  }

  const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
  vault.ensureLayout();
  const db = new VaultDb(vault.dbPath);
  try {
    const res = await importVaultBundle(fs.readFileSync(bundlePath), vault, db, { conflictStrategy });
    console.log(
      `Imported ${res.importedPacks.length} pack(s) (${res.filesImported} file(s)), skipped ${res.skippedPacks.length} pack(s).`,
    );
    for (const id of res.importedPacks) console.log(`+ ${id}`);
    for (const id of res.skippedPacks) console.log(`~ ${id} (skipped)`);
    for (const w of res.warnings) console.warn(`Warning: ${w}`);
  } finally {
    db.close();
  }
}

async function runScanCommand(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseOpts(
    argv,
    {
      vault: { type: "string" },
      "extract-to": { type: "string" },
      "no-extract": { type: "boolean" },
      json: { type: "boolean" },
    },
    true,
  );
  if (values.help) {
    console.log("Usage: emb-vault scan [path] [--vault <dir>] [--extract-to <dir>] [--no-extract] [--json]");
    return;
  }
  let targetPath = positionals[0];
  if (positionals[1]) throw new Error(`Unexpected argument: ${positionals[1]}`);
  if (!targetPath) {
    const defaultVault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
    defaultVault.ensureLayout();
    targetPath = defaultVault.inboxDir;
  }
  const report = await scanRawSource(targetPath, {
    extractArchives: !values["no-extract"],
    extractDir: values["extract-to"] as string | undefined,
  });
  console.log(values.json ? JSON.stringify(report, null, 2) : formatScanReportText(report));
}

async function runExtractPdfCommand(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseOpts(
    argv,
    {
      pages: { type: "string" },
      search: { type: "string" },
      limit: { type: "string" },
      "max-chars": { type: "string" },
      json: { type: "boolean" },
    },
    true,
  );
  if (values.help) {
    console.log(
      "Usage: emb-vault extract-pdf <file.pdf> [--pages <1-5,12>] [--search <query>] [--limit <n>] [--max-chars <n>] [--json]",
    );
    return;
  }
  const pdfPath = positionals[0];
  if (positionals[1]) throw new Error(`Unexpected argument: ${positionals[1]}`);
  if (!pdfPath) throw new Error("Missing PDF file path");

  const limit = parsePositiveIntFlag("--limit", values.limit as string | undefined);
  const maxChars = parsePositiveIntFlag("--max-chars", values["max-chars"] as string | undefined);

  if (values.search !== undefined) {
    const res = await searchPdf(pdfPath, values.search as string, { limit });
    if (values.json) return console.log(JSON.stringify(res, null, 2));
    console.log(
      `PDF 搜索 "${res.query}"（共 ${res.pageCount} 页，命中 ${res.matches.length} 处${res.truncated ? "，已截断" : ""}）:`,
    );
    for (const m of res.matches) console.log(`- [p.${m.page}] ${m.snippet}`);
    return;
  }

  if (values.pages !== undefined) {
    const res = await readPdfPages(pdfPath, values.pages as string, { maxChars });
    if (values.json) return console.log(JSON.stringify(res, null, 2));
    for (const p of res.pages) {
      console.log(`=== 第 ${p.page} / ${res.pageCount} 页 ===`);
      console.log(p.text || "(无文本)");
      console.log("");
    }
    return;
  }

  const info = await inspectPdf(pdfPath);
  console.log(values.json ? JSON.stringify(info, null, 2) : formatPdfInspectText(info));
}

function runIngestCommand(argv: readonly string[]): void {
  const { values, positionals } = parseOpts(
    argv,
    {
      vault: { type: "string" },
      "archive-inbox": { type: "boolean" },
      json: { type: "boolean" },
    },
    true,
  );
  if (values.help) {
    console.log("Usage: emb-vault ingest <plan.json|-> [--vault <dir>] [--archive-inbox] [--json]");
    return;
  }
  const planArg = positionals[0];
  if (positionals[1]) throw new Error(`Unexpected argument: ${positionals[1]}`);
  if (!planArg) throw new Error("Missing ingest plan JSON path (or '-' for stdin)");

  let rawText: string;
  let baseDir = process.cwd();
  if (planArg === "-") {
    rawText = fs.readFileSync(0, "utf8");
  } else {
    const planAbs = path.resolve(planArg);
    if (!fs.existsSync(planAbs)) throw new Error(`Ingest plan file not found: "${planAbs}"`);
    rawText = fs.readFileSync(planAbs, "utf8");
    baseDir = path.dirname(planAbs);
  }

  const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
  vault.ensureLayout();
  const db = new VaultDb(vault.dbPath);
  try {
    const result = executeCleanIngestPlan(vault, db, JSON.parse(rawText) as unknown, {
      baseDir,
      archiveInbox: Boolean(values["archive-inbox"]),
    });
    if (values.json) return console.log(JSON.stringify(result, null, 2));
    console.log(
      `入库完成：处理 ${result.packs.length} 个资料包，${result.projects.length} 个项目${result.archived.length ? `，归档 ${result.archived.length} 项到收件箱 _done` : ""}。`,
    );
    for (const p of result.packs) {
      console.log(
        `- ${p.packId} (${p.created ? "新建" : "更新"}): 清洗笔记=${p.notesWritten}, 复制文件=${p.filesCopied}, 跳过相同=${p.filesSkipped}${p.filesConflicted ? `, 冲突跳过=${p.filesConflicted}` : ""}, 索引(符号=${p.indexResult.symbolsIndexed}, 寄存器=${p.indexResult.registersIndexed}, 例程=${p.indexResult.examplesIndexed}, 笔记节=${p.indexResult.noteSectionsIndexed})`,
      );
    }
    for (const proj of result.projects) {
      console.log(
        `- project:${proj.slug} (${proj.created ? "新建" : "更新"})${proj.syncedWorkspace ? ` -> synced ${proj.syncedWorkspace}` : ""}`,
      );
    }
    for (const item of result.archived) {
      console.log(`- 已归档: ${path.basename(item.from)} -> ${item.to}`);
    }
    for (const w of result.warnings) console.warn(`Warning: ${w}`);
  } finally {
    db.close();
  }
}

function runPackCommand(argv: readonly string[]): void {
  const [sub, ...rest] = argv;
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      [
        "Usage:",
        "  emb-vault pack ensure --kind chip|component|board|project --slug <slug> --name <name> [--desc <text>] [--vault <dir>]",
        "  emb-vault pack list [--vault <dir>] [--json]",
      ].join("\n"),
    );
    return;
  }

  if (sub === "list") {
    const { values } = parseOpts(rest, { vault: { type: "string" }, json: { type: "boolean" } });
    if (values.help) {
      console.log("Usage: emb-vault pack list [--vault <dir>] [--json]");
      return;
    }
    const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
    const manifest = requireExistingVault(vault);
    if (values.json) return console.log(JSON.stringify(manifest, null, 2));
    for (const [label, bucket] of [
      ["Chips", manifest.chips],
      ["Components", manifest.components],
      ["Boards", manifest.boards],
      ["Projects", manifest.projects],
    ] as const) {
      const keys = Object.keys(bucket).sort();
      console.log(`${label} (${keys.length}):`);
      for (const k of keys) {
        const e = bucket[k]!;
        console.log(`  - ${k}: ${e.name}${e.description ? ` — ${e.description}` : ""}`);
      }
    }
    return;
  }

  if (sub === "ensure") {
    const { values } = parseOpts(rest, {
      vault: { type: "string" },
      kind: { type: "string" },
      slug: { type: "string" },
      name: { type: "string" },
      desc: { type: "string" },
      description: { type: "string" },
    });
    if (values.help) {
      console.log(
        "Usage: emb-vault pack ensure --kind chip|component|board|project --slug <slug> --name <name> [--desc <text>] [--vault <dir>]",
      );
      return;
    }
    if (!values.kind || !values.slug || !values.name) {
      throw new Error("Required options: --kind, --slug, --name");
    }
    const desc = (values.desc ?? values.description) as string | undefined;
    const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
    const res = ensureVaultPack(vault, {
      kind: PackKindSchema.parse(values.kind),
      slug: PackSlugSchema.parse(values.slug),
      name: values.name as string,
      ...(desc !== undefined ? { description: desc } : {}),
    });
    console.log(`${res.created ? "Created" : "Updated"} ${res.packId}`);
    return;
  }

  throw new Error(`Unknown pack subcommand: ${sub}`);
}

function runPutCommand(argv: readonly string[]): void {
  const { values } = parseOpts(argv, {
    vault: { type: "string" },
    pack: { type: "string" },
    category: { type: "string" },
    source: { type: "string" },
    rel: { type: "string" },
    "pdf-subtype": { type: "string" },
    replace: { type: "boolean" },
  });
  if (values.help) {
    console.log(
      "Usage: emb-vault put --pack <kind:slug> --category note|sdk|svd|example|pdf --source <path> [--rel <subRel>] [--pdf-subtype <subtype>] [--replace] [--vault <dir>]",
    );
    return;
  }
  if (!values.pack || !values.category || !values.source) {
    throw new Error("Required options: --pack, --category, --source");
  }
  const { kind, slug } = parsePackId(values.pack as string);
  const category = AssetCategorySchema.parse(values.category);
  const pdfSubtype = values["pdf-subtype"] ? PdfSubtypeSchema.parse(values["pdf-subtype"]) : undefined;

  const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
  vault.ensureLayout();
  const db = new VaultDb(vault.dbPath);
  try {
    const res = copyAssetIntoPack(vault, db, {
      kind,
      slug,
      entry: {
        source: values.source as string,
        category,
        ...(values.rel ? { targetRel: values.rel as string } : {}),
        ...(pdfSubtype ? { pdfSubtype } : {}),
        replace: Boolean(values.replace),
      },
    });
    console.log(
      `Put into ${makePackId(kind, slug)} (${category}): copied=${res.copied}, skipped=${res.skipped}, conflicted=${res.conflicted}`,
    );
    for (const w of res.warnings) console.warn(`Warning: ${w}`);
  } finally {
    db.close();
  }
}

function runProjectCommand(argv: readonly string[]): void {
  const [sub, ...rest] = argv;
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      [
        "Usage:",
        "  emb-vault project create <slug> --name <name> [--desc <text>] [--chips a,b] [--components a,b] [--boards a,b] [--workspace <dir>] [--sync] [--vault <dir>]",
        "  emb-vault project mount <slug> [--add-chip a,b] [--add-component a,b] [--add-board a,b] [--vault <dir>]",
        "  emb-vault project list [--vault <dir>]",
      ].join("\n"),
    );
    return;
  }

  if (sub === "list") {
    const { values } = parseOpts(rest, { vault: { type: "string" } });
    if (values.help) {
      console.log("Usage: emb-vault project list [--vault <dir>]");
      return;
    }
    const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
    const manifest = requireExistingVault(vault);
    for (const [slug, proj] of Object.entries(manifest.projects).sort((a, b) => a[0].localeCompare(b[0]))) {
      const mounts = [
        ...proj.uses.chips.map((s) => `chip:${s}`),
        ...proj.uses.components.map((s) => `component:${s}`),
        ...(proj.uses.boards ?? []).map((s) => `board:${s}`),
      ];
      console.log(`- ${slug} (${proj.name}): [${mounts.join(", ")}]`);
    }
    return;
  }

  if (sub === "create" || sub === "mount") {
    const { values, positionals } = parseOpts(
      rest,
      {
        vault: { type: "string" },
        name: { type: "string" },
        desc: { type: "string" },
        description: { type: "string" },
        chips: { type: "string", multiple: true },
        "add-chip": { type: "string", multiple: true },
        components: { type: "string", multiple: true },
        "add-component": { type: "string", multiple: true },
        boards: { type: "string", multiple: true },
        "add-board": { type: "string", multiple: true },
        workspace: { type: "string" },
        sync: { type: "boolean" },
      },
      true,
    );
    if (values.help) {
      console.log(
        sub === "create"
          ? "Usage: emb-vault project create <slug> --name <name> [--desc <text>] [--chips a,b] [--components a,b] [--boards a,b] [--workspace <dir>] [--sync] [--vault <dir>]"
          : "Usage: emb-vault project mount <slug> [--add-chip a,b] [--add-component a,b] [--add-board a,b] [--vault <dir>]",
      );
      return;
    }
    const slugArg = positionals[0];
    if (positionals[1]) throw new Error(`Unexpected argument: ${positionals[1]}`);
    if (!slugArg) throw new Error("Missing project slug");
    const slug = PackSlugSchema.parse(slugArg);
    const chips = splitCsv([...((values.chips as string[] | undefined) ?? []), ...((values["add-chip"] as string[] | undefined) ?? [])]);
    const components = splitCsv([...((values.components as string[] | undefined) ?? []), ...((values["add-component"] as string[] | undefined) ?? [])]);
    const boards = splitCsv([...((values.boards as string[] | undefined) ?? []), ...((values["add-board"] as string[] | undefined) ?? [])]);
    const desc = (values.desc ?? values.description) as string | undefined;
    const workspaceDir = values.workspace as string | undefined;

    const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
    vault.ensureLayout();
    const manifest = vault.readManifest();
    const existing = manifest.projects[slug];

    if (sub === "mount") {
      if (!existing) throw new Error(`Project "${slug}" not found`);
      const updated = vault.updateProject({
        slug,
        uses: {
          chips: Array.from(new Set([...existing.uses.chips, ...chips])),
          components: Array.from(new Set([...existing.uses.components, ...components])),
          boards: Array.from(new Set([...(existing.uses.boards ?? []), ...boards])),
        },
      });
      console.log(
        `Mounted on project:${updated.slug}: chips=[${updated.uses.chips.join(", ")}], components=[${updated.uses.components.join(", ")}], boards=[${(updated.uses.boards ?? []).join(", ")}]`,
      );
      return;
    }

    if (existing) {
      vault.updateProject({
        slug,
        ...(values.name ? { name: values.name as string } : {}),
        ...(desc !== undefined ? { description: desc } : {}),
        uses: {
          chips: Array.from(new Set([...existing.uses.chips, ...chips])),
          components: Array.from(new Set([...existing.uses.components, ...components])),
          boards: Array.from(new Set([...(existing.uses.boards ?? []), ...boards])),
        },
        ...(workspaceDir ? { workspacePath: workspaceDir } : {}),
      });
    } else {
      vault.createProject({
        slug,
        name: (values.name as string | undefined) ?? slug,
        description: desc ?? "",
        uses: { chips, components, ...(boards.length > 0 ? { boards } : {}) },
        ...(workspaceDir ? { workspacePath: workspaceDir } : {}),
      });
    }
    const effectiveWorkspace = workspaceDir ?? existing?.workspacePath;
    if (values.sync && effectiveWorkspace) vault.syncWorkspaceConfig(slug, effectiveWorkspace);
    console.log(`Project ready: project:${slug}`);
    return;
  }

  throw new Error(`Unknown project subcommand: ${sub}`);
}

function runMcpConfigCommand(argv: readonly string[]): void {
  const { values } = parseOpts(argv, {
    vault: { type: "string" },
    project: { type: "string" },
    pack: { type: "string" },
    client: { type: "string" },
  });
  if (values.help) {
    console.log(
      "Usage: emb-vault mcp-config [--vault <dir>] [--project <slug>] [--pack <packId>] [--client all|claude|codex|json]",
    );
    return;
  }
  const client = (values.client as string | undefined) ?? "all";
  if (client !== "all" && client !== "claude" && client !== "codex" && client !== "json") {
    throw new Error(`Invalid --client "${client}" (expected all|claude|codex|json)`);
  }
  if (values.project && values.pack) {
    throw new Error("Cannot combine --project and --pack; specify only one scope");
  }
  const projectArg = values.project ? PackSlugSchema.parse(values.project) : undefined;
  const packArg = values.pack
    ? (() => {
        const p = parsePackId(values.pack as string);
        return makePackId(p.kind, p.slug);
      })()
    : undefined;

  const vault = new VaultManager(resolveVaultDir(values.vault as string | undefined));
  const scopeArgs = projectArg ? ["--project", projectArg] : packArg ? ["--pack", packArg] : [];
  const cfg = buildAllMcpClientConfigs(vault.vaultDir, scopeArgs);

  if (client === "claude") return console.log(cfg.claudeCommand);
  if (client === "codex") return console.log(cfg.codexCommand);
  if (client === "json") return console.log(cfg.mcpConfigJson);
  console.log("# Claude Code 一键接入:\n" + cfg.claudeCommand + "\n");
  console.log("# Codex 一键接入:\n" + cfg.codexCommand + "\n");
  console.log("# 通用 mcpServers JSON:\n" + cfg.mcpConfigJson);
}

function runSetupCommand(argv: readonly string[]): void {
  const { values } = parseOpts(argv, {
    vault: { type: "string" },
    home: { type: "string" },
    "claude-only": { type: "boolean" },
    "codex-only": { type: "boolean" },
  });
  if (values.help) {
    console.log("Usage: emb-vault setup [--vault <dir>] [--home <dir>] [--claude-only|--codex-only]");
    return;
  }
  if (values["claude-only"] && values["codex-only"]) {
    throw new Error("Cannot combine --claude-only and --codex-only");
  }
  const res = runVaultSetup({
    vaultDir: resolveVaultDir(values.vault as string | undefined),
    homeDir: values.home as string | undefined,
    installClaude: !values["codex-only"],
    installCodex: !values["claude-only"],
  });
  console.log("Embedded Vault 初始化完成！");
  console.log(`- 资料库目录: ${res.vaultDir}`);
  console.log(`- 待整理收件箱: ${res.inboxDir}`);
  for (const skill of res.installedSkills) {
    console.log(`- 已安装 ${skill.client} 清洗技能: ${skill.path}`);
  }
  console.log("");
  console.log("【第一步】把杂乱的芯片手册、外设资料、开发板压缩包直接放进收件箱（或任意文件夹），然后在 Claude Code / Codex 里说：");
  console.log(`  帮我把 ${res.inboxDir} 里的芯片、外设和开发板资料清洗整理并入库`);
  console.log("");
  console.log("【第二步】做项目时接入 MCP（任选你常用的 AI 客户端执行一次）：");
  console.log(`  Claude Code: ${res.mcpConfigs.claudeCommand}`);
  console.log(`  Codex:       ${res.mcpConfigs.codexCommand}`);
}

const COMMANDS: Record<string, (argv: readonly string[]) => void | Promise<void>> = {
  mcp: runStdioMcpFromArgs,
  index: runIndexCommand,
  status: runStatusCommand,
  panel: runPanelCommand,
  export: runExportCommand,
  import: runImportCommand,
  scan: runScanCommand,
  "extract-pdf": runExtractPdfCommand,
  ingest: runIngestCommand,
  pack: runPackCommand,
  put: runPutCommand,
  project: runProjectCommand,
  "mcp-config": runMcpConfigCommand,
  setup: runSetupCommand,
};

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    printUsage(process.stdout);
    return;
  }
  const handler = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!handler) {
    process.stderr.write(`Unknown command: ${command}\n`);
    printUsage(process.stderr);
    process.exitCode = 1;
    return;
  }
  await handler(rest);
}

main(process.argv.slice(2)).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`emb-vault error: ${message}\n`);
  process.exit(1);
});
