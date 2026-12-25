// Where the bodies of `v.blob()` fields go after their write (docs/design/blob-fields.md §5): the copy to R2, and the collection
// of those that no document holds any more. Two rules keep a body from being lost. Its bytes leave the shard only in the
// transaction that says R2 has them, after R2 said so. Its object is deleted only while its row says that nothing refers to it,
// and has said so for the whole grace; no write can take such a body back (§2). The statements are server `blob-bodies.ts`'s.

import type { BlobBacklog, BlobBodies, WaitingBody } from "@freecorps/ember-server";
import { withTimeout } from "./directory-merge.ts";

export const BLOB_MOVER = {
  /** Puts under way. An object may have 6 connections open: two stay free for everything else, also while puts hang. */
  puts: 4,
  /** How long R2 may take to answer. */
  timeoutMs: 30_000,
  /** The alarm behind a copy, for a shard that dies before it is done. */
  netMs: 60_000,
  /** After a round with a failure, doubled up to `retryMaxMs`. */
  retryMs: 1000,
  retryMaxMs: 300_000,
  /** A longer pause is the alarm's: a timer keeps the object awake, and billed. */
  timerMs: 5000,
  /** Bodies collected in one alarm turn (R2 deletes up to 1,000 objects in one call). */
  collect: 100,
  /** After a turn that could not collect, doubled up to `collectMaxMs`. */
  collectRetryMs: 60_000,
  collectMaxMs: 3_600_000,
};

export type BlobBucket = {
  put(key: string, bytes: Uint8Array, o: { sha256: ArrayBuffer }): Promise<unknown>;
  delete(keys: string[]): Promise<unknown>;
};
export interface BlobHost {
  readonly bodies: BlobBodies;
  readonly backlog: BlobBacklog;
  bucket(): BlobBucket | null;
  /** Not in a shard whose migration was refused: nothing is copied or deleted there, and the alarm goes on for the next deploy. */
  mayWrite(): boolean;
  transaction<T>(fn: () => T): T;
  /** Arms the alarm again. */
  arm(): void;
  /** Keeps the object for it. It never rejects. */
  background(p: Promise<void>): void;
  readonly stats: { blobsCopied: number; blobsCollected: number };
}

/** A wait that doubles with each failure, less up to a fifth. */
class Backoff {
  private times = 0;
  until = 0;
  constructor(
    private readonly first: () => number,
    private readonly most: () => number,
  ) {}
  failed(): number {
    // (Whole: a timer drops the fraction, and would come before the pause is over.)
    const ms = Math.ceil(Math.min(this.most(), this.first() * 2 ** Math.min(this.times++, 20)) * (1 - Math.random() / 5));
    this.until = Date.now() + ms;
    return ms;
  }
  went(): void {
    this.times = this.until = 0;
  }
}

export class BlobMover {
  private running = false;
  private kicked = false;
  /** Bodies whose last put failed, each with its own pause: one that R2 refuses holds back no other, and no other shortens its pause. */
  private readonly failing = new Map<string, Backoff>();
  /** After a round in which every put failed: R2 does not work. */
  private readonly retry = new Backoff(() => BLOB_MOVER.retryMs, () => BLOB_MOVER.retryMaxMs);
  /** The alarm for the copy. It stays where it is until it has fired: made anew from the clock, each commit would write it again. */
  private copyAt: number | null = null;
  /** Bodies with a put that has not ended, also after its `timeoutMs`: it may still write the object. */
  private readonly putting = new Set<string>();

  /** `nextDueAt` as last read; undefined: read it again. */
  private due: number | null | undefined = undefined;
  private readonly again = new Backoff(() => BLOB_MOVER.collectRetryMs, () => BLOB_MOVER.collectMaxMs);
  /** Bodies whose objects are being deleted, until R2 has answered: nothing may write one of these objects or rows. */
  private readonly collecting = new Set<string>();

  constructor(private readonly host: BlobHost) {}

