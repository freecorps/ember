// Blob fields (`v.blob()`, docs/design/blob-fields.md): bodies too large for their row. A document holds `{ id, size }`; the
// bytes go into this shard's SQLite in the transaction of the mutation that wrote them. A blob has a row in `_files` (its
// size, its count of references) in a state of its own, so it is never a file: nothing that works on files names that state.

import { shapeAtPath, type BlobRef, type ObjectShape, type Shape } from "@freecorps/ember-values";
import { wellFormed } from "./directory.ts";
import { IMPORT_IS_OPEN, TOUCHED_META } from "./import-window.ts";
import { q, type SqlRow, type SqlValue } from "./driver.ts";
import { indexReadPaths } from "./e2ee.ts";
import { EmberError } from "./errors.ts";
import { blobKey, collectFiles, FILES_TABLE, IS_BLOB, newStorageId, randomToken, shapeHasFiles, type FileStoreOptions } from "./files.ts";
import type { IndexSpec } from "./types.ts";

const KiB = 1024;
const MiB = 1024 * KiB;

/**
 * Bodies up to this stay in the shard. The copy to R2 costs 2 rows written ($1.00 per million) and one R2 write ($4.50 per
 * million): $6.50 per million. SQLite keeps a GB for $0.20 a month, R2 for $0.0185, so a copy of 16 KB pays for itself after
 * about 2 months, one of 4 KB after 9.
 */
export const BLOB_KEEP_BYTES = 16 * KiB;
/** One body, as a document's limit. */
export const BLOB_MAX_BYTES = 2 * MiB;
/** The bodies of one mutation, whatever `limits.bytesWritten` is: a body takes up to 3 times its size in the isolate's 128 MB. */
export const BLOB_MUTATION_BYTES = 8 * MiB;
/** What may wait in a shard for its copy to R2: a tenth of the 10 GB it can hold. */
export const BLOB_BACKLOG_BYTES = 1024 * MiB;

/** The bodies to copy to R2, and those that stay (`BLOB_KEEP_BYTES`): so what waits is counted without reading the small ones. */
export const BLOBS_NEW = "_ember_blobs_new";
export const BLOBS_KEPT = "_ember_blobs_kept";
/** The two tables, as each is made. One without the other is what a cut left. */
export const BLOBS_DDL: readonly string[] = [BLOBS_NEW, BLOBS_KEPT].map((t) => `CREATE TABLE IF NOT EXISTS ${q(t)} ("id" TEXT PRIMARY KEY, "bytes" BLOB NOT NULL) STRICT, WITHOUT ROWID`);
/** The table a blob was first written in, for the numbers per table of the dashboard. */
export const TABLE_COLUMN = "tbl";

export const TEXT_TYPE = "text/plain;charset=utf-8";
export const BYTES_TYPE = "application/octet-stream";

// ------------------------------------------------------------------------------------------------ positions

/** Where the bodies of a value are, as its type says: here, or in its parts. */
export type BlobPlan = "here" | { fields: ReadonlyMap<string, BlobPlan>; values: BlobPlan | undefined; items: BlobPlan | undefined };

const membersOf = (s: Shape): Shape[] => (s.kind === "union" ? s.members.flatMap(membersOf) : [s]);

/** Whether `shape` has a `v.blob()` anywhere. */
export function shapeHasBlobs(shape: Shape): boolean {
  switch (shape.kind) {
    case "blob":
      return true;
    case "object":
      return Object.values(shape.fields).some((f) => shapeHasBlobs(f.shape));
    case "array":
      return shapeHasBlobs(shape.item);
    case "record":
      return shapeHasBlobs(shape.value);
    case "union":
      return shape.members.some(shapeHasBlobs);
    default:
      return false;
  }
}

