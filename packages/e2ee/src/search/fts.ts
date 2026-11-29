/**
 * The local FTS5 index of decrypted documents (docs/design/e2ee.md §8.2): SQLite `:memory:` (by default the
 * `@sqlite.org/sqlite-wasm` build, in a dedicated Worker: `memory-fts-worker.ts`), the server's tokenizer and MATCH
 * expression (`text.ts`), bm25 order. Plaintext lives only in this database, in RAM; `purge()` (every `lock()`,
 * sign-out, `authExpired`) drops every table with `secure_delete` on, so no freed page keeps a decrypted byte, and,
 * when the connection can be replaced (`inlineFts({ reopen })`, the Worker of `serveMemoryFts`), WIPES it: the
 * sqlite-wasm heap the database lived in (rows, page cache, freed allocator blocks) is zero-filled and a fresh module
 * takes over. Without that (a fixed connection, expo-sqlite's native SQLite) freed heap blocks may keep decrypted bytes
 * until the engine reuses them.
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
 * database image, for the opt-in encrypted persistence (`opfs-encrypted-vfs.ts`). `wipe` (optional): closes the
 * connection and overwrites ALL the memory it lived in with zeros (sqlite-wasm: the whole Wasm heap); the connection
 * is unusable after it. The index calls it on every purge when it can open a new connection (`inlineFts(open)`,
 * `serveMemoryFts`).
 */
export interface FtsSql {
  run(sql: string, params?: readonly FtsParam[]): void;
  all(sql: string, params?: readonly FtsParam[]): Record<string, unknown>[];
  exportImage?(): Uint8Array;
  importImage?(image: Uint8Array): void;
  wipe?(): void;
}

/** Where a document came from, as `e2eeMeta(doc)` says (what the UI shows next to a hit: the lock badge). */
export type FtsProvenance = {
  /** `e2ee` (a Scope Key holder wrote it), `zero-access` (sealed to the public key), `plaintext`. */
  readonly mode: "e2ee" | "zero-access" | "plaintext";
  readonly wkm?: string;
  readonly provenance?: "member" | "legacy-import" | "zero-access" | "grant";
  /** `provenance === "member"`. */
  readonly verified: boolean;
};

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
  /** Its mode, key-wrapping mode, provenance and verification (`e2eeMeta(doc)`), handed back with a hit. */
  meta?: FtsProvenance;
  /** `_creationTime` (for `oldestIndexedAt`). */
  createdAt?: number;
};
export type FtsDelete = { op: "delete"; id: string; version: number };
export type FtsOp = FtsPut | FtsDelete;

/** What one batch did. `dropped`: its generation was not current (a lock came first): nothing was written. */
export type FtsApplied = { applied: number; skipped: number; dropped: boolean };

export type FtsHit = { id: string; doc: unknown; text: string; encrypted: boolean; meta: FtsProvenance; rank: number; score: number };

export type FtsStats = { count: number; encrypted: number; oldestIndexedAt: number | null };

/** One index: a table's search field (several may share a database: `name` keeps them apart). */
export type FtsIndexSpec = { name: string; tokenizer?: SearchTokenizer };

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const PLAIN: FtsProvenance = Object.freeze({ mode: "plaintext", verified: false });
const MODES = new Set(["e2ee", "zero-access", "plaintext"]);
const PROVENANCES = new Set(["member", "legacy-import", "zero-access", "grant"]);

/** `onWrite` runs right after each op's FTS5 write, inside the batch's section (tests: a reentrant `lock()`). */
export type MemoryFtsOptions = { onWrite?: (op: FtsOp) => void; /** The first generation (a port reopening the index keeps counting). */ generation?: number };

/** The quoted SQL names of an index's tables (SQLite folds identifiers' case: `define` refuses names that collide). */
const tablesOf = (name: string) => ({ fts: `"${name}_fts"`, docs: `"${name}_docs"`, filt: `"${name}_filt"`, marks: `"${name}_marks"` });
/** The tables an index makes, FTS5's shadow tables included, as `sqlite_master` names them. */
const OWN_SUFFIXES = ["_fts", "_fts_data", "_fts_idx", "_fts_content", "_fts_docsize", "_fts_config", "_docs", "_filt", "_marks"];

export class MemoryFts {
  private gen: number;
  private writing = false;
  private purgeAfter = false;
  private sql: FtsSql | null;
  private readonly made = new Set<string>();
  private readonly specs = new Map<string, Required<FtsIndexSpec>>();