  /** `_files` may have changed. */
  changed(): void {
    this.due = undefined;
  }

  /** Whether the object of `id` is being deleted. */
  isCollecting(id: string): boolean {
    return this.collecting.has(id);
  }

  /** What this shard has, asked once in the life of the object: from then on each write of a body says so. */
  private look(): void {
    const { backlog, bodies } = this.host;
    if (backlog.waits !== undefined && backlog.used !== undefined) return;
    const waiting = bodies.isWaiting();
    backlog.waits ||= waiting === true;
    backlog.used ||= waiting !== null;
  }

  /** The alarm's times. It also starts the copy, once the caller's transaction is over: every commit that wrote a body arms. */
  nextAt(now: number): number[] {
    const { backlog, bodies } = this.host;
    if (!this.host.bucket()) return [];
    const mayWrite = this.host.mayWrite();
    this.look();
    const at: number[] = [];
    if (backlog.waits) {
      this.copyAt ??= now + BLOB_MOVER.netMs;
      if (mayWrite) this.kick();
    }
    // Also when the copy is done: to move the alarm costs a row, as the turn that finds nothing does.
    if (this.copyAt !== null) at.push(this.copyAt);
    if (backlog.used) {
      if (this.due === undefined) this.due = bodies.nextDueAt();
      if (this.due !== null) at.push(Math.max(this.due, this.again.until));
    }
    return at;
  }

  /** The alarm has fired: its times are spent. */
  beginTurn(now: number): void {
    if (this.copyAt !== null && this.copyAt <= now) this.copyAt = null;
    this.changed();
  }

  // ---------------------------------------------------------------------------------------------- the copy

  private kick(): void {
    if (this.kicked || this.running || Date.now() < this.retry.until) return;
    this.kicked = true;
    queueMicrotask(() => {
      this.kicked = false;
      if (this.running) return;
      this.running = true;
      this.host.background(
        this.copy()
          .catch((e: unknown) => {
            console.error("ember: the copy of v.blob() bodies to R2 failed (tried again later)", e);
            this.retry.failed();
            this.pause(this.retry.until);
          })
          .finally(() => (this.running = false)),
      );
    });
  }

  /** The copy goes on at `at`, or earlier when a commit or a put that ends asks for it. */
  private pause(at: number): void {
    const ms = at - Date.now();
    if (ms <= BLOB_MOVER.timerMs) {
      setTimeout(() => this.kick(), Math.max(0, ms));
      return;
    }
    this.copyAt = at;
    this.host.arm();
  }

  /** Those that no put may be made for now: with one under way, being deleted, or in their own pause. */
  private notNow(): string[] {
    const now = Date.now();
    return [...this.putting, ...this.collecting, ...[...this.failing].filter(([, b]) => b.until > now).map(([id]) => id)];
  }

  /** What is left can only wait: for a pause, or for a put that hangs, whose end asks again (`put`). */
  private rest(): void {
    const now = Date.now();
    const next: number[] = [];
    for (const [id, b] of this.failing) {
      if (this.putting.has(id)) continue;
      // Its pause is over and it was not among those to try: it is gone.
      if (b.until <= now) this.failing.delete(id);
      else next.push(b.until);
    }
    this.pause(Math.max(this.retry.until, Math.min(now + BLOB_MOVER.retryMaxMs, ...next)));
  }