/** The shapes a value of one of `shapes` may have at each of its parts. */
function partsOf(shapes: readonly Shape[]) {
  const items = shapes.flatMap((s) => (s.kind === "array" ? membersOf(s.item) : []));
  const values = shapes.flatMap((s) => (s.kind === "record" ? membersOf(s.value) : []));
  const names = new Set(shapes.flatMap((s) => (s.kind === "object" ? Object.keys(s.fields) : [])));
  const fields = new Map([...names].map((k) => [k, [...values, ...shapes.flatMap((s) => (s.kind === "object" && Object.hasOwn(s.fields, k) ? membersOf(s.fields[k]!.shape) : []))]]));
  return { items, values, fields };
}

/**
 * The first position where the type does not say whether a value is a body: another type beside a `v.blob()`, in a union, in
 * two variants of a table, or in a `v.any()` around it. Undefined: each position is a body in every member or in none.
 */
export function ambiguousBlob(shapes: readonly Shape[], at = ""): string | undefined {
  if (!shapes.some(shapeHasBlobs)) return undefined;
  if (shapes.some((s) => s.kind === "blob")) return shapes.every((s) => s.kind === "blob" || s.kind === "null") ? undefined : at;
  if (shapes.some((s) => s.kind === "any")) return at;
  const { items, values, fields } = partsOf(shapes);
  let found = ambiguousBlob(items, `${at}[]`);
  for (const [k, of] of fields) found ??= ambiguousBlob(of, at ? `${at}.${k}` : k);
  return found ?? ambiguousBlob(values, at ? `${at}.*` : "*");
}

/**
 * Where a table's `v.blob()` fields may be used (docs/design/blob-fields.md §8): throws, naming the table and the field, for
 * anything that would need the body where only a reference is, or would take the reference to another shard.
 */
export function checkTableBlobs(
  table: string,
  t: { document: ObjectShape; variants?: readonly ObjectShape[]; indexes: readonly IndexSpec[]; shard?: string; replicated: boolean; encrypted: readonly string[] },
): void {
  const fields = blobFields(t.document);
  if (!fields.length) return;
  const where = `Table ${table}: ${fields[0]}`;
  if (t.replicated) throw new Error(`${where} is a v.blob(): a .replicated() table cannot have one (its body stays in global:main, and the copies in the other shards would refer to nothing)`);
  const mixed = ambiguousBlob(t.variants ?? [t.document]);
  if (mixed !== undefined) throw new Error(`Table ${table}: ${mixed} is a v.blob() in one place and another type in another (two variants of the table, members of a union, or a v.any() around it), so nothing says whether a value there is a body: give the field another name, or make it a v.blob() in all of them`);
  const sealed = t.encrypted.filter((f) => fields.includes(f));
  // (Each body has its own key, which the envelope has by the field's name.)
  const inside = sealed.find((f) => !membersOf(t.document.fields[f]!.shape).every((s) => s.kind === "blob" || s.kind === "null"));
  if (inside !== undefined) throw new Error(`Table ${table}: ${inside} has a v.blob() inside another type, which .e2ee() cannot encrypt: make the body a field of its own (it may be optional or nullable), or seal it as a file (@freecorps/ember-e2ee/files)`);
  const isBody = (path: string) => {
    const f = shapeAtPath(t.document, path);
    return f !== undefined && shapeHasBlobs(f.shape);
  };
  for (const spec of t.indexes) {
    const path = indexReadPaths(spec).find(isBody);
    if (path !== undefined) throw new Error(`Table ${table}: index ${spec.name} reads ${path}, a v.blob(), and the document holds only a reference to the body: index a field of its own with what should be found`);
  }
  if (t.shard !== undefined && isBody(t.shard)) throw new Error(`Table ${table}: ${t.shard} is a v.blob() and cannot be the shard field`);
}

