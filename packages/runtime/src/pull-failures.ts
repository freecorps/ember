// A target of the pull layout that cannot apply what `global:main` publishes (#812): what the shard keeps of it, and where an operator sees it.
//
// - **In the shard** (`pull_fail` in its meta): since when, how often, the last error, and the switch that failed or runs now. The last is on
//   disk before the switch begins, so one that ends with the object killed (its memory, its CPU time) is known to the next instance.
// - **In the replicas bucket** one small object per failing shard, `rep/v1/failed/<kind>/<hash of the name>.json`, written by the shard and deleted by
//   it once it has applied. `GET /api/_ember/replicas` lists them (`failingTargets`), so nothing asks `global:main` or the shards. One that its shard
//   does not write again (erased, or asked for by nobody) is deleted by `global:main`'s hourly turn (`sweepFailed`).
//
// While all is well nothing is written, but for a switch (one row before it and its deletion after it).
import { errorInfo, replicatedGroupOf, sha256Hex, type SchemaManifest } from "@freecorps/ember-server";
import { PUBLISH_PREFIX, type Lineage, type ReplicaBucket } from "./replicated-publish.ts";
import { withTimeout } from "./replicated-pull.ts";

export const FAILED_PREFIX = `${PUBLISH_PREFIX}failed/`;
/** The object of a shard that goes on failing is written again at most this often. */
export const MARK_EVERY_MS = 10 * 60_000;
/** A read of R2 that fails says nothing about this shard: only so many in a row are a failure to be told. */
export const READS_BEFORE_MARK = 3;
/** The longest wait between two tries of one switch by the same code. */
export const SWITCH_WAIT_MAX_MS = 60 * 60_000;
/** An object that was not written again for this long is deleted: many times `MARK_EVERY_MS` and `SWITCH_WAIT_MAX_MS`, so of a shard that still tries there is always one. */
export const FAILED_KEEP_MS = 24 * 60 * 60_000;
/** Pages of 1,000 that one sweep reads at most. */
const SWEEP_PAGES = 50;
/** The names the status gives, of the failing shards that it counts (one page of the bucket's list). */
export const FAILING_LISTED = 50;
const MESSAGE_MAX = 500;
const BUCKET_TIMEOUT_MS = 5_000;

export type FailingTarget = {
  shard: string;
  error: { code: string; message: string };
  /** The first failure since the shard last had all, and the last one when this was written. */
  since: number;
  at: number;
  failures: number;
  /** What it holds (null: no copy) and what it cannot apply. */
  held: { tl: Lineage; seq: number } | null;
  wants: { tl: Lineage; seq: number } | null;
  /** A switch that failed is not tried again before this, but for something new to apply or another version of the code. */
  nextAt: number | null;
};

/** What a switch is about to apply: the snapshot (`switchKey`) and the seq of the last delta after it. */
export type SwitchPlan = { key: string; to: number };
type Run = SwitchPlan & { code: string; at: number };
/** A switch that failed. `killed`: the object ended in it, so it is the size that failed and not a row. */
type Switch = Run & { tries: number; killed?: true };
type Kept = {
  since: number;
  at: number;
  failures: number;
  /** `read`: no refusal, but reads that failed (`failures` counts those of the kind that is here). */
  error?: { code: string; message: string; read?: true };
  /** The last switch that failed, and the one that runs now (or in which the object was killed). */
  sw?: Switch;
  run?: Run;
  /** When the object was last written: there may be one. */
  marked?: number;
  /** A write of the object has no answer: it may still land, after a deletion. */
  late?: true;
  /** All was applied since, and the object is still to be deleted. */
  over?: true;
};
export type PullContext = { held: FailingTarget["held"]; wants: FailingTarget["wants"] };

export interface PullFailuresHost {
  shard: string;
  /** The code that runs: another one may apply what this one cannot. */
  code: string;
  bucket: Pick<ReplicaBucket, "put" | "delete">;
  read(): string | null;
  /** (null: delete.) */
  write(v: string | null): void;
  sync(): Promise<void>;
}

const switchWait = (tries: number): number => Math.min(SWITCH_WAIT_MAX_MS, 1_000 * 2 ** Math.max(0, tries - 1));
const bounded = <T>(p: Promise<T>): Promise<T> => withTimeout(p, BUCKET_TIMEOUT_MS, "a request to R2");
/** The errors whose text is the runtime's own, about the row it could not write (it names tables, fields and ids). A trigger's may hold any of the app's data. */
const OWN_TEXT = /^(?:ValidationError|DocumentTooLarge|DocumentExists|SchemaError|TooMany\w+|TriggerLoop)$/;
const told = (e: { code: string; message?: string | undefined; kind?: unknown }): { code: string; message: string } => ({
  code: e.code.slice(0, 100),
  message: e.kind !== "app" && OWN_TEXT.test(e.code) ? (e.message ?? "").slice(0, MESSAGE_MAX) : "the error is not the runtime's own: its text is in the shard's log",
});
const failedKey = (shard: string): string => `${FAILED_PREFIX}${shard.slice(0, shard.indexOf(":"))}/${sha256Hex(shard)}.json`;

