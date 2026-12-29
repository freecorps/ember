// Due indexes' delivery state over SQL (docs/design/due-indexes.md §3, §5, §8.2): a binding's key range (`dueKeys`),
// its next due time (the minimum, §3.1), the selection with bisection caps (§4.2), the re-check and the post-check,
// charges, parking, bisection, leases and their release, and the write rules that end an episode (§5.4), on the
// runtime table `_ember_due`. Pure TypeScript over the engine's `SqlDriver`: the runtime's alarm turn
// (packages/runtime/src/due.ts) runs it, and nothing here knows about alarms, markers or the catalog.

import { compareBytes, concatBytes, decodeKey, encodeKey, fromJSONValue, rangeFor } from "@freecorps/ember-values";
import { indexFields } from "./ddl.ts";
import { q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import type { DueSpec } from "./due.ts";
import { fieldOf } from "./layout.ts";
import { rowidBound } from "./query.ts";
import type { SchemaManifest } from "./schema.ts";
import { boundWithout, keyColumn, leftOut, readStorage, selectByIds, type OwnKey, type TableStorage } from "./storage.ts";
import type { Doc, RowChange } from "./types.ts";

/** The runtime table of retry, parked and leased rows (§5.1): `_` prefix, so not the planner's, not in the change log. */
export const DUE_TABLE = "_ember_due";

/** Parked rows in one binding at which it halts (§5.4). */
export const DUE_PARKED_MAX = 1000;

/** The most a "due now" count reads (`DueStore.countDue`): a backlog past it is shown as this many. */
export const DUE_COUNT_MAX = 10_000;

/** Created lazily, by the first charge, lease or bisection (§5.1: no `RUNTIME_SCHEMA` bump). */
export const DUE_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${DUE_TABLE} (
    binding TEXT NOT NULL,
    id TEXT NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL,
    crashes INTEGER NOT NULL DEFAULT 0,
    next_at REAL,
    cap INTEGER,
    job_id TEXT,
    rewritten INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    parked_at REAL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (binding, id)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS ${DUE_TABLE}_next ON ${DUE_TABLE}(binding, state, next_at)`,
  `CREATE INDEX IF NOT EXISTS ${DUE_TABLE}_job ON ${DUE_TABLE}(job_id) WHERE job_id IS NOT NULL`,
];

/** What a binding needs at run time, derived once from its `DueSpec` and its table's manifest. */
export type DueBinding = {
  /** `DueSpec.binding`: `"<table>.<index>#<hash>"`. */
  readonly key: string;
  readonly spec: DueSpec;
  /** The physical table. */
  readonly table: string;
  readonly index: string;
  readonly field: string;
  /** The `where` prefix's values, in index order (decoded from the manifest's JSON). */
  readonly where: readonly unknown[];
  /** The index fields up to and including the due field: a write that changes one of them ends an episode (§5.4). */
  readonly dueFields: readonly string[];
  /** The due field is the `_creationTime` that every index ends in, not one of the index's own fields: storage format 4 keeps it out of the key. */
  readonly tie: boolean;
  /** The index as `keyColumn` takes it: its name and its own fields. */
  readonly keyed: { readonly name: string; readonly fields: readonly string[] };
  readonly after: number;
  readonly batch: number;
  /** Absent: the scheduler's. */
  readonly maxAttempts: number | undefined;
  readonly coalesceMs: number;
  readonly fn: string;
};

/** Every due binding of the schema, in table then declaration order. */
export function dueBindingsOf(manifest: SchemaManifest): DueBinding[] {
  const out: DueBinding[] = [];
  for (const [table, t] of Object.entries(manifest.tables)) {
    for (const spec of t.due ?? []) {
      const declared = indexFields(t, spec.index);
      if (!declared) throw new Error(`Table ${table}: due index ${spec.index} is not a db index`);
      const at = declared.indexOf(spec.field);
      const prefix = declared.slice(0, at);
      out.push({
        key: spec.binding,
        spec,
        table,
        index: spec.index,
        field: spec.field,
        where: prefix.map((f) => fromJSONValue(spec.where?.[f] ?? null)),
        dueFields: declared.slice(0, at + 1),
        keyed: { name: spec.index, fields: declared.slice(0, -2) },
        tie: at === declared.length - 2, // (..., _creationTime, _id)
        after: spec.after ?? 0,
        batch: spec.batch,
        maxAttempts: spec.maxAttempts,
        coalesceMs: spec.coalesceMs ?? 0,
        fn: spec.fn,
      });
    }
  }
  return out;
}

/** A binding's key ranges at `now` (§3.1): due rows are `[lo, hiNow)`, rows in the binding `[lo, hiAll)`. */
export type DueKeys = { lo: Uint8Array; hiNow: Uint8Array; hiAll: Uint8Array };

/**
 * The one helper that says what is due (§3.1): `lo = P ++ float64(-∞)`, `hiNow = P ++ float64(now - after) ++ 0xFF`,
 * `hiAll = P ++ float64(+∞)`. `undefined` and `null` sort before every number and `NaN`/`+∞` after every finite one, so
 * optional and nullable fields need no special case. Selection, the minimum and the post-check all use it.
 */
export function dueKeys(b: Pick<DueBinding, "where" | "after">, now: number): DueKeys {
  const due = rangeFor(b.where, { op: "gte", value: -Infinity }, { op: "lte", value: now - b.after });
  const all = rangeFor(b.where, { op: "gte", value: -Infinity }, { op: "lt", value: Infinity });
  return { lo: due.lo, hiNow: due.hi, hiAll: all.hi };
}

const inRange = (k: Uint8Array | null, lo: Uint8Array, hi: Uint8Array): boolean => k !== null && compareBytes(k, lo) >= 0 && compareBytes(k, hi) < 0;

const F64 = new Float64Array(1);
const U64 = new BigUint64Array(F64.buffer);
/** The next float64 above a finite `x`. */
function nextUp(x: number): number {
  if (x === 0) return Number.MIN_VALUE;
  F64[0] = x;
  U64[0] = x > 0 ? U64[0]! + 1n : U64[0]! - 1n;
  return F64[0]!;
}

/**
 * When a row whose due field holds `value` is due: `value + after`, rounded up until the key range agrees (a row is
 * due when `value <= now - after`), so an alarm at that time always finds it due (never a turn that selects nothing
 * and re-arms at the same time).
 */
export function dueAt(value: number, after: number): number {
  if (!after || !Number.isFinite(value)) return value;
  let t = value + after;
  for (let i = 0; i < 8 && t - after < value; i++) t = nextUp(t);
  return t;
}

/** The due time of a key of the binding's index (null: not a number, so never due). */
export function dueTimeOfKey(b: Pick<DueBinding, "where" | "after">, key: Uint8Array): number | null {
  const v = decodeKey(key)[b.where.length];
  return typeof v === "number" && !Number.isNaN(v) ? dueAt(v, b.after) : null;
}

/** An entry of `_ember_due` (§5.1). */
export type DueEntry = {
  id: string;
  state: "retry" | "parked" | "leased";
  attempts: number;
  /** How many of `attempts` were charged for a crash (§4.4): the first one never parks the row. */
  crashes: number;
  nextAt: number | null;
  cap: number | null;
  jobId: string | null;
  rewritten: boolean;
  lastError: string | null;
  parkedAt: number | null;
};

const entryOf = (r: SqlRow): DueEntry => ({
  id: r.id as string,
  state: r.state as DueEntry["state"],
  attempts: Number(r.attempts),
  crashes: Number(r.crashes),
  nextAt: r.next_at === null || r.next_at === undefined ? null : Number(r.next_at),
  cap: r.cap === null || r.cap === undefined ? null : Number(r.cap),
  jobId: (r.job_id as string | null) ?? null,
  rewritten: Number(r.rewritten) === 1,
  lastError: (r.last_error as string | null) ?? null,
  parkedAt: r.parked_at === null || r.parked_at === undefined ? null : Number(r.parked_at),
});

/** How a binding charges (§5.2): the scheduler's backoff, and its `maxAttempts` default. */
export type DuePolicy = { backoff(attempts: number): number; maxAttempts: number };

/** A binding's next due time and the row giving it (§3.1), with its parked count (§5.4). */
export type DueNext = { at: number | null; head: string | null; parked: number };

/** A parked row as an operator lists it (§5.4, §10). `due`: when it fell due (null: its index is not readable). */
export type DueParkedRow = { id: string; due: number | null; attempts: number; lastError: string | null; parkedAt: number | null };

/** A post-check's outcome per row (§4.2 step 3). */
export type DuePostCheck = { done: string[]; charged: string[]; parked: string[]; leased: string[] };

const NONE = new Uint8Array(0);

/**
 * The SQL side of the due bindings of one database. Holds only what can be read again (whether `_ember_due` exists,
 * each table's storage): `reset()` after a migration, a restore or an import.
 */
export class DueStore {
  private exists: boolean | undefined;
  private readonly storages = new Map<string, TableStorage>();
  /** Statements that read due state (selection, minimum, post-check): `inspect`'s `alarmDueReads` counts `next`. */
  reads = 0;

  constructor(private readonly driver: SqlDriver) {}

  reset(): void {
    this.exists = undefined;
    this.storages.clear();
  }

  /** Whether `_ember_due` exists (probed once). */
  hasTable(): boolean {
    this.exists ??= this.driver.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", DUE_TABLE).rows.length > 0;
    return this.exists;
  }

  private ensure(): void {
    if (this.hasTable()) return;
    for (const s of DUE_DDL) this.driver.exec(s);
    this.exists = true;
  }

  private readonly exec = (sql: string, ...p: SqlValue[]): SqlRow[] => this.driver.exec(sql, ...p).rows;

  private storage(table: string): TableStorage {
    let s = this.storages.get(table);
    if (!s) this.storages.set(table, (s = readStorage(this.exec, table)));
    return s;
  }

  /** The quoted column of the binding's keys; undefined: an index on nothing but the shard key that the table leaves out. */
  private column(b: DueBinding): string | undefined {
    const column = keyColumn(b.keyed, this.storage(b.table));
    return column === undefined ? undefined : q(column);
  }

  /** The shard key that the stored keys leave out. */
  private own(b: DueBinding): OwnKey | undefined {
    return leftOut(b.keyed, this.storage(b.table));
  }

  /** Whether the due time is the row's `_creationTime` and the stored key does not have it. */
  private tied(b: DueBinding): boolean {
    return b.tie && this.storage(b.table).v4;
  }

  /**
   * The rows of table `t` due at `now` (null: every row in the binding), as `dueKeys` says it of whole keys, and their index order. With the
   * due time out of the stored key, they are the group of `where` up to a creation time. With the shard key out of it, `where` names this shard's or no row.
   */
  private due(b: DueBinding, now: number | null): { where: string; params: SqlValue[]; order: string } {
    const column = this.column(b);
    const own = this.own(b);
    const k = `t.${column}`;
    const order = `${column === undefined ? "" : `${k}, `}t."_rowid"`;
    if (own && b.where[0] !== own.value) return { where: "0", params: [], order };
    if (!this.tied(b)) {
      const { lo, hiNow, hiAll } = dueKeys(b, now ?? 0);
      const bounds = [lo, now === null ? hiAll : hiNow];
      return { where: `${k} >= ? AND ${k} < ?`, params: own ? bounds.map((x) => boundWithout(own, x)) : bounds, order };
    }
    const max = now === null ? Number.MAX_VALUE : now - b.after;
    const group = column === undefined ? [] : [encodeKey(own ? b.where.slice(1) : b.where)];
    return { where: `${group.length ? `${k} = ? AND ` : ""}t."_rowid" <= ? AND t."_creationTime" <= ?`, params: [...group, rowidBound(this.storage(b.table), encodeKey([max]), true), max], order };
  }

  /** A row's whole key in the binding's index, up to the due field at least (null: not in the index, a sparse key). From `keyCols`. */
  private keyOf(b: DueBinding, r: SqlRow): Uint8Array | null {
    const own = this.own(b)?.key;
    const stored = this.column(b) === undefined ? NONE : r.k;
    if (!(stored instanceof Uint8Array)) return null;
    return own || this.tied(b) ? concatBytes(own ?? NONE, stored, this.tied(b) ? encodeKey([Number(r.ct)]) : NONE) : stored;
  }

  private keyCols(b: DueBinding): string {
    return `${this.column(b) ?? "NULL"} AS k${this.tied(b) ? `, "_creationTime" AS ct` : ""}`;
  }

  /** The key of each row of `ids` (`keyOf`; absent: no such row). */
  keysOf(b: DueBinding, ids: readonly string[]): Map<string, Uint8Array | null> {
    const out = new Map<string, Uint8Array | null>();
    if (!ids.length) return out;
    const rows = selectByIds(this.exec, b.table, this.storage(b.table), ids, `"_id", ${this.keyCols(b)}`);
    for (const [id, r] of rows) out.set(id, this.keyOf(b, r));
    return out;
  }

  /** The binding's entries (all states), or only those of `ids`. */
  entries(b: DueBinding, ids?: readonly string[]): Map<string, DueEntry> {
    const out = new Map<string, DueEntry>();
    if (!this.hasTable()) return out;
    if (ids) {
      for (let i = 0; i < ids.length; i += 90) {
        const part = ids.slice(i, i + 90);
        for (const r of this.exec(`SELECT * FROM ${DUE_TABLE} WHERE binding = ? AND id IN (${part.map(() => "?").join(", ")})`, b.key, ...part)) out.set(r.id as string, entryOf(r));
      }
    } else for (const r of this.exec(`SELECT * FROM ${DUE_TABLE} WHERE binding = ?`, b.key)) out.set(r.id as string, entryOf(r));
    return out;
  }

  /** Whether the binding has any entry (the write side reads nothing more when it has none). */
  hasEntries(b: DueBinding): boolean {
    return this.hasTable() && this.exec(`SELECT 1 AS x FROM ${DUE_TABLE} WHERE binding = ? LIMIT 1`, b.key).length > 0;
  }

  /**
   * §3.1: the smaller of the first row in the binding without an entry and the earliest retry entry whose row is still
   * in the binding (the join, in JS: `_ember_due` has few rows, and a compact table finds a row by the rowid in its id).
   */
  next(b: DueBinding): DueNext {
    this.reads++;
    const { lo, hiAll } = dueKeys(b, 0);
    const all = this.due(b, null);
    const table = this.hasTable();
    const [first] = this.exec(
      `SELECT "_id" AS id, ${this.keyCols(b)} FROM ${q(b.table)} t WHERE ${all.where}${table ? ` AND NOT EXISTS (SELECT 1 FROM ${DUE_TABLE} d WHERE d.binding = ? AND d.id = t."_id")` : ""} ORDER BY ${all.order} LIMIT 1`,
      ...all.params, ...(table ? [b.key] : []),
    );
    const k = first && this.keyOf(b, first);
    let at: number | null = k ? dueTimeOfKey(b, k) : null;
    let head: string | null = at === null ? null : (first!.id as string);
    if (!table) return { at, head, parked: 0 };
    const retry = this.exec(`SELECT id, next_at FROM ${DUE_TABLE} WHERE binding = ? AND state = 'retry'`, b.key);
    if (retry.length) {
      const keys = this.keysOf(b, retry.map((r) => r.id as string));
      for (const r of retry) {
        const k = keys.get(r.id as string) ?? null;
        if (!inRange(k, lo, hiAll)) continue;
        const t = Math.max(Number(r.next_at), dueTimeOfKey(b, k!) ?? -Infinity);
        if (at === null || t < at) [at, head] = [t, r.id as string];
      }
    }
    const parked = Number(this.exec(`SELECT COUNT(*) AS n FROM ${DUE_TABLE} WHERE binding = ? AND state = 'parked'`, b.key)[0]?.n ?? 0);
    return { at, head, parked };
  }

  /**
   * §4.2 step 1: up to `limit` rows due at `t`, in index order, skipping parked, leased and backed-off rows, within the
   * bisection caps (a row joins while the batch stays within every member's cap, §5.3).
   */
  select(b: DueBinding, t: number, limit: number): string[] {
    this.reads++;
    const due = this.due(b, t);
    if (!this.hasTable()) {
      return this.exec(`SELECT "_id" AS id FROM ${q(b.table)} t WHERE ${due.where} ORDER BY ${due.order} LIMIT ?`, ...due.params, limit).map((r) => r.id as string);
    }
    const rows = this.exec(
      `SELECT t."_id" AS id, d.cap AS cap FROM ${q(b.table)} t LEFT JOIN ${DUE_TABLE} d ON d.binding = ? AND d.id = t."_id"
        WHERE ${due.where} AND (d.id IS NULL OR (d.state = 'retry' AND d.next_at <= ?))
        ORDER BY ${due.order} LIMIT ?`,
      b.key, ...due.params, t, limit,
    );
    const out: string[] = [];
    let cap = limit;
    for (const r of rows) {
      const own = r.cap === null || r.cap === undefined ? limit : Number(r.cap);
      const c = Math.min(cap, own);
      if (out.length + 1 > c) continue;
      out.push(r.id as string);
      cap = c;
      if (out.length >= cap) break;
    }
    return out;
  }

  /**
   * After a selection that found nothing (§4.2 step 1): entries (not leases) whose row is gone or left the binding are
   * deleted, so a leftover can neither drive the minimum nor outlive an empty turn. Returns how many.
   */
  cleanup(b: DueBinding): number {
    if (!this.hasTable()) return 0;
    const ids = this.exec(`SELECT id FROM ${DUE_TABLE} WHERE binding = ? AND state != 'leased'`, b.key).map((r) => r.id as string);
    if (!ids.length) return 0;
    const { lo, hiAll } = dueKeys(b, 0);
    const keys = this.keysOf(b, ids);
    let n = 0;
    for (const id of ids) {
      if (inRange(keys.get(id) ?? null, lo, hiAll)) continue;
      this.exec(`DELETE FROM ${DUE_TABLE} WHERE binding = ? AND id = ?`, b.key, id);
      n++;
    }
    return n;
  }

  /** §4.2 step 3's re-check: the ids of `ids` (in order) still due at `now`, not parked, leased or backed off. */
  selectable(b: DueBinding, ids: readonly string[], now: number): string[] {
    const { lo, hiNow } = dueKeys(b, now);
    const keys = this.keysOf(b, ids);
    const entries = this.entries(b, ids);
    return ids.filter((id) => {
      if (!inRange(keys.get(id) ?? null, lo, hiNow)) return false;
      const e = entries.get(id);
      return !e || (e.state === "retry" && (e.nextAt ?? Infinity) <= now);
    });
  }

  /**
   * §4.2 step 3's post-check, at `clock` (`max(now, Date.now())`, §2.3): a row no longer due loses its entry; a row
   * still due is leased to `leaseJob` (§8.2) or charged (§5.2, at `now`).
   */
  postCheck(b: DueBinding, ids: readonly string[], now: number, clock: number, leaseJob: string | null, policy: DuePolicy): DuePostCheck {
    this.reads++;
    const { lo, hiNow } = dueKeys(b, clock);
    const keys = this.keysOf(b, ids);
    const out: DuePostCheck = { done: [], charged: [], parked: [], leased: [] };
    for (const id of ids) {
      if (!inRange(keys.get(id) ?? null, lo, hiNow)) {
        if (this.hasTable()) this.exec(`DELETE FROM ${DUE_TABLE} WHERE binding = ? AND id = ?`, b.key, id);
        out.done.push(id);
      } else if (leaseJob !== null) {
        this.lease(b, id, leaseJob, now);
        out.leased.push(id);
      } else (this.charge(b, id, now, "left due", policy) === "parked" ? out.parked : out.charged).push(id);
    }
    return out;
  }

  /**
   * One charged attempt (§5.2, §5.3): backoff from `now`, parked at `maxAttempts`. Keeps the row's cap. `crash`: charged
   * through the marker (§4.4), which cannot tell a handler that kills the isolate from a death before it ran (a deploy
   * during step 2's `sync()`), so an episode's first crash charge never parks the row, whatever `maxAttempts`.
   */
  charge(b: DueBinding, id: string, now: number, error: string, policy: DuePolicy, crash = false): "retry" | "parked" {
    this.ensure();
    const prev = this.exec(`SELECT attempts, crashes, cap FROM ${DUE_TABLE} WHERE binding = ? AND id = ?`, b.key, id)[0];
    const attempts = (prev ? Number(prev.attempts) : 0) + 1;
    const crashes = (prev ? Number(prev.crashes) : 0) + (crash ? 1 : 0);
    const max = b.maxAttempts ?? policy.maxAttempts;
    const parked = attempts >= max && !(crash && crashes === 1);
    const cap = prev?.cap ?? null;
    this.exec(
      `INSERT INTO ${DUE_TABLE}(binding, id, state, attempts, crashes, next_at, cap, job_id, rewritten, last_error, parked_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)
       ON CONFLICT(binding, id) DO UPDATE SET state = excluded.state, attempts = excluded.attempts, crashes = excluded.crashes, next_at = excluded.next_at, cap = excluded.cap, job_id = NULL, rewritten = 0, last_error = excluded.last_error, parked_at = excluded.parked_at, updated_at = excluded.updated_at`,
      b.key, id, parked ? "parked" : "retry", attempts, crashes, parked ? null : now + policy.backoff(attempts), cap, error.slice(0, 1000), parked ? now : null, now,
    );
    return parked ? "parked" : "retry";
  }

  /** A row the handler leaves due under `{ leaseJob }` (§8.2): not selectable, not in the minimum, until the job ends. */
  private lease(b: DueBinding, id: string, jobId: string, now: number): void {
    this.ensure();
    this.exec(
      `INSERT INTO ${DUE_TABLE}(binding, id, state, attempts, next_at, cap, job_id, rewritten, last_error, parked_at, updated_at) VALUES (?, ?, 'leased', 0, NULL, NULL, ?, 0, NULL, NULL, ?)
       ON CONFLICT(binding, id) DO UPDATE SET state = 'leased', next_at = NULL, job_id = excluded.job_id, rewritten = 0, parked_at = NULL, updated_at = excluded.updated_at`,
      b.key, id, jobId, now,
    );
  }

  /**
   * A thrown batch (§5.3): several rows charge nothing and each row's cap halves (caps only shrink); one row is charged.
   * Returns what it did.
   */
  recordThrown(b: DueBinding, ids: readonly string[], now: number, error: string, policy: DuePolicy): "bisected" | "retry" | "parked" {
    if (ids.length === 1) return this.charge(b, ids[0]!, now, error, policy);
    this.halveCaps(b, ids, ids.length, now);
    return "bisected";
  }

  /**
   * The cap of every row of `ids` becomes `ceil(size / 2)` (or stays, if smaller), retryable at once, attempts unchanged.
   * `size`: the batch's rows when it ran, which writes may have thinned since (a crash's marker, §4.4). Only rows a
   * selection took get here: no entry, or a retry one.
   */
  halveCaps(b: DueBinding, ids: readonly string[], size: number, now: number): void {
    if (size < 2 || !ids.length) return;
    this.ensure();
    const cap = Math.ceil(size / 2);
    for (const id of ids) {
      this.exec(
        `INSERT INTO ${DUE_TABLE}(binding, id, state, attempts, next_at, cap, job_id, rewritten, last_error, parked_at, updated_at) VALUES (?, ?, 'retry', 0, ?, ?, NULL, 0, NULL, NULL, ?)
         ON CONFLICT(binding, id) DO UPDATE SET state = 'retry', cap = MIN(COALESCE(cap, excluded.cap), excluded.cap), next_at = excluded.next_at, updated_at = excluded.updated_at`,
        b.key, id, now, cap, now,
      );
    }
  }

  /**
   * A write of `change` by anything but the transaction running that row (§5.4): a change to the row's due or `where`
   * fields, or its deletion, deletes its entry (a lease is only marked `rewritten`, attempts reset: its job's end starts
   * a new episode, §8.2). Other writes keep the entry. Returns whether the due fields changed (so the row leaves the
   * marker), and whether an entry was written.
   */
  onWrite(b: DueBinding, change: RowChange, entries: boolean): { dueChanged: boolean; entryChanged: boolean } {
    if (!change.before) return { dueChanged: false, entryChanged: false };
    const dueChanged = !change.after || !sameDueFields(b, change.before, change.after);
    if (!dueChanged || !entries || !this.hasTable()) return { dueChanged, entryChanged: false };
    const r = this.exec(
      `UPDATE ${DUE_TABLE} SET rewritten = 1, attempts = 0, crashes = 0, updated_at = ? WHERE binding = ? AND id = ? AND state = 'leased' RETURNING id`,
      Date.now(), b.key, change.id,
    );
    if (r.length) return { dueChanged, entryChanged: true };
    const d = this.exec(`DELETE FROM ${DUE_TABLE} WHERE binding = ? AND id = ? RETURNING id`, b.key, change.id);
    return { dueChanged, entryChanged: d.length > 0 };
  }

  /** The due time of a row after a write (§3.2): null when it is not in the binding, parked or leased. */
  timeAfterWrite(b: DueBinding, change: RowChange, entries: boolean): number | null {
    if (!change.after) return null;
    const v = fieldOf(change.after as Doc, b.field);
    if (typeof v !== "number" || Number.isNaN(v) || v === Infinity) return null;
    for (let i = 0; i < b.where.length; i++) if (!sameValue(fieldOf(change.after as Doc, b.dueFields[i]!), b.where[i])) return null;
    const t = dueAt(v, b.after);
    if (!entries || !this.hasTable()) return t;
    const e = this.exec(`SELECT state, next_at FROM ${DUE_TABLE} WHERE binding = ? AND id = ?`, b.key, change.id)[0];
    if (!e) return t;
    if (e.state !== "retry") return null;
    return Math.max(t, Number(e.next_at));
  }

  /**
   * A job ended (its terminal transaction, §8.2): the rows it leased are released. Deleted, out of the binding, not
   * due, or rewritten during the lease: the entry goes (a rewritten row starts a new episode). Still due and not
   * rewritten: charged one attempt from `now`. While the binding's index is being rebuilt (`ready` false: a deploy
   * changed its `sparse`, which the binding's hash leaves out) its keys say nothing, so the entry stays, as a retry due
   * at once with its attempts: the next delivery or an empty turn's cleanup decides. Returns the bindings it touched, each with the rows it parked.
   */
  release(jobId: string, bindings: ReadonlyMap<string, DueBinding>, now: number, policy: DuePolicy, ready: (b: DueBinding) => boolean = () => true): Map<string, string[]> {
    const touched = new Map<string, string[]>();
    if (!this.hasTable()) return touched;
    const leased = this.exec(`SELECT binding, id, rewritten FROM ${DUE_TABLE} WHERE job_id = ? AND state = 'leased'`, jobId);
    for (const r of leased) {
      const key = r.binding as string;
      const id = r.id as string;
      const parked = touched.get(key) ?? [];
      touched.set(key, parked);
      const b = bindings.get(key);
      if (b && Number(r.rewritten) !== 1 && !ready(b)) {
        this.exec(`UPDATE ${DUE_TABLE} SET state = 'retry', next_at = ?, job_id = NULL, updated_at = ? WHERE binding = ? AND id = ?`, now, now, key, id);
        continue;
      }
      const k = b ? dueKeys(b, now) : null;
      if (b && k && Number(r.rewritten) !== 1 && inRange(this.keysOf(b, [id]).get(id) ?? null, k.lo, k.hiNow)) {
        if (this.charge(b, id, now, "left due after its lease", policy) === "parked") parked.push(id);
      } else this.exec(`DELETE FROM ${DUE_TABLE} WHERE binding = ? AND id = ?`, key, id);
    }
    return touched;
  }

  /** Entries of bindings that no longer exist (a deploy removed or redefined them, §6.2). Returns how many. */
  dropOthers(keep: ReadonlySet<string>): number {
    if (!this.hasTable()) return 0;
    let n = 0;
    for (const r of this.exec(`SELECT DISTINCT binding FROM ${DUE_TABLE}`)) {
      if (keep.has(r.binding as string)) continue;
      n += this.exec(`DELETE FROM ${DUE_TABLE} WHERE binding = ? RETURNING id`, r.binding as string).length;
    }
    return n;
  }

  /** The jobs that hold leases, once each. */
  leaseJobs(): string[] {
    return this.hasTable() ? this.exec(`SELECT DISTINCT job_id FROM ${DUE_TABLE} WHERE job_id IS NOT NULL`).map((r) => r.job_id as string) : [];
  }

  /**
   * Entries nobody maintained for a while (§5.1: a rollback to a runtime or a schema without the binding, then forward
   * again): retries and parked rows go, whatever their rows went through. A lease stays, as its job may still run, but
   * its attempts start over and its end starts a new episode (as if its row had been rewritten). Returns how many went.
   */
  dropUnmaintained(now: number): number {
    if (!this.hasTable()) return 0;
    this.exec(`UPDATE ${DUE_TABLE} SET rewritten = 1, attempts = 0, crashes = 0, updated_at = ? WHERE state = 'leased'`, now);
    return this.exec(`DELETE FROM ${DUE_TABLE} WHERE state != 'leased' RETURNING id`).length;
  }

  /** Rows a turn at `t` could deliver (due, not parked, leased nor backed off), counted up to `max`. */
  countDue(b: DueBinding, t: number, max = DUE_COUNT_MAX): number {
    const due = this.due(b, t);
    const held = this.hasTable();
    const [r] = this.exec(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${q(b.table)} t WHERE ${due.where}${held ? ` AND NOT EXISTS (SELECT 1 FROM ${DUE_TABLE} d WHERE d.binding = ? AND d.id = t."_id" AND (d.state != 'retry' OR d.next_at > ?))` : ""} LIMIT ?)`,
      ...due.params, ...(held ? [b.key, t] : []), max,
    );
    return Number(r?.n ?? 0);
  }

  /** The binding's parked rows after the id `after`, in id order (§10). `ready` false: its index says nothing about them. */
  parked(b: DueBinding, after: string | null, limit: number, ready: boolean): DueParkedRow[] {
    if (!this.hasTable()) return [];
    const rows = this.exec(
      `SELECT id, attempts, last_error, parked_at FROM ${DUE_TABLE} WHERE binding = ? AND state = 'parked' AND id > ? ORDER BY id LIMIT ?`,
      b.key, after ?? "", limit,
    );
    const keys = ready ? this.keysOf(b, rows.map((r) => r.id as string)) : new Map<string, Uint8Array | null>();
    return rows.map((r) => {
      const id = r.id as string;
      const k = keys.get(id);
      return { id, due: k ? dueTimeOfKey(b, k) : null, attempts: Number(r.attempts), lastError: (r.last_error as string | null) ?? null, parkedAt: r.parked_at === null ? null : Number(r.parked_at) };
    });
  }

  /**
   * The operator's retry (§5.4): the parked entries of `ids` (null: every one of the binding) go, so each row starts a
   * new episode. A retry or leased entry stays: the row is delivered again by itself, or its job still runs.
   * Returns the ids it un-parked.
   */
  unpark(b: DueBinding, ids: readonly string[] | null): string[] {
    if (!this.hasTable()) return [];
    if (ids === null) return this.exec(`DELETE FROM ${DUE_TABLE} WHERE binding = ? AND state = 'parked' RETURNING id`, b.key).map((r) => r.id as string);
    const out: string[] = [];
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      for (const r of this.exec(`DELETE FROM ${DUE_TABLE} WHERE binding = ? AND state = 'parked' AND id IN (${part.map(() => "?").join(", ")}) RETURNING id`, b.key, ...part)) out.push(r.id as string);
    }
    return out;
  }

  /** Entries per state (`inspect`). */
  counts(b: DueBinding): { retrying: number; parked: number; leased: number } {
    const out = { retrying: 0, parked: 0, leased: 0 };
    if (!this.hasTable()) return out;
    for (const r of this.exec(`SELECT state, COUNT(*) AS n FROM ${DUE_TABLE} WHERE binding = ? GROUP BY state`, b.key)) {
      const n = Number(r.n);
      if (r.state === "retry") out.retrying = n;
      else if (r.state === "parked") out.parked = n;
      else if (r.state === "leased") out.leased = n;
    }
    return out;
  }
}

