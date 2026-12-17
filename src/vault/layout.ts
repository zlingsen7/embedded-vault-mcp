import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { resolveDefaultInboxDir } from "../runtime_paths.js";
import { writeFileAtomic } from "./fs_utils.js";
import {
  AssetCategory,
  AssetCategorySchema,
  CATEGORY_SUBDIRS,
  LocalAssetBindings,
  LocalAssetBindingsSchema,
  PackId,
  PackKind,
  PackKindSchema,
  PackSlugSchema,
  ProjectConfig,
  ProjectUses,
  ProjectUsesSchema,
  ResolvedScope,
  SharedPackConfig,
  SharedPackKind,
  SharedPackKindSchema,
  VaultManifest,
  VaultManifestSchema,
  WorkspaceLinkConfig,
  WorkspaceLinkConfigSchema,
  emptyLocalAssets,
  makePackId,
  parsePackId,
} from "../domain/types.js";

const WORKSPACE_LINK_FILENAME = ".embedded-mcp.yaml";
const MANIFEST_FILENAME = "vault.yaml";

export function resolveSafePath(baseDir: string, relPath: string): string {
  if (baseDir.includes("\0") || relPath.includes("\0")) {
    throw new Error("Path contains null byte");
  }
  if (path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath)) {
    throw new Error(`Path traversal rejected: absolute path "${relPath}" is not allowed`);
  }

  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath);
  const rel = path.relative(resolvedBase, resolvedTarget);

  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path traversal rejected: "${relPath}" escapes "${baseDir}"`);
  }

  let probe = resolvedTarget;
  let nearestLstat: fs.Stats | null = null;
  while (probe !== resolvedBase) {
    try {
      nearestLstat = fs.lstatSync(probe);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  if (nearestLstat && nearestLstat.isSymbolicLink()) {
    throw new Error(`Symlink traversal rejected: "${relPath}" traverses a symlink`);
  }
  if (probe !== resolvedBase && fs.existsSync(resolvedBase)) {
    const realRel = path.relative(fs.realpathSync.native(resolvedBase), fs.realpathSync.native(probe));
    if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      throw new Error(`Symlink traversal rejected: "${relPath}" escapes "${baseDir}"`);
    }
  }

  return resolvedTarget;
}

function isSameWorkspaceDir(a: string, b: string): boolean {
  const resolveCanonical = (dir: string): string => {
    const resolved = path.resolve(dir);
    try {
      return fs.realpathSync.native(resolved);
    } catch {
      return resolved;
    }
  };
  const normA = resolveCanonical(a);
  const normB = resolveCanonical(b);
  return process.platform === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

function dedupStrings(items: readonly string[]): string[] {
  return Array.from(new Set(items));
}

function normalizeUses(uses?: Partial<ProjectUses>): ProjectUses {
  const parsed = ProjectUsesSchema.parse(uses ?? {});
  const boards = dedupStrings(parsed.boards ?? []);
  return {
    chips: dedupStrings(parsed.chips),
    components: dedupStrings(parsed.components),
    ...(boards.length > 0 ? { boards } : {}),
  };
}

function normalizeLocalAssets(bindings?: Partial<LocalAssetBindings>): LocalAssetBindings {
  const parsed = LocalAssetBindingsSchema.parse(bindings ?? {});
  return {
    sdk: dedupStrings(parsed.sdk),
    svd: dedupStrings(parsed.svd),
    examples: dedupStrings(parsed.examples),
    notes: dedupStrings(parsed.notes),
    pdfs: dedupStrings(parsed.pdfs),
  };
}

export interface CreateSharedPackInput {
  kind: SharedPackKind;
  slug: string;
  name: string;
  description?: string;
}

export interface UpdateSharedPackInput {
  kind: SharedPackKind;
  slug: string;
  name?: string;
  description?: string;
}

export interface CreateProjectInput {
  slug: string;
  name: string;
  description?: string;
  uses?: Partial<ProjectUses>;
  workspacePath?: string;
  localAssets?: Partial<LocalAssetBindings>;
}

export interface UpdateProjectInput {
  slug: string;
  name?: string;
  description?: string;
  uses?: Partial<ProjectUses>;
  workspacePath?: string | null;
  localAssets?: Partial<LocalAssetBindings>;
}

export interface SyncWorkspaceOptions {
  project?: string;
  workspaceDir?: string;
  direction?: "read" | "write";
}

export interface ResolveScopeOptions {
  project?: string;
  workspaceDir?: string;
  packId?: string;
}

export class VaultManager {
  readonly vaultDir: string;
  readonly manifestPath: string;
  readonly dbPath: string;
  readonly inboxDir: string;
  private layoutEnsured = false;
  private manifestCache: {
    mtimeMs: number;
    size: number;
    ino: number;
    data: VaultManifest;
  } | null = null;
  private readonly workspaceConfigCache = new Map<
    string,
    { mtimeMs: number; size: number; ino: number; data: WorkspaceLinkConfig }
  >();

  constructor(vaultDir?: string) {
    const rawDir =
      vaultDir || process.env.EMB_VAULT_DIR || path.join(os.homedir(), ".embedded-vault");
    if (rawDir.includes("\0")) {
      throw new Error("Vault directory path contains null byte");
    }
    this.vaultDir = path.resolve(rawDir);
    this.manifestPath = path.join(this.vaultDir, MANIFEST_FILENAME);
    this.dbPath = path.join(this.vaultDir, ".index", "vault.db");
    this.inboxDir = resolveDefaultInboxDir(import.meta.url, this.vaultDir, vaultDir);
  }

  ensureLayout(): void {
    if (this.layoutEnsured && fs.existsSync(this.manifestPath)) {
      return;
    }

    fs.mkdirSync(path.join(this.vaultDir, "shared", "chips"), { recursive: true });
    fs.mkdirSync(path.join(this.vaultDir, "shared", "components"), { recursive: true });
    fs.mkdirSync(path.join(this.vaultDir, "shared", "boards"), { recursive: true });
    fs.mkdirSync(path.join(this.vaultDir, "projects"), { recursive: true });
    fs.mkdirSync(path.join(this.vaultDir, ".index"), { recursive: true });
    fs.mkdirSync(this.inboxDir, { recursive: true });

    if (!fs.existsSync(this.manifestPath)) {
      const empty: VaultManifest = {
        version: 1,
        chips: {},
        components: {},
        boards: {},
        projects: {},
      };
      writeFileAtomic(this.manifestPath, YAML.stringify(empty));
      this.manifestCache = null;
    }

    this.layoutEnsured = true;
  }

  // Never return cached objects to callers. Scope and label queries only need a small subset.
  private manifestSnapshot(): VaultManifest {
    let stat = this.layoutEnsured ? fs.statSync(this.manifestPath, { throwIfNoEntry: false }) : undefined;
    if (!stat) {
      this.ensureLayout();
      stat = fs.statSync(this.manifestPath);
    }
    if (
      this.manifestCache &&
      this.manifestCache.mtimeMs === stat.mtimeMs &&
      this.manifestCache.size === stat.size &&
      this.manifestCache.ino === stat.ino
    ) {
      return this.manifestCache.data;
    }

    const rawText = fs.readFileSync(this.manifestPath, "utf8");
    const parsed: unknown = YAML.parse(rawText);
    const validated = VaultManifestSchema.parse(parsed);
    this.manifestCache = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      data: validated,
    };
    return validated;
  }

  exists(): boolean {
    return fs.existsSync(this.manifestPath);
  }

  readExistingManifest(): VaultManifest | null {
    if (!fs.existsSync(this.manifestPath)) {
      return null;
    }
    return structuredClone(this.manifestSnapshot());
  }

  readManifest(): VaultManifest {
    return structuredClone(this.manifestSnapshot());
  }

  getLocalAssetRoots(
    projectSlug: string,
    category: AssetCategory,
  ): { roots: readonly string[]; workspacePath?: string } {
    const manifest = this.manifestSnapshot();
    const project = Object.hasOwn(manifest.projects, projectSlug)
      ? manifest.projects[projectSlug]
      : undefined;
    if (!project) {
      return { roots: [] };
    }
    const roots =
      category === "sdk"
        ? project.localAssets.sdk
        : category === "svd"
          ? project.localAssets.svd
          : category === "example"
            ? project.localAssets.examples
            : category === "note"
              ? project.localAssets.notes
              : project.localAssets.pdfs;
    return { roots, workspacePath: project.workspacePath };
  }

  getPackEntry(
    manifest: VaultManifest,
    kind: PackKind,
    slug: string,
  ): VaultManifest["chips"][string] | VaultManifest["projects"][string] | undefined {
    switch (kind) {
      case "chip":
        return Object.hasOwn(manifest.chips, slug) ? manifest.chips[slug] : undefined;
      case "component":
        return Object.hasOwn(manifest.components, slug) ? manifest.components[slug] : undefined;
      case "board":
        return Object.hasOwn(manifest.boards, slug) ? manifest.boards[slug] : undefined;
      case "project":
        return Object.hasOwn(manifest.projects, slug) ? manifest.projects[slug] : undefined;
      default: {
        const _exhaustive: never = kind;
        throw new Error(`Unsupported pack kind: ${String(_exhaustive)}`);
      }
    }
  }

  packNames(packIds: PackId[]): Map<PackId, string> {
    const manifest = this.manifestSnapshot();
    return new Map(
      packIds.map((id) => {
        const { kind, slug } = parsePackId(id);
        return [id, this.getPackEntry(manifest, kind, slug)?.name ?? ""];
      }),
    );
  }

  writeManifest(manifest: VaultManifest): void {
    const validated = VaultManifestSchema.parse(manifest);
    this.ensureLayout();
    this.manifestCache = null;
    writeFileAtomic(this.manifestPath, YAML.stringify(validated));
    const stat = fs.statSync(this.manifestPath);
    this.manifestCache = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      data: validated,
    };
  }

  packRootDir(kind: PackKind, slug: string): string {
    const validKind = PackKindSchema.parse(kind);
    const validSlug = PackSlugSchema.parse(slug);
    switch (validKind) {
      case "chip":
        return resolveSafePath(this.vaultDir, path.join("shared", "chips", validSlug));
      case "component":
        return resolveSafePath(this.vaultDir, path.join("shared", "components", validSlug));
      case "board":
        return resolveSafePath(this.vaultDir, path.join("shared", "boards", validSlug));
      case "project":
        return resolveSafePath(this.vaultDir, path.join("projects", validSlug));
      default: {
        const _exhaustive: never = validKind;
        throw new Error(`Unsupported pack kind: ${String(_exhaustive)}`);
      }
    }
  }

  categoryDir(kind: PackKind, slug: string, category: AssetCategory): string {
    const validCategory = AssetCategorySchema.parse(category);
    const root = this.packRootDir(kind, slug);
    return resolveSafePath(root, CATEGORY_SUBDIRS[validCategory]);
  }

  private ensurePackDirs(kind: PackKind, slug: string): void {
    const root = this.packRootDir(kind, slug);
    fs.mkdirSync(root, { recursive: true });
    for (const category of AssetCategorySchema.options) {
      fs.mkdirSync(resolveSafePath(root, CATEGORY_SUBDIRS[category]), { recursive: true });
    }
  }

  private sharedBucket(
    manifest: VaultManifest,
    kind: SharedPackKind,
  ): Record<string, SharedPackConfig> {
    if (kind === "chip") return manifest.chips;
    if (kind === "component") return manifest.components;
    return manifest.boards;
  }

  createSharedPack(input: CreateSharedPackInput): SharedPackConfig {
    const kind = SharedPackKindSchema.parse(input.kind);
    const slug = PackSlugSchema.parse(input.slug);
    const name = input.name.trim();
    if (!name) {
      throw new Error("Shared pack name cannot be empty");
    }

    const manifest = this.readManifest();
    const bucket = this.sharedBucket(manifest, kind);
    if (bucket[slug]) {
      throw new Error(`Shared ${kind} "${slug}" already exists`);
    }

    const now = new Date().toISOString();
    const config: SharedPackConfig = {
      kind,
      slug,
      name,
      description: input.description ?? "",
      createdAt: now,
      updatedAt: now,
    };

    this.ensurePackDirs(kind, slug);
    bucket[slug] = config;
    this.writeManifest(manifest);
    return config;
  }

  updateSharedPack(input: UpdateSharedPackInput): SharedPackConfig {
    const kind = SharedPackKindSchema.parse(input.kind);
    const slug = PackSlugSchema.parse(input.slug);
    const manifest = this.readManifest();
    const bucket = this.sharedBucket(manifest, kind);
    const existing = bucket[slug];
    if (!existing) {
      throw new Error(`Shared ${kind} "${slug}" not found`);
    }

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    if (!nextName) {
      throw new Error("Shared pack name cannot be empty");
    }

    const updated: SharedPackConfig = {
      ...existing,
      name: nextName,
      description: input.description ?? existing.description,
      updatedAt: new Date().toISOString(),
    };
    bucket[slug] = updated;
    this.writeManifest(manifest);
    return updated;
  }

  deleteSharedPack(
    kind: SharedPackKind,
    slug: string,
    opts?: { removeFiles?: boolean },
  ): boolean {
    const validKind = SharedPackKindSchema.parse(kind);
    const validSlug = PackSlugSchema.parse(slug);
    const manifest = this.readManifest();
    const bucket = this.sharedBucket(manifest, validKind);
    if (!bucket[validSlug]) {
      return false;
    }

    delete bucket[validSlug];

    const now = new Date().toISOString();
    for (const project of Object.values(manifest.projects)) {
      const list =
        validKind === "chip"
          ? project.uses.chips
          : validKind === "component"
            ? project.uses.components
            : (project.uses.boards ?? []);
      if (list.includes(validSlug)) {
        const filtered = list.filter((s) => s !== validSlug);
        if (validKind === "chip") {
          project.uses.chips = filtered;
        } else if (validKind === "component") {
          project.uses.components = filtered;
        } else if (filtered.length > 0) {
          project.uses.boards = filtered;
        } else {
          delete project.uses.boards;
        }
        project.updatedAt = now;
      }
    }

    this.writeManifest(manifest);
    if (opts?.removeFiles !== false) {
      fs.rmSync(this.packRootDir(validKind, validSlug), { recursive: true, force: true });
    }
    return true;
  }

  createProject(input: CreateProjectInput): ProjectConfig {
    const slug = PackSlugSchema.parse(input.slug);
    const name = input.name.trim();
    if (!name) {
      throw new Error("Project name cannot be empty");
    }

    const manifest = this.readManifest();
    if (manifest.projects[slug]) {
      throw new Error(`Project "${slug}" already exists`);
    }

    const now = new Date().toISOString();
    const project: ProjectConfig = {
      kind: "project",
      slug,
      name,
      description: input.description ?? "",
      uses: normalizeUses(input.uses),
      workspacePath: input.workspacePath ? path.resolve(input.workspacePath) : undefined,
      localAssets: normalizeLocalAssets(input.localAssets),
      createdAt: now,
      updatedAt: now,
    };

    this.ensurePackDirs("project", slug);
    manifest.projects[slug] = project;
    this.writeManifest(manifest);
    return project;
  }

  updateProject(input: UpdateProjectInput): ProjectConfig {
    const slug = PackSlugSchema.parse(input.slug);
    const manifest = this.readManifest();
    const existing = manifest.projects[slug];
    if (!existing) {
      throw new Error(`Project "${slug}" not found`);
    }

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    if (!nextName) {
      throw new Error("Project name cannot be empty");
    }

    const workspacePath =
      input.workspacePath === null
        ? undefined
        : input.workspacePath !== undefined
          ? path.resolve(input.workspacePath)
          : existing.workspacePath;

    const updated: ProjectConfig = {
      ...existing,
      name: nextName,
      description: input.description ?? existing.description,
      uses: input.uses
        ? normalizeUses({
            chips: input.uses.chips ?? existing.uses.chips,
            components: input.uses.components ?? existing.uses.components,
            boards: input.uses.boards ?? existing.uses.boards,
          })
        : existing.uses,
      workspacePath,
      localAssets: input.localAssets
        ? normalizeLocalAssets({
            sdk: input.localAssets.sdk ?? existing.localAssets.sdk,
            svd: input.localAssets.svd ?? existing.localAssets.svd,
            examples: input.localAssets.examples ?? existing.localAssets.examples,
            notes: input.localAssets.notes ?? existing.localAssets.notes,
            pdfs: input.localAssets.pdfs ?? existing.localAssets.pdfs,
          })
        : existing.localAssets,
      updatedAt: new Date().toISOString(),
    };

    manifest.projects[slug] = updated;
    this.writeManifest(manifest);
    return updated;
  }

  deleteProject(slug: string, opts?: { removeFiles?: boolean }): boolean {
    const validSlug = PackSlugSchema.parse(slug);
    const manifest = this.readManifest();
    if (!manifest.projects[validSlug]) {
      return false;
    }

    delete manifest.projects[validSlug];
    this.writeManifest(manifest);
    if (opts?.removeFiles !== false) {
      fs.rmSync(this.packRootDir("project", validSlug), { recursive: true, force: true });
    }
    return true;
  }

  readWorkspaceConfig(workspaceDir: string): WorkspaceLinkConfig | null {
    const resolvedWs = path.resolve(workspaceDir);
    const configPath = resolveSafePath(resolvedWs, WORKSPACE_LINK_FILENAME);
    const stat = fs.lstatSync(configPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      this.workspaceConfigCache.delete(configPath);
      return null;
    }
    const cached = this.workspaceConfigCache.get(configPath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.ino === stat.ino
    ) {
      return cached.data;
    }
    const rawText = fs.readFileSync(configPath, "utf8");
    const parsed: unknown = YAML.parse(rawText);
    const validated = WorkspaceLinkConfigSchema.parse(parsed);
    if (this.workspaceConfigCache.size >= 32) {
      const oldest = this.workspaceConfigCache.keys().next().value;
      if (oldest !== undefined) this.workspaceConfigCache.delete(oldest);
    }
    this.workspaceConfigCache.set(configPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      data: validated,
    });
    return validated;
  }

  syncWorkspaceConfig(projectSlug: string, workspaceDir?: string): ProjectConfig;
  syncWorkspaceConfig(opts: SyncWorkspaceOptions): ProjectConfig;
  syncWorkspaceConfig(
    arg: string | SyncWorkspaceOptions,
    workspaceDirArg?: string,
  ): ProjectConfig {
    if (typeof arg === "string") {
      const slug = PackSlugSchema.parse(arg);
      const manifest = this.readManifest();
      if (manifest.projects[slug]) {
        return this.writeWorkspaceLink(slug, workspaceDirArg);
      }
      if (workspaceDirArg) {
        const imported = this.importWorkspaceConfig(workspaceDirArg, slug);
        if (imported) {
          return imported;
        }
      }
      throw new Error(`Project "${slug}" not found in vault`);
    }

    if (arg.direction === "read" || (!arg.project && arg.workspaceDir)) {
      if (!arg.workspaceDir) {
        throw new Error("workspaceDir is required to read workspace config");
      }
      const imported = this.importWorkspaceConfig(arg.workspaceDir, arg.project);
      if (!imported) {
        throw new Error(
          `Workspace config ${WORKSPACE_LINK_FILENAME} not found in "${arg.workspaceDir}"`,
        );
      }
      return imported;
    }

    if (!arg.project) {
      throw new Error("project slug is required to write workspace config");
    }
    return this.writeWorkspaceLink(arg.project, arg.workspaceDir);
  }

  private writeWorkspaceLink(projectSlug: string, workspaceDirArg?: string): ProjectConfig {
    const slug = PackSlugSchema.parse(projectSlug);
    const manifest = this.readManifest();
    const project = manifest.projects[slug];
    if (!project) {
      throw new Error(`Project "${slug}" not found`);
    }

    const targetWs = workspaceDirArg
      ? path.resolve(workspaceDirArg)
      : project.workspacePath;
    if (!targetWs) {
      throw new Error(`Project "${slug}" has no workspacePath configured`);
    }

    fs.mkdirSync(targetWs, { recursive: true });
    const configPath = resolveSafePath(targetWs, WORKSPACE_LINK_FILENAME);

    const linkConfig = buildWorkspaceLinkConfig(project, targetWs);

    writeFileAtomic(configPath, YAML.stringify(linkConfig));
    this.workspaceConfigCache.delete(configPath);

    if (project.workspacePath !== targetWs) {
      const updated: ProjectConfig = {
        ...project,
        workspacePath: targetWs,
        updatedAt: new Date().toISOString(),
      };
      manifest.projects[slug] = updated;
      this.writeManifest(manifest);
      return updated;
    }

    return project;
  }

  private buildWorkspaceProjectView(
    workspaceDir: string,
    manifest: VaultManifest,
    expectedProjectSlug?: string,
  ): { project: ProjectConfig; isNew: boolean; changed: boolean } | null {
    const resolvedWs = path.resolve(workspaceDir);
    const link = this.readWorkspaceConfig(resolvedWs);
    if (!link) {
      return null;
    }

    if (expectedProjectSlug && link.project !== PackSlugSchema.parse(expectedProjectSlug)) {
      throw new Error(
        `Workspace config belongs to project "${link.project}", expected "${expectedProjectSlug}"`,
      );
    }

    const resolvedLocalAssets = resolveWorkspaceLocalAssets(resolvedWs, link.local_assets);
    const existing = Object.hasOwn(manifest.projects, link.project)
      ? manifest.projects[link.project]
      : undefined;
    const now = new Date().toISOString();

    if (!existing) {
      const created: ProjectConfig = {
        kind: "project",
        slug: link.project,
        name: link.name ?? link.project,
        description: link.description ?? "",
        uses: normalizeUses(link.uses),
        workspacePath: resolvedWs,
        localAssets: resolvedLocalAssets,
        createdAt: now,
        updatedAt: now,
      };
      return { project: created, isNew: true, changed: true };
    }

    if (existing.workspacePath && !isSameWorkspaceDir(existing.workspacePath, resolvedWs)) {
      throw new Error(
        `Workspace conflict: project "${link.project}" is already bound to "${existing.workspacePath}", refusing to rebind to "${resolvedWs}".`,
      );
    }

    const normalizeExistingList = (entries: string[]): string[] =>
      entries.map((e) => (path.isAbsolute(e) ? path.resolve(e) : resolveSafePath(resolvedWs, e)));

    const merged: ProjectConfig = {
      ...existing,
      name: link.name ?? existing.name,
      description: link.description ?? existing.description,
      uses: normalizeUses({
        chips: [...existing.uses.chips, ...link.uses.chips],
        components: [...existing.uses.components, ...link.uses.components],
        boards: [...(existing.uses.boards ?? []), ...(link.uses.boards ?? [])],
      }),
      workspacePath: resolvedWs,
      localAssets: normalizeLocalAssets({
        sdk: [...normalizeExistingList(existing.localAssets.sdk), ...resolvedLocalAssets.sdk],
        svd: [...normalizeExistingList(existing.localAssets.svd), ...resolvedLocalAssets.svd],
        examples: [
          ...normalizeExistingList(existing.localAssets.examples),
          ...resolvedLocalAssets.examples,
        ],
        notes: [...normalizeExistingList(existing.localAssets.notes), ...resolvedLocalAssets.notes],
        pdfs: [...normalizeExistingList(existing.localAssets.pdfs), ...resolvedLocalAssets.pdfs],
      }),
      updatedAt: now,
    };

    const changed =
      merged.name !== existing.name ||
      merged.description !== existing.description ||
      merged.workspacePath !== existing.workspacePath ||
      JSON.stringify(merged.uses) !== JSON.stringify(existing.uses) ||
      JSON.stringify(merged.localAssets) !== JSON.stringify(existing.localAssets);

    return { project: merged, isNew: false, changed };
  }

  private importWorkspaceConfig(
    workspaceDir: string,
    expectedProjectSlug?: string,
  ): ProjectConfig | null {
    const manifest = this.readManifest();
    const view = this.buildWorkspaceProjectView(workspaceDir, manifest, expectedProjectSlug);
    if (!view) {
      return null;
    }

    if (view.isNew || view.changed) {
      this.ensurePackDirs("project", view.project.slug);
      manifest.projects[view.project.slug] = view.project;
      this.writeManifest(manifest);
    }

    return view.project;
  }

  resolveScope(opts?: ResolveScopeOptions): ResolvedScope {
    const manifest = this.manifestSnapshot();

    if (opts?.packId) {
      const { kind, slug } = parsePackId(opts.packId);
      const id = makePackId(kind, slug);
      const project = kind === "project" ? manifest.projects[slug] : undefined;
      return {
        mode: "pack",
        allowedPackIds: [id],
        ...(project
          ? {
              projectSlug: project.slug,
              workspaceDir: project.workspacePath,
              localAssets: structuredClone(project.localAssets),
            }
          : { localAssets: emptyLocalAssets() }),
        description: `Scoped explicitly to pack "${id}".`,
      };
    }

    if (opts?.project) {
      const slug = PackSlugSchema.parse(opts.project);
      const project = manifest.projects[slug];
      if (!project) {
        throw new Error(`Project "${slug}" not found in vault`);
      }
      return {
        mode: "project",
        projectSlug: project.slug,
        workspaceDir: project.workspacePath,
        allowedPackIds: collectProjectPackIds(project),
        localAssets: structuredClone(project.localAssets),
        description: `Scoped to project "${project.slug}" and its mounted shared packs (${project.uses.chips.length} chips, ${project.uses.components.length} components${(project.uses.boards?.length ?? 0) > 0 ? `, ${project.uses.boards!.length} boards` : ""}).`,
      };
    }

    if (opts?.workspaceDir) {
      const resolvedWs = path.resolve(opts.workspaceDir);
      const view = this.buildWorkspaceProjectView(resolvedWs, manifest);
      if (view) {
        return {
          mode: "workspace",
          projectSlug: view.project.slug,
          workspaceDir: resolvedWs,
          allowedPackIds: collectProjectPackIds(view.project),
          localAssets: structuredClone(view.project.localAssets),
          description: `Scoped to workspace "${resolvedWs}" linked to project "${view.project.slug}" via ${WORKSPACE_LINK_FILENAME}.`,
        };
      }
    }

    const allPackIds: PackId[] = [
      ...Object.keys(manifest.chips).map((s) => makePackId("chip", s)),
      ...Object.keys(manifest.components).map((s) => makePackId("component", s)),
      ...Object.keys(manifest.boards).map((s) => makePackId("board", s)),
      ...Object.keys(manifest.projects).map((s) => makePackId("project", s)),
    ];

    return {
      mode: "all",
      allowedPackIds: allPackIds,
      localAssets: emptyLocalAssets(),
      description:
        "Unscoped vault access: returning all packs in vault because no explicit packId, project, or workspace .embedded-mcp.yaml was provided.",
    };
  }
}

function collectProjectPackIds(project: ProjectConfig): PackId[] {
  const ids: PackId[] = [
    makePackId("project", project.slug),
    ...project.uses.chips.map((slug) => makePackId("chip", slug)),
    ...project.uses.components.map((slug) => makePackId("component", slug)),
    ...(project.uses.boards ?? []).map((slug) => makePackId("board", slug)),
  ];
  return Array.from(new Set(ids));
}

function resolveWorkspaceLocalAssets(
  workspaceDir: string,
  partial?: Partial<LocalAssetBindings>,
): LocalAssetBindings {
  if (!partial) {
    return emptyLocalAssets();
  }
  const resolveList = (entries?: string[]): string[] =>
    dedupStrings((entries ?? []).map((entry) => resolveSafePath(workspaceDir, entry)));

  return {
    sdk: resolveList(partial.sdk),
    svd: resolveList(partial.svd),
    examples: resolveList(partial.examples),
    notes: resolveList(partial.notes),
    pdfs: resolveList(partial.pdfs),
  };
}

export function buildWorkspaceLinkConfig(
  project: ProjectConfig,
  workspaceDir?: string,
): WorkspaceLinkConfig {
  const targetWs = workspaceDir ?? project.workspacePath;
  const workspaceLocalAssets = targetWs
    ? serializeWorkspaceLocalAssets(targetWs, project.localAssets)
    : undefined;
  return {
    project: project.slug,
    name: project.name,
    ...(project.description ? { description: project.description } : {}),
    uses: {
      chips: [...project.uses.chips],
      components: [...project.uses.components],
      ...(project.uses.boards?.length ? { boards: [...project.uses.boards] } : {}),
    },
    ...(workspaceLocalAssets ? { local_assets: workspaceLocalAssets } : {}),
  };
}

function serializeWorkspaceLocalAssets(
  workspaceDir: string,
  bindings: LocalAssetBindings,
): Partial<LocalAssetBindings> | undefined {
  const resolvedWs = path.resolve(workspaceDir);
  const toRelative = (entries: string[]): string[] => {
    const out: string[] = [];
    for (const entry of entries) {
      const target = path.isAbsolute(entry)
        ? path.resolve(entry)
        : resolveSafePath(resolvedWs, entry);
      const rel = path.relative(resolvedWs, target);
      if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
        out.push(rel || ".");
      }
    }
    return dedupStrings(out);
  };

  const result: Partial<LocalAssetBindings> = {};
  const sdk = toRelative(bindings.sdk);
  const svd = toRelative(bindings.svd);
  const examples = toRelative(bindings.examples);
  const notes = toRelative(bindings.notes);
  const pdfs = toRelative(bindings.pdfs);

  if (sdk.length > 0) result.sdk = sdk;
  if (svd.length > 0) result.svd = svd;
  if (examples.length > 0) result.examples = examples;
  if (notes.length > 0) result.notes = notes;
  if (pdfs.length > 0) result.pdfs = pdfs;

  return Object.keys(result).length > 0 ? result : undefined;
}