export class PullFailures {
  private kept: Kept | null | undefined;

  constructor(private readonly host: PullFailuresHost) {}

  /** What an instance before this one was killed in, told once: a switch that began and has no end. */
  interrupted(now: number): Error | null {
    if (this.kept !== undefined) return null;
    const v = this.host.read();
    const k = (this.kept = v === null ? null : (JSON.parse(v) as Kept));
    if (!k?.run) return null;
    // Another version was deployed: that, too, ends an instance.
    if (k.run.code !== this.host.code) {
      this.undone();
      return null;
    }
    const e = { code: "SwitchInterrupted", message: "the object was killed or restarted while it put a snapshot in place of its copy (its memory or its CPU time, if this goes on)" };
    this.count(e, now, { ...this.failed(k.run), killed: true });
    return new Error(`replicated tables: ${e.message}`);
  }

  /** The row was written by another hand (`PULL_FAIL_AFTER_RESTORE`). */
  reread(): void {
    this.kept = undefined;
  }

  /**
   * Until when a switch waits, after it failed under this code; null: it may run. A delta may carry the row that was refused, corrected, so after a
   * refusal something new to apply ends the wait; after a kill only another snapshot does, or an app that goes on writing would kill it each time.
   */
  waits({ key, to }: SwitchPlan, now: number): number | null {
    const sw = this.same(key);
    // (A time to come: the clock was set back.)
    if (!sw || sw.at > now || (!sw.killed && sw.to !== to)) return null;
    const until = sw.at + switchWait(sw.tries);
    return until > now ? until : null;
  }

  /** A switch begins: on disk when this resolves. */
  async begin(plan: SwitchPlan, now: number): Promise<void> {
    this.save({ ...(this.kept && !this.kept.over ? this.kept : { since: now, at: now, failures: 0, ...this.mark() }), run: { ...plan, code: this.host.code, at: now } });
    await this.host.sync();
  }

  /** The switch ended without a verdict on it (R2 did not give an object, the shard could not commit yet, or the plan was stale): as if it had not begun. */
  undone(): void {
    if (!this.kept?.run) return;
    const { run: _, ...k } = this.kept;
    this.save(k.failures || k.marked !== undefined ? k : null);
  }

  /** The applier refused: failures in a row are counted here, over restarts. `switched`: the snapshot was in, and a delta after it was not. */
  async refused(e: { code: string; message?: string; kind?: unknown }, now: number, c: PullContext, switched: boolean): Promise<void> {
    const run = this.kept?.run;
    this.count(told(e), now, run && !switched ? { ...this.failed(run), at: now } : undefined);
    await this.tell(now, c);
  }

  /** The `n`th check in a row without a verdict: a read of R2 failed, or the shard could not commit. It takes the place of no refusal. */
  async unread(e: unknown, n: number, now: number, c: PullContext): Promise<void> {
    const k = this.kept;
    if (n < READS_BEFORE_MARK || (k && !k.over && k.error && !k.error.read) || !this.due(now)) return;
    const { code, message } = errorInfo(e);
    this.count({ code, message: message.slice(0, MESSAGE_MAX), read: true }, now, undefined, k?.failures ? 1 : n);
    await this.tell(now, c);
  }

  /** The object may be written: it was not a short time ago. (A time to come: the clock was set back.) */
  private due(now: number): boolean {
    const at = this.kept?.over ? undefined : this.kept?.marked;
    return at === undefined || at > now || now - at >= MARK_EVERY_MS;
  }

  /** The shard has read what it is to apply, and does not know yet how that ends: a refusal is told again, a read that failed is not. */
  async still(now: number, c: PullContext): Promise<void> {
    if (!this.kept?.error?.read) await this.tell(now, c);
  }

  /** The object says what this shard keeps, unless it was written a short time ago. */
  private async tell(now: number, c: PullContext): Promise<void> {
    const k = this.kept;
    if (!k?.error || !this.due(now)) return;
    // Before the write: one whose answer is lost, or that the object dies in, may be there or land later.
    this.save({ ...k, marked: now, late: true });
    const { shard } = this.host;
    const { code, message } = k.error;
    const body: FailingTarget = { shard, error: { code, message }, since: k.since, at: k.at, failures: k.failures, held: c.held, wants: c.wants, nextAt: k.sw ? k.sw.at + switchWait(k.sw.tries) : null };
    try {
      await bounded(this.host.bucket.put(failedKey(shard), JSON.stringify(body)));
    } catch (e) {
      console.error("ember: replicated tables: this shard could not write its failure to R2 (written again later)", e);
      return;
    }
    // (Not after a restore that came meanwhile, `reread`.)
    if (this.kept?.marked === now) {
      const { late: _, ...rest } = this.kept;
      this.save(rest);
    }
  }

