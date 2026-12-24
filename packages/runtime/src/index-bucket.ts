// An index bucket, `_dir:gidx:<b>` (docs/design/routing.md §3.2, #248): one of the N objects that hold the entries of the
// global indexes. The protocol is `GidxBucket` (packages/server/src/gidx.ts). This is its place in the runtime: the role at
// boot, the layout check on every call, the limits on the load, and the alarm that deletes what is void.
//
// Everything it holds can be sent again by the shards. So where a catalog bucket keeps what it finds, this one empties
// itself: after a transaction saved halfway, when an older runtime took the empty object for an app shard, and when its role is gone.

import { askProjectionBucket, DIR_PROTOCOL, GIDX_BUCKET_DDL, GidxBucket, PROJECTION_BUCKET_DDL, ProjectionBucket, q, type GidxLookup, type GidxMessage, type GidxReply, type HopAnswer, type HopNotice, type ProjectionCall, type ProjectionHopRow, type ProjectionPage, type ProjectionQuery, type ProjectionReply, type SqlDriver, type SqlRow } from "@freecorps/ember-server";
import { isSavedHalfway } from "@freecorps/ember-server/turn-guard";
import { DirectoryObject, dirNow, dirRandom, dirRoleText, refuse, type DirAnswer, type DirLayoutArgs, type DirRefusal } from "./directory.ts";
import { RateWindow } from "./directory-recovery.ts";
import { INDEX_SENDER } from "./index-sender.ts";
import type { ProjectionNoticeArgs, ProjectionPullArgs } from "./projection-puller.ts";

/**
 * What a bucket admits per second (§3.5): lookups and deliveries apart, so that strangers who drive lookups cannot keep the
 * shards from delivering. In units of work, since a bucket has one thread and a request can cost 100 times another.
 * `upserts` and `reads` are those of the projections (docs/design/projections.md, #249), apart for the same reason, and `pulls` are the questions of
 * `global:main`: an app's lists hold back neither its tables nor a `forget`.
 */
export const GIDX_LIMITS = { lookups: 400, deliveries: 500, upserts: 400, reads: 200, pulls: 200 } as const;
/** A lookup beyond its first unit, known once it ran: a shard with many void entries of the key costs rows, not sources. */
const lookupUnits = (w: { sources: number; rowsRead: number }): number => Math.floor(w.sources / 10 + w.rowsRead / 1000);
/** The same for a read of projections: while a new `version` builds, a list passes the rows of the old one. */
const readUnits = (w: { sent: number; rowsRead: number }): number => Math.floor(w.sent / 25 + w.rowsRead / 1000);
const deliveryUnits = (calls: ReadonlyArray<{ pairs: readonly unknown[] }>): number => Math.max(1, Math.ceil(calls.reduce((n, c) => n + c.pairs.length, 0) / 50 + calls.length / 8));
/**
 * After a delivery that was shed, or refused as `old` or `secret`, the indexes it named are not complete for this long: that
 * delivery may have been the first news of a backlog, and by then the shard has tried again (§3.5): it waits at most `retryMs`, a shard
 * that is killed just then another `fallbackMs`, then at most a time-out for a slot, and the call is over after another. The third is
 * for a late alarm.
 */
export const GIDX_SHED_MS = INDEX_SENDER.retryMs + INDEX_SENDER.fallbackMs + 3 * INDEX_SENDER.timeoutMs;
/** The time is stored, this much later than it has to be, so that a bucket which sheds much writes once in so long. */
export const GIDX_SHED_STEP_MS = 30_000;
/** Rows per alarm turn of a sweep or a removal. */
const WORK_ROWS = 1000;
/** Shards of each kind that a bucket names in `inspect`, as the indexes' `holding`. */
const STANDING_NAMED = 6;

