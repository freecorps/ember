/**
 * The local FTS5 index of decrypted documents (docs/design/e2ee.md §8.2): SQLite `:memory:` (by default the
 * `@sqlite.org/sqlite-wasm` build, in a dedicated Worker: `memory-fts-worker.ts`), the server's tokenizer and MATCH
 * expression (`text.ts`), bm25 order. Plaintext lives only in this database, in RAM; `purge()` (every `lock()`,
 * sign-out, `authExpired`) drops its tables with `secure_delete` on, so no freed page keeps a decrypted byte.
 *
 * Everything here is SYNCHRONOUS (one thread, no `await`): a batch's generation check, its watermark checks and its
 * FTS5 writes are one section that nothing interleaves. A `purge()` reached from inside a batch (a reentrant lock: a
 * write callback, a listener) is serialized after it: the batch sees its generation change after the write, rolls
 * back (nothing of it stays) and the purge runs then.
 *
 * Ordering (per document id, a watermark `(version, digest, deleted)` kept until the next purge):
 * - a put writes only when `version > mark.version`, or `version === mark.version && !mark.deleted && digest !==
 *   mark.digest` (the same version re-indexed with different content); the same digest is a no-op; an older version,
 *   or the same version as a delete, is skipped;
 * - a delete applies when `version >= mark.version`: the row goes and a TOMBSTONE `(version, deleted)` stays, so a late
 *   backfill page holding the document at an older version never brings it back.
 * `version` is the shard's monotonic version (`snap` / `patch` of the Ember protocol, `fetchForHydration().version`).
 */
import { encodeJson, decodeJson } from "@freecorps/ember-values";
import { invalidInput } from "../errors.ts";
import type { SearchTokenizer } from "./text.ts";

/** A SQL parameter. */
export type FtsParam = string | number | null;

/**
 * The part of a SQLite connection the index uses (synchronous): `oo1Sql` (sqlite-wasm), `expoSqliteSql`
 * (expo-sqlite, React Native), or any driver with these two calls. `exportImage` / `importImage` (optional) are the
 * database image, for the opt-in encrypted persistence (`opfs-encrypted-vfs.ts`).
 */
export interface FtsSql {
  run(sql: string, params?: readonly FtsParam[]): void;
  all(sql: string, params?: readonly FtsParam[]): Record<string, unknown>[];
  exportImage?(): Uint8Array;
  importImage?(image: Uint8Array): void;
}

/** A put of a document (its decrypted fields: plaintext, in RAM only). */
export type FtsPut = {
  op: "put";
  id: string;
  version: number;
  digest: string;
  /** The searched text. */
  text: string;
  /** Equality filters (`filterFields`), as values. */
  filters?: Readonly<Record<string, unknown>>;
  /** The document handed back with a hit (stored in this in-memory database only). */
  doc: unknown;
  /** Whether it was encrypted on the server (`e2eeMeta(doc).encrypted`). */
  encrypted: boolean;
  /** `_creationTime` (for `oldestIndexedAt`). */
  createdAt?: number;
};
export type FtsDelete = { op: "delete"; id: string; version: number };
export type FtsOp = FtsPut | FtsDelete;

/** What one batch did. `dropped`: its generation was not current (a lock came first): nothing was written. */
export type FtsApplied = { applied: number; skipped: number; dropped: boolean };

export type FtsHit = { id: string; doc: unknown; text: string; encrypted: boolean; rank: number; score: number };

export type FtsStats = { count: number; encrypted: number; oldestIndexedAt: number | null };

/** One index: a table's search field (several may share a database: `name` keeps them apart). */
export type FtsIndexSpec = { name: string; tokenizer?: SearchTokenizer };

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;

/** `onWrite` runs right after each op's FTS5 write, inside the batch's section (tests: a reentrant `lock()`). */
export type MemoryFtsOptions = { onWrite?: (op: FtsOp) => void };

export class MemoryFts {
  private gen = 0;
  private writing = false;
  private purgeAfter = false;
  private readonly made = new Set<string>();
  private readonly specs = new Map<string, Required<FtsIndexSpec>>();

  constructor(
    private readonly sql: FtsSql,
    private readonly o: MemoryFtsOptions = {},
  ) {
    // Freed pages are overwritten with zeros: dropping a table leaves no plaintext in the database's memory.
    sql.run("PRAGMA secure_delete = ON");
  }

