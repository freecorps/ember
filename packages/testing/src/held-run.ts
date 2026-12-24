// `convexTest`'s `t.run` (#242): the callback, asynchronous as Convex's is, is one mutation. The harness opens a
// transaction on the shard's database, and it commits when the callback's Promise resolves and rolls back when it
// rejects. Until then every other call of the harness waits, as in convex-test: one connection has one transaction, so a
// call that went on would write inside it, and be undone with it.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ActionStorage, MutationCtx } from "@freecorps/ember-server";

/** The method of `emberTest`'s harness that `convexTest` calls: not part of `EmberTest`'s API. */
export const RUN_HELD: unique symbol = Symbol("ember.testing.runHeld");

/** The callback's ctx: a mutation's, and what an action does to files as Convex's `t.run` has it. */
export type HeldRunCtx = Omit<MutationCtx, "storage"> & { storage: MutationCtx["storage"] & Pick<ActionStorage, "store" | "get"> };
export interface HeldRunner {
  [RUN_HELD](fn: (ctx: HeldRunCtx) => unknown, opts?: { shard?: string }): Promise<unknown>;
}

type Hold = { open: boolean; done: Promise<void> };

export class HeldRuns {
  private readonly inside = new AsyncLocalStorage<Hold>();
  private current: Hold | undefined;

  /** Whether the code that asks runs inside the callback of the run that is open. */
  get isInside(): boolean {
    return this.inside.getStore()?.open === true;
  }

  /**
   * What to wait for: the end of the run that is open, or undefined when none is. Another run may take its place as this
   * one ends, so a caller asks again: `for (let w; (w = held.wait("t.query")); ) await w;`.
   */
  wait(what: string): Promise<void> | undefined {
    if (!this.current) return undefined;
    if (this.isInside) {
      throw new Error(`${what} inside t.run's callback: the run is one transaction, which would wait for itself. Use its ctx (ctx.runMutation, ctx.runQuery), or make the call after t.run`);
    }
    return this.current.done;
  }

  /** Runs `fn` alone: after the run that is open, if any, and with every other call waiting for it. */
  async alone<T>(what: string, fn: () => Promise<T>): Promise<T> {
    for (let w; (w = this.wait(what)); ) await w;
    let end!: () => void;
    const hold: Hold = { open: true, done: new Promise((resolve) => (end = resolve)) };
    this.current = hold;
    try {
      return await this.inside.run(hold, fn);
    } finally {
      hold.open = false;
      this.current = undefined;
      end();
    }
  }
}
