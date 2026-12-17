import { createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const ttlMs = 24 * 60 * 60 * 1000;
const retryBackoffMs = 250;

function isTransientBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { errcode?: unknown; errstr?: unknown; message?: unknown };
  if (typeof e.errcode === "number") {
    const primary = e.errcode & 0xff;
    if (primary === 5 || primary === 6) return true;
  }
  const text = `${String(e.errstr ?? "")} ${String(e.message ?? "")}`;
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(text);
}

// Separate from vault.db so read-only queries never contend with an ongoing index transaction.
export class QueryCache {
  private connection?: DatabaseSync;
  private statements?: {
    read: StatementSync;
    put: StatementSync;
    prune: StatementSync;
    count: StatementSync;
    dataVersion: StatementSync;
  };
  private disabled = false;
  private retryOpenAfter = 0;
  private knownRows = -1;
  private lastDataVersion = -1;
  private readonly l1 = new Map<string, { value: unknown; expiresAt: number }>();
  private static readonly MAX_L1 = 64;
  constructor(private readonly file: string, private readonly generation: () => string | undefined) {}

  private open() {
    if (this.disabled) return;
    if (this.statements) return this.statements;
    if (this.retryOpenAfter > 0 && Date.now() < this.retryOpenAfter) return;
    try {
      const db = this.connection = new DatabaseSync(this.file);
      db.exec(`PRAGMA busy_timeout=100;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA temp_store=MEMORY;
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
        count: db.prepare("SELECT COUNT(*) AS n FROM hits"),
        dataVersion: db.prepare("PRAGMA data_version"),
      };
      this.knownRows = -1;
      this.lastDataVersion = -1;
      this.l1.clear();
      this.retryOpenAfter = 0;
      return this.statements;
    } catch (err) {
      this.close();
      if (isTransientBusyError(err)) {
        this.retryOpenAfter = Date.now() + retryBackoffMs;
      } else {
        this.disabled = true;
      }
    }
  }

  close() {
    this.l1.clear();
    this.knownRows = -1;
    this.lastDataVersion = -1;
    this.statements = undefined;
    this.connection?.close();
    this.connection = undefined;
  }

  private syncL1Version(statements: NonNullable<QueryCache["statements"]>): void {
    const row = statements.dataVersion.get() as { data_version?: number } | undefined;
    const version = typeof row?.data_version === "number" ? row.data_version : -1;
    if (version !== this.lastDataVersion) {
      this.l1.clear();
      this.knownRows = -1;
      this.lastDataVersion = version;
    }
  }

  private rememberL1(key: string, value: unknown, expiresAt: number): void {
    this.l1.delete(key);
    if (this.l1.size >= QueryCache.MAX_L1) {
      const oldest = this.l1.keys().next().value;
      if (oldest !== undefined) this.l1.delete(oldest);
    }
    this.l1.set(key, { value, expiresAt });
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
      const statements = this.open();
      if (!statements) return;
      const now = Date.now();
      const hit = this.l1.get(key);
      if (hit && hit.expiresAt > now) {
        this.syncL1Version(statements);
        const stillHit = this.l1.get(key);
        if (stillHit && stillHit.expiresAt > now) {
          this.l1.delete(key);
          this.l1.set(key, stillHit);
          return structuredClone(stillHit.value) as T;
        }
      }
      const row = statements.read.get(key, now - ttlMs);
      if (row && typeof row.value === "string" && row.checksum === digest(key + row.value)) {
        const parsed = JSON.parse(row.value) as T;
        this.syncL1Version(statements);
        this.rememberL1(key, structuredClone(parsed), now + ttlMs);
        return parsed;
      }
    } catch { /* A missing, busy or damaged cache must not break a query. */ }
  }

  write(key: string | undefined, result: unknown) {
    if (!key) return;
    let startedTx = false;
    try {
      const value = JSON.stringify(result);
      if (Buffer.byteLength(value) > 65536) return;
      const statements = this.open();
      if (!statements || !this.connection) return;
      const now = Date.now();
      this.connection.exec("BEGIN IMMEDIATE");
      startedTx = true;
      statements.put.run(key, now, value, digest(key + value));
      if (this.knownRows < 0) {
        const cntRow = statements.count.get() as { n?: number } | undefined;
        this.knownRows = typeof cntRow?.n === "number" ? cntRow.n : 257;
      } else {
        this.knownRows += 1;
      }
      if (this.knownRows > 256) {
        statements.prune.run(now - ttlMs);
        const cntRow = statements.count.get() as { n?: number } | undefined;
        this.knownRows = typeof cntRow?.n === "number" ? cntRow.n : 256;
      }
      this.connection.exec("COMMIT");
      startedTx = false;
      this.l1.delete(key);
    } catch {
      if (startedTx) {
        try {
          this.connection?.exec("ROLLBACK");
        } catch {
          this.close();
        }
      }
    }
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