/**
 * The handler's result as a lease (§8.2, `DueResult`): `{ leaseJob }` naming a job this transaction scheduled, or
 * null (nothing, `null`, or any other value: other fields are ignored). A `leaseJob` that is not such a job throws
 * `DueLeaseInvalid` (the batch fails, like a throw).
 */
export function dueLeaseOf(value: unknown, scheduled: ReadonlyArray<{ id: string }>): string | null {
  if (typeof value !== "object" || value === null || !("leaseJob" in value)) return null;
  const job = (value as { leaseJob: unknown }).leaseJob;
  if (typeof job === "string" && scheduled.some((j) => j.id === job)) return job;
  throw Object.assign(new Error(`a due handler returned { leaseJob: ${JSON.stringify(job)} }, which is not a job it scheduled in its transaction`), { code: "DueLeaseInvalid" });
}

/** Whether a write left the row's due tuple (the `where` fields and the due field) as it was. */
export function sameDueFields(b: Pick<DueBinding, "dueFields">, before: Doc, after: Doc): boolean {
  for (const f of b.dueFields) if (!sameValue(fieldOf(before, f), fieldOf(after, f))) return false;
  return true;
}

/** Key equality of two field values (the index's own encoding decides, so `-0`/`+0` and every `NaN` compare as it does). */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const x = rangeFor([a]).lo;
  const y = rangeFor([b]).lo;
  return compareBytes(x, y) === 0;
}
