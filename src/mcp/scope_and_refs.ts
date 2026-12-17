import fs from "node:fs";
import path from "node:path";
import {
  AssetRecord,
  PackId,
  PackIdSchema,
  ResolvedScope,
  makePackId,
  parsePackId,
} from "../domain/types.js";
import { sha256File } from "../indexers/indexer.js";
import { VaultDb } from "../storage/db.js";
import { resolveSafePath, VaultManager } from "../vault/layout.js";

export const MAX_READ_SOURCE_BYTES = 10 * 1024 * 1024;

export interface QueryScopeOverride {
  project?: string;
  workspaceDir?: string;
  packId?: string;
}

export interface VerifyAssetFileOptions {
  requirePdf?: boolean;
  maxBytes?: number;
  verifyDigest?: "mtime_or_hash" | "mtime_only";
}

export function isSameDir(a: string, b: string): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (resolvedA === resolvedB) {
    return true;
  }
  if (fs.existsSync(resolvedA) && fs.existsSync(resolvedB)) {
    return fs.realpathSync(resolvedA) === fs.realpathSync(resolvedB);
  }
  return false;
}

export function isPrivatePack(packId: PackId): boolean {
  return packId.startsWith("project:");
}

export function normalizeRelPathCandidate(raw: string): string {
  const posix = raw.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (!posix || posix.includes("\0")) {
    throw new Error(`Invalid source ref "${raw}"`);
  }
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) {
    throw new Error(`Absolute paths are not allowed in source ref "${raw}"`);
  }
  if (posix.split("/").some((seg) => seg === "..")) {
    throw new Error(`Path traversal rejected in source ref "${raw}"`);
  }
  return posix;
}

export function resolveCallScope(
  vault: VaultManager,
  defaultScope: QueryScopeOverride | undefined,
  opts?: QueryScopeOverride,
): ResolvedScope {
  const packId = opts?.packId?.trim() || undefined;
  const project = opts?.project?.trim() || undefined;
  const workspaceDir = opts?.workspaceDir?.trim() || undefined;

  if (!defaultScope?.packId && !defaultScope?.project && !defaultScope?.workspaceDir) {
    return vault.resolveScope({ packId, project, workspaceDir });
  }
  const baseScope = vault.resolveScope(defaultScope);
  if (defaultScope.workspaceDir && baseScope.mode !== "workspace") {
    throw new Error(
      `Workspace scope error: "${defaultScope.workspaceDir}" does not contain a valid .embedded-mcp.yaml.`,
    );
  }

  if (!packId && !project && !workspaceDir) {
    return baseScope;
  }

  if (baseScope.mode === "all") {
    return vault.resolveScope({ packId, project, workspaceDir });
  }

  if (project && project !== baseScope.projectSlug) {
    throw new Error(
      `Scope violation: server is pinned to ${baseScope.mode} scope; cannot switch to project "${project}".`,
    );
  }

  if (
    workspaceDir &&
    (!baseScope.workspaceDir || !isSameDir(workspaceDir, baseScope.workspaceDir))
  ) {
    throw new Error("Scope violation: server is pinned; cannot switch workspace.");
  }

  if (packId) {
    const parsed = parsePackId(packId);
    const normalizedPackId = makePackId(parsed.kind, parsed.slug);
    if (!baseScope.allowedPackIds.includes(normalizedPackId)) {
      throw new Error(
        `Scope violation: pack "${packId}" is outside the active pinned scope.`,
      );
    }
    return vault.resolveScope({ packId: normalizedPackId });
  }

  if (baseScope.mode === "pack") {
    return baseScope;
  }

  if (workspaceDir) {
    const wsScope = vault.resolveScope({ workspaceDir });
    if (wsScope.mode !== "workspace" || wsScope.projectSlug !== baseScope.projectSlug) {
      throw new Error("Scope violation: server is pinned; cannot switch workspace.");
    }
    return wsScope;
  }

  return baseScope;
}

export function resolveScopedAssetRef(
  db: VaultDb,
  rawRef: string,
  scope: ResolvedScope,
): { asset: AssetRecord; startLine?: number; endLine?: number } {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error(`Invalid source ref "${rawRef}"`);
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`Absolute paths are not allowed in source ref "${rawRef}"`);
  }

  const firstColon = trimmed.indexOf(":");
  const secondColon = firstColon > 0 ? trimmed.indexOf(":", firstColon + 1) : -1;

  const parsedPack = secondColon > firstColon + 1
    ? PackIdSchema.safeParse(trimmed.slice(0, secondColon))
    : null;
  if (parsedPack && !parsedPack.success) {
    throw new Error(`Invalid source ref "${rawRef}"`);
  }
  const packId = parsedPack?.success ? parsedPack.data : undefined;
  if (packId && !scope.allowedPackIds.includes(packId)) {
    throw new Error(`Access denied: pack "${packId}" is outside active scope (${scope.mode})`);
  }

  const find = (rel: string, suffix = false) => {
    if (packId) return db.getAssetByPath(packId, rel);
    const hits = db.findSourceAssets(scope.allowedPackIds, rel, suffix);
    if (hits.length > 1) {
      const refs = hits.slice(0, 3).map(a => `${a.packId}:${a.relPath}`).join(", ");
      throw new Error(`Ambiguous source ref "${rawRef}": matches ${refs}${hits.length > 3 ? ", ..." : ""}`);
    }
    return hits[0];
  };

  const clean = normalizeRelPathCandidate(packId ? trimmed.slice(secondColon + 1) : trimmed);
  const exact = find(clean);
  if (exact) return { asset: exact };

  const range = clean.match(/^(.+?):(\d+)(?:-(\d+))?$/);
  const rel = range ? normalizeRelPathCandidate(range[1]) : clean;
  const asset = (range && find(rel)) || (!packId && find(rel, true));
  if (asset) {
    return { asset, startLine: range ? Number(range[2]) : undefined, endLine: range?.[3] ? Number(range[3]) : undefined };
  }
  if (packId) throw new Error(`Asset "${clean}" not found in "${packId}"`);
  throw new Error(`Source ref "${rawRef}" not found in active scope (${scope.mode})`);
}

