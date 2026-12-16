import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import type {
  AssetCategory,
  AssetRecord,
  ExampleRecord,
  NoteSectionRecord,
  PackId,
  PdfSubtype,
  RegisterField,
  RegisterRecord,
  SymbolKind,
  SymbolRecord,
} from "../domain/types.js";
import { MetadataFilter, metadataKeys } from "../vault/confirmed.js";

export type SqlRow = Record<string, SQLOutputValue>;

export function decodeAssetRow(r: SqlRow): AssetRecord {
  return {
    id: r.id as number,
    packId: r.pack_id as PackId,
    category: r.category as AssetCategory,
    relPath: r.rel_path as string,
    absPath: r.abs_path as string,
    sizeBytes: r.size_bytes as number,
    mtimeMs: r.mtime_ms as number,
    contentHash: r.content_hash as string,
    pdfSubtype: (r.pdf_subtype as PdfSubtype | null) ?? null,
    summary: (r.summary as string | null) ?? null,
    origin: r.origin as string,
  };
}

export function decodeSymbolRow(r: SqlRow): SymbolRecord {
  return {
    id: r.id as number,
    packId: r.pack_id as PackId,
    assetId: r.asset_id as number,
    name: r.name as string,
    kind: r.kind as SymbolKind,
    peripheral: (r.peripheral as string | null) ?? null,
    signature: r.signature as string,
    docComment: (r.doc_comment as string | null) ?? null,
    bodyPreview: (r.body_preview as string | null) ?? null,
    relPath: r.rel_path as string,
    startLine: r.start_line as number,
    endLine: r.end_line as number,
  };
}

export function decodeRegisterRow(r: SqlRow): RegisterRecord {
  return {
    id: r.id as number,
    packId: r.pack_id as PackId,
    assetId: r.asset_id as number,
    peripheral: r.peripheral as string,
    registerName: r.register_name as string,
    addressOffset: r.address_offset as string,
    resetValue: (r.reset_value as string | null) ?? null,
    sizeBits: (r.size_bits as number | null) ?? null,
    access: (r.access as string | null) ?? null,
    description: (r.description as string | null) ?? null,
    fields: JSON.parse(r.fields_json as string) as RegisterField[],
  };
}

export function decodeExampleRow(r: SqlRow): ExampleRecord {
  return {
    id: r.id as number,
    packId: r.pack_id as PackId,
    name: r.name as string,
    relDir: r.rel_dir as string,
    peripheral: (r.peripheral as string | null) ?? null,
    summary: r.summary as string,
    keyFiles: JSON.parse(r.key_files_json as string) as string[],
    tags: JSON.parse(r.tags_json as string) as string[],
  };
}

export function decodeNoteSectionRow(r: SqlRow): NoteSectionRecord {
  return {
    id: r.id as number,
    packId: r.pack_id as PackId,
    assetId: r.asset_id as number,
    relPath: r.rel_path as string,
    heading: r.heading as string,
    level: r.level as number,
    content: r.content as string,
    startLine: r.start_line as number,
    endLine: r.end_line as number,
  };
}

export function escapeSqlLikePrefix(raw: string): string {
  return `${raw.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export function sanitizeFtsQuery(raw: string): string {
  const tokens = raw.match(/[\p{L}\p{N}_]+\*?/gu);
  if (!tokens || tokens.length === 0) {
    return "";
  }
  return tokens
    .map((token) => {
      if (token.endsWith("*")) {
        const stem = token.slice(0, -1);
        return `"${stem}"*`;
      }
      return `"${token}"`;
    })
    .join(" ");
}

export function clampLimit(limit?: number): number {
  if (limit === undefined) {
    return 20;
  }
  return Math.max(1, Math.min(200, Math.floor(limit)));
}

export function packFilterClause(
  column: string,
  packIds?: string[],
  metadata?: MetadataFilter,
  source: "asset" | "child" | "example" = "child",
): { clause: string; params: SQLInputValue[] } | null {
  if (packIds?.length === 0) return null;
  const conditions = packIds ? [`${column} IN (${packIds.map(() => "?").join(", ")})`] : [];
  const params: SQLInputValue[] = [...(packIds ?? [])];
  const keys = metadataKeys.filter(key => metadata?.[key] !== undefined);
  if (keys.length) {
    const predicate = keys.map(key => `m.${key} = ? COLLATE NOCASE`).join(" AND ");
    params.push(...keys.map(key => metadata![key]!.trim()));
    const prefix = column.slice(0, column.lastIndexOf(".") + 1);
    if (source === "example") {
      // A card can summarize multiple files. Require every key file to match.
      const ex = prefix || "examples.";
      conditions.push(`json_array_length(${ex}key_files_json) > 0 AND NOT EXISTS (
        SELECT 1 FROM json_each(${ex}key_files_json) k
        WHERE NOT EXISTS (
          SELECT 1 FROM assets a JOIN confirmed_metadata m ON m.asset_id = a.id
          WHERE a.pack_id = ${ex}pack_id AND a.category = 'example'
          AND a.rel_path = 'examples/' || CASE
            WHEN ${ex}rel_dir IN ('.', k.value) THEN k.value
            ELSE ${ex}rel_dir || '/' || k.value END AND ${predicate}
        ))`);
    } else {
      const id = source === "asset" ? "id" : "asset_id";
      conditions.push(`${prefix}${id} IN (SELECT m.asset_id FROM confirmed_metadata m WHERE ${predicate})`);
    }
  }
  return { clause: conditions.join(" AND "), params };
}