  /** The shard has all that is published. */
  async applied(): Promise<void> {
    const k = this.kept;
    if (!k) return;
    if (k.marked !== undefined) {
      const again: Kept = { since: 0, at: 0, failures: 0, marked: k.marked, over: true };
      try {
        await bounded(this.host.bucket.delete(failedKey(this.host.shard)));
      } catch {
        // The next check does it.
        if (!k.over) this.save(k.late ? { ...again, late: true } : again);
        return;
      }
      // The next check, `staleness` later, deletes what landed since.
      if (k.late) return this.save(again);
    }
    this.save(null);
  }

  private same(key: string): Switch | null {
    const sw = this.kept?.sw;
    return sw && sw.key === key && sw.code === this.host.code ? sw : null;
  }

  /** `run` as a switch that failed, once more than the last time. */
  private failed(run: Run): Switch {
    return { ...run, tries: (this.same(run.key)?.tries ?? 0) + 1 };
  }

  /** What a new state keeps of the one before: that there may be an object. */
  private mark(): Pick<Kept, "marked" | "late"> {
    const k = this.kept;
    return k?.marked === undefined ? {} : { marked: 0, ...(k.late ? { late: true } : {}) };
  }

  private count(error: NonNullable<Kept["error"]>, now: number, sw: Switch | undefined, n = 1): void {
    const { sw: _, run: __, ...k }: Partial<Kept> & Pick<Kept, "since" | "failures"> = this.kept && !this.kept.over && this.kept.failures ? this.kept : { since: now, failures: 0, ...this.mark() };
    this.save({ ...k, at: now, failures: (!k.error?.read === !error.read ? k.failures : 0) + n, error, ...(sw ? { sw } : {}) });
  }

  private save(k: Kept | null): void {
    this.kept = k;
    try {
      this.host.write(k && JSON.stringify(k));
    } catch (e) {
      // (A full database.) The checks go on by what this instance knows.
      console.error("ember: replicated tables: this shard could not keep the state of its failed pulls", e);
    }
  }
}

/** The shard's meta key. */
export const PULL_FAIL_META = "pull_fail";
/** What a shard writes there after a restore: the state it brings back may know nothing of the object that this shard wrote since. */
export const PULL_FAIL_AFTER_RESTORE = JSON.stringify({ since: 0, at: 0, failures: 0, marked: 0, over: true } satisfies Kept);

export type FailingTargets = { count: number; /** There are more than `count`. */ more: boolean; shards: FailingTarget[] } | { error: string };

/** The shards that say they cannot apply: `shard`'s alone, or how many and the first `FAILING_LISTED`. */
export async function failingTargets(bucket: R2Bucket, m: Pick<SchemaManifest, "tables">, shard?: string): Promise<FailingTargets> {
  const get = async (key: string): Promise<FailingTarget | null> => {
    const o = await bounded(bucket.get(key));
    const x = o ? await bounded(o.json<FailingTarget>()) : null;
    if (x && (typeof x.shard !== "string" || typeof x.error?.message !== "string")) throw new Error("replicated tables: what a failing shard wrote cannot be read");
    return x;
  };
  try {
    if (shard !== undefined) {
      const x = await get(failedKey(shard));
      return { count: x ? 1 : 0, more: false, shards: x ? [x] : [] };
    }
    // One of a kind that receives no replicated table now has nothing to apply, and does not look any more: only the others are listed.
    const kinds = (await bounded(bucket.list({ prefix: FAILED_PREFIX, delimiter: "/" }))).delimitedPrefixes.filter((p) => replicatedGroupOf(m, p.slice(FAILED_PREFIX.length, -1)) !== null);
    const pages = await Promise.all(kinds.map((prefix) => bounded(bucket.list({ prefix, limit: 1000 }))));
    // Of each kind in turn, so one with many hides no other. One that cannot be read hides no other either.
    const keys = pages.flatMap((p) => p.objects.map(({ key }, i) => ({ key, i }))).sort((a, b) => a.i - b.i);
    const shards = await Promise.all(keys.slice(0, FAILING_LISTED).map(({ key }) => get(key).catch(() => null)));
    return { count: keys.length, more: pages.some((p) => p.truncated), shards: shards.filter((x) => x !== null).sort((a, b) => a.since - b.since) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** `global:main`, hourly: deletes the objects of shards that did not write theirs again in `FAILED_KEEP_MS`. */
export async function sweepFailed(bucket: R2Bucket, now: number): Promise<void> {
  let cursor: string | undefined;
  for (let page = 0; page < SWEEP_PAGES; page++) {
    const p = await bounded(bucket.list({ prefix: FAILED_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) }));
    const old = p.objects.filter((o) => now - o.uploaded.getTime() > FAILED_KEEP_MS).map((o) => o.key);
    if (old.length) await bounded(bucket.delete(old));
    if (!p.truncated) return;
    cursor = p.cursor;
  }
}
