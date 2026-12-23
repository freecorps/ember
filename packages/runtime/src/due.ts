// Due indexes in the shard (docs/design/due-indexes.md §3–§6, #247): the per-binding cache of the next due time and
// its alarm candidate (§3.2, §3.4), the write rules applied by every commit (§5.4), the release of leases when their
// job ends (§8.2), the in-flight marker (§4.4: `batches`, `crashes`, the ambiguous-crash rule and its suspects), the
// selection of a turn's batches (§4.1, §4.2) and the deferrals (the catalog gate, the replication pause). The SQL is
// the server's (`DueStore`, packages/server/src/due-state.ts); running a batch's transaction is the shard's
// (`runDueBatch` in shard.ts), since it commits like a mutation job. No singleton is called from here (§7.5).

import { DUE_PARKED_MAX, DueStore, dueBindingsOf, type DueBinding, type DueParkedRow, type DuePolicy, type RowChange, type SchemaManifest, type SqlDriver } from "@freecorps/ember-server";

declare const __EMBER_DUE_TEST__: boolean | undefined;

/** The due turn's test seams (`dueTest`): a Vitest build-time constant (the `due` project), folded to `false` in `dist/`. */
export const DUE_TEST_FLAG: boolean = typeof __EMBER_DUE_TEST__ === "boolean" && __EMBER_DUE_TEST__;

/** @internal Tests only, read only under `DUE_TEST_FLAG`. */
export const dueTest: {
  /** Skips step 2's `storage.sync()` (§14 "unsynced crash"). */
  skipSync?: boolean | undefined;
  /** Awaited with step 2's `sync()`: what a test interleaves there (a commit, a write of a selected row). */
  duringSync?: (() => Promise<void>) | undefined;
  /** True: the isolate dies in this batch's transaction, after its handler ran (`ctx.abort()`, as a CPU kill, R20). */
  kill?: ((binding: string, ids: readonly string[]) => boolean) | undefined;
  /** Each fallback alarm written: the turn's selection clock and the alarm's time. */
  onFallback?: ((t: number, at: number) => void) | undefined;
} = {};

/** At most this many batches (one per binding) per alarm turn (§4.1). */
export const DUE_BATCHES_PER_TURN = 8;
/** The fallback alarm's first delay and its ceiling (§4.4): 2 s doubling per consecutive crashed turn, up to 60 s. */
export const DUE_FALLBACK_BASE_MS = 2_000;
export const DUE_FALLBACK_MS = 60_000;

/** The fallback alarm's delay after `crashes` consecutive crashed turns (§4.4). */
export const dueFallbackMs = (crashes: number): number => Math.min(DUE_FALLBACK_MS, DUE_FALLBACK_BASE_MS * 2 ** Math.min(crashes, 16));

/** The in-flight marker (meta `due_inflight`, §4.2 step 2). */
const MARKER = "due_inflight";
/** The bindings of an ambiguous crash, each run alone until its batch completes (meta `due_solo`, §4.4). */
const SOLO = "due_solo";
/** The catalog gate's deferral of every binding (§4.1). */
const GATE = "due_deferred_until";
/** A binding's deferral by the replication pause (§4.2 step 4). */
const PAUSE = "due_deferred_until:";
/** The deferral of every binding while an import runs (§6.4). */
const IMPORT = "due_import_until";
/** The schema version the due state was last maintained under (§5.1); absent: the schema has no binding. */
const SCHEMA = "due_schema";
/** How long after an import's last call its deferral ends by itself (§6.4): an abandoned import must not hold the rows. */
export const DUE_IMPORT_HOLD_MS = 15 * 60_000;

/** The marker: the batches a turn selected and made durable before running any (§4.2 step 2, §4.4). */
export type DueMarker = {
  /** How many batches it was written with: more than one makes a crash ambiguous (§4.4), whatever writes remove. */
  batches: number;
  /** The consecutive crashed turns before the one that wrote it: the fallback's backoff. */
  crashes: number;
  /**
   * `size`: how many rows the batch was written with. More than one makes a crash of it charge nothing (it bisects),
   * whatever writes removed from `ids` since: one row left is not the row that crashed.
   */
  items: Array<{ binding: string; ids: string[]; size: number }>;
};

/** A batch a turn selected: its binding and ids, in index order. */
export type DueItem = { b: DueBinding; ids: string[] };

