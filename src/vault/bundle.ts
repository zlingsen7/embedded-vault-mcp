import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type UnzipFileInfo, strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { z } from "zod";
import {
  AssetCategory,
  PackId,
  PackIdSchema,
  PackKind,
  PackSlug,
  PackSlugSchema,
  ProjectConfig,
  AssetCategorySchema,
  CATEGORY_SUBDIRS,
  ManifestPacksSchema,
  ProjectUses,
  SharedPackConfig,
  validateManifestPacks,
  assertValidWindowsTargetPath,
  emptyLocalAssets,
  makePackId,
  parsePackId,
} from "../domain/types.js";
import { PackIndexResult, sha256File, VaultIndexer } from "../indexers/indexer.js";
import {
  ConfirmedFiles, ConfirmedGroupsSchema, expandGroups, fileKey, groupFiles, readConfirmed, updateConfirmed,
} from "./confirmed.js";
import {
  ArchiveLimits,
  extractArchiveSafe,
  isJunkArchivePath,
  resolveArchiveLimits,
  validateArchiveEntryPath,
} from "../ingest/archive.js";
import { VaultDb } from "../storage/db.js";
import { moveFileAcrossDevices, toPosix } from "./fs_utils.js";
import { VaultManager, resolveSafePath } from "./layout.js";

export const VAULT_BUNDLE_FORMAT = "embedded-vault-bundle" as const;
export const VAULT_BUNDLE_VERSION = 1 as const;
export const DEFAULT_BUNDLE_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_BUNDLE_MAX_FILE_BYTES = 128 * 1024 * 1024;
const DEFAULT_BUNDLE_MAX_FILES = 20_000;
const ALREADY_COMPRESSED_EXTENSIONS = new Set([
  ".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif",
  ".zip", ".gz", ".tgz", ".7z", ".rar", ".bz2", ".xz",
]);
const MAX_BUNDLE_JSON_PROBE_BYTES = 8 * 1024 * 1024;
const BUNDLE_MANIFEST_FILENAME = "bundle.json";

export const ConflictStrategySchema = z.enum(["merge", "skip", "overwrite"]);
export type ConflictStrategy = z.infer<typeof ConflictStrategySchema>;

export const BundleScopeSchema = z.enum(["vault", "project", "pack"]);
export type BundleScope = z.infer<typeof BundleScopeSchema>;

export const VaultBundleManifestSchema = z
  .object({
    format: z.literal(VAULT_BUNDLE_FORMAT),
    version: z.literal(VAULT_BUNDLE_VERSION),
    createdAt: z.string().min(1),
    scope: BundleScopeSchema,
    rootPackId: PackIdSchema.optional(),
    includeMountedShared: z.boolean().optional(),
    ...ManifestPacksSchema.shape,
    confirmed: z.record(PackIdSchema, ConfirmedGroupsSchema).optional(),
  })
  .superRefine((manifest, ctx) => {
    validateManifestPacks(manifest, ctx);
    if (manifest.rootPackId) {
      const { kind, slug } = parsePackId(manifest.rootPackId);
      const bucket =
        kind === "chip"
          ? manifest.chips
          : kind === "component"
            ? manifest.components
            : kind === "board"
              ? manifest.boards
              : manifest.projects;
      if (!bucket[slug]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rootPackId"],
          message: `rootPackId "${manifest.rootPackId}" is not declared in bundle manifest`,
        });
      }
    }
  });
export type VaultBundleManifest = z.infer<typeof VaultBundleManifestSchema>;

export interface ExportVaultBundleOptions {
  packId?: string;
  includeMountedShared?: boolean;
  maxBytes?: number;
}

export interface ExportBundleResult {
  buffer: Buffer;
  filename: string;
  summary: {
    scope: BundleScope;
    packCount: number;
    fileCount: number;
    totalBytes: number;
    packs: PackId[];
  };
  warnings: string[];
}

export interface BundlePackInspectInfo {
  packId: PackId;
  kind: PackKind;
  slug: PackSlug;
  name: string;
  description: string;
  conflict: boolean;
  fileCount: number;
  totalBytes: number;
  uses?: ProjectUses;
}

export type BundleInspectResult =
  | { isBundle: false }
  | {
      isBundle: true;
      manifest: VaultBundleManifest;
      packs: BundlePackInspectInfo[];
      totalFiles: number;
      totalBytes: number;
      warnings: string[];
    };

export interface ImportVaultBundleOptions {
  conflictStrategy?: ConflictStrategy;
  selectedPackIds?: string[];
  limits?: Partial<ArchiveLimits>;
}

