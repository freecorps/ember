// State of one transaction (docs/design/contracts.md "Transaction state"):
//
//   export const searchRun = defineTxnState("searchRun", {
//     create: () => new Set<Id<"books">>(),
//     flush: (ctx, ids) => { for (const id of ids) reindex(ctx, id); },
//     order: 1,
//   });
//   ctx.txn.get(searchRun).add(id);     // in a handler, a .use(), a trigger, another flush
//
// The first `get` of a mutation creates the value; the engine flushes every used slot after the handler, its `onSuccess`
// hooks and the `returns` check, in the same transaction. The rules (order, savepoints, a slot already flushed) are here;
// the engine calls `begin` / `rollback` / `flush` / `close`.

import { EmberError } from "./errors.ts";
import type { AnyDataModel, GenericDataModel } from "./schema.ts";
import type { TriggerCtx } from "./triggers.ts";

const TXN_STATE = Symbol.for("ember.txnState");

export interface TxnStateOptions<S, DM extends GenericDataModel = AnyDataModel> {
  /** Makes the value, on the first `ctx.txn.get(slot)` of a transaction (and again after each of its flushes). */
  create: () => S;
  /**
   * Writes the value out, once the handler, its `onSuccess` hooks and the `returns` check are done, inside the mutation's
   * transaction: a throw fails the whole mutation. Synchronous. Its writes fire triggers. Without it, the slot only
   * carries a value between the parts of a transaction.
   */
  flush?: (ctx: TriggerCtx<DM>, state: S) => void;
  /** Slots flush from the lowest `order` to the highest (default 0), and by name within one. */
  order?: number;
}

/** What `defineTxnState` returns: the slot, known by its identity. */
export interface TxnStateSlot<S = unknown> {
  readonly name: string;
  readonly order: number;
  readonly [TXN_STATE]: { create: () => S; flush: ((ctx: unknown, state: never) => unknown) | undefined };
}

export type DefineTxnState<DM extends GenericDataModel> = <S>(name: string, options: TxnStateOptions<S, DM>) => TxnStateSlot<S>;

/** `ctx.txn` of a mutation or a trigger. */
export interface TxnState {
  /** This transaction's value of the slot, created on first use. Do not keep it across a call that may flush it: get it again. */
  get<S>(slot: TxnStateSlot<S>): S;
}

/** Untyped; `_generated/server` re-exports it typed with the app's DataModel. */
export const defineTxnState: DefineTxnState<AnyDataModel> = (name, options) => {
  const invalid = (why: string) => new EmberError("InvalidTxnState", `defineTxnState(${JSON.stringify(name)}): ${why}`);
  if (typeof name !== "string" || !name) throw invalid("the name must be a non-empty string");
  const { create, flush, order = 0 } = options ?? {};
  if (typeof create !== "function") throw invalid("create must be a function that returns the state");
  if (flush !== undefined && typeof flush !== "function") throw invalid("flush must be a function (ctx, state) => void");
  if (typeof order !== "number" || !Number.isFinite(order)) throw invalid("order must be a finite number");
  return Object.freeze({ name, order, [TXN_STATE]: Object.freeze({ create, flush: flush as ((ctx: unknown, state: unknown) => unknown) | undefined }) }) as never;
};

type AnySlot = TxnStateSlot;
type Entry = {
  value: unknown;
  /** The number of its last `get` (`TxnFrame.gets`): what a savepoint that rolls back compares with where it began. */
  touched: number;
  /** A savepoint in which it was used rolled back: the value may describe writes that did not happen. */
  stale: boolean;
};

/** A promise-like value: `create` and `flush` are synchronous. */
const refuseAsync = (r: unknown, what: string) => {
  if (r === null || typeof r !== "object" || typeof (r as PromiseLike<unknown>).then !== "function") return;
  Promise.resolve(r as PromiseLike<unknown>).catch(() => {});
  throw new EmberError("AsyncHandler", `${what} returned a Promise: it must be synchronous`);
};

/**
 * The slots of one mutation call. A nested `ctx.runMutation` has its own frame, flushed (or undone) with its savepoint;
 * a trigger uses the frame of the call that runs it.
 */
export class TxnFrame {
  /** Made on the first `get`: most mutations use none. */
  private slots: Map<AnySlot, Entry> | undefined;
  /** Counts `get`s: orders them against savepoints. */
  gets = 0;
  /** The ctx of the triggers and flushes that run in this call, built on first use (`quiet`: of `nested: false` triggers). */
  ctx: Record<string, unknown> | undefined;
  quiet: Record<string, unknown> | undefined;
  /** The slot being flushed: slots of an earlier order are done. */
  private flushing: AnySlot | null = null;
  /** False once the call is over: a value made now would never be written. */
  private open = true;