  constructor(
    sql: FtsSql,
    private readonly o: MemoryFtsOptions & { /** Set: every purge wipes the connection (`FtsSql.wipe`), then this is called (attach a new one). */ onWipe?: () => void } = {},
  ) {
    this.gen = o.generation ?? 0;
    this.sql = sql;
    // Freed pages are overwritten with zeros: dropping a table leaves no plaintext in the database's pages.
    sql.run("PRAGMA secure_delete = ON");
  }

  /** The current generation (`purge` increments it): a batch carries the one it was built under. */
  get generation(): number {
    return this.gen;
  }

  /** Whether the connection was wiped by the last purge and a new one must be attached (`attach`). */
  get detached(): boolean {
    return this.sql === null;
  }

  /** A new connection after a wipe (the defined indexes stay defined; their tables are made on first use). */
  attach(sql: FtsSql): void {
    sql.run("PRAGMA secure_delete = ON");
    this.sql = sql;
  }

  private db(): FtsSql {
    if (!this.sql) throw invalidInput("search", "reserved");
    return this.sql;
  }

  /** Declares an index (idempotent; its tables are made on first use and again after a purge). */
  define(spec: FtsIndexSpec): void {
    // `sqlite_*` is SQLite's own (reserved: its tables are never created, nor dropped by a purge).
    if (typeof spec?.name !== "string" || !NAME.test(spec.name) || /^sqlite_/i.test(spec.name)) throw invalidInput("search", "format");
    const tokenizer = spec.tokenizer ?? "unicode61";
    if (tokenizer !== "unicode61" && tokenizer !== "trigram") throw invalidInput("search", "format");
    const prev = this.specs.get(spec.name);
    if (prev && prev.tokenizer !== tokenizer) throw invalidInput("search", "mismatch");
    // SQLite resolves table names case-insensitively: `Mail` and `mail` would share tables (rows and watermarks).
    const folded = spec.name.toLowerCase();
    for (const n of this.specs.keys()) if (n !== spec.name && n.toLowerCase() === folded) throw invalidInput("search", "mismatch");
    this.specs.set(spec.name, { name: spec.name, tokenizer });
  }

  private spec(name: string): Required<FtsIndexSpec> {
    const s = this.specs.get(name);
    if (!s) throw invalidInput("search", "mismatch");
    return s;
  }

  private tables(name: string): void {
    if (this.made.has(name)) return;
    const tok = ftsTokenizer(this.spec(name).tokenizer);
    const t = tablesOf(name);
    const sql = this.db();
    sql.run(`CREATE VIRTUAL TABLE IF NOT EXISTS ${t.fts} USING fts5(text, tokenize='${tok}')`);
    sql.run(`CREATE TABLE IF NOT EXISTS ${t.docs} (rid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, doc TEXT NOT NULL, enc INTEGER NOT NULL, meta TEXT, ct REAL)`);
    sql.run(`CREATE TABLE IF NOT EXISTS ${t.filt} (field TEXT NOT NULL, value TEXT NOT NULL, rid INTEGER NOT NULL, PRIMARY KEY (field, value, rid)) WITHOUT ROWID`);
    sql.run(`CREATE TABLE IF NOT EXISTS ${t.marks} (id TEXT PRIMARY KEY, version REAL NOT NULL, digest TEXT, deleted INTEGER NOT NULL) WITHOUT ROWID`);
    this.made.add(name);
  }