/** Where the bodies of a document are (its type has passed `ambiguousBlob`); undefined when it has none. */
export function blobPlan(shapes: readonly Shape[]): BlobPlan | undefined {
  if (!shapes.some(shapeHasBlobs)) return undefined;
  if (shapes.some((s) => s.kind === "blob")) return "here";
  const parts = partsOf(shapes);
  const fields = new Map<string, BlobPlan>();
  for (const [k, of] of parts.fields) {
    const p = blobPlan(of);
    if (p) fields.set(k, p);
  }
  return { fields, values: blobPlan(parts.values), items: blobPlan(parts.items) };
}

/** The plan at the field `k` of a value of `plan`. */
const planAt = (plan: Exclude<BlobPlan, "here">, k: string): BlobPlan | undefined => plan.fields.get(k) ?? plan.values;

/** `document`'s own fields with a body in them. */
export const blobFields = (document: ObjectShape): string[] => Object.entries(document.fields).flatMap(([k, f]) => (shapeHasBlobs(f.shape) ? [k] : []));

/**
 * `value` with `to(x, path)` in place of each body's position that is there (never for `null` or an absent one). What holds one
 * is copied, the rest is shared, and `value` is not changed.
 */
export function mapBlobs(plan: BlobPlan, value: unknown, to: (x: unknown, path: string) => unknown, path = ""): unknown {
  if (value === undefined || value === null) return value;
  if (plan === "here") return to(value, path);
  if (Array.isArray(value)) return plan.items === undefined ? value : value.map((x, i) => mapBlobs(plan.items!, x, to, `${path}[${i}]`));
  if (typeof value !== "object" || ArrayBuffer.isView(value)) return value;
  let out: Record<string, unknown> | undefined;
  // (Fields by the plan where it names them all: a document has few bodies and may have many other fields.)
  for (const k of plan.values === undefined ? plan.fields.keys() : Object.keys(value)) {
    const sub = planAt(plan, k);
    if (sub === undefined || !Object.hasOwn(value, k)) continue;
    const x = (value as Record<string, unknown>)[k];
    const y = mapBlobs(sub, x, to, path ? `${path}.${k}` : k);
    if (y === x) continue;
    if (!out) {
      out = Object.create(Object.getPrototypeOf(value) as object | null) as Record<string, unknown>;
      for (const o of Object.keys(value)) own(out, o, (value as Record<string, unknown>)[o]);
    }
    own(out, k, y);
  }
  return out ?? value;
}

/** `o[k] = x` as a field of its own: a record may have the key `__proto__`, whose assignment would run the setter. */
function own(o: Record<string, unknown>, k: string, x: unknown): void {
  if (k === "__proto__") Object.defineProperty(o, k, { value: x, enumerable: true, writable: true, configurable: true });
  else o[k] = x;
}

/** The ids of the bodies a stored document refers to, each as often as it does. */
export function blobIds(plan: BlobPlan, doc: unknown): string[] {
  const out: string[] = [];
  mapBlobs(plan, doc, (x) => {
    const id = idIn(x);
    if (id !== undefined) out.push(id);
    return x;
  });
  return out;
}
const idIn = (x: unknown): string | undefined => {
  const id = typeof x === "object" && x !== null ? (x as { id?: unknown }).id : undefined;
  return typeof id === "string" ? id : undefined;
};

/**
 * Whether a value stored as `was` may count other bodies when it is read as `is`: a position that is a body
 * in one and holds something else in the other. A new optional field, or `v.null()` beside a body, changes nothing.
 */
export function blobsMayDiffer(was: Shape, is: Shape): boolean {
  return mayDiffer(membersOf(was), membersOf(is));
}
function mayDiffer(from: readonly Shape[], to: readonly Shape[]): boolean {
  if (!from.length || !(from.some(shapeHasBlobs) || to.some(shapeHasBlobs))) return false;
  const [was, is] = [from, to].map((shapes) => shapes.some((s) => s.kind === "blob")) as [boolean, boolean];
  if (was !== is) return was || from.some((s) => s.kind !== "null");
  if (was) return false;
  if (from.some((s) => s.kind === "any")) return true;
  const [a, b] = [partsOf(from), partsOf(to)];
  return (
    mayDiffer(a.items, b.items) ||
    mayDiffer(a.values, b.values) ||
    [...new Set([...a.fields.keys(), ...b.fields.keys()])].some((k) => mayDiffer(a.fields.get(k) ?? a.values, b.fields.get(k) ?? b.values))
  );
}