  /** The current generation (`purge` increments it): a batch carries the one it was built under. */
  get generation(): number {
    return this.gen;
  }

  /** Declares an index (idempotent; its tables are made on first use and again after a purge). */
  define(spec: FtsIndexSpec): void {
    if (typeof spec?.name !== "string" || !NAME.test(spec.name)) throw invalidInput("search", "format");
    const tokenizer = spec.tokenizer ?? "unicode61";
    if (tokenizer !== "unicode61" && tokenizer !== "trigram") throw invalidInput("search", "format");
    const prev = this.specs.get(spec.name);
    if (prev && prev.tokenizer !== tokenizer) throw invalidInput("search", "mismatch");
    this.specs.set(spec.name, { name: spec.name, tokenizer });
  }

  private spec(name: string): Required<FtsIndexSpec> {
    const s = this.specs.get(name);
    if (!s) throw invalidInput("search", "mismatch");
    return s;
  }

  private tables(name: string): void {
    if (this.made.has(name)) return;
    const s = this.spec(name);
    const tok = s.tokenizer === "trigram" ? "trigram" : "unicode61 remove_diacritics 2";
    this.sql.run(`CREATE VIRTUAL TABLE IF NOT EXISTS "${name}_fts" USING fts5(text, tokenize='${tok}')`);
    this.sql.run(`CREATE TABLE IF NOT EXISTS "${name}_docs" (rid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, doc TEXT NOT NULL, enc INTEGER NOT NULL, ct REAL)`);
    this.sql.run(`CREATE TABLE IF NOT EXISTS "${name}_filt" (field TEXT NOT NULL, value TEXT NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY (field, value, rid)) WITHOUT ROWID`);
    this.sql.run(`CREATE TABLE IF NOT EXISTS "${name}_marks" (id TEXT PRIMARY KEY, version REAL NOT NULL, digest TEXT, deleted INTEGER NOT NULL) WITHOUT ROWID`);
    this.made.add(name);
  }

  /**
   * Applies a batch built under generation `gen`, atomically: nothing when `gen` is not current; otherwise every op
   * under the ordering rules, in one transaction. A purge reached during the batch rolls it back (then runs).
   */
  apply(name: string, gen: number, ops: readonly FtsOp[]): FtsApplied {
    if (gen !== this.gen) return { applied: 0, skipped: ops.length, dropped: true };
    if (this.writing) throw invalidInput("search", "reserved");
    this.tables(name);
    const t = `"${name}`;
    let applied = 0;
    let skipped = 0;
    this.writing = true;
    this.sql.run("BEGIN");
    let ok = false;
    try {
      for (const op of ops) {
        const mark = this.sql.all(`SELECT version, digest, deleted FROM ${t}_marks" WHERE id = ?`, [op.id])[0] as { version: number; digest: string | null; deleted: number } | undefined;
        if (op.op === "put") {
          const write = !mark || op.version > mark.version || (op.version === mark.version && !mark.deleted && op.digest !== mark.digest);
          if (!write) {
            skipped++;
            continue;
          }
          this.remove(t, op.id);
          this.sql.run(`INSERT INTO ${t}_docs" (id, doc, enc, ct) VALUES (?, ?, ?, ?)`, [op.id, encodeJson(op.doc), op.encrypted ? 1 : 0, typeof op.createdAt === "number" && Number.isFinite(op.createdAt) ? op.createdAt : null]);
          const rid = this.sql.all(`SELECT rid FROM ${t}_docs" WHERE id = ?`, [op.id])[0]!.rid as number;
          this.sql.run(`INSERT INTO ${t}_fts" (rowid, text) VALUES (?, ?)`, [rid, op.text]);
          for (const [field, value] of Object.entries(op.filters ?? {})) this.sql.run(`INSERT OR IGNORE INTO ${t}_filt" (field, value, rid) VALUES (?, ?, ?)`, [field, filterKey(value), rid]);
          this.sql.run(`INSERT OR REPLACE INTO ${t}_marks" (id, version, digest, deleted) VALUES (?, ?, ?, 0)`, [op.id, op.version, op.digest]);
        } else {
          if (mark && op.version < mark.version) {
            skipped++;
            continue;
          }
          this.remove(t, op.id);
          // The tombstone: a late put at this version or older is skipped until the next purge.
          this.sql.run(`INSERT OR REPLACE INTO ${t}_marks" (id, version, digest, deleted) VALUES (?, ?, NULL, 1)`, [op.id, op.version]);
        }
        applied++;
        this.o.onWrite?.(op);
        // A lock reached from that write (reentrant): this batch must leave nothing.
        if (gen !== this.gen) break;
      }
      ok = gen === this.gen;
    } finally {
      this.sql.run(ok ? "COMMIT" : "ROLLBACK");
      this.writing = false;
      // The purge a write reached (also when that write threw) runs now, on a rolled-back database.
      if (this.purgeAfter) this.dropAll();
    }
    if (!ok) return { applied: 0, skipped: ops.length, dropped: true };
    return { applied, skipped, dropped: false };
  }

