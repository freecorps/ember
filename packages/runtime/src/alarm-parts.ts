// The parts of a shard's alarm turn (`Shard.alarm`), each of which fails by itself (#927): it is logged, it waits longer after each failure,
// and the others go on. In memory only: a new instance of the object tries a part again at once, and its wait begins anew.
import { READ_ONLY_CODES } from "./turn-guard.ts";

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
  arm: [],
} as const satisfies Record<string, readonly string[]>;
export type AlarmPart = keyof typeof NEEDS;
export const ALARM_PARTS = Object.keys(NEEDS) as AlarmPart[];
export const needsOf = (part: AlarmPart): readonly AlarmPart[] => NEEDS[part];

const FIRST_WAIT_MS = 1_000;
export const MAX_WAIT_MS = 60_000;

export class AlarmParts {
  private readonly shard: () => string;
  /** The parts whose last run failed. */
  private readonly failed = new Map<AlarmPart, { times: number; until: number }>();
  /** Those that failed or were left out in this turn: one that needs them does not run, even if their wait ended meanwhile. */
  private readonly out = new Set<AlarmPart>();

  constructor(shard: () => string) {
    this.shard = shard;
  }

  beginTurn(): void {
    this.out.clear();
  }

  /** Whether `part` would not run now: it, or one it needs, failed and waits. */
  waits(part: AlarmPart): boolean {
    return this.until(part) > Date.now();
  }

  /**
   * Runs `part`. Undefined when it failed or waits. The error of a shard that must not write (turn-guard.ts) is thrown: that ends the whole turn.
   */
  async run<T>(part: AlarmPart, f: () => T | Promise<T>): Promise<T | undefined> {
    if (this.waits(part) || needsOf(part).some((p) => this.out.has(p))) return void this.out.add(part);
    try {
      const r = await f();
      this.failed.delete(part);
      return r;
    } catch (e) {
      if (READ_ONLY_CODES.includes((e as { code?: string } | null)?.code ?? "")) throw e;
      const times = (this.failed.get(part)?.times ?? 0) + 1;
      const wait = Math.min(FIRST_WAIT_MS * 2 ** (times - 1), MAX_WAIT_MS);
      this.failed.set(part, { times, until: Date.now() + wait });
      this.out.add(part);
      console.error(`ember: ${this.shard()}: a part of the alarm failed: ${part} (${times} in a row; again in ${wait / 1000} s, the other parts go on)`, e);
      return undefined;
    }
  }

  /** The time of an alarm for `part`, which has work at `at`: not before its wait ends, or the alarm would fire without end for a part that does not run. */
  after(part: AlarmPart, at: number): number {
    return Math.max(at, this.until(part));
  }

  /** When the wait of `part`, and of those it needs, ends. 0: none waits. */
  until(part: AlarmPart): number {
    if (!this.failed.size) return 0;
    return Math.max(this.failed.get(part)?.until ?? 0, ...needsOf(part).map((p) => this.failed.get(p)?.until ?? 0));
  }
}
