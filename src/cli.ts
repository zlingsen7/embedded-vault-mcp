#!/usr/bin/env node
import { parsePackId } from "./domain/types.js";
import { VaultIndexer } from "./indexers/indexer.js";
import { runStdioMcpFromArgs } from "./mcp/server.js";
import { VaultDb } from "./storage/db.js";
import { VaultManager } from "./vault/layout.js";

function printUsage(stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(
    [
      "Usage: emb-vault <command> [options]",
      "",
      "Commands:",
      "  mcp     [--vault <dir>] [--project <slug>] [--workspace <dir>] [--pack <packId>]",
      "  index   [--vault <dir>] [--pack <packId>] [--force]",
      "  status  [--vault <dir>]",
      "  panel   [--vault <dir>] [--port 4173] [--host 127.0.0.1]",
      "",
    ].join("\n"),
  );
}

function readFlagValue(argv: readonly string[], idx: number, eqIdx: number, flag: string): {
  value: string;
  nextIdx: number;
} {
  if (eqIdx !== -1) {
    return { value: argv[idx]!.slice(eqIdx + 1), nextIdx: idx };
  }
  const next = argv[idx + 1];
  if (!next || next.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: next, nextIdx: idx + 1 };
}

function runIndexCommand(argv: readonly string[]): void {
  let vaultDir: string | undefined;
  let packArg: string | undefined;
  let force = false;

  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx];
    if (!arg) continue;
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: emb-vault index [--vault <dir>] [--pack <packId>] [--force]");
      return;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (flag === "--vault") {
      const res = readFlagValue(argv, idx, eqIdx, flag);
      vaultDir = res.value;
      idx = res.nextIdx;
    } else if (flag === "--pack") {
      const res = readFlagValue(argv, idx, eqIdx, flag);
      packArg = res.value;
      idx = res.nextIdx;
    } else {
      throw new Error(`Unknown index option: ${arg}`);
    }
  }

  const vault = new VaultManager(vaultDir ?? (process.env.EMB_VAULT_DIR || undefined));
  vault.ensureLayout();
  const db = new VaultDb(vault.dbPath);

  try {
    const indexer = new VaultIndexer(vault, db);
    if (packArg) {
      const { kind, slug } = parsePackId(packArg);
      const res = indexer.indexPack(kind, slug, { force });
      console.log(
        `Indexed ${res.packId}: ${res.indexedAssets} indexed, ${res.skippedAssets} skipped, ${res.removedAssets} removed (${res.symbolsIndexed} symbols, ${res.registersIndexed} registers, ${res.examplesIndexed} examples, ${res.noteSectionsIndexed} note sections).`,
      );
      for (const warning of res.warnings) {
        console.warn(`Warning: ${warning}`);
      }
      return;
    }

    const res = indexer.indexAll({ force });
    console.log(
      `Indexed ${res.packs.length} pack(s): ${res.totalIndexedAssets} indexed, ${res.totalSkippedAssets} skipped, ${res.totalRemovedAssets} removed.`,
    );
    for (const pack of res.packs) {
      console.log(
        `- ${pack.packId}: +${pack.indexedAssets} / ~${pack.skippedAssets} / -${pack.removedAssets} (sym=${pack.symbolsIndexed}, reg=${pack.registersIndexed}, ex=${pack.examplesIndexed}, notes=${pack.noteSectionsIndexed})`,
      );
    }
    for (const warning of res.warnings) {
      console.warn(`Warning: ${warning}`);
    }
  } finally {
    db.close();
  }
}

function runStatusCommand(argv: readonly string[]): void {
  let vaultDir: string | undefined;

  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx];
    if (!arg) continue;
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: emb-vault status [--vault <dir>]");
      return;
    }
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (flag === "--vault") {
      const res = readFlagValue(argv, idx, eqIdx, flag);
      vaultDir = res.value;
      idx = res.nextIdx;
    } else {
      throw new Error(`Unknown status option: ${arg}`);
    }
  }

  const vault = new VaultManager(vaultDir ?? (process.env.EMB_VAULT_DIR || undefined));
  const manifest = vault.readManifest();
  const db = new VaultDb(vault.dbPath);

  try {
    const stats = db.getStats();
    const chipCount = Object.keys(manifest.chips).length;
    const compCount = Object.keys(manifest.components).length;
    const projCount = Object.keys(manifest.projects).length;

    console.log(`Vault: ${vault.vaultDir}`);
    console.log(`Packs: ${chipCount} chip(s), ${compCount} component(s), ${projCount} project(s)`);
    console.log(
      `Indexed totals: ${stats.assets} assets, ${stats.symbols} symbols, ${stats.registers} registers, ${stats.examples} examples, ${stats.noteSections} note sections`,
    );

    const packEntries = Object.entries(stats.packs).sort((a, b) => a[0].localeCompare(b[0]));
    for (const [packId, p] of packEntries) {
      console.log(
        `- ${packId}: assets=${p.assets}, symbols=${p.symbols}, registers=${p.registers}, examples=${p.examples}, notes=${p.noteSections}`,
      );
    }
  } finally {
    db.close();
  }
}

async function runPanelCommand(argv: readonly string[]): Promise<void> {
  let vaultDir: string | undefined;
  let port = 4173;
  let host = "127.0.0.1";

  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx];
    if (!arg) continue;
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: emb-vault panel [--vault <dir>] [--port 4173] [--host 127.0.0.1]");
      return;
    }
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (flag === "--vault") {
      const res = readFlagValue(argv, idx, eqIdx, flag);
      vaultDir = res.value;
      idx = res.nextIdx;
    } else if (flag === "--port") {
      const res = readFlagValue(argv, idx, eqIdx, flag);
      const parsedPort = Number.parseInt(res.value, 10);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        throw new Error(`Invalid port "${res.value}"`);
      }
      port = parsedPort;
      idx = res.nextIdx;
    } else if (flag === "--host") {
      const res = readFlagValue(argv, idx, eqIdx, flag);
      host = res.value;
      idx = res.nextIdx;
    } else {
      throw new Error(`Unknown panel option: ${arg}`);
    }
  }

  const vault = new VaultManager(vaultDir ?? (process.env.EMB_VAULT_DIR || undefined));
  vault.ensureLayout();

  const panelModulePath = "./panel/server.js";
  try {
    const panelMod = (await import(panelModulePath)) as {
      startPanelServer?: (opts: { vault: VaultManager; host: string; port: number }) => Promise<void>;
    };
    if (typeof panelMod.startPanelServer === "function") {
      await panelMod.startPanelServer({ vault, host, port });
      return;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ERR_MODULE_NOT_FOUND") {
      throw err;
    }
  }

  console.log(
    `Panel server is not yet available (will be wired in Unit 4). Vault: ${vault.vaultDir} (target http://${host}:${port})`,
  );
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    printUsage(process.stdout);
    return;
  }

  switch (command) {
    case "mcp":
      await runStdioMcpFromArgs(rest);
      break;
    case "index":
      runIndexCommand(rest);
      break;
    case "status":
      runStatusCommand(rest);
      break;
    case "panel":
      await runPanelCommand(rest);
      break;
    default:
      process.stderr.write(`Unknown command: ${command}\n`);
      printUsage(process.stderr);
      process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`emb-vault error: ${message}\n`);
  process.exit(1);
});