/** Whether a document of this type can refer to a row of `_files`: a file or a body. */
export const shapeHasRefs = (shape: Shape): boolean => shapeHasFiles(shape) || shapeHasBlobs(shape);

/** What a stored document of the type `document` refers to in `_files`, each id as often as it does. */
export function refsOf(document: ObjectShape): (doc: unknown) => string[] {
  const plan = blobPlan([document]);
  return (doc) => (plan ? [...collectFiles(document, doc), ...blobIds(plan, doc)] : collectFiles(document, doc));
}

// ------------------------------------------------------------------------------------------------ writing

/** New content of a field, before its row is written. */
type NewBlob = { bytes: Uint8Array; type: string };

/**
 * The bodies of the documents a transaction has read or written: the only references it may write. By id, the id in the header
 * of a body that a client sealed (e2ee-bodies.ts), `CLEAR_BODY`, or "" when that is not known: an envelope does not name it, or
 * two documents say different things of it.
 */
export type KnownBodies = Map<string, string>;
/** (No id of a sealed body: those have 22 characters.) */
export const CLEAR_BODY = "clear";

/** What a transaction knows of blobs. */
export type BlobTx = {
  /** The blobs whose last reference it took away: until it ends, it may give one another. */
  let: Set<string>;
  read: KnownBodies;
  /** The bytes of the bodies it wrote, also those a savepoint undid (as the other counters). */
  bytes: number;
};
export const newBlobTx = (): BlobTx => ({ let: new Set(), read: new Map(), bytes: 0 });

/** Notes the bodies of `doc`. `bodyAt`: what the one at a path is (none: the table has no `.e2ee()`, so all are clear). */
export function noteBodies(known: KnownBodies, plan: BlobPlan, doc: unknown, bodyAt?: (path: string) => string): void {
  mapBlobs(plan, doc, (x, path) => {
    const id = idIn(x);
    if (id !== undefined) {
      const is = bodyAt ? bodyAt(path) : CLEAR_BODY;
      known.set(id, (known.get(id) ?? is) === is ? is : "");
    }
    return x;
  });
}

/** The bytes that wait for their copy, as this shard's engine knows them. Undefined: not counted yet. */
export type BlobBacklog = {
  bytes: number | undefined;
  /** A body that has to be copied was written; undefined: not looked at yet. A write that was undone leaves it set, and a look at the table then finds nothing. */
  waits?: boolean;
  /** This shard has, or had, a body. */
  used?: boolean;
};

const utf8 = new TextEncoder();

function contentOf(x: string | Uint8Array | ArrayBuffer, path: string): NewBlob {
  const tooLarge = (n: number) =>
    new EmberError("BlobTooLarge", `${path}: a v.blob() holds at most ${BLOB_MAX_BYTES} bytes and this body has ${typeof x === "string" ? "at least " : ""}${n}: store it in an action (ctx.storage.store) and reference it with a v.file() field`, { path, bytes: n, limit: BLOB_MAX_BYTES });
  if (typeof x !== "string") {
    if (x.byteLength > BLOB_MAX_BYTES) throw tooLarge(x.byteLength);
    // (Not copied: they are bound to the INSERT before any other code of the app runs.)
    return { bytes: x instanceof Uint8Array ? x : new Uint8Array(x), type: BYTES_TYPE };
  }
  // (Not encoded first: a string of more characters than that has at least as many bytes.)
  if (x.length > BLOB_MAX_BYTES) throw tooLarge(x.length);
  if (wellFormed(x) !== x) throw new EmberError("ValidationError", `${path}: the text has half of a surrogate pair, which UTF-8 cannot hold (it would be read back changed): write it as bytes`, { path });
  const bytes = utf8.encode(x);
  if (bytes.byteLength > BLOB_MAX_BYTES) throw tooLarge(bytes.byteLength);
  return { bytes, type: TEXT_TYPE };
}