  /**
   * Applies a batch built under generation `gen`, atomically: nothing when `gen` is not current; otherwise every op
   * under the ordering rules, in one transaction. A purge reached during the batch rolls it back (then runs). A
   * transaction that cannot be committed nor rolled back purges the index (nothing half-written is left searchable).
   */
  apply(name: string, gen: number, ops: readonly FtsOp[]): FtsApplied {
    if (gen !== this.gen || !this.sql) return { applied: 0, skipped: ops.length, dropped: true };
    if (this.writing) throw invalidInput("search", "reserved");
    const sql = this.sql;
    this.tables(name);
    const t = tablesOf(name);
    let applied = 0;
    let skipped = 0;
    let began = false;
    let ok = false;
    this.writing = true;
    try {
      sql.run("BEGIN");
      began = true;
      for (const op of ops) {
        const mark = sql.all(`SELECT version, digest, deleted FROM ${t.marks} WHERE id = ?`, [op.id])[0] as { version: number; digest: string | null; deleted: number } | undefined;
        if (op.op === "put") {
          const write = !mark || op.version > mark.version || (op.version === mark.version && !mark.deleted && op.digest !== mark.digest);
          if (!write) {
            skipped++;
            continue;
          }
          this.remove(sql, t, op.id);
          sql.run(`INSERT INTO ${t.docs} (id, doc, enc, meta, ct) VALUES (?, ?, ?, ?, ?)`, [op.id, encodeJson(op.doc), op.encrypted ? 1 : 0, encodeJson(provenanceOf(op.meta, op.encrypted)), typeof op.createdAt === "number" && Number.isFinite(op.createdAt) ? op.createdAt : null]);
          const rid = sql.all(`SELECT rid FROM ${t.docs} WHERE id = ?`, [op.id])[0]!.rid as number;
          sql.run(`INSERT INTO ${t.fts} (rowid, text) VALUES (?, ?)`, [rid, op.text]);
          for (const [field, value] of Object.entries(op.filters ?? {})) sql.run(`INSERT OR IGNORE INTO ${t.filt} (field, value, rid) VALUES (?, ?, ?)`, [field, filterKey(value), rid]);
          sql.run(`INSERT OR REPLACE INTO ${t.marks} (id, version, digest, deleted) VALUES (?, ?, ?, 0)`, [op.id, op.version, op.digest]);
        } else {
          if (mark && op.version < mark.version) {
            skipped++;
            continue;
          }
          this.remove(sql, t, op.id);
          // The tombstone: a late put at this version or older is skipped until the next purge.
          sql.run(`INSERT OR REPLACE INTO ${t.marks} (id, version, digest, deleted) VALUES (?, ?, NULL, 1)`, [op.id, op.version]);
        }
        applied++;
        this.o.onWrite?.(op);
        // A lock reached from that write (reentrant): this batch must leave nothing.
        if (gen !== this.gen) break;
      }
      ok = gen === this.gen;
    } finally {
      // The write guard is released whatever throws (BEGIN, a statement, COMMIT, ROLLBACK).
      try {
        if (began) {
          try {
            sql.run(ok ? "COMMIT" : "ROLLBACK");
          } catch {
            ok = false;
            // Not committed nor (maybe) rolled back: nothing of this connection's rows is trusted, all of it goes.
            try {
              sql.run("ROLLBACK");
            } catch {
              // ignore: the purge below drops every table.
            }
            this.gen++;
            this.purgeAfter = true;
          }
        }
      } finally {
        this.writing = false;
        // The purge a write reached (also when that write threw) runs now, on a rolled-back database.
        if (this.purgeAfter) this.dropAll();
      }
    }
    if (!ok) return { applied: 0, skipped: ops.length, dropped: true };
    return { applied, skipped, dropped: false };
  }

  private remove(sql: FtsSql, t: ReturnType<typeof tablesOf>, id: string): void {
    const row = sql.all(`SELECT rid FROM ${t.docs} WHERE id = ?`, [id])[0] as { rid: number } | undefined;
    if (!row) return;
    sql.run(`DELETE FROM ${t.fts} WHERE rowid = ?`, [row.rid]);
    sql.run(`DELETE FROM ${t.filt} WHERE rid = ?`, [row.rid]);
    sql.run(`DELETE FROM ${t.docs} WHERE rid = ?`, [row.rid]);
  }

  /** Hits of `match` (an FTS5 expression from `compileQuery`), bm25 order (best first), every `filters` equality met. */
  search(name: string, match: string, o: { filters?: Readonly<Record<string, unknown>>; limit?: number } = {}): FtsHit[] {
    this.spec(name);
    if (!match || !this.made.has(name) || !this.sql) return [];
    const t = tablesOf(name);
    const params: FtsParam[] = [match];
    const where: string[] = [];
    for (const [field, value] of Object.entries(o.filters ?? {})) {
      where.push(` AND d.rid IN (SELECT rid FROM ${t.filt} WHERE field = ? AND value = ?)`);
      params.push(field, filterKey(value));
    }
    const limit = Math.max(0, Math.min(Math.floor(o.limit ?? 50), 1024));
    params.push(limit);
    // bm25() is negative, lower is better (FTS5's hidden `rank` column is the same value by default).
    const rows = this.sql.all(`SELECT d.id AS id, d.doc AS doc, d.enc AS enc, d.meta AS meta, f.text AS text, bm25(${t.fts}) AS score FROM ${t.fts} f JOIN ${t.docs} d ON d.rid = f.rowid WHERE ${t.fts} MATCH ?${where.join("")} ORDER BY score, d.rid LIMIT ?`, params);
    return rows.map((r, i) => ({ id: r.id as string, doc: decodeJson(r.doc as string), text: r.text as string, encrypted: r.enc === 1, meta: provenanceOf(typeof r.meta === "string" ? decodeJson(r.meta) : undefined, r.enc === 1), rank: i + 1, score: r.score as number }));
  }

