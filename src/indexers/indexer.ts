import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AssetCategory,
  AssetCategorySchema,
  CATEGORY_SUBDIRS,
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
import { toPosix } from "../vault/fs_utils.js";
import { resolveSafePath, VaultManager } from "../vault/layout.js";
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
const MAX_C_PARSE_BYTES = 8 * 1024 * 1024;
const MAX_SVD_PARSE_BYTES = 32 * 1024 * 1024;
const MAX_NOTE_PARSE_BYTES = 4 * 1024 * 1024;
const MAX_HASH_BUFFER_BYTES = 16 * 1024 * 1024;
const INDEX_WRITE_BATCH_SIZE = 200;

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
  const out: string[] = [];
  const stack = [rootDir];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (isJunkArchivePath(entry.name)) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === "node_modules") {
          continue;
        }
        stack.push(fullPath);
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
  const catSubdir = CATEGORY_SUBDIRS[category];
  if (workspacePath) {
    const rel = path.relative(path.resolve(workspacePath), absTarget);
    if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const posixRel = rel === "" ? "workspace" : toPosix(rel);
      return `local/${catSubdir}/${posixRel}`;
    }
  }
  return `local/${catSubdir}/${idx}-${path.basename(absTarget)}`;
}

function isSafeLocalTarget(
  rawPath: string,
  workspacePath: string | undefined,
  category: AssetCategory,
  warnings: string[],
): { absTarget: string; stat: fs.Stats } | null {
  if (rawPath.includes("\0")) {
    warnings.push(`Skipped invalid local ${category} binding containing null byte`);
    return null;
  }
  const absTarget = path.resolve(rawPath);
  if (!fs.existsSync(absTarget)) {
    warnings.push(`Local ${category} binding not found on disk: "${absTarget}"`);
    return null;
  }
  const stat = fs.lstatSync(absTarget);
  if (stat.isSymbolicLink()) {
    warnings.push(`Skipped symlink local ${category} binding: "${absTarget}"`);
    return null;
  }
  if (workspacePath) {
    const resolvedWs = path.resolve(workspacePath);
    const relToWs = path.relative(resolvedWs, absTarget);
    if (
      relToWs !== "" &&
      !path.isAbsolute(relToWs) &&
      relToWs !== ".." &&
      !relToWs.startsWith(`..${path.sep}`)
    ) {
      try {
        resolveSafePath(resolvedWs, relToWs);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Skipped unsafe local ${category} binding "${absTarget}": ${msg}`);
        return null;
      }
    }
  }
  return { absTarget, stat };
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
      const checked = isSafeLocalTarget(rawPath, project.workspacePath, category, warnings);
      if (!checked) {
        continue;
      }
      const { absTarget, stat } = checked;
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
        const realRoot = fs.realpathSync.native(absTarget);
        for (const fileAbs of walkFilesSafe(absTarget)) {
          const realFile = fs.realpathSync.native(fileAbs);
          const realRel = path.relative(realRoot, realFile);
          if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
            warnings.push(`Skipped symlink-escaped local ${category} file: "${fileAbs}"`);
            continue;
          }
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
      if (!Object.hasOwn(manifest.chips, validSlug)) {
        throw new Error(`Chip pack "${validSlug}" not found in vault manifest`);
      }
    } else if (validKind === "component") {
      if (!Object.hasOwn(manifest.components, validSlug)) {
        throw new Error(`Component pack "${validSlug}" not found in vault manifest`);
      }
    } else if (validKind === "board") {
      if (!Object.hasOwn(manifest.boards, validSlug)) {
        throw new Error(`Board pack "${validSlug}" not found in vault manifest`);
      }
    } else {
      projectConfig = Object.hasOwn(manifest.projects, validSlug)
        ? manifest.projects[validSlug]
        : undefined;
      if (!projectConfig) {
        throw new Error(`Project pack "${validSlug}" not found in vault manifest`);
      }
    }

    const packId = makePackId(validKind, validSlug);
    const packRoot = this.vault.packRootDir(validKind, validSlug);
    const warnings: string[] = [];

    const candidates: CandidateAsset[] = [];
    for (const category of AssetCategorySchema.options) {
      const categoryPath = CATEGORY_SUBDIRS[category];
      const catDir = resolveSafePath(packRoot, categoryPath);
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
    let exampleCategoryTouched = Boolean(opts?.force);

    type PreparedAction =
      | {
          kind: "touch_only";
          existing: AssetRecord;
          mtimeMs: number;
          codeFtsText: string | null;
          category: AssetCategory;
        }
      | {
          kind: "upsert";
          candidate: CandidateAsset;
          existing: AssetRecord | undefined;
          sizeBytes: number;
          mtimeMs: number;
          contentHash: string;
          pdfSubtype: PdfSubtype | null;
          parseError: string | null;
          codeFtsText: string | null;
          clearCodeFts: boolean;
          symbols: ReturnType<typeof parseCSymbols> | null;
          refs: CodeRef[] | null;
          registers: ReturnType<typeof parseSvdRegisters> | null;
          clearRegisters: boolean;
          noteSections: ReturnType<typeof parseNoteSections> | null;
          clearNotes: boolean;
        };

    const flushBatch = (actions: PreparedAction[]): void => {
      if (actions.length === 0) return;
      this.db.runInTransaction(() => {
        for (const action of actions) {
          if (action.kind === "touch_only") {
            if (action.existing.mtimeMs !== action.mtimeMs) {
              this.db.upsertAsset({ ...action.existing, mtimeMs: action.mtimeMs });
            }
            if (action.codeFtsText !== null) {
              this.db.replaceCodeContentForAsset(
                action.existing.id,
                packId,
                action.category,
                action.codeFtsText,
              );
            }
            continue;
          }

          const { candidate, existing } = action;
          const isCodeCategory = candidate.category === "sdk" || candidate.category === "example";
          if (existing && existing.category !== candidate.category) {
            this.db.deleteAssetById(existing.id);
          }

          const asset = this.db.upsertAsset({
            packId,
            category: candidate.category,
            relPath: candidate.relPath,
            absPath: candidate.absPath,
            sizeBytes: action.sizeBytes,
            mtimeMs: action.mtimeMs,
            contentHash: action.contentHash,
            pdfSubtype: action.pdfSubtype,
            summary: action.pdfSubtype ? `PDF (${action.pdfSubtype}): ${path.basename(candidate.absPath)}` : null,
            origin: candidate.origin,
          });

          const isNewAsset = !existing;
          if (action.parseError !== null) {
            if (isCodeCategory) {
              this.db.deleteCodeContentForAsset(asset.id);
              this.db.replaceSymbolsForAsset(asset.id, packId, []);
              this.db.replaceCodeRefs(asset.id, packId, []);
            } else if (candidate.category === "svd") {
              this.db.replaceRegistersForAsset(asset.id, packId, []);
            } else if (candidate.category === "note") {
              this.db.replaceNoteSectionsForAsset(asset.id, packId, []);
            }
            this.db.upsertAsset({
              ...asset,
              mtimeMs: -1,
              contentHash: "",
            });
            continue;
          }

          if (isCodeCategory) {
            if (action.codeFtsText !== null) {
              this.db.replaceCodeContentForAsset(asset.id, packId, candidate.category, action.codeFtsText);
            } else if (action.clearCodeFts && existing) {
              this.db.deleteCodeContentForAsset(asset.id);
            }
            if (action.symbols !== null) {
              symbolsIndexed += this.db.replaceSymbolsForAsset(asset.id, packId, action.symbols, isNewAsset);
            } else if (existing) {
              this.db.replaceSymbolsForAsset(asset.id, packId, []);
            }
            this.db.replaceCodeRefs(asset.id, packId, action.refs ?? [], isNewAsset);
          } else if (candidate.category === "svd") {
            if (action.registers !== null) {
              registersIndexed += this.db.replaceRegistersForAsset(asset.id, packId, action.registers, isNewAsset);
            } else if (action.clearRegisters && existing) {
              this.db.replaceRegistersForAsset(asset.id, packId, []);
            }
          } else if (candidate.category === "note") {
            if (action.noteSections !== null) {
              noteSectionsIndexed += this.db.replaceNoteSectionsForAsset(asset.id, packId, action.noteSections);
            } else if (action.clearNotes && existing) {
              this.db.replaceNoteSectionsForAsset(asset.id, packId, []);
            }
          }
          indexedAssets += 1;
        }
      });
    };

    const runIndexBody = (): void => {
      const pendingBatch: PreparedAction[] = [];
      const flushIfNeeded = (): void => {
        if (pendingBatch.length >= INDEX_WRITE_BATCH_SIZE) {
          flushBatch(pendingBatch);
          pendingBatch.length = 0;
        }
      };

      for (const candidate of dedupedCandidates.values()) {
        if (candidate.category === "example") {
          hasExampleCandidates = true;
        }

        const stat = fs.lstatSync(candidate.absPath, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
          warnings.push(`Skipped unsafe or missing asset "${candidate.relPath}"`);
          continue;
        }
        const sizeBytes = stat.size;
        const mtimeMs = stat.mtimeMs;
        const existing = existingByPath.get(candidate.relPath);
        const pdfOverride =
          opts?.pdfSubtypeOverrides?.[candidate.relPath] ??
          opts?.pdfSubtypeOverrides?.[candidate.subRel];
        const isCodeCategory = candidate.category === "sdk" || candidate.category === "example";
        const reusable = !opts?.force && existing &&
          !missingRefs?.has(existing.id) &&
          existing.category === candidate.category &&
          existing.absPath === candidate.absPath &&
          existing.sizeBytes === sizeBytes &&
          (!pdfOverride || existing.pdfSubtype === pdfOverride);

        let buf: Buffer | null = null;
        let contentHash: string;
        if (reusable && existing.mtimeMs === mtimeMs && !opts?.importedPaths?.has(candidate.relPath)) {
          contentHash = existing.contentHash;
        } else if (sizeBytes <= MAX_HASH_BUFFER_BYTES) {
          buf = fs.readFileSync(candidate.absPath);
          contentHash = crypto.createHash("sha256").update(buf).digest("hex");
        } else {
          contentHash = sha256File(candidate.absPath);
        }

        if (reusable && existing.contentHash === contentHash) {
          let codeFtsText: string | null = null;
          if (needsCodeFtsBackfill && isCodeCategory && sizeBytes <= MAX_CODE_FTS_FILE_BYTES) {
            const codeBuf = buf ?? fs.readFileSync(candidate.absPath);
            if (!codeBuf.subarray(0, 4096).includes(0)) {
              codeFtsText = codeBuf.toString("utf8");
            }
          }
          if (existing.mtimeMs !== mtimeMs || codeFtsText !== null) {
            pendingBatch.push({
              kind: "touch_only",
              existing,
              mtimeMs,
              codeFtsText,
              category: candidate.category,
            });
            flushIfNeeded();
          }
          skippedAssets += 1;
          continue;
        }

        if (existing && existing.category !== candidate.category && existing.category === "example") {
          exampleCategoryTouched = true;
        }

        const ext = path.extname(candidate.absPath).toLowerCase();
        const pdfSubtype = candidate.category === "pdf"
          ? pdfOverride ?? classifyPdfSubtype(candidate.relPath)
          : null;
        if (candidate.category === "example") exampleCategoryTouched = true;

        let parseError: string | null = null;
        let codeFtsText: string | null = null;
        let clearCodeFts = false;
        let symbols: ReturnType<typeof parseCSymbols> | null = null;
        let refs: CodeRef[] | null = null;
        let registers: ReturnType<typeof parseSvdRegisters> | null = null;
        let clearRegisters = false;
        let noteSections: ReturnType<typeof parseNoteSections> | null = null;
        let clearNotes = false;

        try {
          if (isCodeCategory) {
            refs = [];
            const isCExt = C_PARSE_EXTENSIONS.has(ext);
            const shouldParseC = isCExt && sizeBytes <= MAX_C_PARSE_BYTES;
            if (isCExt && sizeBytes > MAX_C_PARSE_BYTES) {
              warnings.push(
                `Skipped parsing oversized C/C++ file "${candidate.relPath}" (${sizeBytes} bytes exceeds ${MAX_C_PARSE_BYTES} byte limit)`,
              );
            }
            const canIndexCodeFts = sizeBytes <= MAX_CODE_FTS_FILE_BYTES;
            if (shouldParseC || canIndexCodeFts) {
              const fileBuf = buf ?? fs.readFileSync(candidate.absPath);
              const isBinary = fileBuf.subarray(0, 4096).includes(0);
              const shouldIndexCodeFts = canIndexCodeFts && !isBinary;
              const text = isBinary ? "" : fileBuf.toString("utf8");

              if (shouldIndexCodeFts) {
                codeFtsText = text;
              } else {
                clearCodeFts = true;
              }

              if (shouldParseC && !isBinary) {
                symbols = parseCSymbols(text, candidate.relPath, refs);
              }
            } else {
              clearCodeFts = true;
            }
          } else if (candidate.category === "svd") {
            if (SVD_EXTENSIONS.has(ext)) {
              if (sizeBytes > MAX_SVD_PARSE_BYTES) {
                warnings.push(
                  `Skipped oversized SVD file "${candidate.relPath}" (${sizeBytes} bytes exceeds ${MAX_SVD_PARSE_BYTES} byte limit)`,
                );
                clearRegisters = true;
              } else {
                const text = (buf ?? fs.readFileSync(candidate.absPath)).toString("utf8");
                registers = parseSvdRegisters(text);
              }
            }
          } else if (candidate.category === "note") {
            if (sizeBytes > MAX_NOTE_PARSE_BYTES) {
              warnings.push(
                `Skipped oversized note file "${candidate.relPath}" (${sizeBytes} bytes exceeds ${MAX_NOTE_PARSE_BYTES} byte limit)`,
              );
              clearNotes = true;
            } else {
              const text = (buf ?? fs.readFileSync(candidate.absPath)).toString("utf8");
              noteSections = parseNoteSections(text, candidate.relPath);
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (opts?.importedPaths?.has(candidate.relPath)) {
            throw new Error(`Failed to index "${candidate.relPath}": ${msg}`, { cause: err });
          }
          parseError = msg;
          warnings.push(`Failed to index "${candidate.relPath}": ${msg}`);
        }

        pendingBatch.push({
          kind: "upsert",
          candidate,
          existing,
          sizeBytes,
          mtimeMs,
          contentHash,
          pdfSubtype,
          parseError,
          codeFtsText,
          clearCodeFts,
          symbols,
          refs,
          registers,
          clearRegisters,
          noteSections,
          clearNotes,
        });
        flushIfNeeded();
      }

      if (pendingBatch.length > 0) {
        flushBatch(pendingBatch);
        pendingBatch.length = 0;
      }

      const removedIds: number[] = [];
      for (const existing of existingAssets) {
        if (!dedupedCandidates.has(existing.relPath)) {
          removedIds.push(existing.id);
          if (existing.category === "example") {
            exampleCategoryTouched = true;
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

      let scannedExamplesByDir: Map<string, ReturnType<typeof scanExamples>[number]> | null = null;
      let exampleDirs: Map<string, string> | null = null;
      examplesIndexed = existingExampleCount;
      if (exampleCategoryTouched) {
        const exampleRoots: string[] = [this.vault.categoryDir(validKind, validSlug, "example")];
        if (projectConfig) {
          for (const localExPath of projectConfig.localAssets.examples) {
            const checked = isSafeLocalTarget(localExPath, projectConfig.workspacePath, "example", warnings);
            if (checked && checked.stat.isDirectory()) {
              exampleRoots.push(checked.absTarget);
            }
          }
        }

        scannedExamplesByDir = new Map<string, ReturnType<typeof scanExamples>[number]>();
        exampleDirs = new Map<string, string>();
        for (const [rootIdx, exRoot] of exampleRoots.entries()) {
          const scopedDir = (dir: string) => rootIdx === 0 ? dir : `local/${rootIdx - 1}/${dir}`;
          for (const ex of scanExamples(exRoot, packId, (abs, dir) => exampleDirs!.set(abs, scopedDir(dir)))) {
            const relDir = scopedDir(ex.relDir);
            if (!scannedExamplesByDir.has(relDir)) {
              scannedExamplesByDir.set(relDir, { ...ex, relDir });
            }
          }
        }
      }

      const confirmed = readConfirmed(packRoot);
      this.db.runInTransaction(() => {
        for (const id of removedIds) {
          if (this.db.deleteAssetById(id)) {
            removedAssets += 1;
          }
        }
        if (scannedExamplesByDir && exampleDirs) {
          this.db.deleteExamplesForPack(packId);
          for (const ex of scannedExamplesByDir.values()) {
            this.db.upsertExample(ex);
          }
          examplesIndexed = scannedExamplesByDir.size;
          this.db.syncExampleRefs(packId, exampleDirs);
        }
        this.db.syncConfirmed(packId, confirmed);
      });
    };

    if (opts?.importedPaths && opts.importedPaths.size > 0) {
      this.db.runInTransaction(runIndexBody);
    } else {
      runIndexBody();
    }

    if (indexedAssets > 0 || removedAssets > 0) {
      this.db.optimize();
    }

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

  indexSingleNote(kind: PackKind, slug: string, relPath: string): PackIndexResult {
    const validKind = PackKindSchema.parse(kind);
    const validSlug = PackSlugSchema.parse(slug);
    const manifest = this.vault.readManifest();
    if (!this.vault.getPackEntry(manifest, validKind, validSlug)) {
      throw new Error(`Pack "${makePackId(validKind, validSlug)}" not found in vault manifest`);
    }

    const packId = makePackId(validKind, validSlug);
    const normalized = toPosix(relPath).replace(/^\/+/, "");
    const noteSubdir = `${CATEGORY_SUBDIRS.note}/`;
    const subRel = normalized.startsWith(noteSubdir) ? normalized.slice(noteSubdir.length) : normalized;
    if (!subRel) {
      throw new Error(`Invalid empty note path "${relPath}"`);
    }
    const notesDir = this.vault.categoryDir(validKind, validSlug, "note");
    const absPath = resolveSafePath(notesDir, subRel);
    const canonicalSubRel = toPosix(path.relative(notesDir, absPath));
    if (!canonicalSubRel || canonicalSubRel.startsWith("..")) {
      throw new Error(`Invalid note path "${relPath}"`);
    }
    const packRelPath = `${CATEGORY_SUBDIRS.note}/${canonicalSubRel}`;
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });

    let indexedAssets = 0;
    let skippedAssets = 0;
    let removedAssets = 0;
    let noteSectionsIndexed = 0;

    if (!stat) {
      this.db.runInTransaction(() => {
        const existing = this.db.getAssetByPath(packId, packRelPath);
        if (existing && this.db.deleteAssetById(existing.id)) {
          removedAssets = 1;
        }
      });
      return {
        packId,
        indexedAssets,
        skippedAssets,
        removedAssets,
        symbolsIndexed: 0,
        registersIndexed: 0,
        examplesIndexed: 0,
        noteSectionsIndexed,
        warnings: [],
      };
    }

    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Note path "${packRelPath}" is not a regular file`);
    }

    const buf = fs.readFileSync(absPath);
    const contentHash = crypto.createHash("sha256").update(buf).digest("hex");
    const sizeBytes = stat.size;
    const mtimeMs = stat.mtimeMs;

    this.db.runInTransaction(() => {
      const existing = this.db.getAssetByPath(packId, packRelPath);
      if (
        existing &&
        existing.category === "note" &&
        existing.absPath === absPath &&
        existing.sizeBytes === sizeBytes &&
        existing.contentHash === contentHash
      ) {
        if (existing.mtimeMs !== mtimeMs) {
          this.db.upsertAsset({ ...existing, mtimeMs });
        }
        skippedAssets = 1;
        return;
      }

      if (existing && existing.category !== "note") {
        this.db.deleteAssetById(existing.id);
      }

      const sections = parseNoteSections(buf.toString("utf8"), packRelPath);
      const asset = this.db.upsertAsset({
        packId,
        category: "note",
        relPath: packRelPath,
        absPath,
        sizeBytes,
        mtimeMs,
        contentHash,
        pdfSubtype: null,
        summary: null,
        origin: "vault",
      });
      noteSectionsIndexed = this.db.replaceNoteSectionsForAsset(asset.id, packId, sections);
      indexedAssets = 1;
    });

    return {
      packId,
      indexedAssets,
      skippedAssets,
      removedAssets,
      symbolsIndexed: 0,
      registersIndexed: 0,
      examplesIndexed: 0,
      noteSectionsIndexed,
      warnings: [],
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
    indexGroup("board", Object.keys(manifest.boards));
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