/** What the shard gives the due bindings: its SQL, its meta rows and its scheduler's charging policy. */
export interface DueHost {
  readonly driver: SqlDriver;
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  deleteMeta(k: string): void;
  readonly policy: DuePolicy;
  indexReady(table: string, index: string): boolean;
  /** Whether a job will still end (its row exists and is not terminal). */
  jobLive(jobId: string): boolean;
  /** Whether a transaction is open: what is read now may still be rolled back. */
  inTransaction(): boolean;
  /** `ember dev`'s terminal (§10), `info`: not a warning; null outside it: nothing is counted or kept for it. */
  dev(): ((line: string, info?: boolean) => void) | null;
}

/** Counters since the object started (`inspect().due`). */
type DueCounters = { delivered: number; leftDue: number; threw: number; bisected: number };

/** The in-memory state of one binding. */
type BindingState = {
  readonly b: DueBinding;
  /** The next due time and its row (§3.2), with the parked count (§5.4); undefined: read it again. */
  cache: { at: number | null; head: string | null; parked: number } | undefined;
  /** Whether it may have `_ember_due` entries (false only after a probe found none); undefined: probe. */
  entries: boolean | undefined;
  /** The replication pause's deferral (meta), undefined: read it again. */
  pausedUntil: number | null | undefined;
  /** Logged once per object while it is halted. */
  haltLogged: boolean;
  readonly counters: DueCounters;
};

/** One binding as `inspect` reports it (§10). */
export type DueInspection = {
  table: string;
  index: string;
  fn: string;
  binding: string;
  next: number | null;
  retrying: number;
  leased: number;
  parked: number;
  halted: boolean;
  deferredUntil: number | null;
} & DueCounters;

/** One binding as `GET due` lists it (§10): `inspect`'s line and what a listing alone reads. */
export type DueListed = DueInspection & {
  /** Rows a turn could deliver now, counted up to `DUE_COUNT_MAX`. */
  dueNow: number;
  /** False while its index is being built: nothing is delivered, and `next` and `dueNow` say nothing yet. */
  ready: boolean;
};

/** A page of a binding's parked rows (`GET due/parked`); `cursor` null: the last one. */
export type DueParkedPage = { rows: DueParkedRow[]; cursor: string | null };

/** `GET due/parked`'s largest page, and the most ids one `POST due/retry` takes. */
export const DUE_PARKED_PAGE = 500;
/** `ember dev` says so when a binding delivers one row more often than this in a minute (§5.4: a handler that re-queues it). */
export const DUE_REPEATS = 10;
const REPEATS_MS = 60_000;
/** The rows whose deliveries `ember dev` counts at once. */
const REPEATS_ROWS = 10_000;
/** `ember dev` prints a binding's next time at most once in this long. */
export const DUE_NEXT_LINE_MS = 5_000;

/** `last_error` of a crash charge: the marker cannot tell a handler's kill from a death before it ran (§4.4). */
const CRASH_ERROR = "crashed: the isolate died while this batch was in flight (its handler over the CPU or memory limit, or a deploy or restart)";

const parseJson = <T>(v: string | null): T | null => {
  if (v === null) return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
};

export class DueIndexes {
  readonly store: DueStore;
  private readonly states: BindingState[];
  private readonly byKey = new Map<string, BindingState>();
  private readonly byTable = new Map<string, BindingState[]>();
  private readonly bindingsByKey = new Map<string, DueBinding>();
  /** Whether the marker may be non-empty (false only after a read found none); undefined: read it. */
  private markerMaybe: boolean | undefined;
  /** The catalog gate's deferral; undefined: read it. */
  private gateUntil: number | null | undefined;
  /** The import's deferral; undefined: read it. */
  private importUntil: number | null | undefined;
  /** The bindings whose cached values were set inside a transaction since the last arm: what a rollback may undo. */
  private readonly unsettled = new Set<BindingState>();
  /** The transaction that runs a batch: its own ids of its binding are not subject to the write rules (§5.4). */
  running: { key: string; ids: ReadonlySet<string> } | null = null;
  /** A commit moved something the alarm reads (a cache dropped or lowered, an entry written); taken by the arm. */
  private dirty = false;
  /** `ember dev`: what to print once the open transaction commits; dropped by a rollback. */
  private news: string[] = [];
  /** `ember dev`: deliveries per binding and row in the minute that began at `since`. */
  private readonly repeats = new Map<string, { since: number; n: number }>();
  /** `ember dev`: per binding, the next time its terminal knows, when a line was last printed, and the line held back. */
  private readonly told = new Map<BindingState, { at: number | null; printed: number; timer?: ReturnType<typeof setTimeout> | undefined }>();
  /** `inspect().stats.alarmDueReads`: the §3.1 reads the alarm made. */
  reads = 0;

