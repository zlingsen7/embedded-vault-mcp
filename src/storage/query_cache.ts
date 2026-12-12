import { createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const ttlMs = 24 * 60 * 60 * 1000;

// Separate from vault.db so read-only queries never contend with an ongoing index transaction.
export class QueryCache {
  private connection?: DatabaseSync;
  private statements?: { read: StatementSync; put: StatementSync; prune: StatementSync };
  private disabled = false;
  constructor(private readonly file: string, private readonly generation: () => string | undefined) {}

  private open() {
    if (this.disabled) return;
    if (this.statements) return this.statements;
    try {
      const db = this.connection = new DatabaseSync(this.file);
      db.exec(`PRAGMA busy_timeout=0;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS hits (
          key TEXT PRIMARY KEY, created INTEGER NOT NULL, value TEXT NOT NULL, checksum TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS hits_by_time ON hits(created)`);
      this.statements = {
        read: db.prepare("SELECT value, checksum FROM hits WHERE key=? AND created>?"),
        put: db.prepare("INSERT OR REPLACE INTO hits VALUES (?,?,?,?)"),
        prune: db.prepare(`DELETE FROM hits WHERE created <= ? OR rowid IN (
          SELECT rowid FROM hits ORDER BY created DESC, rowid DESC LIMIT -1 OFFSET 256
        )`),
      };
      return this.statements;
    } catch {
      this.close();
      this.disabled = true;
    }
  }

  close() {
    this.statements = undefined;
    this.connection?.close();
    this.connection = undefined;
  }

  key(parts: unknown[]): string | undefined {
    const generation = this.generation();
    return generation && digest(JSON.stringify([1, generation, ...parts]));
  }

  // A verified PDF excerpt is bound to its content hash, independent of unrelated SDK edits.
  pageKey(parts: unknown[]): string {
    return digest(JSON.stringify(["verified-page-v1", ...parts]));
  }

  read<T>(key?: string): T | undefined {
    if (!key) return;
    try {
      const row = this.open()?.read.get(key, Date.now() - ttlMs);
      if (row && typeof row.value === "string" && row.checksum === digest(key + row.value)) {
        return JSON.parse(row.value) as T;
      }
    } catch { /* A missing, busy or damaged cache must not break a query. */ }
  }

  write(key: string | undefined, result: unknown) {
    if (!key) return;
    try {
      const value = JSON.stringify(result);
      if (Buffer.byteLength(value) > 65536) return;
      const statements = this.open();
      if (!statements) return;
      const now = Date.now();
      statements.put.run(key, now, value, digest(key + value));
      statements.prune.run(now - ttlMs);
    } catch { /* Optional cache. The primary index remains authoritative. */ }
  }

  compute<T>(parts: unknown[], load: () => T, useful: (value: T) => boolean): T {
    const key = this.key(parts);
    const cached = this.read<T>(key);
    if (cached !== undefined) return cached;
    const value = load();
    if (useful(value)) this.write(key, value);
    return value;
  }
}