  private remove(t: string, id: string): void {
    const row = this.sql.all(`SELECT rid FROM ${t}_docs" WHERE id = ?`, [id])[0] as { rid: number } | undefined;
    if (!row) return;
    this.sql.run(`DELETE FROM ${t}_fts" WHERE rowid = ?`, [row.rid]);
    this.sql.run(`DELETE FROM ${t}_filt" WHERE rid = ?`, [row.rid]);
    this.sql.run(`DELETE FROM ${t}_docs" WHERE rid = ?`, [row.rid]);
  }

  /** Hits of `match` (an FTS5 expression from `compileQuery`), bm25 order, every `filters` equality met. */
  search(name: string, match: string, o: { filters?: Readonly<Record<string, unknown>>; limit?: number } = {}): FtsHit[] {
    this.spec(name);
    if (!match || !this.made.has(name)) return [];
    const t = `"${name}`;
    const params: FtsParam[] = [match];
    const where: string[] = [];
    for (const [field, value] of Object.entries(o.filters ?? {})) {
      where.push(` AND d.rid IN (SELECT rid FROM ${t}_filt" WHERE field = ? AND value = ?)`);
      params.push(field, filterKey(value));
    }
    const limit = Math.max(0, Math.min(Math.floor(o.limit ?? 50), 1024));
    params.push(limit);
    const rows = this.sql.all(`SELECT d.id AS id, d.doc AS doc, d.enc AS enc, f.text AS text, bm25(${t}_fts") AS score FROM ${t}_fts" f JOIN ${t}_docs" d ON d.rid = f.rowid WHERE ${t}_fts" MATCH ?${where.join("")} ORDER BY f.rank, d.rid LIMIT ?`, params);
    return rows.map((r, i) => ({ id: r.id as string, doc: decodeJson(r.doc as string), text: r.text as string, encrypted: r.enc === 1, rank: i + 1, score: r.score as number }));
  }

  /** The document indexed under `id` (or null), and its watermark. */
  get(name: string, id: string): { doc: unknown; text: string } | null {
    if (!this.made.has(name)) return null;
    const t = `"${name}`;
    const r = this.sql.all(`SELECT d.doc AS doc, f.text AS text FROM ${t}_docs" d JOIN ${t}_fts" f ON f.rowid = d.rid WHERE d.id = ?`, [id])[0];
    return r ? { doc: decodeJson(r.doc as string), text: r.text as string } : null;
  }

  mark(name: string, id: string): { version: number; digest: string | null; deleted: boolean } | null {
    if (!this.made.has(name)) return null;
    const r = this.sql.all(`SELECT version, digest, deleted FROM "${name}_marks" WHERE id = ?`, [id])[0];
    return r ? { version: r.version as number, digest: (r.digest as string | null) ?? null, deleted: r.deleted === 1 } : null;
  }

  stats(name: string): FtsStats {
    if (!this.made.has(name)) return { count: 0, encrypted: 0, oldestIndexedAt: null };
    const r = this.sql.all(`SELECT count(*) AS n, coalesce(sum(enc), 0) AS e, min(ct) AS ct FROM "${name}_docs"`)[0]!;
    return { count: Number(r.n), encrypted: Number(r.e), oldestIndexedAt: r.ct === null || r.ct === undefined ? null : Number(r.ct) };
  }

  /**
   * Drops every index's rows and watermarks (secure_delete: the freed pages are zeroed) and starts a new generation:
   * a batch built under an older one is dropped. Reached during a batch, it runs once that batch has rolled back.
   * Returns the new generation.
   */
  purge(): number {
    this.gen++;
    if (this.writing) this.purgeAfter = true;
    else this.dropAll();
    return this.gen;
  }

