// The harness's due turns (docs/design/due-indexes.md §7.4): what a shard's alarm does for `.due()` rows, over the same
// statements (`DueStore`), without what only a real alarm needs (the marker, the fallback, the caches). A turn runs one
// batch per binding with due rows, each in one transaction: the handler, the check of the rows it left due, a lease or
// a charge. A handler that throws is recorded (bisected, retried, parked), as in the runtime: `rows()` has its error.

import {
  DUE_PARKED_MAX,
  DueStore,
  dueBindingsOf,
  dueLeaseOf,
  errorInfo,
  SYSTEM_AUTH,
  type DueBinding,
  type DuePolicy,
  type Engine,
  type Job,
  type RowChange,
  type SchemaManifest,
  type SqlDriver,
  type Usage,
} from "@freecorps/ember-server";

/** The scheduler's defaults (the runtime's `scheduler` config): 1 s doubling up to 1 h, 5 attempts. */
const POLICY: DuePolicy = { backoff: (n) => Math.min(1_000 * 2 ** Math.max(0, n - 1), 3_600_000), maxAttempts: 5 };
/** What a gated shard waits before the next turn, as in the runtime. */
const GATE_RETRY_MS = 30_000;

/** A due row a delivery left behind: waiting for a retry, parked after its last attempt, or leased to a job. */
export type DueRow = {
  shard: string;
  table: string;
  index: string;
  id: string;
  state: "retry" | "parked" | "leased";
  /** Charged deliveries of this episode. */
  attempts: number;
  /** When it is delivered again (`retry`), else null. */
  nextAt: number | null;
  /** The last charge's reason: the handler's error, or `left due`. */
  lastError: string | null;
  /** The job holding it (`leased`), else null. */
  jobId: string | null;
};

type Host = {
  now(): number;
  /** The shards the test has used, in the order it first used them. */
  shards(): Iterable<string>;
  engine(shard: string): Engine;
  driver(shard: string): SqlDriver;
  /** Whether the shard may commit now (false: the catalog gate holds it, and the turn waits). */
  admitted(shard: string): boolean;
  committed(shard: string, r: { changes: readonly RowChange[]; scheduled: Job[]; cancelled: string[] }): void;
  used(usage: Usage | undefined): void;
};

type ShardState = { store: DueStore; gateUntil: number };

export class HarnessDue {
  private readonly bindings: DueBinding[];
  private readonly byKey: ReadonlyMap<string, DueBinding>;
  private readonly states = new Map<string, ShardState>();
  /** Bindings whose handler was seen moving a row to `Date.now()` (warned once each). */
  private readonly toRealNow = new Set<string>();

  constructor(
    manifest: SchemaManifest,
    private readonly host: Host,
  ) {
    this.bindings = dueBindingsOf(manifest);
    this.byKey = new Map(this.bindings.map((b) => [b.key, b]));
  }

  private state(shard: string): ShardState {
    let s = this.states.get(shard);
    if (!s) this.states.set(shard, (s = { store: new DueStore(this.host.driver(shard)), gateUntil: -Infinity }));
    return s;
  }

  /** The bindings of `shard` that can run, with their next due time; soonest first. */
  private open(shard: string): Array<{ b: DueBinding; at: number }> {
    const { store } = this.state(shard);
    const out: Array<{ b: DueBinding; at: number }> = [];
    for (const b of this.bindings) {
      if (!this.host.engine(shard).indexReady(b.table, b.index)) continue;
      const n = store.next(b);
      if (n.at !== null && n.parked < DUE_PARKED_MAX) out.push({ b, at: n.at });
    }
    return out.sort((x, y) => x.at - y.at);
  }

  /** The soonest turn over the test's shards (a shard's alarm: its bindings' next due times plus `coalesceMs`). */
  next(): { shard: string; at: number } | null {
    if (!this.bindings.length) return null;
    let best: { shard: string; at: number } | null = null;
    for (const shard of this.host.shards()) {
      const { gateUntil } = this.state(shard);
      for (const { b, at } of this.open(shard)) {
        const t = Math.max(at + b.coalesceMs, gateUntil);
        if (!best || t < best.at) best = { shard, at: t };
      }
    }
    return best;
  }

  /** One turn of `shard` at the harness clock: a batch of each binding with due rows. Returns how many batches ran. */
  turn(shard: string): number {
    const t = this.host.now();
    const ready = this.open(shard).filter((x) => x.at <= t);
    if (!ready.length) return 0;
    const st = this.state(shard);
    if (!this.host.admitted(shard)) {
      st.gateUntil = t + GATE_RETRY_MS;
      return 0;
    }
    st.gateUntil = -Infinity;
    let n = 0;
    for (const { b } of ready) if (this.batch(shard, st.store, b, t)) n++;
    return n;
  }

