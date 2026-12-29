// The load of `ember import convex` (docs/design/import-at-scale.md §3): the documents of a plan in full batches, one request under way
// for each shard, and shards in parallel.

import type { OutBody } from "./import-bodies.ts";
import { dropSpare, PART_MEMORY, sortCost, sortPart, type PlannedDoc, type PlanPart } from "./import-plan.ts";

/** Documents of one shard. Of each table: the lines `from`..`to` that the two have in the plan's order. */
export type LoadRequest = { shard: string; tables: Array<{ table: number; from: number; to: number; docs: string[] }>; docs: number; bytes: number; bodies: OutBody[]; bodyBytes: number };

const MB = 1024 * 1024;
/** Of requests that wait, and of those under way. */
const QUEUE_BYTES = 128 * MB;
const ACTIVE_BYTES = 256 * MB;
/** Of requests of one shard that wait: two at least, however large. A small shard's requests all fit, so that its part's reader goes on to the next shard. */
const LANE_BYTES = 3 * MB;

/**
 * Requests go out as they come, at most `size` at once and one for each shard, in the order that the shard got them. After the first
 * error no other one starts, and `end` throws it once those under way have ended.
 */
export class Window<R extends { shard: string; bytes: number; bodyBytes: number }> {
  private readonly lanes = new Map<string, { list: R[]; bytes: number }>();
  private readonly ready: string[] = [];
  private wake: Array<() => void> = [];
  private queued = 0;
  private active = 0;
  private activeBytes = 0;
  private limit: number;
  private halved = 0;
  private error: { e: unknown } | null = null;
  private readonly size: number;
  private readonly send: (r: R) => Promise<void>;
  private readonly stop: () => boolean;
  private readonly most: number;

  /** `most`: bytes of the requests under way. */
  constructor(size: number, send: (r: R) => Promise<void>, stop: () => boolean = () => false, most = ACTIVE_BYTES) {
    this.most = most;
    this.size = Math.max(1, size);
    this.limit = this.size;
    this.send = send;
    this.stop = stop;
  }

  /** No other request starts. */
  get over(): boolean {
    return this.error !== null || this.stop();
  }

  /** Returns when there is room for the next one. */
  async push(r: R): Promise<void> {
    const lane = this.lanes.get(r.shard);
    if (lane) lane.list.push(r), (lane.bytes += r.bytes);
    else {
      this.lanes.set(r.shard, { list: [r], bytes: r.bytes });
      this.ready.push(r.shard);
    }
    this.queued += r.bytes;
    this.pump();
    // `ready`: shards, not requests. Else a few shards with many small tables keep the others out.
    while (!this.over && (this.full(r.shard) || this.queued > QUEUE_BYTES || this.ready.length > this.size)) await new Promise<void>((f) => this.wake.push(f));
  }

  private full(shard: string): boolean {
    const lane = this.lanes.get(shard);
    return lane !== undefined && lane.list.length > 1 && lane.bytes > LANE_BYTES;
  }

  /** The target said that it has too much: half as many at once for now. (Many answers of one moment count once.) */
  busy(now = Date.now()): void {
    if (now - this.halved < 1000) return;
    this.halved = now;
    this.limit = Math.max(1, this.limit / 2);
  }

  fail(e: unknown): void {
    this.error ??= { e };
    this.notify();
  }

  async end(): Promise<void> {
    while (this.active || (!this.over && this.ready.length)) await new Promise<void>((f) => this.wake.push(f));
    if (this.error) throw this.error.e;
  }

  private notify(): void {
    const w = this.wake;
    this.wake = [];
    for (const f of w) f();
  }

  private pump(): void {
    while (!this.over && this.ready.length && this.active < Math.floor(this.limit)) {
      const lane = this.lanes.get(this.ready[0]!)!;
      const next = lane.list[0]!;
      const cost = next.bytes + next.bodyBytes;
      if (this.active && this.activeBytes + cost > this.most) return;
      this.ready.shift();
      lane.list.shift();
      lane.bytes -= next.bytes;
      this.queued -= next.bytes;
      this.active++;
      this.activeBytes += cost;
      void this.run(next, cost);
    }
  }