  /** `names`: the engine's slot by name, so two slots of one name never run together. */
  constructor(private readonly names: Map<string, AnySlot>) {}

  get<S>(slot: TxnStateSlot<S>): S {
    const def = (slot as AnySlot | null | undefined)?.[TXN_STATE];
    if (!def) throw new EmberError("InvalidTxnState", "ctx.txn.get(slot) takes what defineTxnState(...) returned");
    if (!this.open) {
      throw new EmberError("TxnStateFlushed", `ctx.txn.get(${slot.name}): the mutation this ctx belongs to has ended and flushed its state`, { slot: slot.name });
    }
    const slots = (this.slots ??= new Map());
    let e = slots.get(slot);
    if (e?.stale) throw rolledBack(slot);
    if (!e) {
      const at = this.flushing;
      if (at && def.flush && slot.order < at.order) {
        throw new EmberError(
          "TxnStateFlushed",
          `The flush of ${at.name} (order ${at.order}) used ${slot.name} (order ${slot.order}), whose turn to flush is over: what it adds would be lost. Give ${slot.name} a later order`,
          { slot: slot.name, flushing: at.name },
        );
      }
      const known = this.names.get(slot.name);
      if (known && known !== slot) throw new EmberError("InvalidTxnState", `Two transaction states are named ${JSON.stringify(slot.name)}: give each its own name`);
      this.names.set(slot.name, slot);
      const value = def.create();
      refuseAsync(value, `create of the transaction state ${slot.name}`);
      e = { value, touched: 0, stale: false };
      slots.set(slot, e);
    }
    e.touched = ++this.gets;
    return e.value as S;
  }

  /** A savepoint that began at `mark` (`gets` then) rolled back. */
  rollback(mark: number): void {
    if (this.gets === mark || !this.slots) return;
    for (const e of this.slots.values()) if (e.touched > mark) e.stale = true;
  }

  /** Flushes every used slot. `run`: counts the run against the mutation's limit. */
  flush(ctx: () => unknown, run: (slot: string) => void): void {
    const slots = this.slots;
    if (!slots) return;
    try {
      for (let slot = next(slots); slot; slot = next(slots)) {
        const e = slots.get(slot)!;
        if (e.stale) throw rolledBack(slot);
        run(slot.name);
        this.flushing = slot;
        // Out first: a `get` during its own flush starts a new round, with a new value.
        slots.delete(slot);
        refuseAsync(slot[TXN_STATE].flush!(ctx(), e.value as never), `flush of the transaction state ${slot.name}`);
      }
    } finally {
      this.flushing = null;
    }
  }

  /** The call is over, returned or thrown. */
  close(): void {
    this.slots = undefined;
    this.open = false;
  }

  /**
   * A write through a ctx whose call is over (`emberTest`'s `t.run(async ...)`, a nested mutation's ctx kept by a closure):
   * it stands alone, so what its triggers fill is flushed with it.
   */
  alone<T>(op: () => T, flush: () => void): T {
    if (this.open) return op();
    this.open = true;
    try {
      const r = op();
      flush();
      return r;
    } finally {
      this.close();
    }
  }
}

/** The slot to flush next: the lowest order, then the first name. A slot without a `flush` never has a turn. */
function next(slots: Map<AnySlot, Entry>): AnySlot | undefined {
  let best: AnySlot | undefined;
  for (const s of slots.keys()) {
    if (s[TXN_STATE].flush && (!best || s.order < best.order || (s.order === best.order && s.name < best.name))) best = s;
  }
  return best;
}

/** `ctx.txn` where there is none: a component's functions (v1), the replication applier. */
export const NO_TXN: TxnState = Object.freeze({
  get: () => {
    throw new EmberError("InvalidTxnState", "ctx.txn is for the app's own mutations and triggers: not in component functions (v1, contracts.md \"Transaction state\")");
  },
});

/** `ctx.txn` of a local run (optimistic, offline): values work, nothing is flushed, as triggers do not run there either. */
export function localTxn(): TxnState {
  const values = new Map<AnySlot, unknown>();
  return {
    get: (slot) => {
      if (!values.has(slot)) values.set(slot, slot[TXN_STATE].create());
      return values.get(slot) as never;
    },
  };
}

const rolledBack = (slot: AnySlot) =>
  new EmberError(
    "TxnStateRolledBack",
    `The transaction state ${slot.name} was used in a part of this mutation that was rolled back (a ctx.db write whose trigger threw, or ctx.sql.transaction) and whose error was caught: it may describe writes that did not happen. Let the error through, or do that part in a nested ctx.runMutation, which has its own state`,
    { slot: slot.name },
  );
