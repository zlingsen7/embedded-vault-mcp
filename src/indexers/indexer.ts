import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AssetCategory,
  AssetRecord,
  PackId,
  PackKind,
  PackKindSchema,
  PackSlugSchema,
  PdfSubtype,
  ProjectConfig,
  makePackId,
} from "../domain/types.js";
import { isJunkArchivePath } from "../ingest/archive.js";
import { classifyPdfSubtype } from "../ingest/classifier.js";
import { VaultDb } from "../storage/db.js";
import { readConfirmed } from "../vault/confirmed.js";
import { VaultManager } from "../vault/layout.js";
import { parseCSymbols } from "./c_parser.js";
import type { CodeRef } from "./code_refs.js";
import { scanExamples } from "./examples.js";
import { parseNoteSections } from "./notes.js";
import { parseSvdRegisters } from "./svd_parser.js";

export interface IndexPackOptions {
  force?: boolean;
  /** Rehash these imports even when size and mtime match, and propagate parse errors. */
  importedPaths?: ReadonlySet<string>;
  pdfSubtypeOverrides?: Record<string, PdfSubtype>;
}

export interface PackIndexResult {
  packId: PackId;
  indexedAssets: number;
  skippedAssets: number;
  removedAssets: number;
  symbolsIndexed: number;
  registersIndexed: number;
  examplesIndexed: number;
  noteSectionsIndexed: number;
  warnings: string[];
}

export interface VaultIndexResult {
  packs: PackIndexResult[];
  totalIndexedAssets: number;
  totalSkippedAssets: number;
  totalRemovedAssets: number;
  warnings: string[];
}

interface CandidateAsset {
  category: AssetCategory;
  relPath: string;
  subRel: string;
  absPath: string;
  origin: "vault" | "local";
}

const ALL_CATEGORIES: readonly AssetCategory[] = ["sdk", "svd", "example", "note", "pdf"];
const CATEGORY_SUBDIR_NAME: Record<AssetCategory, string> = {
  sdk: "sdk",
  svd: "svd",
  example: "examples",
  note: "notes",
  pdf: "pdfs",
};

const C_PARSE_EXTENSIONS = new Set([
  ".h",
  ".hpp",
  ".hh",
  ".hxx",
  ".c",
  ".cpp",
  ".cc",
  ".cxx",
]);

const SVD_EXTENSIONS = new Set([".svd", ".xml"]);
const MAX_CODE_FTS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_HASH_BUFFER_BYTES = 16 * 1024 * 1024;

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

export function sha256File(absPath: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(absPath, "r");
  const buf = Buffer.allocUnsafe(64 * 1024);
  try {
    for (;;) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export function walkFilesSafe(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  fs.realpathSync(rootDir);
  const out: string[] = [];
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootDir, rel: "" }];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    const entries = fs.readdirSync(current.abs, { withFileTypes: true });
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
        stack.push({ abs: fullPath, rel });
      } else if (entry.isFile()) {
        out.push(fullPath);
      }
    }
  }

  out.sort();
  return out;
}

function localBindingPrefix(
  category: AssetCategory,
  idx: number,
  absTarget: string,
  workspacePath?: string,
): string {
  const catSubdir = CATEGORY_SUBDIR_NAME[category];
  if (workspacePath) {
    const rel = path.relative(path.resolve(workspacePath), absTarget);
    if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const posixRel = rel === "" ? "workspace" : toPosix(rel);
      return `local/${catSubdir}/${posixRel}`;
    }
  }
  return `local/${catSubdir}/${idx}-${path.basename(absTarget)}`;
}

function collectProjectLocalCandidates(
  project: ProjectConfig,
  warnings: string[],
): CandidateAsset[] {
  const out: CandidateAsset[] = [];
  const bindings: ReadonlyArray<readonly [AssetCategory, readonly string[]]> = [
    ["sdk", project.localAssets.sdk],
    ["svd", project.localAssets.svd],
    ["example", project.localAssets.examples],
    ["note", project.localAssets.notes],
    ["pdf", project.localAssets.pdfs],
  ];

  for (const [category, entries] of bindings) {
    for (const [idx, rawPath] of entries.entries()) {
      const absTarget = path.resolve(rawPath);
      if (!fs.existsSync(absTarget)) {
        warnings.push(`Local ${category} binding not found on disk: "${absTarget}"`);
        continue;
      }
      const stat = fs.lstatSync(absTarget);
      if (stat.isSymbolicLink()) {
        warnings.push(`Skipped symlink local ${category} binding: "${absTarget}"`);
        continue;
      }
      const prefix = localBindingPrefix(category, idx, absTarget, project.workspacePath);
      if (stat.isFile()) {
        out.push({
          category,
          relPath: prefix,
          subRel: path.basename(absTarget),
          absPath: absTarget,
          origin: "local",
        });
      } else if (stat.isDirectory()) {
        for (const fileAbs of walkFilesSafe(absTarget)) {
          const subRel = toPosix(path.relative(absTarget, fileAbs));
          out.push({
            category,
            relPath: `${prefix}/${subRel}`,
            subRel,
            absPath: fileAbs,
            origin: "local",
          });
        }
      }
    }
  }

  return out;
}

