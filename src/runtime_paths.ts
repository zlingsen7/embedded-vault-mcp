import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_ROOT_WALK_DEPTH = 4;

export function resolveAppRoot(metaUrl: string): string {
  const startDir = path.dirname(fileURLToPath(metaUrl));
  let dir = startDir;

  for (let depth = 0; depth <= MAX_ROOT_WALK_DEPTH; depth += 1) {
    const hasPublic = fs.existsSync(path.join(dir, "public"));
    const hasCodeDir =
      fs.existsSync(path.join(dir, "dist")) || fs.existsSync(path.join(dir, "src"));
    if (hasPublic && hasCodeDir) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  const base = path.basename(startDir);
  if (base === "dist" || base === "src") {
    return path.dirname(startDir);
  }
  const parentDir = path.dirname(startDir);
  const parentBase = path.basename(parentDir);
  if (parentBase === "dist" || parentBase === "src") {
    return path.dirname(parentDir);
  }
  return parentDir;
}

export function resolveCliBin(metaUrl: string): string {
  return path.join(resolveAppRoot(metaUrl), "dist", "cli.js");
}

export function resolveMcpBin(metaUrl: string): string {
  return path.join(resolveAppRoot(metaUrl), "dist", "mcp-bin.js");
}

export function resolvePublicDir(metaUrl: string): string {
  return path.join(resolveAppRoot(metaUrl), "public");
}

export function resolveWorkerPath(metaUrl: string): string {
  return path.join(resolveAppRoot(metaUrl), "dist", "panel", "index_worker.js");
}

export function resolveCleanSkillPath(metaUrl: string): string {
  return path.join(resolveAppRoot(metaUrl), "skills", "embedded-vault-clean", "SKILL.md");
}

export function resolvePdfJsDir(metaUrl: string): string {
  return path.join(resolveAppRoot(metaUrl), "node_modules", "pdfjs-dist");
}

export function resolveNodeCommand(metaUrl: string): string {
  const bundledWinNode = path.join(resolveAppRoot(metaUrl), "runtime", "node.exe");
  if (fs.existsSync(bundledWinNode)) {
    return bundledWinNode;
  }
  const envBin = process.env.EMB_NODE_BIN?.trim();
  return envBin || "node";
}

function isDirWritable(dir: string): boolean {
  const probePath = path.join(
    dir,
    `.emb-vault-write-probe-${process.pid}-${crypto.randomUUID()}.tmp`,
  );
  let created = false;
  try {
    const fd = fs.openSync(probePath, "wx");
    created = true;
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (created) {
      fs.rmSync(probePath, { force: true });
    }
  }
}

export function resolveDefaultInboxDir(
  metaUrl: string,
  vaultDir: string,
  explicitVaultDir?: string,
): string {
  const envInbox = process.env.EMB_INBOX_DIR?.trim();
  if (envInbox) {
    if (envInbox.includes("\0")) {
      throw new Error("Inbox directory path contains null byte");
    }
    return path.resolve(envInbox);
  }
  if (!explicitVaultDir && !process.env.EMB_VAULT_DIR?.trim()) {
    const appRoot = resolveAppRoot(metaUrl);
    if (
      fs.existsSync(path.join(appRoot, "Embedded Vault.exe")) &&
      isDirWritable(appRoot)
    ) {
      return path.join(appRoot, "inbox");
    }
  }
  return path.join(vaultDir, "inbox");
}
