// #225. Fixed root intervals or the complete initial owner (including children). Keep the original refusal and the draw
// budget outside nested savepoints. Neither may reset when application code catches.
import { groupToken } from "./groups.ts";
import { drawRangeRoot } from "./range-ids.ts";

export type PointInterval = Readonly<{ lo: number; hi: number; draws: number }>;
export function pointInterval({ lo, hi, draws }: PointInterval): PointInterval {
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || lo >= hi || hi > 65536 ||
      !Number.isSafeInteger(draws) || draws < 1 || draws > 32768)
    throw new Error("Invalid static point interval or draw budget");
  return Object.freeze({ lo, hi, draws });
}

type Reason = "nonlocal id" | "scan" | "aggregate" | "service" | "draw budget" | "late access" | "operator";

/** Internal signal only. Never turn a nonlocal point into a document miss or a retryable WrongRange. */
export class PointAccess {
  private failure?: Reason;
  private remaining: number;
  constructor(private readonly interval: PointInterval) {
    this.remaining = interval.draws;
  }

  refuse(reason: Reason): never {
    this.failure ??= reason;
    throw new Error("Static range refused " + this.failure);
  }

  check(): void {
    if (this.failure) this.refuse(this.failure);
  }

  point(id: string): void {
    const token = groupToken(id);
    if (token < this.interval.lo || token >= this.interval.hi) this.refuse("nonlocal id");
  }

  allocate(prefix: string, micros: number, random: () => number): string {
    this.check();
    const draw = drawRangeRoot(prefix, micros, random, this.interval, this.remaining);
    if (!draw) {
      this.remaining = 0;
      this.refuse("draw budget");
    }
    this.remaining -= draw.draws;
    return draw.id;
  }

  /** These services have logical-shard state. Never hand out the physical owner's copy. */
  restrict(ctx: Record<string, unknown>) {
    // Middleware spreads the context before running the handler. Copying a
    // service reference is safe. Refuse at the first attempt to use it.
    const blocked = new Proxy(Object.freeze({}), { get: () => this.refuse("service") });
    for (const key of ["storage", "blobs", "scheduler", "tokens", "authCommands"]) {
      if (Object.hasOwn(ctx, key)) ctx[key] = blocked;
    }
  }
}