  private batch(shard: string, store: DueStore, b: DueBinding, t: number): boolean {
    const driver = this.host.driver(shard);
    const ids = store.select(b, t, b.batch);
    if (!ids.length) {
      driver.transaction(() => store.cleanup(b));
      return false;
    }
    let ran: string[] = [];
    try {
      const done = driver.transaction(() => {
        const now = this.host.now();
        ran = store.selectable(b, ids, now);
        const real = Date.now();
        if (!ran.length) return null;
        const [r] = this.host.engine(shard).runMutationBatch([{ name: b.fn, args: { ids: ran, now }, ctx: SYSTEM_AUTH }]);
        if (!r) throw new Error("engine returned no result");
        if (!r.ok) throw new Thrown(`${r.error.code}: ${r.error.message}`);
        const lease = dueLeaseOf(r.value, r.scheduled);
        // `now` or later: a handler that moves its rows to the present while an outside clock moves leaves them due.
        store.postCheck(b, ran, now, Math.max(now, this.host.now()), lease, POLICY);
        this.warnRealNow(b, ran, r.changes, now, real);
        this.writes(store, r.changes, { key: b.key, ids: new Set(ran) });
        return { changes: r.changes, scheduled: r.scheduled, cancelled: r.cancelled ?? [], usage: r.usage };
      });
      if (!done) return false;
      this.host.used(done.usage);
      this.host.committed(shard, done);
    } catch (e) {
      // Undone, `_ember_due` included (it may have been created in there).
      store.reset();
      const info = errorInfo(e);
      const error = e instanceof Thrown ? e.message : `${info.code}: ${info.message}`;
      driver.transaction(() => store.recordThrown(b, ran, this.host.now(), error, POLICY));
    }
    return true;
  }

  /**
   * A handler that moves a row to `Date.now()` leaves it due in a shard, where that is `now` (§2.3), and it parks after
   * its attempts. Here the test's clock stands apart from the host's, so the row may look rescheduled: said once.
   */
  private warnRealNow(b: DueBinding, ran: readonly string[], changes: readonly RowChange[], now: number, real: number): void {
    if (b.after > 0 || this.toRealNow.has(b.key)) return;
    const end = Date.now();
    for (const c of changes) {
      const at = c.table === b.table && ran.includes(c.id) ? (c.after as Record<string, unknown> | null)?.[b.field] : undefined;
      if (typeof at !== "number" || at <= now || at < real || at > end) continue;
      this.toRealNow.add(b.key);
      console.warn(`emberTest: ${b.fn} moved a due row's ${b.field} to Date.now(). In a shard that is the present: the row is left due, retried and parked. Use the handler's now, plus a delay.`);
      return;
    }
  }

  /** A commit's changes: a write of a row's due or `where` fields, or its deletion, ends its episode (§5.4). */
  private writes(store: DueStore, changes: readonly RowChange[], running?: { key: string; ids: ReadonlySet<string> }): void {
    if (!store.hasTable()) return;
    for (const c of changes) {
      for (const b of this.bindings) if (b.table === c.table && !(running?.key === b.key && running.ids.has(c.id))) store.onWrite(b, c, true);
    }
  }

  onChanges(shard: string, changes: readonly RowChange[]): void {
    if (!this.bindings.length || !changes.length) return;
    const { store } = this.state(shard);
    this.host.driver(shard).transaction(() => this.writes(store, changes));
  }

  /** A job ended (success, failure, cancel): the rows it leased are released, those still due charged (§8.2). */
  jobEnded(shard: string, jobId: string): void {
    if (!this.bindings.length) return;
    const { store } = this.state(shard);
    if (store.hasTable()) this.host.driver(shard).transaction(() => store.release(jobId, this.byKey, this.host.now(), POLICY));
  }

  rows(only?: string): DueRow[] {
    const out: DueRow[] = [];
    if (!this.bindings.length) return out;
    for (const shard of this.host.shards()) {
      if (only !== undefined && shard !== only) continue;
      const { store } = this.state(shard);
      for (const b of this.bindings) {
        for (const e of store.entries(b).values()) {
          out.push({ shard, table: b.table, index: b.index, id: e.id, state: e.state, attempts: e.attempts, nextAt: e.state === "retry" ? e.nextAt : null, lastError: e.lastError, jobId: e.jobId });
        }
      }
    }
    return out;
  }
}

/** The handler's own failure, as the runtime records it. */
class Thrown extends Error {}
