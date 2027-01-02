// #225. Static points or the complete initial owner. Keep the original refusal and the draw
// budget outside nested savepoints. Neither may reset when application code catches.
import { refuseRange } from "./range-refusal.ts";
import { groupToken } from "./groups.ts";
import { drawRangeId, initialLocator } from "./range-ids.ts";
import { storedPlacement, type PlacementReader } from "./range-groups.ts";

export type PointInterval = Readonly<{ lo: number; hi: number; draws: number; groups?: true }>;
export function pointInterval({ lo, hi, draws, groups }: PointInterval): PointInterval {
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || lo >= hi || hi > 65536 ||
      !Number.isSafeInteger(draws) || draws < 1 || draws > 32768 || (groups !== undefined && groups !== true))
    throw new Error("Invalid static point interval or draw budget");
  return Object.freeze({ lo, hi, draws, ...(groups && { groups }) });
}

type Reason = "child placement" | "nonlocal id" | "scan" | "aggregate" | "service" | "draw budget" | "late access" | "operator";

/** Internal signal only. Never turn a nonlocal point into a document miss or a retryable WrongRange. */
export class PointAccess {
  private failure?: Reason;
  private remaining: number;
  constructor(private readonly interval: PointInterval, private readonly grouped?: ReadonlySet<string>) {
    this.remaining = interval.draws;
  }

  refuse(reason: Reason, boundary = false): never {
    this.failure ??= reason;
    const operation = this.failure;
    const error = new Error("Static range refused " + operation);
    if (boundary && (operation === "nonlocal id" || operation === "scan" || operation === "aggregate"))
      refuseRange(error, { code: "RangeCoordinatorRequired", operation });
    throw error;
  }

  check(): void {
    if (this.failure) this.refuse(this.failure, true);
  }

  point(id: string): void {
    this.token(groupToken(id));
  }

  private token(token: number) {
    if (token < this.interval.lo || token >= this.interval.hi) this.refuse("nonlocal id");
  }

  /** Check before even a cache hit or a miss. Fixed groups keep both ends on this disk. */
  read(tx: PlacementReader, table: string, id: string) {
    if (!this.grouped?.has(table)) return this.point(id);
    this.groupPoint(tx, table, id);
  }

  groupPoint(tx: PlacementReader, table: string, id: string) {
    if (!this.grouped) return;
    const locator = initialLocator(id, "child");
    this.token(locator);
    const proof = storedPlacement(tx.exec, table, id, locator, "locator");
    if (proof.kind === "unknown") this.refuse("child placement");
    if (proof.kind === "forward") this.token(proof.token);
  }

  /** A root's assignment is fixed. A child parent's proof was checked before lookup. */
  parent(table: string, id: string, token: number) {
    if (!this.grouped) return;
    // A wrong stored root token is inconsistent even when it points outside the interval.
    if (!this.grouped.has(table) && token !== groupToken(id)) this.refuse("child placement");
    this.token(token);
  }

  allocate(prefix: string, micros: number, random: () => number, child = false): string {
    // The handler can keep and rethrow this error in a later call. Only the
    // final check may mark a new error for the owner RPC.
    if (this.failure) this.refuse(this.failure);
    const draw = drawRangeId(prefix, micros, random, this.interval, this.remaining,
      child && this.grouped ? "child" : "root");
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