export class VaultIndexer {
  constructor(
    private readonly vault: VaultManager,
    private readonly db: VaultDb,
  ) {}

  indexPack(kind: PackKind, slug: string, opts?: IndexPackOptions): PackIndexResult {
    const validKind = PackKindSchema.parse(kind);
    const validSlug = PackSlugSchema.parse(slug);
    const manifest = this.vault.readManifest();

    let projectConfig: ProjectConfig | undefined;
    if (validKind === "chip") {
      if (!manifest.chips[validSlug]) {
        throw new Error(`Chip pack "${validSlug}" not found in vault manifest`);
      }
    } else if (validKind === "component") {
      if (!manifest.components[validSlug]) {
        throw new Error(`Component pack "${validSlug}" not found in vault manifest`);
      }
    } else {
      projectConfig = manifest.projects[validSlug];
      if (!projectConfig) {
        throw new Error(`Project pack "${validSlug}" not found in vault manifest`);
      }
    }

    const packId = makePackId(validKind, validSlug);
    const packRoot = this.vault.packRootDir(validKind, validSlug);
    const warnings: string[] = [];

    const candidates: CandidateAsset[] = [];
    for (const category of ALL_CATEGORIES) {
      const catDir = this.vault.categoryDir(validKind, validSlug, category);
      const categoryPath = toPosix(path.relative(packRoot, catDir));
      for (const fileAbs of walkFilesSafe(catDir)) {
        const subRel = toPosix(path.relative(catDir, fileAbs));
        const relPath = categoryPath + "/" + subRel;
        candidates.push({
          category,
          relPath,
          subRel,
          absPath: fileAbs,
          origin: "vault",
        });
      }
    }

    if (projectConfig) {
      candidates.push(...collectProjectLocalCandidates(projectConfig, warnings));
    }

    const dedupedCandidates = new Map<string, CandidateAsset>();
    for (const candidate of candidates) {
      if (!dedupedCandidates.has(candidate.relPath)) {
        dedupedCandidates.set(candidate.relPath, candidate);
      }
    }

    let indexedAssets = 0;
    let skippedAssets = 0;
    let removedAssets = 0;
    let symbolsIndexed = 0;
    let registersIndexed = 0;
    let examplesIndexed = 0;
    let noteSectionsIndexed = 0;

    this.db.runInTransaction(() => {
      const existingAssets = this.db.listAssets({ packIds: [packId] });
      const existingByPath = new Map<string, AssetRecord>();
      for (const existingAsset of existingAssets) {
        existingByPath.set(existingAsset.relPath, existingAsset);
      }

      const existingExampleCount = this.db.countExamplesForPack(packId);
      const incrementalCode = !opts?.force && existingAssets.some(a => a.category === "sdk" || a.category === "example");
      const needsCodeFtsBackfill = incrementalCode && !this.db.hasAnyCodeFts([packId]);
      const missingRefs = incrementalCode ? this.db.missingRefFiles(packId) : undefined;

      let hasExampleCandidates = false;
      let exampleCategoryTouched =
        Boolean(opts?.force) ||
        (projectConfig !== undefined && projectConfig.localAssets.examples.length > 0);

      for (const candidate of dedupedCandidates.values()) {
        if (candidate.category === "example") {
          hasExampleCandidates = true;
        }

        const stat = fs.statSync(candidate.absPath);
        const sizeBytes = stat.size;
        const mtimeMs = stat.mtimeMs;
        const existing = existingByPath.get(candidate.relPath);
        const pdfOverride =
          opts?.pdfSubtypeOverrides?.[candidate.relPath] ??
          opts?.pdfSubtypeOverrides?.[candidate.subRel];
        const isCodeCategory = candidate.category === "sdk" || candidate.category === "example";
        const needsRefs = existing && missingRefs?.has(existing.id);

        if (
          !opts?.force &&
          !needsRefs &&
          !opts?.importedPaths?.has(candidate.relPath) &&
          existing &&
          existing.category === candidate.category &&
          existing.absPath === candidate.absPath &&
          existing.sizeBytes === sizeBytes &&
          existing.mtimeMs === mtimeMs &&
          (!pdfOverride || existing.pdfSubtype === pdfOverride)
        ) {
          if (needsCodeFtsBackfill && isCodeCategory && sizeBytes <= MAX_CODE_FTS_FILE_BYTES) {
            const buf = fs.readFileSync(candidate.absPath);
            if (!buf.subarray(0, 4096).includes(0)) {
              this.db.replaceCodeContentForAsset(
                existing.id,
                packId,
                candidate.category,
                buf.toString("utf8"),
              );
            }
          }
          skippedAssets += 1;
          continue;
        }

        let buf: Buffer | null = null;
        let contentHash: string;
        if (sizeBytes <= MAX_HASH_BUFFER_BYTES) {
          buf = fs.readFileSync(candidate.absPath);
          contentHash = crypto.createHash("sha256").update(buf).digest("hex");
        } else {
          contentHash = sha256File(candidate.absPath);
        }

        if (
          !opts?.force &&
          !needsRefs &&
          existing &&
          existing.category === candidate.category &&
          existing.absPath === candidate.absPath &&
          existing.sizeBytes === sizeBytes &&
          existing.contentHash === contentHash &&
          (!pdfOverride || existing.pdfSubtype === pdfOverride)
        ) {
          if (needsCodeFtsBackfill && isCodeCategory && sizeBytes <= MAX_CODE_FTS_FILE_BYTES) {
            const codeBuf = buf ?? fs.readFileSync(candidate.absPath);
            if (!codeBuf.subarray(0, 4096).includes(0)) {
              this.db.replaceCodeContentForAsset(
                existing.id,
                packId,
                candidate.category,
                codeBuf.toString("utf8"),
              );
            }
          }
          skippedAssets += 1;
          continue;
        }

        if (existing && existing.category !== candidate.category) {
          if (existing.category === "example") {
            exampleCategoryTouched = true;
          }
          this.db.deleteAssetById(existing.id);
        }

        const ext = path.extname(candidate.absPath).toLowerCase();

        if (candidate.category === "pdf") {
          const pdfSubtype = pdfOverride ?? classifyPdfSubtype(path.basename(candidate.absPath));
          this.db.upsertAsset({
            packId,
            category: "pdf",
            relPath: candidate.relPath,
            absPath: candidate.absPath,
            sizeBytes,
            mtimeMs,
            contentHash,
            pdfSubtype,
            summary: `PDF (${pdfSubtype}): ${path.basename(candidate.absPath)}`,
            origin: candidate.origin,
          });
          indexedAssets += 1;
          continue;
        }

        if (candidate.category === "example") {
          exampleCategoryTouched = true;
        }

        const asset = this.db.upsertAsset({
          packId,
          category: candidate.category,
          relPath: candidate.relPath,
          absPath: candidate.absPath,
          sizeBytes,
          mtimeMs,
          contentHash,
          pdfSubtype: null,
          summary: null,
          origin: candidate.origin,
        });

        try {
          if (isCodeCategory) {
            const refs: CodeRef[] = [];
            const shouldParseC = C_PARSE_EXTENSIONS.has(ext);
            const canIndexCodeFts = sizeBytes <= MAX_CODE_FTS_FILE_BYTES;
            if (shouldParseC || canIndexCodeFts) {
              const fileBuf = buf ?? fs.readFileSync(candidate.absPath);
              const isBinary = fileBuf.subarray(0, 4096).includes(0);
              const shouldIndexCodeFts = canIndexCodeFts && !isBinary;
              const text = shouldParseC || shouldIndexCodeFts ? fileBuf.toString("utf8") : "";

              if (shouldIndexCodeFts) {
                this.db.replaceCodeContentForAsset(asset.id, packId, candidate.category, text);
              } else if (existing) {
                this.db.deleteCodeContentForAsset(asset.id);
              }

              if (shouldParseC && !isBinary) {
                const symbols = parseCSymbols(text, candidate.relPath, refs);
                symbolsIndexed += this.db.replaceSymbolsForAsset(asset.id, packId, symbols);
              } else if (existing) {
                this.db.replaceSymbolsForAsset(asset.id, packId, []);
              }
            } else if (existing) {
              this.db.deleteCodeContentForAsset(asset.id);
              this.db.replaceSymbolsForAsset(asset.id, packId, []);
            }
            this.db.replaceCodeRefs(asset.id, packId, refs);
          } else if (candidate.category === "svd") {
            if (SVD_EXTENSIONS.has(ext)) {
              const text = (buf ?? fs.readFileSync(candidate.absPath)).toString("utf8");
              const registers = parseSvdRegisters(text);
              registersIndexed += this.db.replaceRegistersForAsset(asset.id, packId, registers);
            }
          } else if (candidate.category === "note") {
            const text = (buf ?? fs.readFileSync(candidate.absPath)).toString("utf8");
            const sections = parseNoteSections(text, candidate.relPath);
            noteSectionsIndexed += this.db.replaceNoteSectionsForAsset(
              asset.id,
              packId,
              sections,
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (opts?.importedPaths?.has(candidate.relPath)) {
            throw new Error(`Failed to index "${candidate.relPath}": ${msg}`, { cause: err });
          }
          warnings.push(`Failed to index "${candidate.relPath}": ${msg}`);
        }

        indexedAssets += 1;
      }

      for (const existing of existingAssets) {
        if (!dedupedCandidates.has(existing.relPath)) {
          if (this.db.deleteAssetById(existing.id)) {
            removedAssets += 1;
            if (existing.category === "example") {
              exampleCategoryTouched = true;
            }
          }
        }
      }

      if (!exampleCategoryTouched) {
        if (
          (hasExampleCandidates && existingExampleCount === 0) ||
          (!hasExampleCandidates && existingExampleCount > 0)
        ) {
          exampleCategoryTouched = true;
        }
      }

      examplesIndexed = existingExampleCount;
      if (exampleCategoryTouched) {
        const exampleRoots: string[] = [this.vault.categoryDir(validKind, validSlug, "example")];
        if (projectConfig) {
          for (const localExPath of projectConfig.localAssets.examples) {
            const resolved = path.resolve(localExPath);
            if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
              exampleRoots.push(resolved);
            }
          }
        }

        const scannedExamplesByDir = new Map<string, ReturnType<typeof scanExamples>[number]>();
        const exampleDirs = new Map<string, string>();
        for (const [rootIdx, exRoot] of exampleRoots.entries()) {
          const scopedDir = (dir: string) => rootIdx === 0 ? dir : `local/${rootIdx - 1}/${dir}`;
          for (const ex of scanExamples(exRoot, packId, (abs, dir) => exampleDirs.set(abs, scopedDir(dir)))) {
            const relDir = scopedDir(ex.relDir);
            if (!scannedExamplesByDir.has(relDir)) {
              scannedExamplesByDir.set(relDir, { ...ex, relDir });
            }
          }
        }

        this.db.deleteExamplesForPack(packId);
        for (const ex of scannedExamplesByDir.values()) {
          this.db.upsertExample(ex);
        }
        examplesIndexed = scannedExamplesByDir.size;
        this.db.syncExampleRefs(packId, exampleDirs);
      }
      this.db.syncConfirmed(packId, readConfirmed(packRoot));
    });

    return {
      packId,
      indexedAssets,
      skippedAssets,
      removedAssets,
      symbolsIndexed,
      registersIndexed,
      examplesIndexed,
      noteSectionsIndexed,
      warnings,
    };
  }

  indexAll(opts?: { force?: boolean }): VaultIndexResult {
    const manifest = this.vault.readManifest();
    const packs: PackIndexResult[] = [];
    const warnings: string[] = [];

    let totalIndexedAssets = 0;
    let totalSkippedAssets = 0;
    let totalRemovedAssets = 0;

    const indexGroup = (kind: PackKind, slugs: readonly string[]): void => {
      for (const slug of slugs) {
        const res = this.indexPack(kind, slug, opts);
        packs.push(res);
        totalIndexedAssets += res.indexedAssets;
        totalSkippedAssets += res.skippedAssets;
        totalRemovedAssets += res.removedAssets;
        warnings.push(...res.warnings);
      }
    };

    indexGroup("chip", Object.keys(manifest.chips));
    indexGroup("component", Object.keys(manifest.components));
    indexGroup("project", Object.keys(manifest.projects));

    return {
      packs,
      totalIndexedAssets,
      totalSkippedAssets,
      totalRemovedAssets,
      warnings,
    };
  }
}