export interface ImportBundleResult {
  importedPacks: PackId[];
  skippedPacks: PackId[];
  filesImported: number;
  indexResults: PackIndexResult[];
  warnings: string[];
}

interface ParsedBundleAssetPath {
  packId: PackId;
  kind: PackKind;
  slug: PackSlug;
  category: AssetCategory;
  categoryDir: string;
  subRel: string;
}

function sanitizeZipFilename(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "vault-bundle.zip";
}

function buildBundleFilename(
  scope: BundleScope,
  createdAtIso: string,
  rootPack?: { kind: PackKind; slug: PackSlug },
): string {
  const dateStamp = createdAtIso.slice(0, 10);
  if (scope === "vault" || !rootPack) {
    return sanitizeZipFilename(`embedded-vault-backup-${dateStamp}.zip`);
  }
  return sanitizeZipFilename(`${rootPack.kind}-${rootPack.slug}-${dateStamp}.zip`);
}

function resolveBundleArchiveLimits(limits?: Partial<ArchiveLimits>): ArchiveLimits {
  return resolveArchiveLimits({
    maxFiles: limits?.maxFiles ?? DEFAULT_BUNDLE_MAX_FILES,
    maxTotalBytes: limits?.maxTotalBytes ?? DEFAULT_BUNDLE_MAX_BYTES,
    maxFileBytes: limits?.maxFileBytes ?? DEFAULT_BUNDLE_MAX_FILE_BYTES,
    maxDepth: limits?.maxDepth ?? 4,
  });
}

function isZipDirectoryOrSymlink(info: UnzipFileInfo, cleanRel: string): boolean {
  if (cleanRel === "" || info.name.endsWith("/") || info.name.endsWith("\\")) {
    return true;
  }
  const unixMode = (info.attrs >>> 16) & 0o170000;
  if (unixMode === 0o040000 || unixMode === 0o120000) {
    return true;
  }
  return unixMode === 0 && (info.attrs & 0x10) !== 0 && info.originalSize === 0;
}

export function isVaultBundleZip(zipBuffer: Buffer): boolean {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0) {
    return false;
  }
  try {
    const u8 = new Uint8Array(zipBuffer.buffer, zipBuffer.byteOffset, zipBuffer.byteLength);
    let sawBundleManifest = false;
    let rawManifestKey: string | null = null;
    const unzipped = unzipSync(u8, {
      filter(info) {
        const cleanRel = validateArchiveEntryPath(info.name);
        if (cleanRel !== BUNDLE_MANIFEST_FILENAME) {
          return false;
        }
        if (isZipDirectoryOrSymlink(info, cleanRel)) {
          return false;
        }
        if (Math.max(info.originalSize, info.size) > MAX_BUNDLE_JSON_PROBE_BYTES) {
          return false;
        }
        sawBundleManifest = true;
        rawManifestKey = info.name;
        return true;
      },
    });
    if (!sawBundleManifest || !rawManifestKey) {
      return false;
    }
    const manifestBytes = unzipped[rawManifestKey];
    if (!manifestBytes || manifestBytes.byteLength > MAX_BUNDLE_JSON_PROBE_BYTES) {
      return false;
    }
    const parsed: unknown = JSON.parse(strFromU8(manifestBytes));
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as Record<string, unknown>).format === VAULT_BUNDLE_FORMAT
    );
  } catch {
    return false;
  }
}

function walkDirFilesSafe(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const rootStat = fs.lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }
  const realRoot = fs.realpathSync(rootDir);
  const out: string[] = [];
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootDir, rel: "" }];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    const entries = fs
      .readdirSync(current.abs, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      if (isJunkArchivePath(rel)) {
        continue;
      }
      const fullPath = path.join(current.abs, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === "node_modules") {
          continue;
        }
        const realEntry = fs.realpathSync(fullPath);
        const relReal = path.relative(realRoot, realEntry);
        if (relReal === ".." || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
          continue;
        }
        stack.push({ abs: fullPath, rel });
      } else if (entry.isFile()) {
        out.push(fullPath);
      }
    }
  }

  out.sort();
  return out;
}

function packZipPrefix(kind: PackKind, slug: PackSlug): string {
  switch (kind) {
    case "chip":
      return `shared/chips/${slug}`;
    case "component":
      return `shared/components/${slug}`;
    case "board":
      return `shared/boards/${slug}`;
    case "project":
      return `projects/${slug}`;
  }
}