  constructor(
    private readonly host: DueHost,
    manifest: SchemaManifest,
  ) {
    this.store = new DueStore(host.driver);
    this.states = dueBindingsOf(manifest).map((b) => ({ b, cache: undefined, entries: undefined, pausedUntil: undefined, haltLogged: false, counters: { delivered: 0, leftDue: 0, threw: 0, bisected: 0 } }));
    for (const st of this.states) {
      this.byKey.set(st.b.key, st);
      this.bindingsByKey.set(st.b.key, st.b);
      const list = this.byTable.get(st.b.table);
      if (list) list.push(st);
      else this.byTable.set(st.b.table, [st]);
    }
  }

  /** Whether the schema has due bindings. */
  get active(): boolean {
    return this.states.length > 0;
  }

  /** The schema's bindings (`DueSpec.binding`). */
  get keys(): string[] {
    return this.states.map((st) => st.b.key);
  }

  /**
   * An import batch of `table` (§3.2, §5.4): whether the write rules need its changes (a binding of it may have entries,
   * or a marker is pending); false: `dropCaches` alone is enough.
   */
  importNeedsChanges(table: string): boolean {
    const sts = this.byTable.get(table);
    return !!sts && (this.hasMarker() || sts.some((st) => this.mayHaveEntries(st)));
  }

  /** Rows of `table` were written in bulk: its bindings' minimums are read again by the next arm. */
  dropCaches(table: string): void {
    for (const st of this.byTable.get(table) ?? []) {
      st.cache = undefined;
      this.dirty = true;
    }
  }

  /** Every cached value is read again on the next arm (the start and end of an alarm turn, a restore, a boot). */
  reset(): void {
    this.forget(this.states);
  }

  private forget(states: Iterable<BindingState>): void {
    for (const st of states) {
      st.cache = undefined;
      st.entries = undefined;
      st.pausedUntil = undefined;
    }
    this.markerMaybe = undefined;
    this.gateUntil = undefined;
    this.importUntil = undefined;
  }

  /** As `reset`, and what the SQL side caches (the table's existence, tables' storage): a migration, a restore, an import. */
  resetStore(): void {
    if (!this.states.length) return;
    this.reset();
    this.store.reset();
    // What `ember dev` knew was of the data before. When it last printed stays: an import calls this for each chunk.
    for (const told of this.told.values()) {
      if (told.timer !== undefined) clearTimeout(told.timer);
      told.timer = undefined;
      told.at = null;
    }
  }

  /**
   * A transaction rolled back (`DoSqlDriver.onRollback`): what it had changed in memory (a marker emptied, a table
   * created, a cache lowered) did not happen. The bindings it did not touch keep their cached minimum, so a mutation that
   * throws costs the due indexes no read.
   */
  rolledBack(): void {
    this.forget(this.unsettled);
    this.store.reset();
    this.news = [];
  }

  /** The transaction whose arm read the bindings (`candidates`) committed: what it cached stays, and `ember dev` is told. */
  settled(now: number): void {
    if (!this.states.length) return;
    this.unsettled.clear();
    this.tell(now);
  }

  private tell(now: number): void {
    this.tellDev();
    if (this.host.dev()) for (const st of this.states) this.tellNext(st, now);
  }

  /** Whether something the alarm reads moved since the last arm (a commit's, a settled job's, an import's decision). */
  get needsArm(): boolean {
    return this.dirty;
  }

  /** Whether the shard is held by the gate or could run a batch now (reads the caches only, §4.1). */
  hasRunnable(t: number): boolean {
    return this.runnable(t).length > 0;
  }

  /** A cached value of `st` is being set: undone by a rollback only if a transaction is open. */
  private mark(st: BindingState): void {
    if (this.host.inTransaction()) this.unsettled.add(st);
  }

  // ------------------------------------------------------------------ the alarm candidate (§3.4, §4.4)

  private hasMarker(): boolean {
    if (this.markerMaybe === false) return false;
    const m = this.host.getMeta(MARKER) !== null;
    this.markerMaybe = m;
    return m;
  }

  /** The durable marker, or null. */
  marker(): DueMarker | null {
    if (this.markerMaybe === false) return null;
    const m = parseJson<DueMarker>(this.host.getMeta(MARKER));
    this.markerMaybe = m !== null;
    return m;
  }

  private gateDeferral(): number | null {
    if (this.gateUntil === undefined) {
      const v = this.host.getMeta(GATE);
      this.gateUntil = v === null ? null : Number(v);
    }
    return this.gateUntil;
  }

  private importDeferral(): number | null {
    if (this.importUntil === undefined) {
      const v = this.host.getMeta(IMPORT);
      this.importUntil = v === null ? null : Number(v);
    }
    return this.importUntil;
  }