type Exec = (sql: string, ...params: SqlValue[]) => SqlRow[];

const DAY = 24 * 3_600_000;
/** How long a body stays once no document holds it: one day more than a point-in-time restore can reach back. */
export const BLOB_GRACE_MS = 31 * DAY;
/**
 * How old the loss of the last document is, by the clock alone, when the body is gone. A delete is sent at 31 days at the earliest, and a
 * restore that takes the note of it back reaches 30: half a day for the clock of the next start to be behind on either side.
 */
const BLOB_GONE_MS = 30.5 * DAY;
const GONE_META = "blobs_gone";

/** The latest `zero_since` of the bodies whose objects were ever sent for deletion, written before each request; -1: none was. */
export const deletedUpTo = (exec: Exec): number => Number(exec(`SELECT "value" FROM "_ember_meta" WHERE "key" = '${GONE_META}'`)[0]?.value ?? -1);
export const setDeletedUpTo = (exec: Exec, at: number): void => void exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES ('${GONE_META}', ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`, String(at));

/**
 * A body that lost its last document at this time or before is **gone**, whether or not its row and its object are still there: a delete of
 * the object may be under way. No write, recount or import gives it a reference again; only an import that brings the bytes does, under
 * another key (docs/design/blob-fields.md §7, "When a body is gone").
 *
 * Two answers, and the later one counts. What this database wrote down before it asked R2 (`deletedUpTo`): right whatever the grace was then.
 * And the clock, for a database that a restore took back to before it wrote that. No longer grace makes this one later: it may have been shorter when the delete was sent.
 */
export const goneUpTo = (exec: Exec, now: number, graceMs: number = BLOB_GRACE_MS): number => Math.max(deletedUpTo(exec), now - Math.min(graceMs, BLOB_GONE_MS));

/** Makes what a shard without bodies does not have: the two tables, and the column of `_files`. Whether something was not there. */
export function makeBlobTables(exec: Exec): boolean {
  const column = exec(`SELECT 1 AS x FROM pragma_table_info('${FILES_TABLE}') WHERE "name" = '${TABLE_COLUMN}'`).length > 0;
  const tables = exec(`SELECT 1 AS x FROM "sqlite_master" WHERE "type" = 'table' AND "name" IN ('${BLOBS_NEW}', '${BLOBS_KEPT}')`).length === 2;
  if (column && tables) return false;
  if (!column) exec(`ALTER TABLE ${q(FILES_TABLE)} ADD COLUMN ${q(TABLE_COLUMN)} TEXT`);
  for (const s of BLOBS_DDL) exec(s);
  // From now on the end of an import by an older runtime shows (`leftByOlder`).
  exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES ('${TOUCHED_META}', '[]') ON CONFLICT ("key") DO NOTHING`);
  return true;
}

/** The blobs of a shard, over the exec of a transaction. Synchronous; the caller owns the transaction. */
export class BlobStore {
  /** The content of the write that is running, by the id each got: `prepare` makes it, `count` writes it. */
  private made = new Map<string, NewBlob>();

  constructor(
    private readonly exec: Exec,
    private readonly options: FileStoreOptions,
    private readonly tx: BlobTx,
    private readonly backlog: BlobBacklog,
    /** Reads that the transaction does not pay for: what the shard needs to know for itself. */
    private readonly unpaid: Exec,
  ) {}

