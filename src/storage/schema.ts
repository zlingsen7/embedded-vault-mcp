import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const CURRENT_SCHEMA_VERSION = 9;

export const MIGRATION_V9_SQL = `
DROP INDEX IF EXISTS idx_assets_pack_basename;
CREATE INDEX IF NOT EXISTS idx_assets_pack_basename ON assets(pack_id, basename, rel_path);
DROP INDEX IF EXISTS idx_assets_pack_category;
DROP INDEX IF EXISTS idx_examples_pack;
CREATE INDEX IF NOT EXISTS idx_symbols_pack_asset ON symbols(pack_id, asset_id);
CREATE INDEX IF NOT EXISTS idx_symbols_pack_peripheral ON symbols(pack_id, peripheral COLLATE NOCASE);
`;

export const MIGRATION_V7_SQL = `
CREATE INDEX IF NOT EXISTS idx_registers_pack_periph_nocase ON registers(pack_id, peripheral COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_confirmed_meta_sdk_ver ON confirmed_metadata(sdk COLLATE NOCASE, version COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_confirmed_meta_model ON confirmed_metadata(model COLLATE NOCASE);
`;

// LIKE prefix searches and register lookups use SQLite's ASCII case folding.
export const MIGRATION_V5_SQL = `
CREATE INDEX IF NOT EXISTS idx_symbol_prefix ON symbols(pack_id, name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_register_lookup ON registers(pack_id, register_name COLLATE NOCASE, peripheral COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_asset_size ON assets(pack_id, category, size_bytes);
`;

export const MIGRATION_V4_SQL = `
CREATE TABLE IF NOT EXISTS code_ref_files (
  asset_id INTEGER PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
  example_dir TEXT
);
CREATE TABLE IF NOT EXISTS code_refs (
  asset_id INTEGER NOT NULL REFERENCES code_ref_files(asset_id) ON DELETE CASCADE,
  pack_id TEXT NOT NULL,
  line INTEGER NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  peripheral TEXT NOT NULL,
  owner TEXT NOT NULL,
  PRIMARY KEY(asset_id, line, kind, target, peripheral, owner)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_refs_target ON code_refs(pack_id, target, kind);
CREATE INDEX IF NOT EXISTS idx_refs_owner ON code_refs(pack_id, owner, kind);
CREATE INDEX IF NOT EXISTS idx_refs_peripheral ON code_refs(pack_id, peripheral, kind);
CREATE INDEX IF NOT EXISTS idx_ref_examples ON code_ref_files(example_dir);
`;