function localAssetZipPrefix(
  categoryDir: string,
  idx: number,
  absTarget: string,
  workspacePath?: string,
): string {
  if (workspacePath) {
    const rel = path.relative(path.resolve(workspacePath), absTarget);
    if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const cleanRel = rel === "" ? "workspace" : toPosix(rel);
      return `${categoryDir}/local/${cleanRel}`;
    }
  }
  return `${categoryDir}/local/${idx}-${path.basename(absTarget)}`;
}

function pickUniqueZipPath(
  candidatePath: string,
  existingFiles: Record<string, unknown>,
): string {
  if (!Object.hasOwn(existingFiles, candidatePath)) {
    return candidatePath;
  }
  const dir = path.posix.dirname(candidatePath);
  const ext = path.posix.extname(candidatePath);
  const base = path.posix.basename(candidatePath, ext);
  for (let n = 1; n < 10_000; n += 1) {
    const next = `${dir}/${base}-${n}${ext}`;
    if (!Object.hasOwn(existingFiles, next)) {
      return next;
    }
  }
  throw new Error(`Unable to allocate unique archive path for "${candidatePath}"`);
}

function stripPortableProjectConfig(project: ProjectConfig): ProjectConfig {
  return {
    kind: "project",
    slug: project.slug,
    name: project.name,
    description: project.description,
    uses: {
      chips: [...project.uses.chips],
      components: [...project.uses.components],
      ...(project.uses.boards?.length ? { boards: [...project.uses.boards] } : {}),
    },
    localAssets: emptyLocalAssets(),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

export function exportVaultBundle(
  vault: VaultManager,
  opts?: ExportVaultBundleOptions,
): ExportBundleResult {
  const maxBytes = opts?.maxBytes ?? DEFAULT_BUNDLE_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new Error("maxBytes must be a positive integer");
  }

  const includeMountedShared = opts?.includeMountedShared !== false;
  const manifest = vault.readManifest();
  const chips: Record<string, SharedPackConfig> = {};
  const components: Record<string, SharedPackConfig> = {};
  const boards: Record<string, SharedPackConfig> = {};
  const projects: Record<string, ProjectConfig> = {};
  const warnings: string[] = [];

  let scope: BundleScope = "vault";
  let rootPack: { kind: PackKind; slug: PackSlug } | undefined;

  if (opts?.packId) {
    const parsed = parsePackId(opts.packId);
    rootPack = parsed;
    if (parsed.kind === "chip") {
      const chip = manifest.chips[parsed.slug];
      if (!chip) {
        throw new Error(`Pack "chip:${parsed.slug}" not found in vault`);
      }
      scope = "pack";
      chips[parsed.slug] = structuredClone(chip);
    } else if (parsed.kind === "component") {
      const comp = manifest.components[parsed.slug];
      if (!comp) {
        throw new Error(`Pack "component:${parsed.slug}" not found in vault`);
      }
      scope = "pack";
      components[parsed.slug] = structuredClone(comp);
    } else if (parsed.kind === "board") {
      const board = manifest.boards[parsed.slug];
      if (!board) {
        throw new Error(`Pack "board:${parsed.slug}" not found in vault`);
      }
      scope = "pack";
      boards[parsed.slug] = structuredClone(board);
    } else {
      const project = manifest.projects[parsed.slug];
      if (!project) {
        throw new Error(`Pack "project:${parsed.slug}" not found in vault`);
      }
      scope = "project";
      projects[parsed.slug] = stripPortableProjectConfig(project);
      if (includeMountedShared) {
        for (const chipSlug of project.uses.chips) {
          const chip = manifest.chips[chipSlug];
          if (chip) {
            chips[chipSlug] = structuredClone(chip);
          } else {
            warnings.push(`Mounted chip "${chipSlug}" not found in vault.yaml and omitted`);
          }
        }
        for (const compSlug of project.uses.components) {
          const comp = manifest.components[compSlug];
          if (comp) {
            components[compSlug] = structuredClone(comp);
          } else {
            warnings.push(`Mounted component "${compSlug}" not found in vault.yaml and omitted`);
          }
        }
        for (const boardSlug of project.uses.boards ?? []) {
          const board = manifest.boards[boardSlug];
          if (board) {
            boards[boardSlug] = structuredClone(board);
          } else {
            warnings.push(`Mounted board "${boardSlug}" not found in vault.yaml and omitted`);
          }
        }
      }
    }
  } else {
    for (const [slug, chip] of Object.entries(manifest.chips)) {
      chips[slug] = structuredClone(chip);
    }
    for (const [slug, comp] of Object.entries(manifest.components)) {
      components[slug] = structuredClone(comp);
    }
    for (const [slug, board] of Object.entries(manifest.boards)) {
      boards[slug] = structuredClone(board);
    }
    for (const [slug, project] of Object.entries(manifest.projects)) {
      projects[slug] = stripPortableProjectConfig(project);
    }
  }

  const zipFiles: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {};
  const confirmed: NonNullable<VaultBundleManifest["confirmed"]> = {};
  let fileCount = 0;
  let totalBytes = 0;

  const addFileBytes = (zipPath: string, data: Buffer): void => {
    const cleanZipPath = validateArchiveEntryPath(zipPath);
    if (!cleanZipPath || cleanZipPath === BUNDLE_MANIFEST_FILENAME) {
      throw new Error(`Invalid bundle asset path "${zipPath}"`);
    }
    if (totalBytes + data.length > maxBytes) {
      throw new Error(`Vault bundle exceeds maxBytes limit (${maxBytes} bytes)`);
    }
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const ext = path.posix.extname(cleanZipPath).toLowerCase();
    zipFiles[cleanZipPath] = ALREADY_COMPRESSED_EXTENSIONS.has(ext) ? [view, { level: 0 }] : view;
    fileCount += 1;
    totalBytes += data.length;
  };

  const addPackVaultFiles = (kind: PackKind, slug: PackSlug): void => {
    const prefix = packZipPrefix(kind, slug);
    const existing = readConfirmed(vault.packRootDir(kind, slug));
    const portable: ConfirmedFiles = new Map();
    for (const category of AssetCategorySchema.options) {
      const catDir = vault.categoryDir(kind, slug, category);
      const catSubdir = CATEGORY_SUBDIRS[category];
      for (const fileAbs of walkDirFilesSafe(catDir)) {
        const subRel = toPosix(path.relative(catDir, fileAbs));
        const zipPath = `${prefix}/${catSubdir}/${subRel}`;
        const data = fs.readFileSync(fileAbs);
        addFileBytes(zipPath, data);
        const rel = `${catSubdir}/${subRel}`;
        const entry = existing.get(fileKey(rel));
        if (entry && entry.sha256 === crypto.createHash("sha256").update(data).digest("hex")) {
          portable.set(fileKey(rel), { ...entry, path: rel });
        }
      }
    }
    if (portable.size) confirmed[makePackId(kind, slug)] = groupFiles(portable);
  };

  for (const slug of Object.keys(chips).sort()) {
    addPackVaultFiles("chip", slug);
  }
  for (const slug of Object.keys(components).sort()) {
    addPackVaultFiles("component", slug);
  }
  for (const slug of Object.keys(boards).sort()) {
    addPackVaultFiles("board", slug);
  }
  for (const slug of Object.keys(projects).sort()) {
    addPackVaultFiles("project", slug);
    const originalProject = manifest.projects[slug];
    if (!originalProject) {
      continue;
    }
    const prefix = packZipPrefix("project", slug);
    const bindings: ReadonlyArray<readonly [AssetCategory, readonly string[]]> = [
      ["sdk", originalProject.localAssets.sdk],
      ["svd", originalProject.localAssets.svd],
      ["example", originalProject.localAssets.examples],
      ["note", originalProject.localAssets.notes],
      ["pdf", originalProject.localAssets.pdfs],
    ];
    for (const [category, entries] of bindings) {
      const catSubdir = CATEGORY_SUBDIRS[category];
      for (const [idx, rawEntry] of entries.entries()) {
        const absTarget =
          originalProject.workspacePath && !path.isAbsolute(rawEntry)
            ? resolveSafePath(originalProject.workspacePath, rawEntry)
            : path.resolve(rawEntry);
        if (!fs.existsSync(absTarget)) {
          warnings.push(`Local ${category} file not found on disk and skipped: "${absTarget}"`);
          continue;
        }
        const st = fs.lstatSync(absTarget);
        if (st.isSymbolicLink()) {
          warnings.push(`Skipped symlink local ${category} binding: "${absTarget}"`);
          continue;
        }
        const localPrefix = localAssetZipPrefix(
          catSubdir,
          idx,
          absTarget,
          originalProject.workspacePath,
        );
        if (st.isFile()) {
          if (isJunkArchivePath(path.basename(absTarget))) {
            continue;
          }
          const targetZipPath = pickUniqueZipPath(`${prefix}/${localPrefix}`, zipFiles);
          addFileBytes(targetZipPath, fs.readFileSync(absTarget));
        } else if (st.isDirectory()) {
          for (const fileAbs of walkDirFilesSafe(absTarget)) {
            const subRel = toPosix(path.relative(absTarget, fileAbs));
            const targetZipPath = pickUniqueZipPath(
              `${prefix}/${localPrefix}/${subRel}`,
              zipFiles,
            );
            addFileBytes(targetZipPath, fs.readFileSync(fileAbs));
          }
        }
      }
    }
  }

  const createdAt = new Date().toISOString();
  const bundleManifest = VaultBundleManifestSchema.parse({
    format: VAULT_BUNDLE_FORMAT,
    version: VAULT_BUNDLE_VERSION,
    createdAt,
    scope,
    ...(rootPack ? { rootPackId: makePackId(rootPack.kind, rootPack.slug) } : {}),
    ...(scope === "project" ? { includeMountedShared } : {}),
    chips,
    components,
    boards,
    projects,
    ...(Object.keys(confirmed).length ? { confirmed } : {}),
  });

  const manifestBytes = strToU8(JSON.stringify(bundleManifest));
  if (manifestBytes.byteLength > MAX_BUNDLE_JSON_PROBE_BYTES) {
    throw new Error("Bundle manifest too large. Export smaller packs separately.");
  }
  if (totalBytes + manifestBytes.byteLength > maxBytes) {
    throw new Error(`Vault bundle exceeds maxBytes limit (${maxBytes} bytes)`);
  }
  zipFiles[BUNDLE_MANIFEST_FILENAME] = manifestBytes;

  const compressed = zipSync(zipFiles, { level: 6 });
  if (compressed.byteLength > maxBytes) {
    throw new Error(`Vault bundle exceeds maxBytes limit (${maxBytes} bytes)`);
  }

  const packs: PackId[] = [
    ...Object.keys(chips).sort().map((s) => makePackId("chip", s)),
    ...Object.keys(components).sort().map((s) => makePackId("component", s)),
    ...Object.keys(boards).sort().map((s) => makePackId("board", s)),
    ...Object.keys(projects).sort().map((s) => makePackId("project", s)),
  ];

  return {
    buffer: Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength),
    filename: buildBundleFilename(scope, createdAt, rootPack),
    summary: {
      scope,
      packCount: packs.length,
      fileCount,
      totalBytes,
      packs,
    },
    warnings,
  };
}