  private pauseDeferral(st: BindingState): number | null {
    if (st.pausedUntil === undefined) {
      this.mark(st);
      const v = this.host.getMeta(PAUSE + st.b.key);
      st.pausedUntil = v === null ? null : Number(v);
    }
    return st.pausedUntil;
  }

  private next(st: BindingState): NonNullable<BindingState["cache"]> {
    if (!st.cache) {
      this.reads++;
      this.mark(st);
      st.cache = this.store.next(st.b);
    }
    return st.cache;
  }

  /** Halted (§5.4): `DUE_PARKED_MAX` parked rows; no selection, no candidate, logged once per object. */
  private halted(st: BindingState): boolean {
    const h = this.next(st).parked >= DUE_PARKED_MAX;
    if (h && !st.haltLogged) {
      st.haltLogged = true;
      console.error(`ember: due index ${st.b.table}.${st.b.index} halted: ${DUE_PARKED_MAX} parked rows (${st.b.fn} leaves them due or throws); retry them once it is fixed`);
    } else if (!h) st.haltLogged = false;
    return h;
  }

  /**
   * `armAlarm`'s candidates (§3.4): per binding, nothing if halted or its index is not ready, else `max(at +
   * coalesceMs, deferredUntil)`; and `now` while the marker is non-empty (§4.4), so neither `deleteAlarm()` nor a later
   * candidate replaces the fallback alarm while a turn runs or after a crash.
   */
  candidates(now: number): number[] {
    this.dirty = false;
    const out: number[] = [];
    // A schema without bindings reads nothing: its first boot dropped any marker (`dropRemoved`).
    if (!this.states.length) return out;
    if (this.hasMarker()) out.push(now);
    for (const st of this.states) {
      if (!this.host.indexReady(st.b.table, st.b.index)) continue;
      const c = this.next(st);
      if (this.halted(st) || c.at === null) continue;
      out.push(Math.max(c.at + st.b.coalesceMs, this.gateDeferral() ?? -Infinity, this.importDeferral() ?? -Infinity, this.pauseDeferral(st) ?? -Infinity));
    }
    // Inside a transaction (the arm of a commit): `settled`, once it committed.
    if (!this.host.inTransaction()) this.settled(now);
    return out;
  }

  // ------------------------------------------------------------------ the write side (§3.2, §5.4)

  private mayHaveEntries(st: BindingState): boolean {
    if (st.entries === undefined) {
      this.mark(st);
      st.entries = this.store.hasEntries(st.b);
    }
    return st.entries;
  }

  /** A transaction wrote an entry of the binding (a charge, a lease, a bisection): the cache and the probe are stale. */
  private touched(st: BindingState): void {
    this.mark(st);
    st.cache = undefined;
    st.entries = true;
    this.dirty = true;
  }

  /**
   * A commit's changes (in its transaction): for each row of a table with due bindings, the write rules (§5.4: a
   * change to its due or `where` fields, or its deletion, ends its entry and takes it out of the marker) and the cache
   * (§3.2: the head row written drops it; any other row lowers it to its new due time). Rows of the batch running in
   * this transaction, for its own binding, are the post-check's.
   */
  onChanges(changes: readonly RowChange[]): void {
    if (!this.byTable.size) return;
    let marker: DueMarker | null | undefined;
    let markerChanged = false;
    for (const c of changes) {
      const sts = this.byTable.get(c.table);
      if (!sts) continue;
      for (const st of sts) {
        if (this.running && this.running.key === st.b.key && this.running.ids.has(c.id)) continue;
        const entries = this.mayHaveEntries(st);
        const w = this.store.onWrite(st.b, c, entries);
        if (w.dueChanged && this.markerMaybe !== false) {
          marker ??= this.marker();
          const item = marker?.items.find((i) => i.binding === st.b.key);
          if (item && item.ids.includes(c.id)) {
            item.ids = item.ids.filter((id) => id !== c.id);
            markerChanged = true;
          }
        }
        if (w.entryChanged || !st.cache || st.cache.head === c.id) {
          this.mark(st);
          st.cache = undefined;
          this.dirty = true;
          continue;
        }
        const x = this.store.timeAfterWrite(st.b, c, entries);
        if (x !== null && (st.cache.at === null || x < st.cache.at)) {
          this.mark(st);
          st.cache = { ...st.cache, at: x, head: c.id };
          this.dirty = true;
        }
      }
    }
    if (markerChanged && marker) this.saveMarker(marker);
  }

  /** Writes the marker back, or deletes it once its last batch is gone (`batches` stays what it was written with). */
  private saveMarker(m: DueMarker): void {
    m.items = m.items.filter((i) => i.ids.length > 0);
    if (m.items.length) this.host.setMeta(MARKER, JSON.stringify(m));
    else this.host.deleteMeta(MARKER);
    this.markerMaybe = undefined;
    this.dirty = true;
  }