  private async run(r: R, cost: number): Promise<void> {
    try {
      await this.send(r);
      this.limit = Math.min(this.size, this.limit + 4 / this.limit);
    } catch (e) {
      this.error ??= { e };
    }
    this.active--;
    this.activeBytes -= cost;
    if (this.lanes.get(r.shard)!.list.length) this.ready.push(r.shard);
    else this.lanes.delete(r.shard);
    this.pump();
    this.notify();
  }
}

/** A sum that several share: `take` waits until there is so much left. One that asks for more than there is gets it alone. */
class Share {
  private used = 0;
  private wake: Array<() => void> = [];
  private readonly all: number;
  constructor(all: number) {
    this.all = all;
  }
  async take(n: number): Promise<void> {
    while (this.used && this.used + n > this.all) await new Promise<void>((f) => this.wake.push(f));
    this.used += n;
  }
  give(n: number): void {
    this.used -= n;
    const w = this.wake;
    this.wake = [];
    for (const f of w) f();
  }
}

/** How a plan's documents are cut into requests. `several`: one may have documents of several tables. */
export type Cut = { docs: number; bytes: number; bodyBytes: number; several: boolean };

/**
 * Every document of `parts` through `window`, but those that `done` says a run before this one sent: how many of the first lines of that
 * shard and table. Several parts are open at once: a large shard has one request under way, and the others go on beside it.
 */
export async function loadParts(dir: string, parts: ReadonlyArray<readonly [n: number, part: PlanPart]>, window: Window<LoadRequest>, cut: Cut, done: (shard: string, table: number) => number, readers: number, most?: number): Promise<void> {
  const memory = new Share(PART_MEMORY);
  const sorting = new Share(1);
  let next = 0;
  const sort = async (n: number, part: PlanPart) => {
    await sorting.take(1);
    try {
      return await sortPart(dir, n, part, most);
    } finally {
      sorting.give(1);
    }
  };
  const read = async () => {
    while (next < parts.length && !window.over) {
      const [n, part] = parts[next++]!;
      let held = sortCost(part, most);
      await memory.take(held);
      try {
        if (window.over) return;
        const sorted = await sort(n, part);
        memory.give(held - sorted.held);
        held = sorted.held;
        try {
          await push(sorted.docs());
        } finally {
          sorted.close();
        }
      } finally {
        memory.give(held);
      }
    }
  };
  const push = async (docs: AsyncIterable<PlannedDoc>) => {
    let r: LoadRequest | null = null;
    let of: LoadRequest["tables"][number] | null = null;
    let lines = 0;
    let [at, skip] = [0, 0];
    let [shard, table] = ["", -1];
    for await (const d of docs) {
      if (window.over) return;
      if (d.shard !== shard || d.table !== table) {
        if (r && (d.shard !== shard || !cut.several)) {
          await window.push(r);
          r = null;
        }
        of = null;
        [shard, table, at, skip] = [d.shard, d.table, 0, done(d.shard, d.table)];
      }
      const line = at++;
      if (line < skip) continue;
      if (!r) [r, of, lines] = [{ shard, tables: [], docs: 0, bytes: 0, bodies: [], bodyBytes: 0 }, null, 0];
      if (!of) r.tables.push((of = { table, from: line, to: line, docs: [] }));
      of.to = line + 1;
      lines++;
      if (d.json) of.docs.push(d.json), r.docs++;
      r.bytes += d.json.length;
      for (const b of d.bodies) r.bodies.push(b), (r.bodyBytes += b.size);
      if (r.docs >= cut.docs || r.bytes >= cut.bytes || r.bodyBytes >= cut.bodyBytes || lines >= 10 * cut.docs) {
        await window.push(r);
        r = null;
      }
    }
    if (r) await window.push(r);
  };
  await Promise.all(Array.from({ length: Math.min(readers, parts.length) }, () => read().catch((e) => window.fail(e))));
  dropSpare();
}