function parseBundleAssetPath(
  rawRelPath: string,
  bundleManifest: VaultBundleManifest,
): ParsedBundleAssetPath {
  const cleanRel = validateArchiveEntryPath(rawRelPath);
  if (!cleanRel || cleanRel === BUNDLE_MANIFEST_FILENAME) {
    throw new Error(`Invalid bundle asset path "${rawRelPath}"`);
  }
  const parts = cleanRel.split("/");

  let kind: PackKind;
  let slug: PackSlug;
  let catDirName: string;
  let subParts: string[];

  if (parts[0] === "shared") {
    if (parts.length < 5) {
      throw new Error(`Invalid bundle asset path "${rawRelPath}"`);
    }
    if (parts[1] === "chips") {
      kind = "chip";
    } else if (parts[1] === "components") {
      kind = "component";
    } else if (parts[1] === "boards") {
      kind = "board";
    } else {
      throw new Error(`Invalid bundle shared directory in "${rawRelPath}"`);
    }
    slug = PackSlugSchema.parse(parts[2]);
    catDirName = parts[3]!;
    subParts = parts.slice(4);
  } else if (parts[0] === "projects") {
    if (parts.length < 4) {
      throw new Error(`Invalid bundle asset path "${rawRelPath}"`);
    }
    kind = "project";
    slug = PackSlugSchema.parse(parts[1]);
    catDirName = parts[2]!;
    subParts = parts.slice(3);
  } else {
    throw new Error(`Unexpected root entry "${rawRelPath}" in vault bundle`);
  }

  const category = AssetCategorySchema.options.find((key) => CATEGORY_SUBDIRS[key] === catDirName);
  if (!category) {
    throw new Error(`Invalid bundle category directory "${catDirName}" in "${rawRelPath}"`);
  }

  const subRel = subParts.join("/");
  if (!subRel) {
    throw new Error(`Empty bundle asset sub-path in "${rawRelPath}"`);
  }

  const declared =
    kind === "chip"
      ? bundleManifest.chips[slug]
      : kind === "component"
        ? bundleManifest.components[slug]
        : kind === "board"
          ? bundleManifest.boards[slug]
          : bundleManifest.projects[slug];
  if (!declared) {
    throw new Error(
      `Bundle entry "${rawRelPath}" belongs to undeclared pack "${makePackId(kind, slug)}"`,
    );
  }

  return {
    packId: makePackId(kind, slug),
    kind,
    slug,
    category,
    categoryDir: catDirName,
    subRel,
  };
}

