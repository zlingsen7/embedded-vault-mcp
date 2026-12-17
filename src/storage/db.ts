import fs from "node:fs";
import { QueryCache } from "./query_cache.js";
import path from "node:path";
import { DatabaseSync, StatementSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import {
  AssetCategory,
  AssetCategorySchema,
  AssetRecord,
  ExampleRecord,
  NoteSectionRecord,
  PackId,
  PackIdSchema,
  PdfSubtype,
  PdfSubtypeSchema,
  RegisterField,
  RegisterRecord,
  SymbolKind,
  SymbolKindSchema,
  SymbolRecord,
} from "../domain/types.js";

import { ConfirmedFiles, ConfirmedValues, fileKey, MetadataFilter, metadataKeys } from "../vault/confirmed.js";
import type { CodeRef } from "../indexers/code_refs.js";
import { applyMigrations } from "./schema.js";
import {
  clampLimit,
  decodeAssetRow,
  decodeExampleRow,
  decodeNoteSectionRow,
  decodeRegisterRow,
  decodeSymbolRow,
  escapeSqlLikePrefix,
  packFilterClause,
  sanitizeFtsQuery,
} from "./db_codecs.js";

export { sanitizeFtsQuery } from "./db_codecs.js";

export interface RefScope {
  packIds: PackId[];
  metadata?: MetadataFilter;
}

export interface RelatedEntity {
  kind: "definition" | "declaration" | "svd" | "example";
  packId: PackId;
  assetId: number;
  relPath: string;
  name: string;
  line: number;
  peripheral: string;
  sdk: string;
  version: string;
  detail: string;
}

export interface SourceRef extends CodeRef {
  packId: PackId;
  assetId: number;
  relPath: string;
  exampleDir: string | null;
  sdk: string;
  version: string;
}

const VALID_SYMBOL_KINDS: ReadonlySet<string> = new Set(SymbolKindSchema.options);
const StringArraySchema = z.array(z.string());

export interface AssetIndexCounts {
  symbols: number;
  registers: number;
  noteSections: number;
}

export interface UpsertAssetInput {
  packId: string;
  category: AssetCategory;
  relPath: string;
  absPath: string;
  sizeBytes: number;
  mtimeMs: number;
  contentHash: string;
  pdfSubtype?: PdfSubtype | null;
  summary?: string | null;
  origin: string;
}

export interface SymbolInput {
  name: string;
  kind: SymbolKind;
  peripheral?: string | null;
  signature: string;
  docComment?: string | null;
  bodyPreview?: string | null;
  relPath: string;
  startLine: number;
  endLine: number;
}

export interface RegisterInput {
  peripheral: string;
  registerName: string;
  addressOffset: string;
  resetValue?: string | null;
  sizeBits?: number | null;
  access?: string | null;
  description?: string | null;
  fields: RegisterField[];
}

export interface UpsertExampleInput {
  packId: string;
  name: string;
  relDir: string;
  peripheral?: string | null;
  summary: string;
  keyFiles: string[];
  tags: string[];
}

export interface NoteSectionInput {
  relPath: string;
  heading: string;
  level: number;
  content: string;
  startLine: number;
  endLine: number;
}

export interface PackStats {
  assets: number;
  symbols: number;
  registers: number;
  examples: number;
  noteSections: number;
}

export interface VaultStats extends PackStats {
  packs: Record<string, PackStats>;
}

export class VaultDb {
  readonly queryCache: QueryCache;
  private readonly db: DatabaseSync;
  private readonly stmtCache = new Map<string, StatementSync>();
  private inTransaction = false;
  private writeVersion = 0;
  private readonly completeRefPacks = new Set<PackId>();
  private refVersion = "";

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, {
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA cache_size = -16000;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    applyMigrations(this.db);
    this.queryCache = new QueryCache(dbPath === ":memory:" ? dbPath : dbPath + ".queries", () =>
      this.inTransaction ? undefined : this.prepare("SELECT value FROM schema_meta WHERE key='generation'").get()?.value as string);
  }

  private static readonly MAX_STMT_CACHE = 256;

  private prepare(sql: string): StatementSync {
    let stmt = this.stmtCache.get(sql);
    if (stmt) {
      this.stmtCache.delete(sql);
      this.stmtCache.set(sql, stmt);
      return stmt;
    }
    stmt = this.db.prepare(sql);
    if (this.stmtCache.size >= VaultDb.MAX_STMT_CACHE) {
      const oldest = this.stmtCache.keys().next().value;
      if (oldest !== undefined) this.stmtCache.delete(oldest);
    }
    this.stmtCache.set(sql, stmt);
    return stmt;
  }

  optimize(): void {
    try {
      this.db.exec("PRAGMA optimize;");
    } catch {
      // Ignore read-only or busy errors during optional planner optimization.
    }
  }

  close(): void {
    this.optimize();
    this.queryCache.close();
    this.stmtCache.clear();
    this.db.close();
  }

  runInTransaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();

    this.db.exec("BEGIN IMMEDIATE");
    this.inTransaction = true;
    const before = this.writeVersion;
    try {
      const result = fn();
      if (this.writeVersion !== before) {
        this.prepare("UPDATE schema_meta SET value=hex(randomblob(16)) WHERE key='generation'").run();
      }
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
        this.writeVersion++;
      } catch {
      }
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  upsertAsset(input: UpsertAssetInput): AssetRecord {
    if (!this.inTransaction) return this.runInTransaction(() => this.upsertAsset(input));
    const packId: PackId = PackIdSchema.parse(input.packId);
    const category = AssetCategorySchema.parse(input.category);
    const pdfSubtype =
      input.pdfSubtype !== undefined && input.pdfSubtype !== null
        ? PdfSubtypeSchema.parse(input.pdfSubtype)
        : null;

    const basename = path.posix.basename(input.relPath);
    const row = this.prepare(
      `INSERT INTO assets (
        pack_id, category, rel_path, basename, abs_path, size_bytes, mtime_ms, content_hash, pdf_subtype, summary, origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pack_id, rel_path) DO UPDATE SET
        category = excluded.category,
        basename = excluded.basename,
        abs_path = excluded.abs_path,
        size_bytes = excluded.size_bytes,
        mtime_ms = excluded.mtime_ms,
        content_hash = excluded.content_hash,
        pdf_subtype = excluded.pdf_subtype,
        summary = excluded.summary,
        origin = excluded.origin
      RETURNING *`,
    ).get(
      packId,
      category,
      input.relPath,
      basename,
      input.absPath,
      input.sizeBytes,
      input.mtimeMs,
      input.contentHash,
      pdfSubtype,
      input.summary ?? null,
      input.origin,
    );

    if (!row) {
      throw new Error(`Failed to upsert asset "${packId}:${input.relPath}"`);
    }
    this.writeVersion += 1;
    return decodeAssetRow(row);
  }

  syncConfirmed(packId: PackId, files: ConfirmedFiles): void {
    if (!this.inTransaction) return this.runInTransaction(() => this.syncConfirmed(packId, files));
    if (!files.size) {
      const removed = this.prepare(`DELETE FROM confirmed_metadata WHERE asset_id IN
        (SELECT id FROM assets WHERE pack_id = ?)`).run(packId);
      if (removed.changes) this.writeVersion += 1;
      return;
    }
    const assets = this.prepare(`SELECT a.id, a.rel_path, a.content_hash, m.*
      FROM assets a LEFT JOIN confirmed_metadata m ON a.id = m.asset_id
      WHERE a.pack_id = ? AND a.origin = 'vault'`).all(packId);
    const put = this.prepare(`INSERT OR REPLACE INTO confirmed_metadata(asset_id, vendor, series, model, sdk, version)
      VALUES (?, ?, ?, ?, ?, ?)`);
    const remove = this.prepare("DELETE FROM confirmed_metadata WHERE asset_id = ?");
    for (const asset of assets) {
      const file = files.get(fileKey(asset.rel_path as string));
      if (file && file.sha256 === asset.content_hash) {
        if (metadataKeys.every(key => file.values[key] === asset[key])) continue;
        put.run(asset.id, ...metadataKeys.map(key => file.values[key]));
      } else {
        if (asset.asset_id === null) continue;
        remove.run(asset.id);
      }
      this.writeVersion += 1;
    }
  }

  confirmedSummary(packIds: string[], metadata?: MetadataFilter) {
    const filter = packFilterClause("a.pack_id", packIds, metadata, "asset");
    if (!filter) return [];
    const rows = this.prepare(`SELECT DISTINCT a.pack_id, m.vendor, m.series, m.model, m.sdk, m.version
      FROM assets a JOIN confirmed_metadata m ON m.asset_id = a.id WHERE ${filter.clause}
      ORDER BY a.pack_id, m.sdk, m.version, m.series, m.model, m.vendor LIMIT 100`).all(...filter.params);
    return rows.map(({ pack_id, ...values }) => ({ packId: pack_id as PackId, values: values as ConfirmedValues }));
  }

  listConfirmed(packIds: string[], category?: AssetCategory) {
    const filter = packFilterClause("a.pack_id", packIds);
    if (!filter) return [];
    const rows = this.prepare(`SELECT a.pack_id, a.id, m.vendor, m.series, m.model, m.sdk, m.version
      FROM assets a JOIN confirmed_metadata m ON m.asset_id = a.id WHERE ${filter.clause}
      ${category ? "AND a.category = ?" : ""}
      ORDER BY a.pack_id, a.rel_path`).all(...filter.params, ...(category ? [category] : []));
    return rows.map(({ pack_id, id, ...values }) => ({
      packId: pack_id as PackId, id: id as number, values: values as ConfirmedValues,
    }));
  }

  getChangeVersion(): string {
    const row = this.prepare("PRAGMA data_version").get();
    const dataVersion =
      row && typeof row.data_version === "number" ? row.data_version : 0;
    return `${dataVersion}:${this.writeVersion}`;
  }

  getAssetById(assetId: number): AssetRecord | null {
    const row = this.prepare("SELECT * FROM assets WHERE id = ?").get(assetId);
    return row ? decodeAssetRow(row) : null;
  }

  getAssetsByIds(ids: number[]): AssetRecord[] {
    if (ids.length === 0) {
      return [];
    }
    const uniqueIds = Array.from(new Set(ids));
    if (uniqueIds.length === 1) {
      const asset = this.getAssetById(uniqueIds[0]!);
      return asset ? [asset] : [];
    }
    const CHUNK_SIZE = 900;
    if (uniqueIds.length <= CHUNK_SIZE) {
      const placeholders = uniqueIds.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM assets WHERE id IN (${placeholders}) ORDER BY pack_id ASC, rel_path ASC`,
        )
        .all(...uniqueIds);
      return rows.map((row) => decodeAssetRow(row));
    }
    const out: AssetRecord[] = [];
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT * FROM assets WHERE id IN (${placeholders})`)
        .all(...chunk);
      for (const row of rows) {
        out.push(decodeAssetRow(row));
      }
    }
    out.sort((a, b) => {
      if (a.packId !== b.packId) {
        return a.packId < b.packId ? -1 : 1;
      }
      if (a.relPath !== b.relPath) {
        return a.relPath < b.relPath ? -1 : 1;
      }
      return 0;
    });
    return out;
  }

  getAssetByPath(packId: string, relPath: string): AssetRecord | null {
    const validPackId = PackIdSchema.parse(packId);
    const row = this.prepare("SELECT * FROM assets WHERE pack_id = ? AND rel_path = ?").get(
      validPackId,
      relPath,
    );
    return row ? decodeAssetRow(row) : null;
  }

  deleteAssetById(assetId: number): boolean {
    return this.runInTransaction(() => {
      const ftsRes = this.prepare("DELETE FROM code_fts WHERE rowid = ?").run(assetId);
      const res = this.prepare("DELETE FROM assets WHERE id = ?").run(assetId);
      const deleted = Number(res.changes) > 0;
      if (deleted || Number(ftsRes.changes) > 0) {
        this.writeVersion += 1;
      }
      return deleted;
    });
  }

  deletePackData(packId: string): { assetsDeleted: number; examplesDeleted: number } {
    const validPackId = PackIdSchema.parse(packId);
    return this.runInTransaction(() => {
      const ftsRes = this.prepare(
        "DELETE FROM code_fts WHERE rowid IN (SELECT id FROM assets WHERE pack_id = ?)",
      ).run(validPackId);
      const assetsRes = this.prepare("DELETE FROM assets WHERE pack_id = ?").run(validPackId);
      const examplesRes = this.prepare("DELETE FROM examples WHERE pack_id = ?").run(validPackId);
      const assetsDeleted = Number(assetsRes.changes);
      const examplesDeleted = Number(examplesRes.changes);
      if (assetsDeleted > 0 || examplesDeleted > 0 || Number(ftsRes.changes) > 0) {
        this.writeVersion += 1;
      }
      return { assetsDeleted, examplesDeleted };
    });
  }

  findSourceAssets(packIds: PackId[], relPath: string, suffix = false): AssetRecord[] {
    const filter = packFilterClause("pack_id", packIds);
    if (!filter) return [];
    if (!suffix) {
      return this.prepare(`SELECT * FROM assets WHERE ${filter.clause} AND rel_path = ?
        ORDER BY pack_id, rel_path LIMIT 4`).all(...filter.params, relPath).map(decodeAssetRow);
    }
    const base = path.posix.basename(relPath);
    const suffixNeedle = "/" + relPath;
    return this.prepare(`SELECT * FROM assets WHERE ${filter.clause} AND basename = ? AND substr(rel_path, -length(?)) = ?
      ORDER BY pack_id, rel_path LIMIT 4`).all(...filter.params, base, suffixNeedle, suffixNeedle).map(decodeAssetRow);
  }

  listAssets(opts?: { packIds?: string[]; metadata?: MetadataFilter; category?: AssetCategory }): AssetRecord[] {
    const filter = packFilterClause("pack_id", opts?.packIds, opts?.metadata, "asset");
    if (!filter) {
      return [];
    }

    const conditions: string[] = [];
    const params: SQLInputValue[] = [...filter.params];
    if (filter.clause) {
      conditions.push(filter.clause);
    }
    if (opts?.category) {
      conditions.push("category = ?");
      params.push(AssetCategorySchema.parse(opts.category));
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.prepare(
      `SELECT * FROM assets ${whereSql} ORDER BY pack_id ASC, rel_path ASC`,
    ).all(...params);
    return rows.map((row) => decodeAssetRow(row));
  }

  countLargeCodeAssets(opts: {
    packIds?: string[];
    metadata?: MetadataFilter;
    categories: AssetCategory[];
    minSizeExclusive: number;
  }): number {
    if (opts.categories.length === 0) {
      return 0;
    }
    const filter = packFilterClause("pack_id", opts.packIds, opts.metadata, "asset");
    if (!filter) {
      return 0;
    }

    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.clause) {
      conditions.push(filter.clause);
      params.push(...filter.params);
    }
    const catPlaceholders = opts.categories.map(() => "?").join(", ");
    conditions.push(`category IN (${catPlaceholders})`);
    for (const cat of opts.categories) {
      params.push(AssetCategorySchema.parse(cat));
    }
    conditions.push("size_bytes > ?");
    params.push(opts.minSizeExclusive);

    const row = this.prepare(
      `SELECT COUNT(*) AS cnt FROM assets WHERE ${conditions.join(" AND ")}`,
    ).get(...params);
    return row ? (row.cnt as number) : 0;
  }

  listPackIdsWithCodeAssetsMaxSize(opts: {
    packIds?: string[];
    categories: AssetCategory[];
    maxSizeInclusive: number;
  }): string[] {
    if (opts.categories.length === 0) {
      return [];
    }
    if (opts.packIds && opts.packIds.length === 0) {
      return [];
    }
    const categories = opts.categories.map((cat) => AssetCategorySchema.parse(cat));
    const catPlaceholders = categories.map(() => "?").join(", ");
    if (opts.packIds) {
      const out: string[] = [];
      const stmt = this.prepare(
        `SELECT 1 AS hit FROM assets WHERE pack_id = ? AND category IN (${catPlaceholders}) AND size_bytes <= ? LIMIT 1`,
      );
      for (const packId of new Set(opts.packIds)) {
        if (stmt.get(packId, ...categories, opts.maxSizeInclusive) !== undefined) {
          out.push(packId);
        }
      }
      return out;
    }
    const rows = this.prepare(
      `SELECT DISTINCT pack_id FROM assets WHERE category IN (${catPlaceholders}) AND size_bytes <= ?`,
    ).all(...categories, opts.maxSizeInclusive);
    return rows.map((row) => row.pack_id as string);
  }

  listPackAssetCounts(packId: string): Record<number, AssetIndexCounts> {
    const validPackId = PackIdSchema.parse(packId);
    const out: Record<number, AssetIndexCounts> = {};
    const ensure = (assetId: number): AssetIndexCounts => {
      let entry = out[assetId];
      if (!entry) {
        entry = { symbols: 0, registers: 0, noteSections: 0 };
        out[assetId] = entry;
      }
      return entry;
    };

    const countByAsset = (
      table: "symbols" | "registers" | "note_sections",
      field: keyof AssetIndexCounts,
    ): void => {
      const rows = this.prepare(
        `SELECT asset_id, COUNT(*) AS cnt FROM ${table} WHERE pack_id = ? GROUP BY asset_id`,
      ).all(validPackId);
      for (const rawRow of rows) {
        ensure(rawRow.asset_id as number)[field] = rawRow.cnt as number;
      }
    };

    countByAsset("symbols", "symbols");
    countByAsset("registers", "registers");
    countByAsset("note_sections", "noteSections");
    return out;
  }

  listSymbolsByAsset(assetId: number, limit = 500): SymbolRecord[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = this.prepare(
      "SELECT * FROM symbols WHERE asset_id = ? ORDER BY start_line ASC, id ASC LIMIT ?",
    ).all(assetId, safeLimit);
    return rows.map((row) => decodeSymbolRow(row));
  }

  listRegistersByAsset(assetId: number, limit = 500): RegisterRecord[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = this.prepare(
      "SELECT * FROM registers WHERE asset_id = ? ORDER BY peripheral ASC, id ASC LIMIT ?",
    ).all(assetId, safeLimit);
    return rows.map((row) => decodeRegisterRow(row));
  }

  listNoteSectionsByAsset(assetId: number, limit = 500): NoteSectionRecord[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = this.prepare(
      "SELECT * FROM note_sections WHERE asset_id = ? ORDER BY start_line ASC, id ASC LIMIT ?",
    ).all(assetId, safeLimit);
    return rows.map((row) => decodeNoteSectionRow(row));
  }

  // Files with no references still get a marker, so an incremental index only backfills once.
  missingRefFiles(packId: PackId, committedVersion?: string): Set<number> {
    // A transaction can roll back. Only remember committed completeness, never pending file IDs.
    if (!this.inTransaction) {
      const version = committedVersion ?? this.getChangeVersion();
      if (version !== this.refVersion) {
        this.completeRefPacks.clear();
        this.refVersion = version;
      }
      if (this.completeRefPacks.has(packId)) return new Set();
    }
    const rows = this.prepare(`SELECT a.id FROM assets a LEFT JOIN code_ref_files f ON f.asset_id = a.id
      WHERE a.pack_id = ? AND a.category IN ('sdk','example') AND f.asset_id IS NULL`).all(packId);
    if (!rows.length && !this.inTransaction) this.completeRefPacks.add(packId);
    return new Set(rows.map(row => row.id as number));
  }

  replaceCodeRefs(assetId: number, packId: PackId, refs: CodeRef[], skipDelete = false): void {
    this.runInTransaction(() => {
      let changed = Number(
        this.prepare("INSERT OR IGNORE INTO code_ref_files(asset_id) VALUES (?)").run(assetId).changes,
      );
      if (!skipDelete) {
        changed += Number(this.prepare("DELETE FROM code_refs WHERE asset_id = ?").run(assetId).changes);
      }
      const put = this.prepare(`INSERT OR IGNORE INTO code_refs(asset_id, pack_id, line, kind, target, peripheral, owner)
        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      for (const ref of refs) {
        changed += Number(
          put.run(assetId, packId, ref.line, ref.kind, ref.target, ref.peripheral, ref.owner).changes,
        );
      }
      if (changed > 0) this.writeVersion++;
    });
  }

  syncExampleRefs(packId: PackId, dirs: Map<string, string>): void {
    if (!this.inTransaction) return this.runInTransaction(() => this.syncExampleRefs(packId, dirs));
    const rows = this.prepare("SELECT id, abs_path FROM assets WHERE pack_id = ? AND category = 'example'").all(packId);
    const update = this.prepare(
      "UPDATE code_ref_files SET example_dir = ? WHERE asset_id = ? AND example_dir IS NOT ?",
    );
    let changed = 0;
    for (const row of rows) {
      const nextDir = dirs.get(row.abs_path as string) ?? null;
      changed += Number(update.run(nextDir, row.id, nextDir).changes);
    }
    if (changed > 0) this.writeVersion++;
  }

  relatedEntities(scope: RefScope, type: "function" | "register" | "example", name: string, peripheral?: string): RelatedEntity[] {
    const filter = type === "example"
      ? packFilterClause("a.pack_id", scope.packIds, scope.metadata, "asset")
      : packFilterClause("s.pack_id", scope.packIds, scope.metadata);
    if (!filter) return [];
    const params = filter.params;
    let source: string, columns: string, predicate: string;
    if (type === "function") {
      source = "symbols s";
      columns = `CASE WHEN s.body_preview IS NULL THEN 'declaration' ELSE 'definition' END AS kind,
        s.name, s.start_line AS line, s.peripheral, s.signature AS detail`;
      predicate = "s.kind = 'function' AND s.name = ?";
      params.push(name);
    } else if (type === "register") {
      source = "registers s";
      columns = `'svd' AS kind, s.register_name AS name, 0 AS line, s.peripheral,
        s.address_offset AS detail, s.fields_json`;
      predicate = "s.register_name = ? COLLATE NOCASE";
      params.push(name);
      if (peripheral) {
        predicate += " AND s.peripheral = ? COLLATE NOCASE";
        params.push(peripheral);
      }
    } else {
      source = "code_ref_files s";
      columns = "'example' AS kind, s.example_dir AS name, 0 AS line, '' AS peripheral, '' AS detail";
      predicate = "s.example_dir = ?";
      params.push(name);
    }
    const rows = this.prepare(`SELECT a.id, a.pack_id, a.rel_path, m.sdk, m.version, ${columns}
      FROM ${source} JOIN assets a ON s.asset_id = a.id ${type === "example" ? "" : "AND s.pack_id = a.pack_id"}
      LEFT JOIN confirmed_metadata m ON m.asset_id = a.id
      WHERE ${filter.clause} AND ${predicate}
      ORDER BY ${type === "function" ? "s.body_preview IS NULL," : ""} a.pack_id, m.sdk, m.version, a.rel_path, line, peripheral LIMIT 100`).all(...params);
    return rows.map(row => {
      const fields = row.fields_json ? JSON.parse(row.fields_json as string) as RegisterField[] : [];
      const bits = fields.slice(0, 6).map(f => f.name + "[" +
        (f.bitWidth > 1 ? f.bitOffset + f.bitWidth - 1 + ":" : "") + f.bitOffset + "]").join(", ");
      return {
        packId: row.pack_id as PackId, assetId: row.id as number, relPath: row.rel_path as string,
        kind: row.kind as RelatedEntity["kind"], name: row.name as string, line: row.line as number,
        peripheral: (row.peripheral as string) ?? "", sdk: (row.sdk as string) ?? "", version: (row.version as string) ?? "",
        detail: (row.detail as string) + (bits ? " · " + bits : ""),
      };
    });
  }

  findCodeRefs(scope: RefScope, match: {
    target?: string; owner?: string; peripheral?: string; kind?: CodeRef["kind"];
    exampleDir?: string; exampleOnly?: boolean; assetId?: number;
  }): SourceRef[] {
    const filter = packFilterClause("r.pack_id", scope.packIds, scope.metadata);
    if (!filter) return [];
    const where = [filter.clause];
    const params = filter.params;
    for (const key of ["target", "owner", "peripheral", "kind"] as const) {
      if (match[key] !== undefined) {
        where.push(`r.${key} = ?`);
        params.push(match[key]);
      }
    }
    if (match.assetId !== undefined) {
      where.push("r.asset_id = ?");
      params.push(match.assetId);
    }
    if (match.exampleOnly) where.push("f.example_dir IS NOT NULL");
    if (match.exampleDir !== undefined) {
      where.push("f.example_dir = ?");
      params.push(match.exampleDir);
    }
    const rows = this.prepare(`SELECT r.*, a.rel_path, f.example_dir, m.sdk, m.version FROM code_refs r
      JOIN assets a ON a.id = r.asset_id AND a.pack_id = r.pack_id
      JOIN code_ref_files f ON f.asset_id = r.asset_id
      LEFT JOIN confirmed_metadata m ON m.asset_id = r.asset_id
      WHERE ${where.join(" AND ")}
      ORDER BY f.example_dir IS NULL, r.pack_id, a.rel_path, r.line, r.target, r.owner
      LIMIT 100`).all(...params);
    return rows.map(r => ({
      packId: r.pack_id as PackId, assetId: r.asset_id as number, relPath: r.rel_path as string,
      line: r.line as number, kind: r.kind as CodeRef["kind"], target: r.target as string,
      owner: r.owner as string, peripheral: r.peripheral as string, exampleDir: r.example_dir as string | null,
      sdk: (r.sdk as string) ?? "", version: (r.version as string) ?? "",
    }));
  }

  replaceSymbolsForAsset(assetId: number, packId: string, symbols: SymbolInput[], skipDelete = false): number {
    const validPackId = PackIdSchema.parse(packId);
    return this.runInTransaction(() => {
      if (!skipDelete) this.prepare("DELETE FROM symbols WHERE asset_id = ?").run(assetId);
      const insertStmt = this.prepare(
        `INSERT INTO symbols (
          pack_id, asset_id, name, kind, peripheral, signature, doc_comment, body_preview, rel_path, start_line, end_line
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const sym of symbols) {
        if (!VALID_SYMBOL_KINDS.has(sym.kind)) {
          throw new Error(`Invalid symbol kind "${String(sym.kind)}"`);
        }
        insertStmt.run(
          validPackId,
          assetId,
          sym.name,
          sym.kind,
          sym.peripheral ?? null,
          sym.signature,
          sym.docComment ?? null,
          sym.bodyPreview ?? null,
          sym.relPath,
          sym.startLine,
          sym.endLine,
        );
      }
      this.writeVersion += 1;
      return symbols.length;
    });
  }

  replaceRegistersForAsset(
    assetId: number,
    packId: string,
    registers: RegisterInput[],
    skipDelete = false,
  ): number {
    const validPackId = PackIdSchema.parse(packId);
    return this.runInTransaction(() => {
      if (!skipDelete) this.prepare("DELETE FROM registers WHERE asset_id = ?").run(assetId);
      const insertStmt = this.prepare(
        `INSERT INTO registers (
          pack_id, asset_id, peripheral, register_name, address_offset, reset_value, size_bits, access, description, fields_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const reg of registers) {
        const fields = Array.isArray(reg.fields) ? reg.fields : [];
        insertStmt.run(
          validPackId,
          assetId,
          reg.peripheral,
          reg.registerName,
          reg.addressOffset,
          reg.resetValue ?? null,
          reg.sizeBits ?? null,
          reg.access ?? null,
          reg.description ?? null,
          JSON.stringify(fields),
        );
      }
      this.writeVersion += 1;
      return registers.length;
    });
  }

  upsertExample(input: UpsertExampleInput): ExampleRecord {
    if (!this.inTransaction) return this.runInTransaction(() => this.upsertExample(input));
    const packId = PackIdSchema.parse(input.packId);
    const keyFiles = StringArraySchema.parse(input.keyFiles);
    const tags = StringArraySchema.parse(input.tags);

    const row = this.prepare(
      `INSERT INTO examples (
        pack_id, name, rel_dir, peripheral, summary, key_files_json, tags_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pack_id, rel_dir) DO UPDATE SET
        name = excluded.name,
        peripheral = excluded.peripheral,
        summary = excluded.summary,
        key_files_json = excluded.key_files_json,
        tags_json = excluded.tags_json
      RETURNING *`,
    ).get(
      packId,
      input.name,
      input.relDir,
      input.peripheral ?? null,
      input.summary,
      JSON.stringify(keyFiles),
      JSON.stringify(tags),
    );

    if (!row) {
      throw new Error(`Failed to upsert example "${packId}:${input.relDir}"`);
    }
    this.writeVersion += 1;
    return decodeExampleRow(row);
  }

  deleteExamplesForPack(packId: string): number {
    if (!this.inTransaction) return this.runInTransaction(() => this.deleteExamplesForPack(packId));
    const validPackId = PackIdSchema.parse(packId);
    const res = this.prepare("DELETE FROM examples WHERE pack_id = ?").run(validPackId);
    this.writeVersion += 1;
    return Number(res.changes);
  }

  countAssetsByCategory(category: AssetCategory, packIds?: string[]): number {
    const validCategory = AssetCategorySchema.parse(category);
    if (packIds && packIds.length === 0) {
      return 0;
    }
    const filter = packFilterClause("pack_id", packIds);
    if (!filter) {
      return 0;
    }
    const conditions = ["category = ?"];
    const params: SQLInputValue[] = [validCategory];
    if (filter.clause) {
      conditions.push(filter.clause);
      params.push(...filter.params);
    }
    const row = this.prepare(
      `SELECT COUNT(*) AS cnt FROM assets WHERE ${conditions.join(" AND ")}`,
    ).get(...params);
    return row ? (row.cnt as number) : 0;
  }

  countExamplesForPack(packId: string): number {
    const validPackId = PackIdSchema.parse(packId);
    const row = this.prepare("SELECT COUNT(*) AS cnt FROM examples WHERE pack_id = ?").get(
      validPackId,
    );
    return row ? (row.cnt as number) : 0;
  }

  replaceNoteSectionsForAsset(
    assetId: number,
    packId: string,
    sections: NoteSectionInput[],
  ): number {
    const validPackId = PackIdSchema.parse(packId);
    return this.runInTransaction(() => {
      this.prepare("DELETE FROM note_sections WHERE asset_id = ?").run(assetId);
      const insertStmt = this.prepare(
        `INSERT INTO note_sections (
          pack_id, asset_id, rel_path, heading, level, content, start_line, end_line
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const sec of sections) {
        insertStmt.run(
          validPackId,
          assetId,
          sec.relPath,
          sec.heading,
          sec.level,
          sec.content,
          sec.startLine,
          sec.endLine,
        );
      }
      this.writeVersion += 1;
      return sections.length;
    });
  }

  replaceCodeContentForAsset(
    assetId: number,
    packId: string,
    category: AssetCategory,
    content: string,
  ): void {
    const validPackId = PackIdSchema.parse(packId);
    const validCategory = AssetCategorySchema.parse(category);
    this.runInTransaction(() => {
      this.prepare(
        "INSERT OR REPLACE INTO code_fts(rowid, content, asset_id, pack_id, category) VALUES (?, ?, ?, ?, ?)",
      ).run(assetId, content, assetId, validPackId, validCategory);
      this.writeVersion += 1;
    });
  }

  deleteCodeContentForAsset(assetId: number): void {
    if (!this.inTransaction) return this.runInTransaction(() => this.deleteCodeContentForAsset(assetId));
    this.prepare("DELETE FROM code_fts WHERE rowid = ?").run(assetId);
    this.writeVersion += 1;
  }

  hasAnyCodeFts(packIds?: string[]): boolean {
    if (!packIds) return !!this.prepare("SELECT 1 FROM code_fts LIMIT 1").get();
    const filter = packFilterClause("a.pack_id", packIds);
    if (!filter) {
      return false;
    }
    // The FTS pack_id column is unindexed. Probe rowids from the indexed asset table instead.
    const row = this.prepare(`SELECT 1 FROM assets a CROSS JOIN code_fts f ON f.rowid = a.id
      WHERE ${filter.clause} AND a.category IN ('sdk','example') LIMIT 1`).get(...filter.params);
    return row !== undefined;
  }

  searchCodeCandidateAssetIds(opts: {
    ftsQuery: string;
    packIds?: string[];
    metadata?: MetadataFilter;
    categories?: AssetCategory[];
    limit?: number;
  }): number[] {
    const ftsQuery = opts.ftsQuery.trim();
    if (!ftsQuery) {
      return [];
    }
    const filter = packFilterClause("a.pack_id", opts.packIds, opts.metadata, "asset");
    if (!filter) {
      return [];
    }

    const conditions = ["code_fts MATCH ?"];
    const params: SQLInputValue[] = [ftsQuery];

    if (filter.clause) {
      conditions.push(filter.clause);
      params.push(...filter.params);
    }
    if (opts.categories !== undefined) {
      if (opts.categories.length === 0) {
        return [];
      }
      const placeholders = opts.categories.map(() => "?").join(", ");
      conditions.push(`a.category IN (${placeholders})`);
      for (const cat of opts.categories) {
        params.push(AssetCategorySchema.parse(cat));
      }
    }

    let limitSql = "";
    if (opts.limit !== undefined) {
      limitSql = " LIMIT ?";
      params.push(Math.max(1, Math.floor(opts.limit)));
    }

    const rows = this.prepare(
      `SELECT a.id AS asset_id FROM code_fts CROSS JOIN assets a ON a.id = code_fts.rowid
       WHERE ${conditions.join(" AND ")} ORDER BY a.pack_id, a.rel_path${limitSql}`,
    ).all(...params);
    return rows.map((row) => row.asset_id as number);
  }

  // Candidates are already in source order. Stop materializing records once the caller has enough lines.
  *codeCandidates(ids: number[], scope: RefScope): Generator<AssetRecord> {
    const filter = packFilterClause("pack_id", scope.packIds, scope.metadata, "asset");
    if (!filter) return;
    for (let i = 0; i < ids.length; i += 16) {
      const batch = ids.slice(i, i + 16);
      const rows = this.prepare(`SELECT * FROM assets WHERE id IN (${batch.map(() => "?").join(",")})
        AND category IN ('sdk','example') AND ${filter.clause} ORDER BY pack_id, rel_path`).all(...batch, ...filter.params);
      for (const row of rows) yield decodeAssetRow(row);
    }
  }

  searchSymbols(opts: {
    query: string;
    packIds?: string[];
    metadata?: MetadataFilter;
    kind?: SymbolKind;
    peripheral?: string;
    limit?: number;
  }): SymbolRecord[] {
    const ftsQuery = sanitizeFtsQuery(opts.query);
    if (!ftsQuery) {
      return [];
    }
    const filter = packFilterClause("s.pack_id", opts.packIds, opts.metadata, "child");
    if (!filter) {
      return [];
    }

    const conditions = ["symbols_fts MATCH ?"];
    const params: SQLInputValue[] = [ftsQuery];

    if (filter.clause) {
      conditions.push(filter.clause);
      params.push(...filter.params);
    }
    if (opts.kind) {
      conditions.push("s.kind = ?");
      params.push(SymbolKindSchema.parse(opts.kind));
    }
    if (opts.peripheral) {
      conditions.push("s.peripheral = ? COLLATE NOCASE");
      params.push(opts.peripheral);
    }

    params.push(clampLimit(opts.limit));
    const rows = this.prepare(
      `SELECT s.* FROM symbols_fts
       JOIN symbols s ON s.id = symbols_fts.rowid
       WHERE ${conditions.join(" AND ")}
       ORDER BY bm25(symbols_fts), s.id ASC
       LIMIT ?`,
    ).all(...params);
    return rows.map((row) => decodeSymbolRow(row));
  }

  findSymbolsExact(opts: {
    name: string;
    packIds?: string[];
    metadata?: MetadataFilter;
    kind?: SymbolKind;
    peripheral?: string;
    limit?: number;
  }): SymbolRecord[] {
    const trimmed = opts.name.trim();
    if (!trimmed) {
      return [];
    }
    const filter = packFilterClause("pack_id", opts.packIds, opts.metadata, "child");
    if (!filter) {
      return [];
    }

    const lower = trimmed.toLowerCase();
    const prefixPattern = escapeSqlLikePrefix(lower);
    const conditions = ["name LIKE ? ESCAPE '\\'"];
    const params: SQLInputValue[] = [prefixPattern];

    if (filter.clause) {
      conditions.push(filter.clause);
      params.push(...filter.params);
    }
    if (opts.kind) {
      conditions.push("kind = ?");
      params.push(SymbolKindSchema.parse(opts.kind));
    }
    if (opts.peripheral?.trim()) {
      conditions.push("peripheral = ? COLLATE NOCASE");
      params.push(opts.peripheral.trim());
    }

    params.push(lower, clampLimit(opts.limit));
    const rows = this.prepare(
      `SELECT * FROM symbols
       WHERE ${conditions.join(" AND ")}
       ORDER BY CASE WHEN LOWER(name) = ? THEN 0 ELSE 1 END, LENGTH(name) ASC, name ASC, id ASC
       LIMIT ?`,
    ).all(...params);
    return rows.map((row) => decodeSymbolRow(row));
  }

  listRegisterPeripherals(
    packIds?: string[],
    metadata?: MetadataFilter,
  ): Array<{ packId: PackId; peripheral: string; registerCount: number }> {
    const filter = packFilterClause("pack_id", packIds, metadata);
    if (!filter) {
      return [];
    }
    const whereSql = filter.clause ? `WHERE ${filter.clause}` : "";
    const rows = this.prepare(
      `SELECT pack_id, peripheral, COUNT(*) AS cnt
       FROM registers
       ${whereSql}
       GROUP BY pack_id, peripheral
       ORDER BY pack_id ASC, peripheral ASC`,
    ).all(...filter.params);
    return rows.map((row) => ({
      packId: row.pack_id as PackId,
      peripheral: row.peripheral as string,
      registerCount: row.cnt as number,
    }));
  }

  listRegistersForPeripheral(opts: {
    peripheral: string;
    registerName?: string;
    packIds?: string[];
    metadata?: MetadataFilter;
    limit?: number;
  }): RegisterRecord[] {
    const peripheral = opts.peripheral.trim();
    if (!peripheral) {
      return [];
    }
    const filter = packFilterClause("pack_id", opts.packIds, opts.metadata, "child");
    if (!filter) {
      return [];
    }

    const conditions = ["peripheral = ? COLLATE NOCASE"];
    const params: SQLInputValue[] = [peripheral];

    if (filter.clause) {
      conditions.push(filter.clause);
      params.push(...filter.params);
    }
    if (opts.registerName?.trim()) {
      conditions.push("register_name = ? COLLATE NOCASE");
      params.push(opts.registerName.trim());
    }

    params.push(clampLimit(opts.limit));
    const rows = this.prepare(
      `SELECT * FROM registers
       WHERE ${conditions.join(" AND ")}
       ORDER BY pack_id ASC, id ASC
       LIMIT ?`,
    ).all(...params);
    return rows.map((row) => decodeRegisterRow(row));
  }

  listExamples(opts?: {
    packIds?: string[];
    metadata?: MetadataFilter;
    peripheral?: string;
    limit?: number;
  }): ExampleRecord[] {
    const filter = packFilterClause("pack_id", opts?.packIds, opts?.metadata, "example");
    if (!filter) {
      return [];
    }

    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter.clause) {
      conditions.push(filter.clause);
      params.push(...filter.params);
    }
    if (opts?.peripheral?.trim()) {
      conditions.push("peripheral = ? COLLATE NOCASE");
      params.push(opts.peripheral.trim());
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    params.push(clampLimit(opts?.limit));
    const rows = this.prepare(
      `SELECT * FROM examples
       ${whereSql}
       ORDER BY pack_id ASC, name ASC, id ASC
       LIMIT ?`,
    ).all(...params);
    return rows.map((row) => decodeExampleRow(row));
  }

  listNoteSections(opts?: { packIds?: string[]; metadata?: MetadataFilter; limit?: number }): NoteSectionRecord[] {
    const filter = packFilterClause("pack_id", opts?.packIds, opts?.metadata, "child");
    if (!filter) {
      return [];
    }

    const whereSql = filter.clause ? `WHERE ${filter.clause}` : "";
    const params: SQLInputValue[] = [...filter.params, clampLimit(opts?.limit)];
    const rows = this.prepare(
      `SELECT * FROM note_sections
       ${whereSql}
       ORDER BY pack_id ASC, rel_path ASC, start_line ASC, id ASC
       LIMIT ?`,
    ).all(...params);
    return rows.map((row) => decodeNoteSectionRow(row));
  }

  listDistinctPeripherals(packIds?: string[], metadata?: MetadataFilter): string[] {
    const filter = packFilterClause("pack_id", packIds, metadata);
    const examples = packFilterClause("pack_id", packIds, metadata, "example");
    if (!filter || !examples) {
      return [];
    }

    const andPack = filter.clause ? `AND ${filter.clause}` : "";
    const params: SQLInputValue[] = [...filter.params, ...filter.params, ...examples.params];
    const rows = this.prepare(
      `SELECT peripheral FROM (
         SELECT peripheral FROM symbols WHERE peripheral IS NOT NULL AND TRIM(peripheral) != '' ${andPack}
         UNION
         SELECT peripheral FROM registers WHERE peripheral IS NOT NULL AND TRIM(peripheral) != '' ${andPack}
         UNION
         SELECT peripheral FROM examples WHERE peripheral IS NOT NULL AND TRIM(peripheral) != '' ${examples.clause ? "AND " + examples.clause : ""}
       )
       ORDER BY peripheral ASC`,
    ).all(...params);
    return rows.map((row) => row.peripheral as string);
  }

  searchRegisters(opts: {
    query: string;
    packIds?: string[];
    metadata?: MetadataFilter;
    peripheral?: string;
    limit?: number;
  }): RegisterRecord[] {
    const ftsQuery = sanitizeFtsQuery(opts.query);
    if (!ftsQuery) {
      return [];
    }
    const filter = packFilterClause("r.pack_id", opts.packIds, opts.metadata, "child");
    if (!filter) {
      return [];
    }

    const conditions = ["registers_fts MATCH ?"];
    const params: SQLInputValue[] = [ftsQuery];

    if (filter.clause) {
      conditions.push(filter.clause);
      params.push(...filter.params);
    }
    if (opts.peripheral) {
      conditions.push("r.peripheral = ? COLLATE NOCASE");
      params.push(opts.peripheral);
    }

    params.push(clampLimit(opts.limit));
    const rows = this.prepare(
      `SELECT r.* FROM registers_fts
       JOIN registers r ON r.id = registers_fts.rowid
       WHERE ${conditions.join(" AND ")}
       ORDER BY bm25(registers_fts), r.id ASC
       LIMIT ?`,
    ).all(...params);
    return rows.map((row) => decodeRegisterRow(row));
  }

  searchExamples(opts: {
    query: string;
    packIds?: string[];
    metadata?: MetadataFilter;
    peripheral?: string;
    limit?: number;
  }): ExampleRecord[] {
    const ftsQuery = sanitizeFtsQuery(opts.query);
    if (!ftsQuery) {
      return [];
    }
    const filter = packFilterClause("e.pack_id", opts.packIds, opts.metadata, "example");
    if (!filter) {
      return [];
    }

    const conditions = ["examples_fts MATCH ?"];
    const params: SQLInputValue[] = [ftsQuery];

    if (filter.clause) {
      conditions.push(filter.clause);
      params.push(...filter.params);
    }
    if (opts.peripheral) {
      conditions.push("e.peripheral = ? COLLATE NOCASE");
      params.push(opts.peripheral);
    }

    params.push(clampLimit(opts.limit));
    const rows = this.prepare(
      `SELECT e.* FROM examples_fts
       JOIN examples e ON e.id = examples_fts.rowid
       WHERE ${conditions.join(" AND ")}
       ORDER BY bm25(examples_fts), e.id ASC
       LIMIT ?`,
    ).all(...params);
    return rows.map((row) => decodeExampleRow(row));
  }

  searchNoteSections(opts: {
    query: string;
    packIds?: string[];
    metadata?: MetadataFilter;
    limit?: number;
  }): NoteSectionRecord[] {
    const trimmed = opts.query.trim();
    if (!trimmed) {
      return [];
    }
    const filter = packFilterClause("n.pack_id", opts.packIds, opts.metadata, "child");
    if (!filter) {
      return [];
    }

    const limit = clampLimit(opts.limit);
    const out: NoteSectionRecord[] = [];
    const seenIds = new Set<number>();

    const ftsQuery = sanitizeFtsQuery(trimmed);
    if (ftsQuery) {
      const conditions = ["note_sections_fts MATCH ?"];
      const params: SQLInputValue[] = [ftsQuery];
      if (filter.clause) {
        conditions.push(filter.clause);
        params.push(...filter.params);
      }
      params.push(limit);
      const ftsRows = this.prepare(
        `SELECT n.* FROM note_sections_fts
         JOIN note_sections n ON n.id = note_sections_fts.rowid
         WHERE ${conditions.join(" AND ")}
         ORDER BY bm25(note_sections_fts), n.id ASC
         LIMIT ?`,
      ).all(...params);
      for (const row of ftsRows) {
        const rec = decodeNoteSectionRow(row);
        out.push(rec);
        seenIds.add(rec.id);
      }
    }

    if (out.length > 0) {
      return out;
    }

    // Fallback when FTS5 returns 0 hits (e.g. CJK substrings under unicode61 or multi-keyword queries).
    const tokens = Array.from(
      new Set(
        trimmed
          .toLowerCase()
          .split(/[\s,，、;；/+|]+/)
          .filter((t) => t.length > 0),
      ),
    );
    if (tokens.length === 0) {
      return out;
    }

    const whereSql = filter.clause ? `WHERE ${filter.clause}` : "";
    const allRows = this.prepare(
      `SELECT n.* FROM note_sections n ${whereSql} ORDER BY n.id ASC`,
    ).all(...filter.params);

    const scored: Array<{ rec: NoteSectionRecord; matched: number; headingHits: number }> = [];
    for (const rawRow of allRows) {
      const id = rawRow.id as number;
      if (seenIds.has(id)) continue;
      const headingLower = String(rawRow.heading ?? "").toLowerCase();
      const contentLower = String(rawRow.content ?? "").toLowerCase();
      let matched = 0;
      let headingHits = 0;
      for (const token of tokens) {
        const inHeading = headingLower.includes(token);
        if (inHeading) {
          matched += 1;
          headingHits += 1;
        } else if (contentLower.includes(token)) {
          matched += 1;
        }
      }
      if (matched > 0) {
        scored.push({ rec: decodeNoteSectionRow(rawRow), matched, headingHits });
      }
    }

    const allMatched = scored.filter((item) => item.matched === tokens.length);
    const pool = allMatched.length > 0 ? allMatched : scored;
    pool.sort((a, b) => {
      if (b.matched !== a.matched) return b.matched - a.matched;
      if (b.headingHits !== a.headingHits) return b.headingHits - a.headingHits;
      return a.rec.id - b.rec.id;
    });

    for (const item of pool) {
      if (out.length >= limit) break;
      out.push(item.rec);
    }
    return out;
  }

  getStats(packIds?: string[], metadata?: MetadataFilter): VaultStats {
    const empty: VaultStats = {
      assets: 0,
      symbols: 0,
      registers: 0,
      examples: 0,
      noteSections: 0,
      packs: {},
    };

    const ensurePack = (packId: string): PackStats => {
      let stats = empty.packs[packId];
      if (!stats) {
        stats = { assets: 0, symbols: 0, registers: 0, examples: 0, noteSections: 0 };
        empty.packs[packId] = stats;
      }
      return stats;
    };

    const countTable = (
      table: "assets" | "symbols" | "registers" | "examples" | "note_sections",
      field: keyof PackStats,
    ): void => {
      const source = table === "assets" ? "asset" : table === "examples" ? "example" : "child";
      const filter = packFilterClause("pack_id", packIds, metadata, source);
      if (!filter) return;
      const whereSql = filter.clause ? `WHERE ${filter.clause}` : "";
      const rows = this.prepare(
        `SELECT pack_id, COUNT(*) AS cnt FROM ${table} ${whereSql} GROUP BY pack_id`,
      ).all(...filter.params);
      for (const rawRow of rows) {
        const packId = rawRow.pack_id as string;
        const cnt = rawRow.cnt as number;
        empty[field] += cnt;
        ensurePack(packId)[field] = cnt;
      }
    };

    countTable("assets", "assets");
    countTable("symbols", "symbols");
    countTable("registers", "registers");
    countTable("examples", "examples");
    countTable("note_sections", "noteSections");

    return empty;
  }

  checkFtsIntegrity(): void {
    this.db.exec(`
      INSERT INTO symbols_fts(symbols_fts) VALUES ('integrity-check');
      INSERT INTO registers_fts(registers_fts) VALUES ('integrity-check');
      INSERT INTO examples_fts(examples_fts) VALUES ('integrity-check');
      INSERT INTO note_sections_fts(note_sections_fts) VALUES ('integrity-check');
      INSERT INTO code_fts(code_fts) VALUES ('integrity-check');
    `);
  }
}
