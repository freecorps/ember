// The files of old rows that queries read (`.retain()`, #222, docs/design/cold-tier.md §7.4), in the shard's memory. A query is synchronous:
// a run that misses a file ends with `ColdMiss` (server `cold-read.ts`), and `read` gets the file and runs it again.
//
// What this may take of the object's 128 MB has a limit in each part: `cacheBytes` for files that were read before, and `readers` queries at a
// time that hold what one run may open (`COLD_READ`). A query gets its place before its first file and keeps it until it is over, so none waits for
// room while it holds some, and no other pushes out what its next run needs.

import { ColdContent, ColdMiss, EmberError, type ColdFile, type ColdReader } from "@freecorps/ember-server";
import { COLD_MOVER, linesOfFile, type ColdBucket } from "./cold.ts";
import { withTimeout } from "./directory-merge.ts";

export const COLD_FILES = {
  cacheBytes: 16_000_000,
  readers: 2,
  /** How long one read of R2 may take, how often it is tried, and the pause before it is tried again, twice as long each time. */
  timeoutMs: 20_000,
  tries: 3,
  /** How long the data centre's cache may take before R2 is asked. */
  nearMs: 2000,
  pauseMs: 200,
  /** How often all of that is done for a subscription, with a growing pause between, before it waits for the next write instead. */
  rounds: 10,
  roundMs: 1000,
};
/** Runs of one query, each with a file more than the one before. Only a shard whose rows change under it all the time needs as many. */
const MAX_RUNS = 30;

const pause = (ms: number): Promise<void> => new Promise((next) => setTimeout(next, ms));

/** The data centre's cache in front of R2, where there is one: a file never changes under its name. */
export type ColdNear = { getObject(key: string): Promise<ArrayBuffer | null>; putObject(key: string, body: ArrayBuffer): Promise<void> };
export interface ColdFilesHost {
  bucket(): ColdBucket | null;
  near(): ColdNear | null;
  background(p: Promise<unknown>): void;
  readonly stats: { coldGets: number };
}

type Held = { content: ColdContent; size: number };

export class ColdFiles {
  /** By the file's name in R2, the last one used at the end. (Not by its number in the shard, which another file may get.) */
  private readonly cache = new Map<string, Held>();
  private cached = 0;
  private readonly loading = new Map<string, Promise<Held>>();
  /** What the query that is running holds, and which files it asked for. */
  private held: Map<string, Held> | undefined;
  private asked: Set<string> | undefined;
  private free = COLD_FILES.readers;
  private readonly line: Array<() => void> = [];

  constructor(private readonly host: ColdFilesHost) {}

  /** For each run of a query (`RunQueryOptions.cold`). */
  readonly reader: ColdReader = {
    file: ({ key }) => {
      this.asked?.add(key);
      return (this.kept(key) ?? this.held?.get(key))?.content;
    },
  };
  private kept(key: string): Held | undefined {
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
    }
    return hit;
  }

  /** `run` again and again, each time with the files that the last one missed (`miss`: before the first). Fails with it, or when R2 does. */
  async read<T>(run: () => T, miss: ColdMiss): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((go) => this.line.push(go));
    try {
      const held = new Map<string, Held>();
      for (let n = 0; n < MAX_RUNS; n++) {
        for (const [key, x] of await Promise.all(miss.files.map(async (f) => [f.key, await this.load(f)] as const))) held.set(key, x);
        [this.held, this.asked] = [held, new Set()];
        try {
          return run();
        } catch (e) {
          if (!(e instanceof ColdMiss)) throw e;
          miss = e;
          // The rows may have changed since: what this run did not ask for is not held for the next.
          for (const key of held.keys()) if (!this.asked.has(key)) held.delete(key);
        } finally {
          this.held = this.asked = undefined;
        }
      }
      throw miss;
    } finally {
      const next = this.line.shift();
      if (next) next();
      else this.free++;
    }
  }

  private async load(file: ColdFile): Promise<Held> {
    // (Another query may have read it while this one waited for its place.)
    const hit = this.kept(file.key);
    if (hit) return hit;
    let p = this.loading.get(file.key);
    if (!p) {
      p = this.fetch(file).finally(() => this.loading.delete(file.key));
      this.loading.set(file.key, p);
    }
    return p;
  }

  private async fetch(file: ColdFile): Promise<Held> {
    const near = this.host.near();
    // (A copy that does not come, or cannot be read, is as none.)
    const copied = async () => {
      const body = await withTimeout(near!.getObject(file.key), COLD_FILES.nearMs, "the cache");
      return body && linesOfFile(body);
    };
    let lines = near && (await copied().catch(() => null));
    if (!lines) {
      const body = await this.get(file.key);
      lines = await linesOfFile(body);
      const copy = near?.putObject(file.key, body).catch(() => undefined);
      if (copy) this.host.background(copy);
    }
    const content = new ColdContent();
    for (let i = 0; i < lines.length; i += COLD_MOVER.lines, await pause(0)) content.add(lines.slice(i, i + COLD_MOVER.lines));
    const held = { content, size: file.size };
    if (file.size <= COLD_FILES.cacheBytes) {
      this.cache.set(file.key, held);
      this.cached += file.size;
      for (const [key, x] of this.cache) {
        if (this.cached <= COLD_FILES.cacheBytes) break;
        this.cache.delete(key);
        this.cached -= x.size;
      }
    }
    return held;
  }

  private async get(key: string): Promise<ArrayBuffer> {
    for (let n = 1; ; n++) {
      try {
        const bucket = this.host.bucket();
        if (!bucket) throw new Error("the shard has no R2 bucket");
        this.host.stats.coldGets++;
        const body = await withTimeout((async () => (await bucket.get(key))?.arrayBuffer())(), COLD_FILES.timeoutMs, `R2 (get ${key})`);
        if (!body) throw new Error(`R2 does not have ${key}`);
        return body;
      } catch (e) {
        if (n < COLD_FILES.tries) {
          await pause(COLD_FILES.pauseMs * 2 ** (n - 1));
          continue;
        }
        console.error("ember: a file of old rows (.retain()) could not be read", e);
        throw new EmberError("Unavailable", "Old rows of this shard (.retain()) could not be read from R2: try again");
      }
    }
  }
}