  private dropAll(): void {
    this.purgeAfter = false;
    for (const name of this.made) {
      this.sql.run(`DROP TABLE IF EXISTS "${name}_fts"`);
      this.sql.run(`DROP TABLE IF EXISTS "${name}_docs"`);
      this.sql.run(`DROP TABLE IF EXISTS "${name}_filt"`);
      this.sql.run(`DROP TABLE IF EXISTS "${name}_marks"`);
    }
    this.made.clear();
    // The FTS5 shadow tables' pages too (secure_delete zeroes what DROP frees; VACUUM gives back the memory).
    this.sql.run("VACUUM");
  }

  /** The database image (plaintext: only for `opfs-encrypted-vfs.ts`, which encrypts it before it leaves RAM). */
  exportImage(): Uint8Array {
    if (!this.sql.exportImage) throw invalidInput("search", "type");
    return this.sql.exportImage();
  }

  /** Replaces the database with an image (decrypted by `opfs-encrypted-vfs.ts`) under the current generation. */
  importImage(image: Uint8Array, names: readonly string[]): void {
    if (!this.sql.importImage) throw invalidInput("search", "type");
    if (this.writing) throw invalidInput("search", "reserved");
    this.sql.importImage(image);
    this.sql.run("PRAGMA secure_delete = ON");
    this.made.clear();
    for (const n of names) {
      this.spec(n);
      if (this.sql.all(`SELECT 1 FROM sqlite_master WHERE name = ?`, [`${n}_docs`]).length) this.made.add(n);
    }
  }
}

/** One key per filter value, whatever its JS type (`encodeJson`: `1` and `"1"` differ, bigints and bytes are tagged). */
const filterKey = (v: unknown): string => encodeJson(v === undefined ? null : v);

// ------------------------------------------------------------------------------------------------ adapters

/** The part of an `@sqlite.org/sqlite-wasm` oo1 `DB` used here. */
export interface Oo1Database {
  exec(o: { sql: string; bind?: readonly FtsParam[]; returnValue: "resultRows"; rowMode: "object" }): Record<string, unknown>[];
  exec(sql: string): unknown;
  readonly pointer?: unknown;
}
/** The part of the sqlite-wasm module (`sqlite3`) the image export / import use. */
export interface Oo1Module {
  capi: { sqlite3_js_db_export(db: never): Uint8Array; sqlite3_deserialize(db: never, schema: string, data: never, dbSize: number, bufSize: number, flags: number): number; SQLITE_DESERIALIZE_FREEONCLOSE: number; SQLITE_DESERIALIZE_RESIZEABLE: number };
  wasm: { allocFromTypedArray(a: Uint8Array): unknown };
}

/** `FtsSql` over an `@sqlite.org/sqlite-wasm` oo1 database (`new sqlite3.oo1.DB(":memory:", "c")`). */
export function oo1Sql(db: Oo1Database, sqlite3?: Oo1Module): FtsSql {
  const all = (sql: string, params?: readonly FtsParam[]) => db.exec({ sql, bind: params?.length ? [...params] : undefined, returnValue: "resultRows", rowMode: "object" } as never) as Record<string, unknown>[];
  return {
    run: (sql, params) => void all(sql, params),
    all,
    ...(sqlite3
      ? {
          exportImage: () => sqlite3.capi.sqlite3_js_db_export(db as never),
          importImage: (image: Uint8Array) => {
            const p = sqlite3.wasm.allocFromTypedArray(image);
            const c = sqlite3.capi;
            const rc = c.sqlite3_deserialize(db.pointer as never, "main", p as never, image.length, image.length, c.SQLITE_DESERIALIZE_FREEONCLOSE | c.SQLITE_DESERIALIZE_RESIZEABLE);
            if (rc !== 0) throw invalidInput("search", "format");
          },
        }
      : {}),
  };
}

/** The part of an expo-sqlite `SQLiteDatabase` used here (React Native: open it with SQLCipher, `rnSearchDatabase`). */
export interface ExpoSqliteDatabase {
  runSync(sql: string, params: FtsParam[]): unknown;
  getAllSync(sql: string, params: FtsParam[]): unknown[];
}

/** `FtsSql` over an expo-sqlite database. */
export function expoSqliteSql(db: ExpoSqliteDatabase): FtsSql {
  return {
    run: (sql, params) => void db.runSync(sql, [...(params ?? [])]),
    all: (sql, params) => db.getAllSync(sql, [...(params ?? [])]) as Record<string, unknown>[],
  };
}