  /** The document indexed under `id` (or null), and its watermark. */
  get(name: string, id: string): { doc: unknown; text: string } | null {
    if (!this.made.has(name) || !this.sql) return null;
    const t = tablesOf(name);
    const r = this.sql.all(`SELECT d.doc AS doc, f.text AS text FROM ${t.docs} d JOIN ${t.fts} f ON f.rowid = d.rid WHERE d.id = ?`, [id])[0];
    return r ? { doc: decodeJson(r.doc as string), text: r.text as string } : null;
  }

  mark(name: string, id: string): { version: number; digest: string | null; deleted: boolean } | null {
    if (!this.made.has(name) || !this.sql) return null;
    const r = this.sql.all(`SELECT version, digest, deleted FROM ${tablesOf(name).marks} WHERE id = ?`, [id])[0];
    return r ? { version: r.version as number, digest: (r.digest as string | null) ?? null, deleted: r.deleted === 1 } : null;
  }

  stats(name: string): FtsStats {
    if (!this.made.has(name) || !this.sql) return { count: 0, encrypted: 0, oldestIndexedAt: null };
    const r = this.sql.all(`SELECT count(*) AS n, coalesce(sum(enc), 0) AS e, min(ct) AS ct FROM ${tablesOf(name).docs}`)[0]!;
    return { count: Number(r.n), encrypted: Number(r.e), oldestIndexedAt: r.ct === null || r.ct === undefined ? null : Number(r.ct) };
  }

  /**
   * Drops every table of the database, those of indexes not defined here included (a restored image may hold more),
   * with secure_delete (the freed pages are zeroed) and starts a new generation: a batch built under an older one is
   * dropped. With `wipe` (the owner can open a new connection): the connection is closed and its memory zero-filled
   * (`FtsSql.wipe`), so no freed heap block keeps a decrypted byte either; `detached` until `attach`. Reached during
   * a batch, it runs once that batch has rolled back. Returns the new generation.
   */
  purge(): number {
    this.gen++;
    if (this.writing) this.purgeAfter = true;
    else this.dropAll();
    return this.gen;
  }

  private dropAll(): void {
    this.purgeAfter = false;
    this.made.clear();
    const sql = this.sql;
    if (!sql) return;
    try {
      for (const name of this.ownTables(sql, () => true)) sql.run(`DROP TABLE IF EXISTS "${name.replace(/"/g, '""')}"`);
      // The FTS5 shadow tables' pages too (secure_delete zeroes what DROP frees; VACUUM gives back the memory).
      sql.run("VACUUM");
    } finally {
      if (this.o.onWipe && sql.wipe) {
        this.sql = null;
        try {
          sql.wipe();
        } finally {
          this.o.onWipe();
        }
      }
    }
  }

  /**
   * The database's own tables (not SQLite's: the literal prefix `sqlite_`, GLOB, where `_` is no wildcard as in LIKE,
   * so `sqliteMail_docs` is ours), FTS5 virtual tables first (dropping one drops its shadow tables).
   */
  private ownTables(sql: FtsSql, keep: (name: string) => boolean): string[] {
    const rows = sql.all(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'`);
    const names = rows.map((r) => ({ name: r.name as string, virtual: typeof r.sql === "string" && /^CREATE VIRTUAL TABLE/i.test(r.sql) })).filter((r) => keep(r.name));
    return [...names.filter((r) => r.virtual), ...names.filter((r) => !r.virtual)].map((r) => r.name);
  }

  /** The database image (plaintext: only for `opfs-encrypted-vfs.ts`, which encrypts it before it leaves RAM). */
  exportImage(): Uint8Array {
    const sql = this.db();
    if (!sql.exportImage) throw invalidInput("search", "type");
    return sql.exportImage();
  }

  /**
   * Replaces the database with an image (decrypted by `opfs-encrypted-vfs.ts`) under the current generation. Every
   * table in it must belong to one of `names` (the indexes defined now), and each index's FTS5 table must use the
   * tokenizer it is defined with now: an image holding another index's tables, or one built with another tokenizer
   * (`mail` checkpointed as `unicode61`, defined now as `trigram`), is refused (`E2eeInvalidInput { search, mismatch }`)
   * and dropped (rebuild it: a backfill), so no table a later `define` would reuse, nor one the next purge would miss,
   * nor one that would answer with another tokenizer than the server's, is ever installed.
   */
  importImage(image: Uint8Array, names: readonly string[]): void {
    const sql = this.db();
    if (!sql.importImage) throw invalidInput("search", "type");
    if (this.writing) throw invalidInput("search", "reserved");
    for (const n of names) this.spec(n);
    sql.importImage(image);
    sql.run("PRAGMA secure_delete = ON");
    this.made.clear();
    const own = (t: string) => names.some((n) => OWN_SUFFIXES.some((x) => t === n + x));
    const tokenizerOf = (n: string): string | null | undefined => {
      const r = sql.all(`SELECT sql FROM sqlite_master WHERE name = ?`, [`${n}_fts`])[0];
      if (!r) return undefined;
      return typeof r.sql === "string" ? (/tokenize\s*=\s*'([^']*)'/i.exec(r.sql)?.[1] ?? null) : null;
    };
    const wrongTokenizer = names.some((n) => {
      const t = tokenizerOf(n);
      return t !== undefined && t !== ftsTokenizer(this.spec(n).tokenizer);
    });
    if (wrongTokenizer || this.ownTables(sql, (t) => !own(t)).length) {
      this.gen++;
      this.dropAll();
      throw invalidInput("search", "mismatch");
    }
    for (const n of names) if (sql.all(`SELECT 1 FROM sqlite_master WHERE name = ?`, [`${n}_docs`]).length) this.made.add(n);
  }
}