export const MIGRATION_V1_SQL = `
CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY,
  pack_id TEXT NOT NULL,
  category TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  abs_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  pdf_subtype TEXT,
  summary TEXT,
  origin TEXT NOT NULL,
  UNIQUE(pack_id, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_assets_pack_category ON assets(pack_id, category);

CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY,
  pack_id TEXT NOT NULL,
  asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  peripheral TEXT,
  signature TEXT NOT NULL,
  doc_comment TEXT,
  body_preview TEXT,
  rel_path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_symbols_pack_name ON symbols(pack_id, name);
CREATE INDEX IF NOT EXISTS idx_symbols_asset ON symbols(asset_id);

CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
  name,
  peripheral,
  signature,
  doc_comment,
  content='symbols',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS symbols_ai AFTER INSERT ON symbols BEGIN
  INSERT INTO symbols_fts(rowid, name, peripheral, signature, doc_comment)
  VALUES (new.id, new.name, new.peripheral, new.signature, new.doc_comment);
END;

CREATE TRIGGER IF NOT EXISTS symbols_ad AFTER DELETE ON symbols BEGIN
  INSERT INTO symbols_fts(symbols_fts, rowid, name, peripheral, signature, doc_comment)
  VALUES ('delete', old.id, old.name, old.peripheral, old.signature, old.doc_comment);
END;

CREATE TRIGGER IF NOT EXISTS symbols_au AFTER UPDATE ON symbols BEGIN
  INSERT INTO symbols_fts(symbols_fts, rowid, name, peripheral, signature, doc_comment)
  VALUES ('delete', old.id, old.name, old.peripheral, old.signature, old.doc_comment);
  INSERT INTO symbols_fts(rowid, name, peripheral, signature, doc_comment)
  VALUES (new.id, new.name, new.peripheral, new.signature, new.doc_comment);
END;

CREATE TABLE IF NOT EXISTS registers (
  id INTEGER PRIMARY KEY,
  pack_id TEXT NOT NULL,
  asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  peripheral TEXT NOT NULL,
  register_name TEXT NOT NULL,
  address_offset TEXT NOT NULL,
  reset_value TEXT,
  size_bits INTEGER,
  access TEXT,
  description TEXT,
  fields_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_registers_pack_periph ON registers(pack_id, peripheral, register_name);
CREATE INDEX IF NOT EXISTS idx_registers_asset ON registers(asset_id);

CREATE VIRTUAL TABLE IF NOT EXISTS registers_fts USING fts5(
  peripheral,
  register_name,
  description,
  fields_json,
  content='registers',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS registers_ai AFTER INSERT ON registers BEGIN
  INSERT INTO registers_fts(rowid, peripheral, register_name, description, fields_json)
  VALUES (new.id, new.peripheral, new.register_name, new.description, new.fields_json);
END;

CREATE TRIGGER IF NOT EXISTS registers_ad AFTER DELETE ON registers BEGIN
  INSERT INTO registers_fts(registers_fts, rowid, peripheral, register_name, description, fields_json)
  VALUES ('delete', old.id, old.peripheral, old.register_name, old.description, old.fields_json);
END;

CREATE TRIGGER IF NOT EXISTS registers_au AFTER UPDATE ON registers BEGIN
  INSERT INTO registers_fts(registers_fts, rowid, peripheral, register_name, description, fields_json)
  VALUES ('delete', old.id, old.peripheral, old.register_name, old.description, old.fields_json);
  INSERT INTO registers_fts(rowid, peripheral, register_name, description, fields_json)
  VALUES (new.id, new.peripheral, new.register_name, new.description, new.fields_json);
END;

CREATE TABLE IF NOT EXISTS examples (
  id INTEGER PRIMARY KEY,
  pack_id TEXT NOT NULL,
  name TEXT NOT NULL,
  rel_dir TEXT NOT NULL,
  peripheral TEXT,
  summary TEXT NOT NULL,
  key_files_json TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  UNIQUE(pack_id, rel_dir)
);

CREATE INDEX IF NOT EXISTS idx_examples_pack ON examples(pack_id);

CREATE VIRTUAL TABLE IF NOT EXISTS examples_fts USING fts5(
  name,
  peripheral,
  summary,
  tags_json,
  content='examples',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS examples_ai AFTER INSERT ON examples BEGIN
  INSERT INTO examples_fts(rowid, name, peripheral, summary, tags_json)
  VALUES (new.id, new.name, new.peripheral, new.summary, new.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS examples_ad AFTER DELETE ON examples BEGIN
  INSERT INTO examples_fts(examples_fts, rowid, name, peripheral, summary, tags_json)
  VALUES ('delete', old.id, old.name, old.peripheral, old.summary, old.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS examples_au AFTER UPDATE ON examples BEGIN
  INSERT INTO examples_fts(examples_fts, rowid, name, peripheral, summary, tags_json)
  VALUES ('delete', old.id, old.name, old.peripheral, old.summary, old.tags_json);
  INSERT INTO examples_fts(rowid, name, peripheral, summary, tags_json)
  VALUES (new.id, new.name, new.peripheral, new.summary, new.tags_json);
END;

CREATE TABLE IF NOT EXISTS note_sections (
  id INTEGER PRIMARY KEY,
  pack_id TEXT NOT NULL,
  asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,
  heading TEXT NOT NULL,
  level INTEGER NOT NULL,
  content TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_note_sections_pack ON note_sections(pack_id);
CREATE INDEX IF NOT EXISTS idx_note_sections_asset ON note_sections(asset_id);

CREATE VIRTUAL TABLE IF NOT EXISTS note_sections_fts USING fts5(
  heading,
  content,
  rel_path,
  content='note_sections',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS note_sections_ai AFTER INSERT ON note_sections BEGIN
  INSERT INTO note_sections_fts(rowid, heading, content, rel_path)
  VALUES (new.id, new.heading, new.content, new.rel_path);
END;

CREATE TRIGGER IF NOT EXISTS note_sections_ad AFTER DELETE ON note_sections BEGIN
  INSERT INTO note_sections_fts(note_sections_fts, rowid, heading, content, rel_path)
  VALUES ('delete', old.id, old.heading, old.content, old.rel_path);
END;

CREATE TRIGGER IF NOT EXISTS note_sections_au AFTER UPDATE ON note_sections BEGIN
  INSERT INTO note_sections_fts(note_sections_fts, rowid, heading, content, rel_path)
  VALUES ('delete', old.id, old.heading, old.content, old.rel_path);
  INSERT INTO note_sections_fts(rowid, heading, content, rel_path)
  VALUES (new.id, new.heading, new.content, new.rel_path);
END;
`;

