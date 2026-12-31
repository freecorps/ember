// The parts of a shard's alarm turn (`Shard.alarm`), each of which fails by itself (#927): it is logged, it waits longer after each failure,
// and the others go on. In memory only: a new instance of the object tries a part again at once, and its wait begins anew.

/**
 * Every part, in the order of the turn, with the parts it does not run without. Most need none: that one comes after another only saves a turn.
 * The app's functions do. Before one runs, a kill of the turn before must be on record (`kills`), or the function that kills the
 * shard would do so without end; and the replicated tables it reads must have had their check (`pull`). The suspects of a kill come after the
 * jobs: a job that failed outside its own handling leaves its marker, which a suspect's would replace.
 */
const NEEDS = {
  kills: [],
  pull: [],
  lost: [],
  backfill: [],
  upgrade: [],
  jobs: ["kills", "pull"],
  due: ["pull"],
  authEvents: ["kills", "pull"],
  urls: ["kills", "pull"],
  authCommands: [],
  maintenance: [],
  files: [],
  bodies: [],
  cold: [],
  outbox: [],
  broadcast: [],
  gate: [],
  reports: [],
  registration: [],
  legacy: [],
  suspects: ["kills", "pull", "jobs"],
  projections: [],
  projectionPulls: [],
  indexes: [],
} as const satisfies Record<string, readonly string[]>;
export type AlarmPart = keyof typeof NEEDS;
export const ALARM_PARTS = Object.keys(NEEDS) as AlarmPart[];
const needsOf = (part: AlarmPart): readonly AlarmPart[] => NEEDS[part];

const FIRST_WAIT_MS = 1_000;
export const MAX_WAIT_MS = 60_000;

type Failure = { times: number; until: number };
/** The arm reads when `part` has work: that may fail too, and is no failure of the part. */
type Read = `the time of ${AlarmPart | "the next alarm"}`;

export class AlarmParts {
  private readonly shard: () => string;
  private readonly stopped: () => boolean;
  /** What failed the last time it ran. */
  private readonly failed = new Map<AlarmPart | Read, Failure>();
  /** The parts that failed or were left out in this turn: one that needs them does not run, even if their wait ended meanwhile. */
  private readonly out = new Set<AlarmPart>();

  /** `stopped`: the shard must not write any more (turn-guard.ts). An error then ends the whole turn. */
  constructor(shard: () => string, stopped: () => boolean) {
    this.shard = shard;
    this.stopped = stopped;
  }

  beginTurn(): void {
    this.out.clear();
  }

  /** Whether `part` would not run now: it, or one it needs, failed and waits. */
  waits(part: AlarmPart): boolean {
    return this.until(part) > Date.now();
  }

  /** Runs `part`. Undefined when it threw or waits. */
  async run<T>(part: AlarmPart, f: () => T | Promise<T>): Promise<T | undefined> {
    if (this.waits(part) || needsOf(part).some((p) => this.out.has(p))) return void this.out.add(part);
    const before = this.failed.get(part);
    try {
      const r = await f();
      // (Unless it caught its own error, and said so: `fail`.)
      if (this.failed.get(part) === before) this.failed.delete(part);
      return r;
    } catch (e) {
      if (this.stopped()) throw e;
      this.fail(part, e);
      return undefined;
    }
  }

  /** `part` failed: also for one that catches its own error, so that it waits too. */
  fail(part: AlarmPart, e: unknown): void {
    this.out.add(part);
    this.record(part, e);
  }

  /** The time of an alarm for `part`, which has work at `at`: not before its wait ends, or the alarm would fire without end for a part that does not run. */
  after(part: AlarmPart, at: number): number {
    return Math.max(at, this.until(part));
  }

  /** When the wait of `part`, and of those it needs, ends. 0: none failed. */
  until(part: AlarmPart): number {
    if (!this.failed.size) return 0;
    return Math.max(this.failed.get(part)?.until ?? 0, ...needsOf(part).map((p) => this.failed.get(p)?.until ?? 0));
  }

  /** Runs `f`, which reads when `part` has work. Null when that went well, else the time of the alarm that asks again. */
  read(part: AlarmPart | "the next alarm", f: () => void): number | null {
    const name: Read = `the time of ${part}`;
    try {
      f();
      this.failed.delete(name);
      return null;
    } catch (e) {
      return this.record(name, e);
    }
  }

  private record(what: AlarmPart | Read, e: unknown): number {
    const now = Date.now();
    let f = this.failed.get(what);
    // One more error of the same turn, or of a call outside it, while it waits: no longer wait.
    if (f && f.until > now) f = { ...f };
    else {
      const times = (f?.times ?? 0) + 1;
      f = { times, until: now + Math.min(FIRST_WAIT_MS * 2 ** (times - 1), MAX_WAIT_MS) };
    }
    this.failed.set(what, f);
    console.error(`ember: ${this.shard()}: a part of the alarm failed: ${what} (${f.times} in a row; again in ${Math.ceil((f.until - now) / 1000)} s, the other parts go on)`, e);
    return f.until;
  }
}