/** The FTS5 `tokenize` argument of a tokenizer (the same in `CREATE VIRTUAL TABLE` and in an image's check). */
const ftsTokenizer = (t: SearchTokenizer): string => (t === "trigram" ? "trigram" : "unicode61 remove_diacritics 2");

/** The provenance stored with a document: `meta` checked against the closed lists, or the default of its `encrypted`. */
function provenanceOf(meta: unknown, encrypted: boolean): FtsProvenance {
  const m = meta as Partial<Record<keyof FtsProvenance, unknown>> | undefined;
  if (!m || typeof m !== "object" || !MODES.has(m.mode as string)) return encrypted ? Object.freeze({ mode: "e2ee", verified: false }) : PLAIN;
  return Object.freeze({
    mode: m.mode as FtsProvenance["mode"],
    ...(typeof m.wkm === "string" ? { wkm: m.wkm } : {}),
    ...(PROVENANCES.has(m.provenance as string) ? { provenance: m.provenance as NonNullable<FtsProvenance["provenance"]> } : {}),
    verified: m.verified === true && m.provenance === "member",
  });
}

/** One key per filter value, whatever its JS type (`encodeJson`: `1` and `"1"` differ, bigints and bytes are tagged). */
const filterKey = (v: unknown): string => encodeJson(v === undefined ? null : v);

// ------------------------------------------------------------------------------------------------ adapters

/** The part of an `@sqlite.org/sqlite-wasm` oo1 `DB` used here. */
export interface Oo1Database {
  exec(o: { sql: string; bind?: readonly FtsParam[]; returnValue: "resultRows"; rowMode: "object" }): Record<string, unknown>[];
  exec(sql: string): unknown;
  close?(): void;
  readonly pointer?: unknown;
}
/** The part of the sqlite-wasm module (`sqlite3`) the image export / import and the wipe use. */
export interface Oo1Module {
  capi: { sqlite3_js_db_export(db: never): Uint8Array; sqlite3_deserialize(db: never, schema: string, data: never, dbSize: number, bufSize: number, flags: number): number; SQLITE_DESERIALIZE_FREEONCLOSE: number; SQLITE_DESERIALIZE_RESIZEABLE: number };
  wasm: { allocFromTypedArray(a: Uint8Array): unknown; heap8u?(): Uint8Array };
}

/**
 * `FtsSql` over an `@sqlite.org/sqlite-wasm` oo1 database (`new sqlite3.oo1.DB(":memory:", "c")`). With the module:
 * the image calls; with `ownsModule` too, `wipe` (the database closed, then the module's WHOLE Wasm heap zero-filled:
 * that module instance is dead after it, so only for a module nothing else uses: `sqliteWasmFts` opens each
 * connection in a module of its own).
 */
export function oo1Sql(db: Oo1Database, sqlite3?: Oo1Module, o: { ownsModule?: boolean } = {}): FtsSql {
  const all = (sql: string, params?: readonly FtsParam[]) => db.exec({ sql, bind: params?.length ? [...params] : undefined, returnValue: "resultRows", rowMode: "object" } as never) as Record<string, unknown>[];
  return {
    run: (sql, params) => void all(sql, params),
    all,
    ...(sqlite3 && o.ownsModule
      ? {
          wipe: () => {
            try {
              db.close?.();
            } finally {
              sqlite3.wasm.heap8u?.().fill(0);
            }
          },
        }
      : {}),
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