  /**
   * A job's terminal transaction (success, failure past its attempts, cancel): the rows it leased are released (§8.2).
   */
  jobEnded(jobId: string | null | undefined, now: number): void {
    if (!jobId || !this.states.length || !this.store.hasTable()) return;
    for (const [key, parked] of this.store.release(jobId, this.bindingsByKey, now, this.host.policy, (b) => this.host.indexReady(b.table, b.index))) {
      const st = this.byKey.get(key);
      if (st) {
        this.touched(st);
        this.parkedNews(st, parked, "left due after its lease");
      } else this.dirty = true;
    }
  }

  // ------------------------------------------------------------------ the turn (§4)

  /**
   * A marker found at the start of a turn (a crash, §4.4): recorded before anything is selected. Written with one batch
   * of one row, the row is charged (its first crash charge never parks it). Written with one batch of several rows, it
   * bisects. Written with several batches, the crash is ambiguous: each multi-row batch's caps halve, and its bindings
   * become suspects that run alone. What it was written with counts, not what writes left of it since. Returns the crash count the turn's own marker carries.
   */
  recordCrash(m: DueMarker, now: number): number {
    const solo = new Set(parseJson<string[]>(this.host.getMeta(SOLO)) ?? []);
    for (const item of m.items) {
      const st = this.byKey.get(item.binding);
      if (!st || !item.ids.length) continue;
      if (item.size > 1) {
        this.store.halveCaps(st.b, item.ids, item.size, now);
        st.counters.bisected++;
      }
      if (m.batches > 1) solo.add(st.b.key);
      else {
        if (item.size === 1 && this.store.charge(st.b, item.ids[0]!, now, CRASH_ERROR, this.host.policy, true) === "parked") this.parkedNews(st, [item.ids[0]!], CRASH_ERROR);
        st.counters.threw++;
        solo.delete(st.b.key);
      }
      this.touched(st);
    }
    this.saveSolo(solo);
    this.host.deleteMeta(MARKER);
    this.markerMaybe = undefined;
    return m.crashes + 1;
  }

  private saveSolo(solo: ReadonlySet<string>): void {
    const known = [...solo].filter((k) => this.byKey.has(k)).sort();
    if (known.length) this.host.setMeta(SOLO, JSON.stringify(known));
    else if (this.host.getMeta(SOLO) !== null) this.host.deleteMeta(SOLO);
  }

  /** The bindings a turn would run (§4.1), nothing selected yet: those with a due row and no deferral in the future. */
  private runnable(t: number): BindingState[] {
    const out: Array<{ st: BindingState; at: number }> = [];
    for (const st of this.states) {
      if (!this.host.indexReady(st.b.table, st.b.index)) continue;
      const c = this.next(st);
      if (this.halted(st) || c.at === null) continue;
      const paused = this.pauseDeferral(st);
      if (paused !== null && paused > t) continue;
      if (c.at <= t) out.push({ st, at: c.at });
    }
    return out.sort((x, y) => x.at - y.at).map((x) => x.st);
  }

  /**
   * §4.2 step 1 at the turn's selection clock `t`: one batch per binding, in order of its next due time, at most
   * `DUE_BATCHES_PER_TURN`; a suspect binding (§4.4) alone. A binding that selects nothing has its leftover entries
   * cleaned (in the caller's transaction).
   */
  select(t: number): DueItem[] {
    const picked: DueItem[] = [];
    for (const st of this.runnable(t)) {
      if (picked.length >= DUE_BATCHES_PER_TURN) break;
      const ids = this.store.select(st.b, t, st.b.batch);
      if (ids.length) picked.push({ b: st.b, ids });
      else if (this.store.cleanup(st.b)) this.touched(st);
    }
    const solo = parseJson<string[]>(this.host.getMeta(SOLO));
    if (solo?.length) {
      const first = picked.find((p) => solo.includes(p.b.key));
      if (first) return [first];
    }
    return picked;
  }

  /** Whether the catalog gate deferred the bindings past `now` (a gated turn runs none, §4.1). */
  deferredByGate(now: number): boolean {
    const g = this.gateDeferral();
    return g !== null && g > now;
  }

  /** A gated turn (§4.1): every binding waits until `until`, nothing selected, nothing charged. */
  deferGate(until: number): void {
    this.host.setMeta(GATE, String(until));
    this.gateUntil = until;
    this.dirty = true;
  }

  /** The gate is open (registered, or a turn that is not gated): the deferral goes. */
  clearGate(): void {
    if (this.gateDeferral() === null) return;
    this.host.deleteMeta(GATE);
    this.gateUntil = null;
    this.dirty = true;
  }

