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

function quoteCliArg(arg: string): string {
  if (!/[\s"'$`\\]/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '\\"')}"`;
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

  const windowsApp = process.platform === "win32" && !!process.versions.electron;
  const linuxApp =
    process.platform === "linux" && !!process.versions.electron && !process.env.APPIMAGE;
  const bundledElectron = windowsApp || linuxApp;
  const command = bundledElectron
    ? process.execPath
    : (opts?.nodeCommand ?? resolveNodeCommand(import.meta.url));

  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        [serverName]: {
          command,
          ...(bundledElectron ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
          args,
        },
      },
    },
    null,
    2,
  );

  const quotedExec = [command, ...args].map(quoteCliArg).join(" ");
  const cliCommand = windowsApp
    ? `& { $old=$env:ELECTRON_RUN_AS_NODE; try { $env:ELECTRON_RUN_AS_NODE='1'; & ${[command, ...args].map((arg) => "'" + arg.replaceAll("'", "''") + "'").join(" ")} } finally { $env:ELECTRON_RUN_AS_NODE=$old } }`
    : linuxApp
      ? `ELECTRON_RUN_AS_NODE=1 ${quotedExec}`
      : quotedExec;

  const envFlag = bundledElectron ? " -e ELECTRON_RUN_AS_NODE=1" : "";
  const claudeCommand = `claude mcp add ${serverName}${envFlag} -- ${quotedExec}`;
  const codexCommand = `codex mcp add ${serverName}${bundledElectron ? " --env ELECTRON_RUN_AS_NODE=1" : ""} -- ${quotedExec}`;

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
  const nodeInvocation = quoteCliArg(nodeCommand);
  return template
    .replaceAll('node "{{CLI_BIN}}"', `${nodeInvocation} "${cliBinPath}"`)
    .replaceAll("{{NODE_BIN}}", nodeCommand)
    .replaceAll("{{CLI_BIN}}", cliBinPath)
    .replaceAll("{{VAULT_DIR}}", vaultDir)
    .replaceAll("{{INBOX_DIR}}", inboxDir);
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