export function verifyAssetFileSafe(
  vault: VaultManager,
  asset: AssetRecord,
  opts: VerifyAssetFileOptions = {},
): fs.Stats {
  const file = asset.absPath;
  if (opts.requirePdf) {
    if (!path.isAbsolute(file) || /^[/\\]{2}/.test(file) || !/\.pdf$/i.test(file) || /[\r\n]/.test(file)) {
      throw new Error(`Invalid PDF path for "${asset.packId}:${asset.relPath}"`);
    }
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(file);
  } catch {
    throw new Error(`Source file missing on disk for "${asset.packId}:${asset.relPath}"`);
  }
  if (lstat.isSymbolicLink()) {
    throw new Error(`Symlink traversal rejected for "${asset.packId}:${asset.relPath}"`);
  }
  if (!lstat.isFile()) {
    throw new Error(`Source file missing on disk for "${asset.packId}:${asset.relPath}"`);
  }
  if (opts.maxBytes !== undefined && lstat.size > opts.maxBytes) {
    throw new Error(
      `Source file "${asset.packId}:${asset.relPath}" exceeds ${opts.maxBytes} byte read limit (${lstat.size} bytes)`,
    );
  }

  const parsedPack = parsePackId(asset.packId);
  if (asset.origin === "vault") {
    const packRoot = vault.packRootDir(parsedPack.kind, parsedPack.slug);
    if (opts.requirePdf) {
      if (!asset.relPath.startsWith("pdfs/") || resolveSafePath(packRoot, asset.relPath) !== file) {
        throw new Error(`Path traversal rejected for "${asset.packId}:${asset.relPath}"`);
      }
    }
    const realPackRoot = fs.realpathSync.native(packRoot);
    const realFile = fs.realpathSync.native(file);
    const relCheck = path.relative(realPackRoot, realFile);
    if (relCheck === ".." || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
      throw new Error(`Path traversal rejected for "${asset.packId}:${asset.relPath}"`);
    }
  } else if (asset.origin === "local") {
    if (parsedPack.kind !== "project") {
      throw new Error(`Invalid local asset origin for "${asset.packId}:${asset.relPath}"`);
    }
    const manifest = vault.readManifest();
    const project = Object.hasOwn(manifest.projects, parsedPack.slug)
      ? manifest.projects[parsedPack.slug]
      : undefined;
    const bindings = project
      ? asset.category === "sdk"
        ? project.localAssets.sdk
        : asset.category === "svd"
          ? project.localAssets.svd
          : asset.category === "example"
            ? project.localAssets.examples
            : asset.category === "note"
              ? project.localAssets.notes
              : project.localAssets.pdfs
      : [];
    const realFile = fs.realpathSync.native(file);
    const resolvedFile = path.resolve(file);
    const resolvedWs = project?.workspacePath ? path.resolve(project.workspacePath) : null;
    const isAllowed = bindings.some((rawRoot) => {
      const resolvedRoot = path.resolve(rawRoot);
      const rel = path.relative(resolvedRoot, resolvedFile);
      if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) {
        return false;
      }
      try {
        const rootLstat = fs.lstatSync(resolvedRoot);
        if (rootLstat.isSymbolicLink()) {
          return false;
        }
        if (resolvedWs) {
          const wsRel = path.relative(resolvedWs, resolvedRoot);
          if (
            wsRel !== "" &&
            !path.isAbsolute(wsRel) &&
            wsRel !== ".." &&
            !wsRel.startsWith(`..${path.sep}`)
          ) {
            resolveSafePath(resolvedWs, wsRel);
          }
        }
        if (rel === "") {
          return fs.realpathSync.native(resolvedRoot) === realFile;
        }
        if (resolveSafePath(resolvedRoot, rel) !== resolvedFile) {
          return false;
        }
        const realRel = path.relative(fs.realpathSync.native(resolvedRoot), realFile);
        return realRel !== ".." && !realRel.startsWith(`..${path.sep}`) && !path.isAbsolute(realRel);
      } catch {
        return false;
      }
    });
    if (!isAllowed) {
      throw new Error(`Path traversal rejected for "${asset.packId}:${asset.relPath}"`);
    }
  } else {
    throw new Error(`Invalid asset origin for "${asset.packId}:${asset.relPath}"`);
  }

  if (opts.verifyDigest) {
    const mtimeMatches =
      lstat.size === asset.sizeBytes &&
      Math.abs(lstat.mtimeMs - asset.mtimeMs) < 1 &&
      Boolean(asset.contentHash);
    if (!mtimeMatches) {
      if (opts.verifyDigest === "mtime_only") {
        throw new Error(`Asset mtime changed for "${asset.packId}:${asset.relPath}"`);
      }
      if (lstat.size !== asset.sizeBytes || sha256File(file) !== asset.contentHash) {
        throw new Error(`Asset digest mismatch for "${asset.packId}:${asset.relPath}"`);
      }
    }
  }

  return lstat;
}