  /** Whether an import holds the bindings past `now` (§6.4): no selection, no batch. */
  heldByImport(now: number): boolean {
    const u = this.importDeferral();
    return u !== null && u > now;
  }

  /** A call of an import (§6.4): every binding waits until `DUE_IMPORT_HOLD_MS` after its last one. */
  holdForImport(now: number): void {
    if (!this.states.length) return;
    this.host.setMeta(IMPORT, String(now + DUE_IMPORT_HOLD_MS));
    this.importUntil = undefined;
    this.dirty = true;
  }

  /** The import finished (or its hold ran out): what it wrote is delivered. */
  releaseImport(): void {
    if (!this.states.length || this.importDeferral() === null) return;
    this.host.deleteMeta(IMPORT);
    this.importUntil = undefined;
    this.dirty = true;
  }

  /** §4.2 step 2's marker: every batch selected, `batches` their count, `crashes` the turn's. */
  writeMarker(items: readonly DueItem[], crashes: number): void {
    const m: DueMarker = { batches: items.length, crashes, items: items.map((i) => ({ binding: i.b.key, ids: [...i.ids], size: i.ids.length })) };
    this.host.setMeta(MARKER, JSON.stringify(m));
    this.markerMaybe = true;
  }

  /**
   * §4.2 step 3's re-check, in the batch's transaction at its `now`: an id written since the selection (no longer in
   * the marker) or no longer selectable at `now` is dropped; all of them if an import began meanwhile (§6.4).
   */
  recheck(item: DueItem, now: number): string[] {
    if (this.heldByImport(now)) return [];
    const m = this.marker();
    const left = new Set(m?.items.find((i) => i.binding === item.b.key)?.ids ?? []);
    const ids = item.ids.filter((id) => left.has(id));
    return ids.length ? this.store.selectable(item.b, ids, now) : [];
  }

  /** The batch is done with (committed, recorded or deferred): out of the marker; out of the suspects if `completed`. */
  batchDone(item: DueItem, ids: readonly string[], completed: boolean): void {
    const m = this.marker();
    if (m) {
      const drop = new Set(ids);
      for (const i of m.items) if (i.binding === item.b.key) i.ids = i.ids.filter((id) => !drop.has(id));
      this.saveMarker(m);
    }
    if (completed) {
      const solo = parseJson<string[]>(this.host.getMeta(SOLO));
      if (solo?.includes(item.b.key)) this.saveSolo(new Set(solo.filter((k) => k !== item.b.key)));
    }
  }

  /** §4.2 step 3's post-check (in the batch's transaction): returns how many rows it charged. */
  postCheck(item: DueItem, ids: readonly string[], now: number, clock: number, leaseJob: string | null): number {
    const st = this.byKey.get(item.b.key)!;
    const r = this.store.postCheck(item.b, ids, now, clock, leaseJob, this.host.policy);
    this.touched(st);
    this.parkedNews(st, r.parked, "left due");
    return r.charged.length + r.parked.length;
  }

  /** A batch's transaction committed: its counters. */
  committed(item: DueItem, delivered: readonly string[], leftDue: number): void {
    const st = this.byKey.get(item.b.key);
    if (!st) return;
    st.counters.delivered += delivered.length;
    this.countRepeats(st, delivered, Date.now());
    st.counters.leftDue += leftDue;
    st.cache = undefined;
    this.dirty = true;
  }

  /** A batch threw (in the recording transaction, §5.3): bisected or charged. */
  recordThrown(item: DueItem, ids: readonly string[], now: number, error: string): void {
    const st = this.byKey.get(item.b.key);
    if (!st || !ids.length) return;
    const r = this.store.recordThrown(item.b, ids, now, error, this.host.policy);
    if (r === "parked") this.parkedNews(st, ids, error);
    st.counters.threw++;
    if (r === "bisected") st.counters.bisected++;
    this.touched(st);
  }

  /** The replication pause refused the batch (§4.2 step 4): the binding waits until `until`, uncharged. */
  pause(item: DueItem, until: number): void {
    const st = this.byKey.get(item.b.key);
    if (!st) return;
    this.host.setMeta(PAUSE + item.b.key, String(until));
    this.mark(st);
    st.pausedUntil = until;
    this.dirty = true;
  }

  /** A turn runs the binding: a pause deferral that has passed goes. */
  clearPause(item: DueItem, now: number): void {
    const st = this.byKey.get(item.b.key);
    if (!st) return;
    const p = this.pauseDeferral(st);
    if (p === null || p > now) return;
    this.host.deleteMeta(PAUSE + item.b.key);
    this.mark(st);
    st.pausedUntil = null;
  }