/** What the CLI tells a bucket (§3.7, §3.8). Answers as `GidxBucket`'s methods do. */
export type GidxOp =
  | { op: "announce"; index: string; build: number; check: string; since: number }
  | { op: "ready"; index: string; build: number; inc: string; check: string }
  | { op: "withdraw"; index: string; upTo: number }
  | { op: "remove"; index: string; upTo: number }
  /** From the indexes, and from every projection that the bucket knows. */
  | { op: "forget"; shard: string }
  /** `version`: of a projection, whose answer also has some of the shards without a row of it, and some that keep one while their `map` fails (`standing`). */
  | { op: "inspect"; index: string; version?: number }
  | { op: "known"; shard: string };

/** The operations that write nothing, so a bucket needs no open layout for them, and keeps none. */
export const readsOnly = (o: { op: string }): boolean => o.op === "inspect" || o.op === "known";

export type GidxOpAnswer = boolean | ReturnType<GidxBucket["announce"]> | (ReturnType<GidxBucket["inspect"]> & Partial<ReturnType<ProjectionBucket["standing"]>>) | null;

export type GidxReceiveArgs = DirLayoutArgs & { calls: GidxMessage[] };
export type GidxLookupArgs = DirLayoutArgs & GidxLookup;
export type GidxManageArgs = DirLayoutArgs & { ops: GidxOp[] };
/** A shard's rows of its projections that are due, all of this bucket. */
export type ProjectionReceiveArgs = DirLayoutArgs & { shard: string; calls: ProjectionCall[] };
export type ProjectionReadArgs = DirLayoutArgs & { q: ProjectionQuery };

/**
 * Whether the object has to be emptied before it takes its role, and why. "app": it holds a row, a file or a job, so it stays
 * the app shard that an older runtime made of it, and every call of the directory is refused (as for a catalog bucket). What
 * such a runtime writes by itself is no data: its own tables (`_ember_*`) and those of a full-text index.
 */
export function indexBucketState(driver: SqlDriver, persisted: boolean): "ok" | "halfway" | "older-runtime" | "app" {
  if (persisted) return isSavedHalfway({ exec: (sql) => ({ toArray: () => driver.exec(sql).rows }) }) ? "halfway" : "ok";
  const tables = driver.exec("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").rows.map((r) => ({ name: String(r.name), virtual: /^CREATE VIRTUAL/i.test(String(r.sql)) }));
  if (!tables.length) return "ok";
  const derived = new Set(tables.filter((t) => t.virtual).flatMap((t) => [t.name, ...["data", "idx", "docsize", "config", "content"].map((x) => `${t.name}_${x}`)]));
  const holds = tables.some(({ name }) => !name.startsWith("_ember_") && !derived.has(name) && driver.exec(`SELECT 1 FROM ${q(name)} LIMIT 1`).rows.length > 0);
  return holds ? "app" : "older-runtime";
}

/** The guarded storage as `GidxBucket` reads it: BLOBs as `Uint8Array`. */
const driverOf = (db: DirectoryObject["db"]): SqlDriver => ({
  exec: (sql, ...params) => {
    const cursor = db.sql.exec(sql, ...(params as SqlStorageValue[]));
    const rows = cursor.toArray().map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof ArrayBuffer ? new Uint8Array(v) : v])) as SqlRow);
    return { rows, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten };
  },
  transaction: (fn) => db.transaction(fn),
});

export class IndexBucket extends DirectoryObject {
  private readonly gidx: GidxBucket;
  private readonly projections: ProjectionBucket;
  private readonly lookups = new RateWindow();
  private readonly deliveries = new RateWindow();
  private readonly upserts = new RateWindow();
  private readonly reads = new RateWindow();
  private readonly pulls = new RateWindow();

  constructor(storage: DurableObjectStorage, role: { kind: "gidx"; b: number }, persisted: boolean) {
    super(storage, role, persisted);
    this.firstTransaction([...GIDX_BUCKET_DDL, ...PROJECTION_BUCKET_DDL]);
    // A bucket from before the projections has none of these, and gets them together too. Only then: a transaction with a `CREATE` costs the guard's two rows.
    if (persisted && this.db.sql.exec("SELECT 1 FROM sqlite_master WHERE name GLOB '_ember_proj*'").toArray().length < PROJECTION_BUCKET_DDL.length) {
      this.db.transaction(() => {
        for (const s of PROJECTION_BUCKET_DDL) this.db.sql.exec(s);
      });
    }
    const driver = driverOf(this.db);
    this.gidx = new GidxBucket(driver, undefined, () => this.armNext());
    this.projections = new ProjectionBucket(driver, this.gidx, () => this.armNext());
  }

