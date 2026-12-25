// A target of the pull layout that cannot apply what `global:main` publishes (#812): what the shard keeps of it, and where an operator sees it.
//
// - **In the shard** (`pull_fail` in its meta): since when, how often, the last error, and the switch that failed or runs now. The last is on
//   disk before the switch begins, so one that ends with the object killed (its memory, its CPU time) is known to the next instance.
// - **In the replicas bucket** one small object per failing shard, `rep/v1/failed/<kind>/<hash of the name>.json`, written by the shard and deleted by
//   it once it has applied. `GET /api/_ember/replicas` lists them (`failingTargets`), so nothing asks `global:main` or the shards.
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
  /** A switch that failed is not tried again before this, but for a new snapshot or another version of the code. */
  nextAt: number | null;
};

type Switch = { key: string; code: string; tries: number; at: number; running?: true };
type Kept = {
  since: number;
  at: number;
  failures: number;
  error?: { code: string; message: string };
  sw?: Switch;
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
const failedKey = (shard: string): string => `${FAILED_PREFIX}${shard.slice(0, shard.indexOf(":"))}/${sha256Hex(shard)}.json`;

export class PullFailures {
  private kept: Kept | null | undefined;

  constructor(private readonly host: PullFailuresHost) {}

  /** What an instance before this one was killed in, told once: a switch that began and has no end. */
  interrupted(now: number): Error | null {
    if (this.kept !== undefined) return null;
    const v = this.host.read();
    const k = (this.kept = v === null ? null : (JSON.parse(v) as Kept));
    if (!k?.sw?.running) return null;
    const { running: _, ...sw } = k.sw;
    // Another version was deployed: that, too, ends an instance.
    if (sw.code !== this.host.code) {
      this.save(k.failures || k.marked !== undefined ? { ...k, sw } : null);
      return null;
    }
    const e = { code: "SwitchInterrupted", message: "the object was killed or restarted while it put a snapshot in place of its copy (its memory or its CPU time, if this goes on)" };
    this.count(e, now, sw);
    return new Error(`replicated tables: ${e.message}`);
  }

  /** The row was written by another hand (`PULL_FAIL_AFTER_RESTORE`). */
  reread(): void {
    this.kept = undefined;
  }

  /** Until when the switch `key` waits, after it failed under this code; null: it may run. */
  waits(key: string, now: number): number | null {
    const sw = this.same(key);
    const until = sw ? sw.at + switchWait(sw.tries) : 0;
    return until > now ? until : null;
  }

  /** The switch `key` begins: on disk when this resolves. */
  async begin(key: string, now: number): Promise<void> {
    const tries = (this.same(key)?.tries ?? 0) + 1;
    this.save({ ...(this.kept && !this.kept.over ? this.kept : { since: now, at: now, failures: 0, ...this.mark() }), sw: { key, code: this.host.code, tries, at: now, running: true } });
    await this.host.sync();
  }

  /** The switch ended without a verdict on it (R2 did not give an object, or the plan was stale): the try does not count. */
  undone(): void {
    const sw = this.kept?.sw;
    if (!sw?.running) return;
    const { sw: _, ...k } = this.kept!;
    const { running: __, ...rest } = sw;
    if (sw.tries > 1) this.save({ ...k, sw: { ...rest, tries: sw.tries - 1 } });
    else this.save(k.failures || k.marked !== undefined ? k : null);
  }

  /** The applier refused: failures in a row are counted here, over restarts. `switched`: the snapshot was in, and a delta after it was not. */
  async refused(e: { code: string; message?: string }, now: number, c: PullContext, switched: boolean): Promise<void> {
    const sw = switched ? undefined : this.kept?.sw;
    const { running, ...rest } = sw ?? ({} as Switch);
    this.count(e, now, running ? { ...rest, at: now } : sw);
    await this.tell(now, c);
  }

  /** A read failed, the `n`th failure in a row of this instance. */
  async unread(e: unknown, n: number, now: number, c: PullContext): Promise<void> {
    if (n < READS_BEFORE_MARK || (this.kept?.marked !== undefined && !this.kept.over && now - this.kept.marked < MARK_EVERY_MS)) return;
    this.count(errorInfo(e), now, this.kept?.sw, this.kept?.failures ? 1 : n);
    await this.tell(now, c);
  }

  /** The object says what this shard keeps, unless it was written a short time ago. */
  async tell(now: number, c: PullContext): Promise<void> {
    const k = this.kept;
    if (!k?.error || (k.marked !== undefined && now - k.marked < MARK_EVERY_MS)) return;
    // Before the write: one whose answer is lost may be there.
    this.save({ ...k, marked: now });
    const { shard } = this.host;
    const body: FailingTarget = { shard, error: k.error, since: k.since, at: k.at, failures: k.failures, held: c.held, wants: c.wants, nextAt: k.sw ? k.sw.at + switchWait(k.sw.tries) : null };
    try {
      await bounded(this.host.bucket.put(failedKey(shard), JSON.stringify(body)));
    } catch (e) {
      console.error("ember: replicated tables: this shard could not write its failure to R2 (written again later)", e);
      if (this.kept) this.save({ ...this.kept, late: true });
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

  private mark(): { marked?: number } {
    return this.kept?.marked === undefined ? {} : { marked: 0 };
  }

  private count({ code, message = "" }: { code: string; message?: string }, now: number, sw: Switch | undefined, n = 1): void {
    const { sw: _, ...k }: Partial<Kept> & Pick<Kept, "since" | "failures"> = this.kept && !this.kept.over && this.kept.failures ? this.kept : { since: now, failures: 0, ...this.mark() };
    this.save({ ...k, at: now, failures: k.failures + n, error: { code, message: message.slice(0, MESSAGE_MAX) }, ...(sw ? { sw } : {}) });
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
    const o = await bucket.get(key);
    return o ? await o.json<FailingTarget>() : null;
  };
  try {
    if (shard !== undefined) {
      const x = await bounded(get(failedKey(shard)));
      return { count: x ? 1 : 0, more: false, shards: x ? [x] : [] };
    }
    const page = await bounded(bucket.list({ prefix: FAILED_PREFIX, limit: 1000 }));
    // One of a kind that receives no replicated table now has nothing to apply, and does not look any more.
    const keys = page.objects.map((o) => o.key).filter((k) => replicatedGroupOf(m, k.slice(FAILED_PREFIX.length).split("/")[0]!) !== null);
    const shards = await bounded(Promise.all(keys.slice(0, FAILING_LISTED).map(get)));
    return { count: keys.length, more: page.truncated, shards: shards.filter((x) => x !== null).sort((a, b) => a.since - b.since) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}