  /** Until none waits, or none may be tried now. */
  private async copy(): Promise<void> {
    const { bodies, backlog } = this.host;
    for (;;) {
      const bucket = this.host.bucket();
      if (!bucket || !this.host.mayWrite()) return;
      const room = BLOB_MOVER.puts - this.putting.size;
      if (room <= 0) return this.rest();
      const rows = bodies.waiting(room, this.notNow());
      if (!rows.length) {
        if (bodies.isWaiting()) return this.rest();
        // Nothing waits (and whatever a rollback left in the sum goes).
        backlog.waits = false;
        backlog.bytes = 0;
        this.failing.clear();
        return;
      }
      const results = await Promise.allSettled(rows.map((r) => this.put(bucket, r)));
      const done = rows.filter((_, i) => results[i]!.status === "fulfilled");
      if (done.length && this.host.bucket() && this.host.mayWrite()) this.host.stats.blobsCopied += this.host.transaction(() => bodies.copied(done, Date.now()));
      rows.forEach((r, i) => {
        if (results[i]!.status === "fulfilled") return void this.failing.delete(r.id);
        let b = this.failing.get(r.id);
        if (!b) this.failing.set(r.id, (b = new Backoff(() => BLOB_MOVER.retryMs, () => BLOB_MOVER.retryMaxMs)));
        b.failed();
      });
      const bad = results.find((r) => r.status === "rejected");
      if (bad) console.error(`ember: ${rows.length - done.length} v.blob() bodies could not be copied to R2 (they stay in the shard, and are tried again)`, bad.reason);
      if (done.length) this.retry.went();
      else {
        this.retry.failed();
        return bodies.isWaiting(this.notNow()) ? this.pause(this.retry.until) : this.rest();
      }
    }
  }

  private async put(bucket: BlobBucket, b: WaitingBody): Promise<void> {
    this.putting.add(b.id);
    const ended = (async () => {
      try {
        // R2 refuses bytes with another hash. Its writes are strongly consistent: no look at the object after it.
        await bucket.put(b.key, b.bytes, { sha256: await crypto.subtle.digest("SHA-256", b.bytes as Uint8Array<ArrayBuffer>) });
      } finally {
        this.putting.delete(b.id);
      }
    })();
    // One that lands late: there is room again, and R2 answers.
    ended.then(
      () => {
        this.failing.delete(b.id);
        if (this.running || !this.host.backlog.waits) return;
        this.retry.went();
        this.kick();
      },
      () => undefined,
    );
    await withTimeout(ended, BLOB_MOVER.timeoutMs, `R2 (put ${b.key})`);
  }

  // ---------------------------------------------------------------------------------------------- the collection

  /** The bodies that are due: their objects first, then their rows. Killed in between, the next turn deletes the objects again, which does nothing. */
  async collect(): Promise<void> {
    const { bodies, backlog } = this.host;
    const bucket = this.host.bucket();
    const now = Date.now();
    if (!bucket || !this.host.mayWrite() || now < this.again.until) return;
    this.look();
    if (!backlog.used) return;
    this.due ??= bodies.nextDueAt();
    if (this.due === null || this.due > now) return;
    const due = bodies.due(now, BLOB_MOVER.collect);
    // A put that has not ended could write the object after its delete.
    const mine = due.filter((b) => !this.putting.has(b.id) && !this.collecting.has(b.id));
    this.changed();
    // The others go on: the pause is for a turn that can do nothing.
    if (!mine.length) return void this.again.failed();
    for (const b of mine) this.collecting.add(b.id);
    const release = () => mine.forEach((b) => this.collecting.delete(b.id));
    const keys = mine.filter((b) => b.object).map((b) => b.key);
    let held = false;
    try {
      if (keys.length) {
        const deleted = Promise.resolve(bucket.delete(keys));
        const ended = deleted.then(() => true, () => true);
        try {
          await withTimeout(deleted, BLOB_MOVER.timeoutMs, `R2 (delete of ${keys.length} v.blob() bodies)`);
        } catch (e) {
          // One that hangs may still delete them: they are held until it ends.
          held = true;
          void ended.then(release);
          throw e;
        }
      }
      this.host.stats.blobsCollected += this.host.transaction(() => bodies.collected(mine));
      this.again.went();
    } catch (e) {
      console.error("ember: v.blob() bodies that no document holds could not be deleted (tried again later)", e);
      this.again.failed();
    } finally {
      if (!held) release();
      this.changed();
    }
  }
}