  /** When the alarm has work (null: none). At boot the platform may have given up on it. */
  nextAt(): number | null {
    const at = [this.gidx.nextAt(), this.projections.nextAt(dirNow()), this.projections.feed.nextAt()].filter((x) => x !== null);
    return at.length ? Math.min(...at) : null;
  }

  /** The one alarm, at the earliest of what is owed: a pass that waits must not postpone a removal. */
  private armNext(at = this.nextAt()): void {
    if (at !== null) this.arm(at);
  }

  private check(a: DirLayoutArgs): DirRefusal | null {
    return this.refuseArgs(a, (this.role as { b: number }).b) ?? this.refuseLayout(a);
  }

  /** The first call that writes gives the bucket its layout: it has no first contact with the root (§3.2). */
  private write<T>(a: DirLayoutArgs, fn: () => T): T {
    return this.db.transaction(() => {
      if (!this.record()) this.setMeta("dir_layout", JSON.stringify({ layout: "buckets", n: a.n, incarnation: a.incarnation }));
      return fn();
    });
  }

  private busy(what: keyof typeof GIDX_LIMITS, units: number): DirRefusal | null {
    const wait = this[what].admit(GIDX_LIMITS[what], dirNow(), dirRandom(), units);
    return wait === null ? null : { ...refuse("DirectoryBusy", what, `${dirRoleText(this.role)} is above its ${GIDX_LIMITS[what]} units of ${what} per second; retry in ${wait} ms`), retryAfterMs: wait };
  }

  /** A shard's calls to this bucket, of all its indexes: applied and answered one by one, saved together (§3.3). */
  receive(a: GidxReceiveArgs): DirAnswer<{ replies: GidxReply[] }> {
    const bad = this.check(a);
    if (bad) return bad;
    // Checked before it is charged: the sender bounds a request (`GIDX_BATCH` pairs a call, one call a lane), and shedding by `rate() + units` would make a shard with a backlog wait the longest.
    const busy = this.busy("deliveries", deliveryUnits(a.calls));
    if (busy) {
      this.missed(a.calls);
      return busy;
    }
    const replies = this.write(a, () => a.calls.map((c) => this.gidx.receive(c)));
    // A shard of a version from before the index was removed, or with another secret, while lookups come from the right one.
    this.missed(a.calls.filter((_, i) => ((r) => !r.ok && (r.why === "old" || r.why === "secret"))(replies[i]!)));
    return { ok: true, replies };
  }

  /** `calls` were refused: their indexes are not complete for a while. One statement each, and rarely one that writes. */
  private missed(calls: readonly GidxMessage[]): void {
    for (const index of new Set(calls.map((c) => c.index))) this.gidx.refused(index, dirNow() + GIDX_SHED_MS, GIDX_SHED_STEP_MS);
  }

  lookup(a: GidxLookupArgs): DirAnswer<Omit<ReturnType<GidxBucket["lookup"]>, "work">> {
    const bad = this.check(a) ?? this.busy("lookups", 1);
    if (bad) return bad;
    const { work, ...r } = this.gidx.lookup(a, dirNow());
    this.lookups.charge(lookupUnits(work));
    return { ok: true, ...r };
  }

  /** A shard's rows (docs/design/projections.md §2), saved together. One that is shed is sent again, and is only late: `complete` does not speak of that. */
  receiveRows(a: ProjectionReceiveArgs): DirAnswer<{ replies: ProjectionReply[] }> {
    const bad = this.check(a) ?? this.busy("upserts", Math.max(1, Math.ceil(a.calls.length / 4)));
    return bad ?? { ok: true, replies: this.write(a, () => a.calls.map((c) => this.projections.receive({ ...c, shard: a.shard }, dirNow()))) };
  }