  // ------------------------------------------------------------------ deploys (§6.2)

  /**
   * The first wake of a new schema version, `to` (in a transaction). If the version before it, `from`, is not the one
   * this state was last maintained under, a runtime or a schema without these bindings served the shard in between
   * (a rollback, then forward, §5.1): rows moved and jobs ended with nobody updating the entries, so they go, with the
   * marker, the suspects and the deferrals. Then the leases whose job is gone or over are released.
   */
  migrated(from: string | null, to: string, now: number, metaKeys: readonly string[]): void {
    const last = this.host.getMeta(SCHEMA);
    if (last !== from) {
      this.store.dropUnmaintained(now);
      if (this.host.getMeta(MARKER) !== null) this.host.deleteMeta(MARKER);
      if (this.host.getMeta(SOLO) !== null) this.host.deleteMeta(SOLO);
      for (const k of metaKeys) if (k.startsWith(PAUSE)) this.host.deleteMeta(k);
      this.reset();
    }
    this.dropRemoved(metaKeys);
    this.releaseEnded(now);
    if (this.states.length) this.host.setMeta(SCHEMA, to);
    else if (last !== null) this.host.deleteMeta(SCHEMA);
  }

  /** Releases the leases whose job ended where nothing told them: a runtime without due rows served the shard meanwhile. */
  releaseEnded(now: number): void {
    if (!this.states.length || !this.store.hasTable()) return;
    for (const job of this.store.leaseJobs()) if (!this.host.jobLive(job)) this.jobEnded(job, now);
  }

  /**
   * `_ember_due` rows, the marker's batches, the suspects and the deferrals of bindings that no longer exist (removed, or
   * a new hash) go.
   */
  private dropRemoved(metaKeys: readonly string[]): void {
    const keep = new Set(this.byKey.keys());
    this.store.dropOthers(keep);
    const m = this.marker();
    if (m) {
      const items = m.items.filter((i) => keep.has(i.binding));
      if (items.length !== m.items.length) {
        m.items = items;
        this.saveMarker(m);
      }
    }
    const solo = parseJson<string[]>(this.host.getMeta(SOLO));
    if (solo && solo.some((k) => !keep.has(k))) this.saveSolo(new Set(solo));
    for (const k of metaKeys) if (k.startsWith(PAUSE) && !keep.has(k.slice(PAUSE.length))) this.host.deleteMeta(k);
    if (keep.size) return;
    this.clearGate();
    if (this.host.getMeta(IMPORT) !== null) this.host.deleteMeta(IMPORT);
  }

  // ------------------------------------------------------------------ the operator (§5.4, §10)

  /** The binding of an index, by the names `GET due` lists. */
  private at(table: string, index: string): BindingState | undefined {
    return this.byTable.get(table)?.find((st) => st.b.index === index);
  }

  /** `GET due`. */
  list(now: number): DueListed[] {
    return this.inspect().map((d, i) => {
      const { b } = this.states[i]!;
      return this.host.indexReady(b.table, b.index) ? { ...d, dueNow: this.store.countDue(b, now), ready: true } : { ...d, next: null, dueNow: 0, ready: false };
    });
  }

  /** `GET due/parked`: up to `limit` parked rows after the id `cursor`, or null: no such binding. */
  parked(table: string, index: string, cursor: string | null, limit: number): DueParkedPage | null {
    const st = this.at(table, index);
    if (!st) return null;
    const rows = this.store.parked(st.b, cursor, limit + 1, this.host.indexReady(table, index));
    const more = rows.length > limit;
    if (more) rows.pop();
    return { rows, cursor: more ? rows.at(-1)!.id : null };
  }

  /** `POST due/retry` (in a transaction): how many parked rows it gave back, or null: no such binding. The caller arms. */
  retry(table: string, index: string, ids: readonly string[] | null): number | null {
    const st = this.at(table, index);
    if (!st) return null;
    const n = this.store.unpark(st.b, ids).length;
    if (n) this.touched(st);
    return n;
  }

  /**
   * An admin edit of the row `edited` from the Data Browser committed `changes` (in its transaction, §5.4): that row, if
   * **parked** and written, starts a new episode whatever field changed, because the operator fixed what its handler
   * choked on. A row a trigger wrote with it stays parked, and a retry or a lease stays, as for any other write
   * (`onChanges` has already applied the write rules).
   */
  operatorWrote(edited: { table: string; id: string }, changes: readonly RowChange[]): void {
    const { table, id } = edited;
    if (!changes.some((c) => c.table === table && c.id === id)) return;
    for (const st of this.byTable.get(table) ?? []) if (this.mayHaveEntries(st) && this.store.unpark(st.b, [id]).length) this.touched(st);
  }

