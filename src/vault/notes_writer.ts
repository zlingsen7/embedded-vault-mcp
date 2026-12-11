import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AssetRecord,
  NoteSectionRecord,
  PackId,
  PackKind,
  PackKindSchema,
  PackSlugSchema,
  makePackId,
} from "../domain/types.js";
import { PackIndexResult, VaultIndexer } from "../indexers/indexer.js";
import { VaultDb } from "../storage/db.js";
import { VaultManager, resolveSafePath } from "./layout.js";

export const MAX_PROJECT_NOTE_BYTES = 256 * 1024;

export const ALLOWED_NOTE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".csv",
  ".tsv",
  ".yaml",
  ".yml",
]);

export type NoteWriteMode = "overwrite" | "append";

export interface WriteVaultNoteOptions {
  vault: VaultManager;
  db: VaultDb;
  kind: PackKind;
  slug: string;
  relPath: string;
  content: string;
  mode?: NoteWriteMode;
  heading?: string;
  maxBytes?: number;
  allowEmpty?: boolean;
}

export interface WriteVaultNoteResult {
  packId: PackId;
  relPath: string;
  absPath: string;
  sizeBytes: number;
  mode: NoteWriteMode;
  asset: AssetRecord | null;
  indexResult: PackIndexResult;
  noteSections: NoteSectionRecord[];
}

export function normalizeNoteSubPath(rawRelPath: string): string {
  if (rawRelPath.includes("\0")) {
    throw new Error(`Invalid note path (null byte): "${rawRelPath}"`);
  }
  const posix = rawRelPath.trim().replace(/\\/g, "/");
  if (!posix) {
    throw new Error("Note path cannot be empty");
  }
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) {
    throw new Error(`Absolute paths are not allowed in note path "${rawRelPath}"`);
  }
  if (posix.endsWith("/")) {
    throw new Error(`Invalid note path "${rawRelPath}": path must point to a file`);
  }

  const rawParts = posix.split("/").filter((part) => part.length > 0);
  const cleanParts: string[] = [];
  for (const part of rawParts) {
    if (part === "..") {
      throw new Error(`Path traversal rejected in note path "${rawRelPath}"`);
    }
    if (part !== ".") {
      cleanParts.push(part);
    }
  }

  const first = cleanParts[0]?.toLowerCase();
  const subParts =
    cleanParts.length >= 2 && (first === "notes" || first === "note")
      ? cleanParts.slice(1)
      : cleanParts;

  const subRel = subParts.join("/");
  if (!subRel) {
    throw new Error("Note path cannot be empty");
  }

  const ext = path.posix.extname(subRel).toLowerCase();
  if (!ALLOWED_NOTE_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported note extension "${ext || "(none)"}". Allowed: ${Array.from(ALLOWED_NOTE_EXTENSIONS).join(", ")}`,
    );
  }

  return subRel;
}

function computeNextNoteContent(opts: {
  rawContent: string;
  mode: NoteWriteMode;
  heading?: string;
  existingContent?: string;
}): string {
  const cleanHeading = opts.heading?.trim().replace(/\r?\n+/g, " ") || undefined;
  const trimmedBody = opts.rawContent.replace(/^(?:\r?\n)+/, "").trimEnd();
  const formattedSection = cleanHeading ? `## ${cleanHeading}\n\n${trimmedBody}\n` : null;

  if (
    opts.mode === "append" &&
    opts.existingContent !== undefined &&
    opts.existingContent.trim().length > 0
  ) {
    const appendChunk = formattedSection ?? `${trimmedBody}\n`;
    return `${opts.existingContent.trimEnd()}\n\n${appendChunk}`;
  }

  if (formattedSection !== null) {
    return formattedSection;
  }

  return opts.rawContent;
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${crypto.randomUUID()}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
    }
  }
}

function assertPackInManifest(vault: VaultManager, kind: PackKind, slug: string): void {
  const manifest = vault.readManifest();
  const found =
    kind === "chip"
      ? manifest.chips[slug]
      : kind === "component"
        ? manifest.components[slug]
        : manifest.projects[slug];
  if (!found) {
    throw new Error(`Pack "${makePackId(kind, slug)}" not found in vault manifest`);
  }
}

export function writeVaultNote(opts: WriteVaultNoteOptions): WriteVaultNoteResult {
  const validKind = PackKindSchema.parse(opts.kind);
  const validSlug = PackSlugSchema.parse(opts.slug);
  const packId = makePackId(validKind, validSlug);
  const mode: NoteWriteMode = opts.mode ?? "overwrite";
  if (mode !== "overwrite" && mode !== "append") {
    throw new Error(`Invalid note write mode "${String(mode)}"`);
  }

  const allowEmpty = opts.allowEmpty ?? false;
  if (!allowEmpty && opts.content.trim().length === 0) {
    throw new Error("Note content cannot be empty");
  }

  assertPackInManifest(opts.vault, validKind, validSlug);

  const subRel = normalizeNoteSubPath(opts.relPath);
  const notesDir = opts.vault.categoryDir(validKind, validSlug, "note");
  fs.mkdirSync(notesDir, { recursive: true });
  const targetAbs = resolveSafePath(notesDir, subRel);

  let existingContent: string | undefined;
  if (fs.existsSync(targetAbs)) {
    const stat = fs.lstatSync(targetAbs);
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink traversal rejected: "${subRel}" is a symbolic link`);
    }
    if (!stat.isFile()) {
      throw new Error(`Invalid note path "${subRel}": target exists and is not a regular file`);
    }
    if (mode === "append") {
      existingContent = fs.readFileSync(targetAbs, "utf8");
    }
  }

  const finalContent = computeNextNoteContent({
    rawContent: opts.content,
    mode,
    heading: opts.heading,
    existingContent,
  });

  const maxBytes = opts.maxBytes ?? MAX_PROJECT_NOTE_BYTES;
  const sizeBytes = Buffer.byteLength(finalContent, "utf8");
  if (sizeBytes > maxBytes) {
    throw new Error(
      `Note size (${sizeBytes} bytes) exceeds maximum allowed limit of ${maxBytes} bytes`,
    );
  }

  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  resolveSafePath(notesDir, subRel);
  writeFileAtomicSync(targetAbs, finalContent);

  const indexResult = new VaultIndexer(opts.vault, opts.db).indexPack(validKind, validSlug);
  const packRelPath = `notes/${subRel}`;
  const asset = opts.db.getAssetByPath(packId, packRelPath);
  const noteSections = asset ? opts.db.listNoteSectionsByAsset(asset.id) : [];

  return {
    packId,
    relPath: packRelPath,
    absPath: targetAbs,
    sizeBytes,
    mode,
    asset,
    indexResult,
    noteSections,
  };
}