  readRows(a: ProjectionReadArgs): DirAnswer<ProjectionPage> {
    const bad = this.check(a) ?? this.busy("reads", 1);
    if (bad) return bad;
    const before = this.projections.rowsRead;
    const page = askProjectionBucket(this.projections, a.q, dirNow());
    this.reads.charge(readUnits({ sent: page.rows.length, rowsRead: this.projections.rowsRead - before }));
    return { ok: true, ...page };
  }

  /** `global:main`'s question about a projection with a named target (docs/design/projections.md §2.1). It is a receipt too, so it writes. */
  pull(a: ProjectionPullArgs): DirAnswer<{ answer: HopAnswer<ProjectionHopRow> }> {
    const bad = this.check(a) ?? this.busy("pulls", 1);
    if (bad) return bad;
    const before = this.projections.rowsRead;
    const answer = this.write(a, () => this.projections.hop(a, dirNow()));
    this.pulls.charge(readUnits({ sent: "over" in answer ? 0 : answer.rows.length, rowsRead: this.projections.rowsRead - before }));
    return { ok: true, answer };
  }

  /** In an alarm turn: the notice to `global:main` that is due, or null. It counts as given before it goes out. `given`: for `unfollowed`. */
  notice(): { args: ProjectionNoticeArgs; given: HopNotice[] } | null {
    const record = this.record();
    if (!record || (this.projections.feed.nextAt() ?? Infinity) > dirNow()) return null;
    const given = this.db.transaction(() => this.projections.feed.notice(dirNow()));
    return { args: { b: (this.role as { b: number }).b, p: DIR_PROTOCOL, n: record.n, incarnation: record.incarnation, projs: given.map((x) => x.proj) }, given };
  }

  /** `global:main` had no table for these when it answered their notice. */
  unfollowed(given: readonly HopNotice[]): void {
    if (given.length) this.db.transaction(() => given.forEach((x) => this.projections.feed.drop(x)));
  }

  /** The CLI's calls, saved together. `busy`: what was removed or forgotten is still being deleted, by the alarm; with no `ops` it only says that. */
  manage(a: GidxManageArgs): DirAnswer<{ answers: GidxOpAnswer[]; busy: boolean }> {
    const bad = this.check(a);
    if (bad) return bad;
    const run = (o: GidxOp): GidxOpAnswer => {
      if (o.op === "announce") return this.gidx.announce(o.index, o.build, o.check, o.since);
      if (o.op === "ready") return this.gidx.ready(o.index, o.build, o.inc, o.check);
      if (o.op === "forget") {
        const row = this.projections.forget(o.shard, dirNow());
        return this.gidx.forget(o.shard) || row;
      }
      if (o.op === "inspect") {
        const x = this.gidx.inspect(o.index);
        return x && o.version !== undefined ? { ...x, ...this.projections.standing(o.index, o.version, STANDING_NAMED) } : x;
      }
      if (o.op === "known") return this.gidx.known(o.shard) || this.projections.knows(o.shard);
      if (o.op === "withdraw") return this.gidx.withdraw(o.index, o.upTo);
      return this.gidx.remove(o.index, o.upTo);
    };
    // One that nobody wrote to keeps no layout because somebody looked.
    const answers = a.ops.some((o) => !readsOnly(o)) ? this.write(a, () => {
          const done = a.ops.map(run);
          this.projections.feed.owe(dirNow());
          // `ready` leaves the rows of shards that the build did not find, and only the indexes' own say so themselves.
          this.armNext();
          return done;
        }) : a.ops.map(run);
    return { ok: true, answers, busy: this.gidx.erasing() || (this.projections.nextAt(dirNow()) ?? Infinity) <= dirNow() };
  }

  /** The alarm: one page of what is void, and the next turn: at once while there is more. */
  work(): void {
    this.db.transaction(() => {
      this.gidx.work(WORK_ROWS);
      this.projections.work(WORK_ROWS, dirNow());
      this.armNext();
    });
  }
}
