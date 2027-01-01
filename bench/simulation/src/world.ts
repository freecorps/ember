// The scheduler: one queue of events in virtual time. Everything that happens in a run is an event of it, or follows from one in
// microtasks, so a seed gives the same run each time.
import { randomOf, type Random } from "./random.ts";

// Kept before anything can replace them.
const immediate = setImmediate;
/** All microtasks, and what Node does before its next turn (`process.nextTick`, a stream's body). */
export const settled = () => new Promise<void>((done) => void immediate(done));

export interface Scheduled {
  cancelled: boolean;
}
interface Event extends Scheduled {
  at: number;
  order: number;
  what: string;
  run: () => unknown;
}

/** A run has some hundred events. One with this many goes round in circles. */
const MOST = 50_000;

/** 2027-01-01. The engine takes creation times from it. */
export const START = Date.UTC(2027, 0, 1);

export class World {
  now = START;
  events = 0;
  /** A digest of every event, in order: equal for two runs of a seed. */
  digest = 0x811c9dc5;
  /** What happened, for a person (`trace: true`). */
  readonly log: string[] = [];
  /** An error that no part of a run may have (an unhandled rejection in the code under test, a call that is not simulated). */
  readonly broken: string[] = [];
  /** How often each thing worth hitting was hit: what a set of seeds covers. */
  readonly counts: Record<string, number> = {};
  private readonly heap: Event[] = [];
  private order = 0;
  /** After each event: what an object owes at the end of a turn. */
  readonly afterTurn: Array<() => void> = [];

  constructor(
    readonly seed: number,
    readonly trace = false,
  ) {}

  random(name: string): Random {
    return randomOf(this.seed, name);
  }

  count(what: string): void {
    this.counts[what] = (this.counts[what] ?? 0) + 1;
  }

  note(what: string): void {
    if (this.trace) this.log.push(`${String(this.now - START).padStart(7)} ${what}`);
    this.observe(what);
  }

  /** Include payloads and results even in runs without a trace. */
  observe(what: string): void {
    this.digest = Math.imul(this.digest ^ what.length, 0x01000193);
    for (let i = 0; i < what.length; i++) this.digest = Math.imul(this.digest ^ what.charCodeAt(i), 0x01000193);
  }

  /** Runs `run` in an event of its own, `ms` from now. */
  after(ms: number, what: string, run: () => unknown): Scheduled {
    const e: Event = { at: this.now + Math.max(0, ms), order: this.order++, what, run, cancelled: false };
    const h = this.heap;
    let i = h.push(e) - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!before(e, h[p]!)) break;
      h[i] = h[p]!;
      i = p;
    }
    h[i] = e;
    return e;
  }

  private pop(): Event | undefined {
    const h = this.heap;
    const top = h[0];
    const last = h.pop();
    if (!top || last === top) return top;
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= h.length) break;
      if (c + 1 < h.length && before(h[c + 1]!, h[c]!)) c++;
      if (!before(h[c]!, last!)) break;
      h[i] = h[c]!;
      i = c;
    }
    h[i] = last!;
    return top;
  }

  /** Runs events until `done` holds. False when `until` (virtual ms from the start) or the queue's end came first. */
  async run(done: () => boolean, until: number): Promise<boolean> {
    await settled();
    while (!done()) {
      const e = this.pop();
      if (!e) return false;
      if (e.cancelled) continue;
      if (e.at > START + until) return false;
      this.now = Math.max(this.now, e.at);
      if (++this.events > MOST) {
        this.broken.push(`${MOST} events, and no end: the last one was "${e.what}"`);
        return false;
      }
      this.note(e.what);
      this.digest = Math.imul(this.digest ^ (this.now & 0xffffffff), 0x01000193);
      try {
        e.run();
      } catch (x) {
        this.broken.push(`${e.what}: ${(x as Error)?.stack ?? String(x)}`);
      }
      await settled();
      for (const f of this.afterTurn) f();
    }
    return true;
  }
}

const before = (a: Event, b: Event): boolean => a.at < b.at || (a.at === b.at && a.order < b.order);