export const MIGRATION_V2_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS code_fts USING fts5(
  content,
  asset_id UNINDEXED,
  pack_id UNINDEXED,
  category UNINDEXED,
  tokenize='trigram'
);
`;

export function applyMigrations(connection: DatabaseSync): number {
  connection.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const readVersion = (): number => {
    const row = connection
      .prepare("SELECT value FROM schema_meta WHERE key = ?")
      .get("schema_version");
    return row && typeof row.value === "string" ? Number.parseInt(row.value, 10) : 0;
  };

  const initialVersion = readVersion();
  if (initialVersion === CURRENT_SCHEMA_VERSION) {
    return initialVersion;
  }
  if (initialVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported database schema version ${initialVersion} (expected <= ${CURRENT_SCHEMA_VERSION})`,
    );
  }

  connection.exec("BEGIN IMMEDIATE");
  try {
    const currentVersion = readVersion();
    if (currentVersion === CURRENT_SCHEMA_VERSION) {
      connection.exec("COMMIT");
      return currentVersion;
    }
    if (currentVersion > CURRENT_SCHEMA_VERSION) {
      throw new Error(
        `Unsupported database schema version ${currentVersion} (expected <= ${CURRENT_SCHEMA_VERSION})`,
      );
    }
    if (currentVersion < 1) {
      connection.exec(MIGRATION_V1_SQL);
    }
    if (currentVersion < 2) {
      connection.exec(MIGRATION_V2_SQL);
    }
    if (currentVersion < 3) {
      connection.exec(`CREATE TABLE IF NOT EXISTS confirmed_metadata (
        asset_id INTEGER PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
        vendor TEXT NOT NULL, series TEXT NOT NULL, model TEXT NOT NULL,
        sdk TEXT NOT NULL, version TEXT NOT NULL
      )`);
    }
    if (currentVersion < 4) connection.exec(MIGRATION_V4_SQL);
    if (currentVersion < 5) connection.exec(MIGRATION_V5_SQL);
    if (currentVersion < 6) {
      connection.exec("INSERT OR REPLACE INTO schema_meta VALUES ('generation', hex(randomblob(16)))");
    }
    if (currentVersion < 7) connection.exec(MIGRATION_V7_SQL);
    if (currentVersion < 8) {
      const cols = connection.prepare("PRAGMA table_info(assets)").all() as Array<{ name?: string }>;
      if (!cols.some((c) => c.name === "basename")) {
        connection.exec("ALTER TABLE assets ADD COLUMN basename TEXT NOT NULL DEFAULT ''");
      }
      const existingRows = connection
        .prepare("SELECT id, rel_path FROM assets")
        .all() as Array<{ id: number; rel_path: string }>;
      const updateStmt = connection.prepare("UPDATE assets SET basename = ? WHERE id = ?");
      for (const row of existingRows) {
        updateStmt.run(path.posix.basename(row.rel_path), row.id);
      }
      connection.exec("CREATE INDEX IF NOT EXISTS idx_assets_pack_basename ON assets(pack_id, basename)");
    }
    if (currentVersion < 9) {
      connection.exec(MIGRATION_V9_SQL);
    }
    connection
      .prepare(
        "INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run("schema_version", String(CURRENT_SCHEMA_VERSION));
    connection.exec("COMMIT");
    return CURRENT_SCHEMA_VERSION;
  } catch (err) {
    try {
      connection.exec("ROLLBACK");
    } catch {
    }
    throw err;
  }
}
