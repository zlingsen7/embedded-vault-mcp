import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AssetCategory,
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
import { VaultManager } from "../vault/layout.js";
import { parseCSymbols } from "./c_parser.js";
import { scanExamples } from "./examples.js";
import { parseNoteSections } from "./notes.js";
import { parseSvdRegisters } from "./svd_parser.js";

export interface IndexPackOptions {
  force?: boolean;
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

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function sha256File(absPath: string): string {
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

function walkFilesSafe(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const realRoot = fs.realpathSync(rootDir);
  const out: string[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) {
      continue;
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      const rel = toPosix(path.relative(rootDir, fullPath));
      if (isJunkArchivePath(rel)) {
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === "node_modules") {
          continue;
        }
        const realChild = fs.realpathSync(fullPath);
        const relReal = path.relative(realRoot, realChild);
        if (relReal !== ".." && !relReal.startsWith(`..${path.sep}`) && !path.isAbsolute(relReal)) {
          stack.push(fullPath);
        }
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
      for (const fileAbs of walkFilesSafe(catDir)) {
        const subRel = toPosix(path.relative(catDir, fileAbs));
        const relPath = toPosix(path.relative(packRoot, fileAbs));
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
    let noteSectionsIndexed = 0;

    for (const candidate of dedupedCandidates.values()) {
      const stat = fs.statSync(candidate.absPath);
      const sizeBytes = stat.size;
      const mtimeMs = Math.trunc(stat.mtimeMs);
      const contentHash = sha256File(candidate.absPath);
      const existing = this.db.getAssetByPath(packId, candidate.relPath);
      const pdfOverride =
        opts?.pdfSubtypeOverrides?.[candidate.relPath] ??
        opts?.pdfSubtypeOverrides?.[candidate.subRel];

      if (
        !opts?.force &&
        existing &&
        existing.category === candidate.category &&
        existing.absPath === candidate.absPath &&
        existing.sizeBytes === sizeBytes &&
        existing.mtimeMs === mtimeMs &&
        existing.contentHash === contentHash &&
        (!pdfOverride || existing.pdfSubtype === pdfOverride)
      ) {
        skippedAssets += 1;
        continue;
      }

      if (existing && existing.category !== candidate.category) {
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
        if (candidate.category === "sdk" || candidate.category === "example") {
          if (C_PARSE_EXTENSIONS.has(ext)) {
            const text = fs.readFileSync(candidate.absPath, "utf8");
            const symbols = parseCSymbols(text, candidate.relPath);
            symbolsIndexed += this.db.replaceSymbolsForAsset(asset.id, packId, symbols);
          } else {
            this.db.replaceSymbolsForAsset(asset.id, packId, []);
          }
        } else if (candidate.category === "svd") {
          if (SVD_EXTENSIONS.has(ext)) {
            const text = fs.readFileSync(candidate.absPath, "utf8");
            const registers = parseSvdRegisters(text);
            registersIndexed += this.db.replaceRegistersForAsset(asset.id, packId, registers);
          }
        } else if (candidate.category === "note") {
          const text = fs.readFileSync(candidate.absPath, "utf8");
          const sections = parseNoteSections(text, candidate.relPath);
          noteSectionsIndexed += this.db.replaceNoteSectionsForAsset(
            asset.id,
            packId,
            sections,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to index "${candidate.relPath}": ${msg}`);
      }

      indexedAssets += 1;
    }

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
    for (const [rootIdx, exRoot] of exampleRoots.entries()) {
      for (const ex of scanExamples(exRoot, packId)) {
        const relDir =
          rootIdx === 0 ? ex.relDir : `local/${rootIdx - 1}/${ex.relDir}`;
        if (!scannedExamplesByDir.has(relDir)) {
          scannedExamplesByDir.set(relDir, { ...ex, relDir });
        }
      }
    }

    this.db.deleteExamplesForPack(packId);
    for (const ex of scannedExamplesByDir.values()) {
      this.db.upsertExample(ex);
    }

    const existingAssets = this.db.listAssets({ packIds: [packId] });
    for (const existing of existingAssets) {
      if (!dedupedCandidates.has(existing.relPath)) {
        if (this.db.deleteAssetById(existing.id)) {
          removedAssets += 1;
        }
      }
    }

    return {
      packId,
      indexedAssets,
      skippedAssets,
      removedAssets,
      symbolsIndexed,
      registersIndexed,
      examplesIndexed: scannedExamplesByDir.size,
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