  /** Parked rows per binding that has any (`due/arm`'s answer): the counts the arm has just read. */
  parkedCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const st of this.states) {
      const n = this.host.indexReady(st.b.table, st.b.index) ? this.next(st).parked : 0;
      if (n) out[st.b.key] = n;
    }
    return out;
  }

  // ------------------------------------------------------------------ `ember dev` (§10)

  private parkedNews(st: BindingState, ids: readonly string[], error: string): void {
    if (!ids.length || !this.host.dev()) return;
    const { table, index, fn } = st.b;
    const which = ids.length === 1 ? `row ${ids[0]} parked` : `${ids.length} rows parked (${ids.slice(0, 3).join(", ")}${ids.length > 3 ? ", ..." : ""})`;
    this.news.push(`due index ${table}.${index}: ${which} after its last attempt of ${fn}: ${error.split("\n")[0]}. Not delivered again until its due field changes or it is retried (dashboard, or ember due retry)`);
  }

  /** A batch delivered `ids` at `now`: counted in `ember dev` only. */
  private countRepeats(st: BindingState, ids: readonly string[], now: number): void {
    if (!this.host.dev()) return;
    if (this.repeats.size > REPEATS_ROWS) this.repeats.clear();
    for (const id of ids) {
      const k = `${st.b.key} ${id}`;
      const r = this.repeats.get(k);
      if (!r || now - r.since >= REPEATS_MS) this.repeats.set(k, { since: now, n: 1 });
      else if (++r.n === DUE_REPEATS + 1) {
        this.news.push(`due index ${st.b.table}.${st.b.index}: ${st.b.fn} got row ${id} more than ${DUE_REPEATS} times in a minute: it keeps moving the row to a time already due`);
      }
    }
  }

  /** Prints what committed transactions left to say. */
  tellDev(): void {
    if (!this.news.length || this.host.inTransaction()) return;
    const print = this.host.dev();
    for (const line of this.news.splice(0)) print?.(line);
  }

  /**
   * Prints a binding's next time when it appears or moves earlier (the cached minimum: no SQL), at most one line per
   * `DUE_NEXT_LINE_MS`; one held back is printed by a timer, if it still holds. A time already past is a drain, or a row
   * about to be delivered: nothing is said, and the next time after it is a new one.
   */
  private tellNext(st: BindingState, now: number): void {
    const at = st.cache?.at;
    if (at === undefined || (at !== null && at <= now)) return;
    let told = this.told.get(st);
    if (!told) this.told.set(st, (told = { at: null, printed: -Infinity }));
    // Halted: nothing will be delivered at that time, so once the halt ends it is a new one.
    const halted = st.cache!.parked >= DUE_PARKED_MAX;
    if (halted || at === null || (told.at !== null && told.at > now && at >= told.at)) {
      told.at = halted ? null : at;
      return;
    }
    const wait = told.printed + DUE_NEXT_LINE_MS - now;
    if (wait > 0) {
      told.timer ??= setTimeout(() => {
        told.timer = undefined;
        this.tellNext(st, Date.now());
      }, wait);
      return;
    }
    told.at = at;
    told.printed = now;
    const left = at - now;
    const [unit, ms] = left < 60_000 ? (["s", 1000] as const) : left < 3_600_000 ? (["min", 60_000] as const) : left < 86_400_000 ? (["h", 3_600_000] as const) : (["d", 86_400_000] as const);
    // Past what a Date holds (an app's "never"): the number, as `ember due ls`.
    const when = at <= 8.64e15 ? `${new Date(at).toISOString()} (in ${Math.max(1, Math.round(left / ms))} ${unit})` : String(at);
    this.host.dev()?.(`due index ${st.b.table}.${st.b.index}: next due ${when}`, true);
  }

  // ------------------------------------------------------------------ inspect (§10)

  inspect(): DueInspection[] {
    return this.states.map((st) => {
      const c = this.next(st);
      const n = this.store.counts(st.b);
      const deferred = Math.max(this.gateDeferral() ?? -Infinity, this.importDeferral() ?? -Infinity, this.pauseDeferral(st) ?? -Infinity);
      return {
        table: st.b.table,
        index: st.b.index,
        fn: st.b.fn,
        binding: st.b.key,
        next: c.at,
        retrying: n.retrying,
        leased: n.leased,
        parked: n.parked,
        halted: c.parked >= DUE_PARKED_MAX,
        deferredUntil: Number.isFinite(deferred) ? deferred : null,
        ...st.counters,
      };
    });
  }
}