function parseAndValidateBundleManifest(
  stagingDir: string,
  extractedFiles: readonly string[],
  warnings: string[],
): VaultBundleManifest {
  const manifestAbs = resolveSafePath(stagingDir, BUNDLE_MANIFEST_FILENAME);
  if (!extractedFiles.includes(BUNDLE_MANIFEST_FILENAME) || !fs.existsSync(manifestAbs)) {
    throw new Error(`Archive is not a valid vault bundle (missing ${BUNDLE_MANIFEST_FILENAME})`);
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fs.readFileSync(manifestAbs, "utf8")) as unknown;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid ${BUNDLE_MANIFEST_FILENAME}: ${msg}`);
  }

  const manifest = VaultBundleManifestSchema.parse(parsedRaw);
  const declared = new Set(buildBundlePackList(manifest).map(p => p.packId));
  const extracted = new Set(extractedFiles);
  for (const [id, groups] of Object.entries(manifest.confirmed ?? {})) {
    if (!declared.has(PackIdSchema.parse(id))) throw new Error("Metadata for undeclared pack");
    const { kind, slug } = parsePackId(id);
    for (const group of groups ?? []) {
      for (const file of group.files) {
        const rel = `${packZipPrefix(kind, slug)}/${file.path}`;
        if (!extracted.has(rel) || sha256File(resolveSafePath(stagingDir, rel)) !== file.sha256) {
          throw new Error(`Metadata does not match bundled file "${rel}"`);
        }
      }
    }
  }

  for (const [slug, project] of Object.entries(manifest.projects)) {
    const hasLocalEntries =
      project.localAssets.sdk.length > 0 ||
      project.localAssets.svd.length > 0 ||
      project.localAssets.examples.length > 0 ||
      project.localAssets.notes.length > 0 ||
      project.localAssets.pdfs.length > 0;
    if (project.workspacePath || hasLocalEntries) {
      warnings.push(
        `Ignored machine-specific workspacePath/localAssets metadata on bundled project "${slug}".`,
      );
      manifest.projects[slug] = stripPortableProjectConfig(project);
    }
  }

  return manifest;
}

function buildBundlePackList(manifest: VaultBundleManifest): Array<
  | { packId: PackId; kind: "chip" | "component" | "board"; slug: PackSlug; entry: SharedPackConfig }
  | { packId: PackId; kind: "project"; slug: PackSlug; entry: ProjectConfig }
> {
  const out: Array<
    | { packId: PackId; kind: "chip" | "component" | "board"; slug: PackSlug; entry: SharedPackConfig }
    | { packId: PackId; kind: "project"; slug: PackSlug; entry: ProjectConfig }
  > = [];
  for (const slug of Object.keys(manifest.chips).sort()) {
    out.push({
      packId: makePackId("chip", slug),
      kind: "chip",
      slug,
      entry: manifest.chips[slug]!,
    });
  }
  for (const slug of Object.keys(manifest.components).sort()) {
    out.push({
      packId: makePackId("component", slug),
      kind: "component",
      slug,
      entry: manifest.components[slug]!,
    });
  }
  for (const slug of Object.keys(manifest.boards).sort()) {
    out.push({
      packId: makePackId("board", slug),
      kind: "board",
      slug,
      entry: manifest.boards[slug]!,
    });
  }
  for (const slug of Object.keys(manifest.projects).sort()) {
    out.push({
      packId: makePackId("project", slug),
      kind: "project",
      slug,
      entry: manifest.projects[slug]!,
    });
  }
  return out;
}

export async function inspectVaultBundle(
  zipBuffer: Buffer,
  vault: VaultManager,
  limits?: Partial<ArchiveLimits>,
): Promise<BundleInspectResult> {
  const effectiveLimits = resolveBundleArchiveLimits(limits);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emb-vault-inspect-"));

  try {
    const extracted = await extractArchiveSafe(zipBuffer, "bundle.zip", tmpDir, effectiveLimits);
    const warnings = [...extracted.warnings];
    if (extracted.skippedJunk > 0) {
      warnings.push(`Skipped ${extracted.skippedJunk} OS/VCS junk entries in bundle.`);
    }

    if (!extracted.extractedFiles.includes(BUNDLE_MANIFEST_FILENAME)) {
      return { isBundle: false };
    }

    const bundleManifest = parseAndValidateBundleManifest(
      tmpDir,
      extracted.extractedFiles,
      warnings,
    );

    const countsByPack = new Map<PackId, { fileCount: number; totalBytes: number }>();
    let totalFiles = 0;
    let totalBytes = 0;

    for (const relPath of extracted.extractedFiles) {
      if (relPath === BUNDLE_MANIFEST_FILENAME) {
        continue;
      }
      const mapped = parseBundleAssetPath(relPath, bundleManifest);
      const absPath = resolveSafePath(tmpDir, relPath);
      const size = fs.statSync(absPath).size;
      const cur = countsByPack.get(mapped.packId) ?? { fileCount: 0, totalBytes: 0 };
      cur.fileCount += 1;
      cur.totalBytes += size;
      countsByPack.set(mapped.packId, cur);
      totalFiles += 1;
      totalBytes += size;
    }

    const existingManifest = vault.readManifest();
    const packs: BundlePackInspectInfo[] = buildBundlePackList(bundleManifest).map((item) => {
      const counts = countsByPack.get(item.packId) ?? { fileCount: 0, totalBytes: 0 };
      const conflict =
        item.kind === "chip"
          ? Boolean(existingManifest.chips[item.slug])
          : item.kind === "component"
            ? Boolean(existingManifest.components[item.slug])
            : item.kind === "board"
              ? Boolean(existingManifest.boards[item.slug])
              : Boolean(existingManifest.projects[item.slug]);
      return {
        packId: item.packId,
        kind: item.kind,
        slug: item.slug,
        name: item.entry.name,
        description: item.entry.description,
        conflict,
        fileCount: counts.fileCount,
        totalBytes: counts.totalBytes,
        ...(item.kind === "project" ? { uses: item.entry.uses } : {}),
      };
    });

    return {
      isBundle: true,
      manifest: bundleManifest,
      packs,
      totalFiles,
      totalBytes,
      warnings,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function importVaultBundle(
  zipBuffer: Buffer,
  vault: VaultManager,
  db: VaultDb,
  opts?: ImportVaultBundleOptions,
): Promise<ImportBundleResult> {
  const conflictStrategy = ConflictStrategySchema.parse(opts?.conflictStrategy ?? "merge");
  const effectiveLimits = resolveBundleArchiveLimits(opts?.limits);

  vault.ensureLayout();
  const stagingRoot = path.join(vault.vaultDir, ".staging");
  fs.mkdirSync(stagingRoot, { recursive: true });
  const stagingDir = path.join(stagingRoot, `bundle-import-${crypto.randomUUID()}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    const extracted = await extractArchiveSafe(
      zipBuffer,
      "bundle.zip",
      stagingDir,
      effectiveLimits,
    );
    const warnings = [...extracted.warnings];
    if (extracted.skippedJunk > 0) {
      warnings.push(`Skipped ${extracted.skippedJunk} OS/VCS junk entries in bundle.`);
    }

    const bundleManifest = parseAndValidateBundleManifest(
      stagingDir,
      extracted.extractedFiles,
      warnings,
    );

    const filesByPack = new Map<
      PackId,
      Array<{ srcAbs: string; category: AssetCategory; subRel: string }>
    >();
    for (const relPath of extracted.extractedFiles) {
      if (relPath === BUNDLE_MANIFEST_FILENAME) {
        continue;
      }
      const mapped = parseBundleAssetPath(relPath, bundleManifest);
      const srcAbs = resolveSafePath(stagingDir, relPath);
      const list = filesByPack.get(mapped.packId) ?? [];
      list.push({ srcAbs, category: mapped.category, subRel: mapped.subRel });
      filesByPack.set(mapped.packId, list);
    }

    const declaredPacks = buildBundlePackList(bundleManifest);
    const declaredPackSet = new Set(declaredPacks.map((p) => p.packId));

    let selectedSet: Set<PackId>;
    if (opts?.selectedPackIds !== undefined) {
      selectedSet = new Set<PackId>();
      for (const rawId of opts.selectedPackIds) {
        const validId = PackIdSchema.parse(rawId);
        if (!declaredPackSet.has(validId)) {
          throw new Error(`Selected pack "${validId}" is not declared in bundle`);
        }
        selectedSet.add(validId);
      }
    } else {
      selectedSet = declaredPackSet;
    }

    const importedPacks: PackId[] = [];
    const skippedPacks: PackId[] = [];
    const indexResults: PackIndexResult[] = [];
    let filesImported = 0;
    const indexer = new VaultIndexer(vault, db);

    for (const item of declaredPacks) {
      if (!selectedSet.has(item.packId)) {
        continue;
      }

      const manifest = vault.readManifest();
      const existsInVault =
        item.kind === "chip"
          ? Boolean(manifest.chips[item.slug])
          : item.kind === "component"
            ? Boolean(manifest.components[item.slug])
            : item.kind === "board"
              ? Boolean(manifest.boards[item.slug])
              : Boolean(manifest.projects[item.slug]);

      if (existsInVault && conflictStrategy === "skip") {
        skippedPacks.push(item.packId);
        continue;
      }

      const now = new Date().toISOString();
      if (existsInVault && conflictStrategy === "overwrite") {
        fs.rmSync(vault.packRootDir(item.kind, item.slug), { recursive: true, force: true });
        db.deletePackData(item.packId);
      }

      for (const category of AssetCategorySchema.options) {
        fs.mkdirSync(vault.categoryDir(item.kind, item.slug, category), { recursive: true });
      }

      if (item.kind === "project") {
        const existing = manifest.projects[item.slug];
        if (existing && conflictStrategy === "merge") {
          const mergedBoards = Array.from(
            new Set([...(existing.uses.boards ?? []), ...(item.entry.uses.boards ?? [])]),
          );
          manifest.projects[item.slug] = {
            ...existing,
            description: existing.description || item.entry.description,
            uses: {
              chips: Array.from(new Set([...existing.uses.chips, ...item.entry.uses.chips])),
              components: Array.from(
                new Set([...existing.uses.components, ...item.entry.uses.components]),
              ),
              ...(mergedBoards.length > 0 ? { boards: mergedBoards } : {}),
            },
            updatedAt: now,
          };
        } else {
          manifest.projects[item.slug] = {
            kind: "project",
            slug: item.slug,
            name: item.entry.name,
            description: item.entry.description,
            uses: {
              chips: [...item.entry.uses.chips],
              components: [...item.entry.uses.components],
              ...(item.entry.uses.boards?.length ? { boards: [...item.entry.uses.boards] } : {}),
            },
            localAssets: emptyLocalAssets(),
            createdAt: item.entry.createdAt,
            updatedAt: now,
          };
        }
      } else {
        const bucket =
          item.kind === "chip"
            ? manifest.chips
            : item.kind === "component"
              ? manifest.components
              : manifest.boards;
        const existing = bucket[item.slug];
        if (existing && conflictStrategy === "merge") {
          bucket[item.slug] = {
            ...existing,
            description: existing.description || item.entry.description,
            updatedAt: now,
          };
        } else {
          bucket[item.slug] = {
            kind: item.kind,
            slug: item.slug,
            name: item.entry.name,
            description: item.entry.description,
            createdAt: item.entry.createdAt,
            updatedAt: now,
          };
        }
      }

      vault.writeManifest(manifest);

      const packFiles = filesByPack.get(item.packId) ?? [];
      const catDirCache = new Map<AssetCategory, string>();
      const createdDirs = new Set<string>();
      const importedDestByRel = new Map<string, string>();
      for (const file of packFiles) {
        assertValidWindowsTargetPath(file.subRel);
        let catDir = catDirCache.get(file.category);
        if (!catDir) {
          catDir = vault.categoryDir(item.kind, item.slug, file.category);
          catDirCache.set(file.category, catDir);
        }
        const destAbs = resolveSafePath(catDir, file.subRel);
        const parentDir = path.dirname(destAbs);
        if (!createdDirs.has(parentDir)) {
          fs.mkdirSync(parentDir, { recursive: true });
          createdDirs.add(parentDir);
        }
        moveFileAcrossDevices(file.srcAbs, destAbs);
        importedDestByRel.set(fileKey(`${CATEGORY_SUBDIRS[file.category]}/${file.subRel}`), destAbs);
        filesImported += 1;
      }

      const incoming = expandGroups(bundleManifest.confirmed?.[item.packId] ?? []);
      const root = vault.packRootDir(item.kind, item.slug);
      const idxRes = updateConfirmed([root], files => {
        for (const file of packFiles) {
          const key = fileKey(`${CATEGORY_SUBDIRS[file.category]}/${file.subRel}`);
          const entry = incoming.get(key);
          const old = files.get(key);
          if (entry) files.set(key, entry);
          else if (old) {
            const destAbs = importedDestByRel.get(key);
            if (!destAbs || old.sha256 !== sha256File(destAbs)) files.delete(key);
          }
        }
      }, () => indexer.indexPack(item.kind, item.slug, { force: true }));
      indexResults.push(idxRes);
      warnings.push(...idxRes.warnings);
      importedPacks.push(item.packId);
    }

    return {
      importedPacks,
      skippedPacks,
      filesImported,
      indexResults,
      warnings,
    };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