  /**
   * `value` (a document's fields, or some of them) with a reference in place of each new body, and each reference given checked.
   * Writes nothing yet: `count` does, with the document's row. `sealed`: the fields whose references are to sealed bodies (the
   * document gets an envelope); at any other place the body must be a clear one.
   */
  prepare(plan: BlobPlan, value: unknown, now: number, wrote: (bytes: number) => void, sealed?: ReadonlyMap<string, unknown>): unknown {
    this.made = new Map();
    return mapBlobs(plan, value, (x, path) => {
      if (typeof x === "string" || x instanceof Uint8Array || x instanceof ArrayBuffer) {
        const content = contentOf(x, path);
        const size = content.bytes.byteLength;
        this.tx.bytes += size;
        if (this.tx.bytes > BLOB_MUTATION_BYTES) {
          throw new EmberError("TooManyBytesWritten", `Too many bytes of v.blob() bodies written in one mutation (limit ${BLOB_MUTATION_BYTES}, which no option raises): split the work into several mutations`);
        }
        wrote(size);
        const id = newStorageId(now);
        this.made.set(id, content);
        return { id, size };
      }
      if (typeof x !== "object") throw new EmberError("ValidationError", `${path}: a v.blob() takes a string, bytes (Uint8Array or ArrayBuffer) or a reference read in this mutation, got ${typeof x}`, { path });
      const ref = this.known(x, path);
      if (!sealed?.has(path) && this.tx.read.get(ref.id) !== CLEAR_BODY) {
        throw new EmberError("ValidationError", `${path}: that body was sealed by a client (.e2ee()), and nothing here would hold its key: write its content instead of the reference`, { path });
      }
      return ref;
    });
  }

  /** The reference `x` names, as `_files` has it, when this transaction has read it. Its `size` is never taken from `x`. */
  private known(x: unknown, path: string): Pick<BlobRef, "id" | "size"> {
    const id = idIn(x);
    const row = id !== undefined && this.tx.read.has(id) ? this.exec(`SELECT "size" FROM ${q(FILES_TABLE)} WHERE "id" = ? AND ${IS_BLOB}`, id)[0] : undefined;
    if (!row) {
      throw new EmberError(
        "BlobRefUnknown",
        `${path}: this mutation has not read that reference from a document of this shard, so it cannot write it. Read the document that holds the body in this mutation (take the document's id as an argument, never the reference), or write the content`,
        { path },
      );
    }
    return { id: id!, size: Number(row.size) };
  }

  /** The counts of a document's change, and the bodies `prepare` made for it, in the transaction of its row. */
  count(table: string, plan: BlobPlan, before: unknown, after: unknown, now: number, bodyAt?: (doc: Record<string, unknown>, path: string) => string): void {
    const { made } = this;
    this.made = new Map();
    const deltas = new Map<string, number>();
    if (before) for (const id of blobIds(plan, before)) deltas.set(id, (deltas.get(id) ?? 0) - 1);
    if (after) for (const id of blobIds(plan, after)) deltas.set(id, (deltas.get(id) ?? 0) + 1);
    if (deltas.size) this.options.onWrite?.();
    for (const [id, n] of deltas) {
      if (n === 0) continue;
      const content = made.get(id);
      if (content) this.insert(id, table, content, n, now);
      else if (n > 0) {
        // Asked again: `prepare` and the validator each read the value, and a getter may give them different ones. One answer for all, whether the id exists or not.
        if (!this.tx.read.has(id) || !this.refer(id, n, now)) throw new EmberError("BlobRefUnknown", `The body ${id} is not one that this mutation has read from a document of this shard, or it is gone`);
      } else {
        // While an import is open its documents are not counted: another one may name it, and the count at the end starts its time.
        // One that has none already keeps its time: an import brought the document without its body, and a delete may be under way.
        const [r] = this.exec(
          `UPDATE ${q(FILES_TABLE)} SET "refcount" = max(0, "refcount" + ?), "zero_since" = CASE WHEN "refcount" + ? <= 0 AND NOT ${IMPORT_IS_OPEN} THEN ? ELSE "zero_since" END, "updated_at" = ? WHERE "id" = ? AND ${IS_BLOB} AND "zero_since" IS NULL RETURNING "refcount"`,
          n, n, now, now, id,
        );
        if (r && !Number(r.refcount)) this.tx.let.add(id);
      }
    }
    // The references of `after` may be written from now on.
    if (after) noteBodies(this.tx.read, plan, after, bodyAt && ((path) => bodyAt(after as Record<string, unknown>, path)));
  }

