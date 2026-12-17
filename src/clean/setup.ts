import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveCleanSkillPath,
  resolveCliBin,
  resolveMcpBin,
  resolveNodeCommand,
} from "../runtime_paths.js";
import { VaultManager } from "../vault/layout.js";

export const RESOLVED_CLI_BIN = resolveCliBin(import.meta.url);
export const RESOLVED_MCP_BIN = resolveMcpBin(import.meta.url);
export const BUNDLED_CLEAN_SKILL_PATH = resolveCleanSkillPath(import.meta.url);

const SAFE_POSIX_ARG_RE = /^[a-zA-Z0-9._/@:+-]+$/;
const SAFE_WIN_ARG_RE = /^[a-zA-Z0-9._/:\\-]+$/;

function assertNoControlChars(arg: string): void {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error("Invalid setup path or argument: control characters and newlines are not allowed");
  }
}

function quoteCliArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  assertNoControlChars(arg);
  if (arg.length === 0) {
    return "''";
  }
  if (platform === "win32") {
    if (SAFE_WIN_ARG_RE.test(arg)) {
      return arg;
    }
    return `'${arg.replace(/'/g, "''")}'`;
  }
  if (SAFE_POSIX_ARG_RE.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface ClientMcpConfigs {
  vaultDir: string;
  mcpBinPath: string;
  cliBinPath: string;
  mcpConfigJson: string;
  cliCommand: string;
  claudeCommand: string;
  codexCommand: string;
}

export function buildAllMcpClientConfigs(
  vaultDir: string,
  scopeArgs: readonly string[],
  opts?: { serverName?: string; mcpBinPath?: string; nodeCommand?: string },
): ClientMcpConfigs {
  const serverName = opts?.serverName ?? "embedded-vault";
  const mcpBinPath = opts?.mcpBinPath ?? RESOLVED_MCP_BIN;
  const args = [mcpBinPath, "--vault", vaultDir, ...scopeArgs];

  const command = opts?.nodeCommand ?? resolveNodeCommand(import.meta.url);

  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        [serverName]: {
          command,
          args,
        },
      },
    },
    null,
    2,
  );

  const quotedServer = quoteCliArg(serverName);
  const quotedExec = [command, ...args].map((arg) => quoteCliArg(arg)).join(" ");
  const cliCommand =
    process.platform === "win32" && /\s/.test(command)
      ? `& ${quotedExec}`
      : quotedExec;

  const claudeCommand = `claude mcp add ${quotedServer} -- ${quotedExec}`;
  const codexCommand = `codex mcp add ${quotedServer} -- ${quotedExec}`;

  return {
    vaultDir,
    mcpBinPath,
    cliBinPath: RESOLVED_CLI_BIN,
    mcpConfigJson,
    cliCommand,
    claudeCommand,
    codexCommand,
  };
}

export interface SetupOptions {
  vaultDir?: string;
  homeDir?: string;
  installClaude?: boolean;
  installCodex?: boolean;
  skillSourcePath?: string;
}

export interface SetupResult {
  vaultDir: string;
  inboxDir: string;
  installedSkills: Array<{ client: "claude" | "codex"; path: string }>;
  mcpConfigs: ClientMcpConfigs;
}

function renderInstalledSkill(
  template: string,
  nodeCommand: string,
  cliBinPath: string,
  vaultDir: string,
  inboxDir: string,
): string {
  assertNoControlChars(nodeCommand);
  assertNoControlChars(cliBinPath);
  assertNoControlChars(vaultDir);
  assertNoControlChars(inboxDir);
  const quotedNode = quoteCliArg(nodeCommand);
  const quotedCli = quoteCliArg(cliBinPath);
  const quotedVault = quoteCliArg(vaultDir);
  const quotedInbox = quoteCliArg(inboxDir);
  const replacements: Record<string, string> = {
    'node "{{CLI_BIN}}"': `${quotedNode} ${quotedCli}`,
    '--vault "{{VAULT_DIR}}"': `--vault ${quotedVault}`,
    '--inbox "{{INBOX_DIR}}"': `--inbox ${quotedInbox}`,
    "{{NODE_BIN}}": nodeCommand,
    "{{CLI_BIN}}": cliBinPath,
    "{{VAULT_DIR}}": vaultDir,
    "{{INBOX_DIR}}": inboxDir,
  };
  return template.replace(
    /node "\{\{CLI_BIN\}\}"|--vault "\{\{VAULT_DIR\}\}"|--inbox "\{\{INBOX_DIR\}\}"|\{\{(?:NODE_BIN|CLI_BIN|VAULT_DIR|INBOX_DIR)\}\}/g,
    (token) => replacements[token] ?? token,
  );
}

export function runVaultSetup(opts?: SetupOptions): SetupResult {
  const vault = new VaultManager(opts?.vaultDir);
  vault.ensureLayout();

  const homeDir = path.resolve(opts?.homeDir ?? os.homedir());
  const installClaude = opts?.installClaude !== false;
  const installCodex = opts?.installCodex !== false;
  const skillSource = opts?.skillSourcePath ?? BUNDLED_CLEAN_SKILL_PATH;
  const nodeCommand = resolveNodeCommand(import.meta.url);

  if (!fs.existsSync(skillSource)) {
    throw new Error(`Bundled skill template not found: "${skillSource}"`);
  }

  const rawTemplate = fs.readFileSync(skillSource, "utf8");
  const rendered = renderInstalledSkill(
    rawTemplate,
    nodeCommand,
    RESOLVED_CLI_BIN,
    vault.vaultDir,
    vault.inboxDir,
  );

  const installedSkills: SetupResult["installedSkills"] = [];
  if (installClaude) {
    const dest = path.join(homeDir, ".claude", "skills", "embedded-vault-clean", "SKILL.md");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, rendered, "utf8");
    installedSkills.push({ client: "claude", path: dest });
  }
  if (installCodex) {
    const dest = path.join(homeDir, ".codex", "skills", "embedded-vault-clean", "SKILL.md");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, rendered, "utf8");
    installedSkills.push({ client: "codex", path: dest });
  }

  const mcpConfigs = buildAllMcpClientConfigs(vault.vaultDir, []);
  return {
    vaultDir: vault.vaultDir,
    inboxDir: vault.inboxDir,
    installedSkills,
    mcpConfigs,
  };
}
