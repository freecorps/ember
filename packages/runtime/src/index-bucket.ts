// An index bucket, `_dir:gidx:<b>` (docs/design/routing.md §3.2, #248): one of the N objects that hold the entries of the
// global indexes. The protocol is `GidxBucket` (packages/server/src/gidx.ts). This is its place in the runtime: the role at
// boot, the layout check on every call, the limits on the load, and the alarm that deletes what is void.
//
// Everything it holds can be sent again by the shards. So where a catalog bucket keeps what it finds, this one empties
// itself: after a transaction saved halfway, when an older runtime took the empty object for an app shard, and when its role is gone.

import { GIDX_BUCKET_DDL, GidxBucket, q, type GidxLookup, type GidxMessage, type GidxReply, type SqlDriver, type SqlRow } from "@freecorps/ember-server";
import { isSavedHalfway } from "@freecorps/ember-server/turn-guard";
import { DirectoryObject, dirNow, dirRandom, dirRoleText, refuse, type DirAnswer, type DirLayoutArgs, type DirRefusal } from "./directory.ts";
import { RateWindow } from "./directory-recovery.ts";
import { INDEX_SENDER } from "./index-sender.ts";

/**
 * What a bucket admits per second (§3.5): lookups and deliveries apart, so that strangers who drive lookups cannot keep the
 * shards from delivering. In units of work, since a bucket has one thread and a request can cost 100 times another.
 */
export const GIDX_LIMITS = { lookups: 400, deliveries: 500 } as const;
/** A lookup beyond its first unit, known once it ran: a shard with many void entries of the key costs rows, not sources. */
const lookupUnits = (w: { sources: number; rowsRead: number }): number => Math.floor(w.sources / 10 + w.rowsRead / 1000);
const deliveryUnits = (calls: ReadonlyArray<{ pairs: readonly unknown[] }>): number => Math.max(1, Math.ceil(calls.reduce((n, c) => n + c.pairs.length, 0) / 50 + calls.length / 8));
/**
 * After a delivery that was shed, or refused as `old`, the indexes it named are not complete for this long: that delivery may
 * have been the first news of a backlog, and by then the shard has tried again (§3.5): it waits at most `retryMs`, then at most
 * a time-out for a slot, and the call is over after another. The third is for a late alarm.
 */
export const GIDX_SHED_MS = INDEX_SENDER.retryMs + 3 * INDEX_SENDER.timeoutMs;
/** Rows per alarm turn of a sweep or a removal. */
const WORK_ROWS = 1000;

/** What the CLI tells a bucket (§3.7, §3.8). Answers as `GidxBucket`'s methods do. */
export type GidxOp =
  | { op: "announce"; index: string; build: number; since: number }
  | { op: "ready"; index: string; build: number; inc: string; check: string }
  | { op: "withdraw"; index: string }
  | { op: "remove"; index: string; upTo: number }
  | { op: "forget"; shard: string };

export type GidxOpAnswer = boolean | ReturnType<GidxBucket["announce"]>;

export type GidxReceiveArgs = DirLayoutArgs & { calls: GidxMessage[] };
export type GidxLookupArgs = DirLayoutArgs & GidxLookup;
export type GidxManageArgs = DirLayoutArgs & { ops: GidxOp[] };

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
  private readonly lookups = new RateWindow();
  private readonly deliveries = new RateWindow();
  /** Per index: until when a delivery that it did not take keeps it from being complete. In memory: after a restart the next one tells it again. */
  private readonly shed = new Map<string, number>();

  constructor(storage: DurableObjectStorage, role: { kind: "gidx"; b: number }, persisted: boolean) {
    super(storage, role, persisted);
    this.firstTransaction(GIDX_BUCKET_DDL);
    this.gidx = new GidxBucket(driverOf(this.db), undefined, () => this.armNext());
  }

  /** When the alarm has work (null: none). At boot the platform may have given up on it. */
  nextAt(): number | null {
    return this.gidx.nextAt();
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
    const busy = this.busy("deliveries", deliveryUnits(a.calls));
    const missed = (index: string) => void this.shed.set(index, dirNow() + GIDX_SHED_MS);
    if (busy) {
      for (const c of a.calls) missed(c.index);
      return busy;
    }
    const replies = this.write(a, () => a.calls.map((c) => this.gidx.receive(c)));
    // A shard of a version from before the index was removed, while lookups come from the one after.
    replies.forEach((r, i) => !r.ok && r.why === "old" && missed(a.calls[i]!.index));
    return { ok: true, replies };
  }

  lookup(a: GidxLookupArgs): DirAnswer<Omit<ReturnType<GidxBucket["lookup"]>, "work">> {
    const bad = this.check(a) ?? this.busy("lookups", 1);
    if (bad) return bad;
    const { work, ...r } = this.gidx.lookup(a);
    this.lookups.charge(lookupUnits(work));
    return { ok: true, ...r, complete: r.complete && !((this.shed.get(a.index) ?? 0) > dirNow()) };
  }

  /** The CLI's calls, saved together. `busy`: what was removed or forgotten is still being deleted, by the alarm; with no `ops` it only says that. */
  manage(a: GidxManageArgs): DirAnswer<{ answers: GidxOpAnswer[]; busy: boolean }> {
    const bad = this.check(a);
    if (bad) return bad;
    const run = (o: GidxOp): GidxOpAnswer => {
      if (o.op === "announce") return this.gidx.announce(o.index, o.build, o.since);
      if (o.op === "ready") return this.gidx.ready(o.index, o.build, o.inc, o.check);
      if (o.op === "forget") return this.gidx.forget(o.shard);
      if (o.op === "remove") return this.gidx.remove(o.index, o.upTo);
      this.gidx.withdraw(o.index);
      return true;
    };
    const answers = a.ops.length ? this.write(a, () => a.ops.map(run)) : [];
    return { ok: true, answers, busy: this.gidx.erasing() };
  }

  /** The alarm: one page of what is void, and the next turn: at once while there is more. */
  work(): void {
    this.db.transaction(() => this.armNext(this.gidx.work(WORK_ROWS)));
  }
}