  /** `n` more references to a body that is there and not gone (`goneUpTo`). Whether it is. */
  private refer(id: string, n: number, now: number): boolean {
    const add = (where: string, ...p: SqlValue[]) => this.exec(`UPDATE ${q(FILES_TABLE)} SET "refcount" = "refcount" + ?, "zero_since" = NULL, "updated_at" = ? WHERE "id" = ? AND ${IS_BLOB}${where} RETURNING 1 AS x`, n, now, id, ...p).length > 0;
    // (Almost always the first: only an import makes a document that names a body without a reference.)
    return add(` AND "zero_since" IS NULL`) || (this.tx.let.has(id) ? add("") : add(` AND "zero_since" > ?`, goneUpTo(this.exec, now, this.options.blobGraceMs)));
  }

  /** A new body and its row, which is written once, with its count. */
  private insert(id: string, table: string, content: NewBlob, refs: number, now: number): void {
    const shard = this.options.shard();
    if (!shard) throw new EmberError("StorageError", "v.blob(): this shard's name is not known yet");
    const size = content.bytes.byteLength;
    const kept = size <= BLOB_KEEP_BYTES;
    if (!kept) this.wait(size);
    this.backlog.used = true;
    this.withTables(() =>
      this.exec(
        `INSERT INTO ${q(FILES_TABLE)} ("id", "size", "content_type", "refcount", "state", "key", "token", "created_at", "updated_at", ${q(TABLE_COLUMN)}) VALUES (?, ?, ?, ?, 'local', ?, ?, ?, ?, ?)`,
        // (`token` cannot be null, and an empty one would match an empty one: random, and never shown to anybody.)
        id, size, content.type, refs, blobKey(shard, id), randomToken(), now, now, table,
      ),
    );
    // Its own try: a cut may have left the column and one table only.
    this.withTables(() => this.exec(`INSERT INTO ${q(kept ? BLOBS_KEPT : BLOBS_NEW)} ("id", "bytes") VALUES (?, ?)`, id, content.bytes));
  }

  /** `size` more bytes that wait for their copy, or `BlobBacklogFull`. */
  private wait(size: number): void {
    const max = this.options.blobBacklogBytes ?? BLOB_BACKLOG_BYTES;
    // (Up to some 65,000 rows, once in the life of an engine: more than one mutation may read.)
    this.backlog.bytes ??= Number(this.withTables(() => this.unpaid(`SELECT coalesce(sum(length("bytes")), 0) AS n FROM ${q(BLOBS_NEW)}`))[0]!.n);
    if (this.backlog.bytes + size > max) {
      throw new EmberError("BlobBacklogFull", `This shard has ${this.backlog.bytes} bytes of v.blob() bodies that wait for their copy to R2 (limit ${max}): nothing was written, retry later. Bodies up to ${BLOB_KEEP_BYTES} bytes and all other writes go on`, { bytes: this.backlog.bytes, limit: max });
    }
    this.backlog.bytes += size;
    this.backlog.waits = true;
  }

  /**
   * `run`, once more after making what a shard without blobs does not have: the two tables and the column of `_files`. In the
   * caller's transaction, so a rollback takes them away again, and then the next write makes them. Asked only when `run` failed: a
   * shard that has them pays nothing, and there is nothing in memory that a rollback could make wrong.
   */
  private withTables<T>(run: () => T): T {
    try {
      return run();
    } catch (e) {
      if (!makeBlobTables(this.exec)) throw e;
      return run();
    }
  }
}
