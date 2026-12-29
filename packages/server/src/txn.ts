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
// the engine calls `nested` (a mutation it runs), `alone`, `rollback`, `flush` and `close`.

import { EmberError } from "./errors.ts";
import type { AnyDataModel, GenericDataModel } from "./schema.ts";
import type { TriggerCtx } from "./triggers.ts";
import type { AnyClaims } from "./types.ts";

const TXN_STATE = Symbol.for("ember.txnState");
/** The names defined while `ember codegen` evaluates the app, which refuses two slots of one name (cli build.ts). */
const DEFINED = Symbol.for("ember.txnState.defined");

export interface TxnStateOptions<S, DM extends GenericDataModel = AnyDataModel, Claims = AnyClaims> {
  /** Makes the value, on the first `ctx.txn.get(slot)` of a transaction (and, without `keep`, again after each of its flushes). */
  create: () => S;
  /**
   * Writes the value out, once the handler, its `onSuccess` hooks and the `returns` check are done, inside the mutation's
   * transaction: a throw fails the whole mutation. Synchronous. Its writes fire triggers. Without it, the slot only
   * carries a value between the parts of a transaction.
   */
  flush?: (ctx: TriggerCtx<DM, Claims>, state: S) => void;
  /** Slots flush from the lowest `order` to the highest (default 0), and by name within one. */
  order?: number;
  /**
   * One value until the mutation ends: a `get` during its flush, or after it, answers the same one, and it is flushed once. What is
   * added from then on is not written out: its own flush may look for that at its end. Without it (the default) a `get` in its own flush
   * starts a new round, and one in the flush of a later `order` throws `TxnStateFlushed`.
   */
  keep?: boolean;
}

/** What `defineTxnState` returns: the slot, known by its identity. */
export interface TxnStateSlot<S = unknown> {
  readonly name: string;
  readonly order: number;
  readonly [TXN_STATE]: { create: () => S; flush: ((ctx: unknown, state: never) => unknown) | undefined; keep: boolean };
}

export type DefineTxnState<DM extends GenericDataModel, Claims = AnyClaims> = <S>(name: string, options: TxnStateOptions<S, DM, Claims>) => TxnStateSlot<S>;

/** `ctx.txn` of a mutation or a trigger. */
export interface TxnState {
  /**
   * This transaction's value of the slot, created on first use. Get it where you use it, and do not keep it: not on `ctx`
   * in a `.use()`, nor across a call that may flush it. A part of the mutation that rolls back (a `ctx.db` write whose
   * trigger throws, `ctx.sql.transaction`) with its error caught makes a slot it got throw `TxnStateRolledBack`, since the
   * value may describe writes that did not happen. What such a part adds through a reference from outside is not seen, and is flushed.
   */
  get<S>(slot: TxnStateSlot<S>): S;
}

/** Untyped; `_generated/server` re-exports it typed with the app's DataModel. */
export const defineTxnState: DefineTxnState<AnyDataModel> = (name, options) => {
  const invalid = (why: string) => new EmberError("InvalidTxnState", `defineTxnState(${JSON.stringify(name)}): ${why}`);
  if (typeof name !== "string" || !name) throw invalid("the name must be a non-empty string");
  const { create, flush, order = 0, keep = false } = options ?? {};
  if (typeof create !== "function") throw invalid("create must be a function that returns the state");
  if (flush !== undefined && typeof flush !== "function") throw invalid("flush must be a function (ctx, state) => void");
  if (typeof order !== "number" || !Number.isFinite(order)) throw invalid("order must be a finite number");
  if (typeof keep !== "boolean") throw invalid("keep must be true or false");
  (globalThis as unknown as Record<symbol, string[] | undefined>)[DEFINED]?.push(name);
  return Object.freeze({ name, order, [TXN_STATE]: Object.freeze({ create, flush: flush as ((ctx: unknown, state: unknown) => unknown) | undefined, keep }) }) as never;
};

type AnySlot = TxnStateSlot;
type Entry = {
  value: unknown;
  /** The number of its last `get` (`TxnClock.gets`): what a savepoint that rolls back compares with where it began. */
  touched: number;
  /** A savepoint in which it was used rolled back: the value may describe writes that did not happen. */
  stale: boolean;
  /** Its flush has run, or is running: it is there still because its slot has `keep`. */
  flushed: boolean;
  /** It was used inside `writeRetained` (retain.ts), so its flush writes as if it were: it ends what began there. */
  retained: boolean;
};

/** What the calls of one mutation share: a savepoint of any of them may undo what triggers filled for another. */
export interface TxnClock {
  /** Counts `get`s: orders them against savepoints. */
  gets: number;
  /** The open frames with a slot in use. Made with the first. */
  used: Set<TxnFrame> | undefined;
}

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
  /** The ctx of the triggers that run in this call, and that of its flushes, each built on first use. */
  trigger: Record<string, unknown> | undefined;
  flushCtx: Record<string, unknown> | undefined;
  /** The slot being flushed: slots of an earlier order are done. */
  private flushing: AnySlot | null = null;
  /** False once the call is over: a value made now would never be written. */
  private open = true;

  /** `names`: the engine's slot by name, so two slots of one name never run together. */
  constructor(
    private readonly names: Map<string, AnySlot>,
    readonly clock: TxnClock = { gets: 0, used: undefined },
  ) {}

  /** The frame of a nested `ctx.runMutation`. */
  nested(): TxnFrame {
    return new TxnFrame(this.names, this.clock);
  }

  /** `retained`: asked for inside `writeRetained`. */
  get<S>(slot: TxnStateSlot<S>, retained = false): S {
    const def = defOf(slot);
    if (!this.open) {
      throw new EmberError("TxnStateFlushed", `ctx.txn.get(${slot.name}): the mutation this ctx belongs to has ended and flushed its state`, { slot: slot.name });
    }
    let e = this.slots?.get(slot);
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
      e = { value: created(slot), touched: 0, stale: false, flushed: false, retained };
      this.names.set(slot.name, slot);
      (this.slots ??= new Map()).set(slot, e);
      (this.clock.used ??= new Set()).add(this);
    }
    e.touched = ++this.clock.gets;
    e.retained ||= retained;
    return e.value as S;
  }

  /** A savepoint that began at `mark` (`clock.gets` then) rolled back, of this call or of one that it runs or that runs it. */
  rollback(mark: number): void {
    const { gets, used } = this.clock;
    if (gets === mark || !used) return;
    for (const frame of used) for (const e of frame.slots?.values() ?? []) if (e.touched > mark) e.stale = true;
  }

  /** Flushes every used slot. `run`: counts the run against the mutation's limit, and runs `flush` with what `retained` allows it. */
  flush(ctx: () => unknown, run: (slot: string, retained: boolean, flush: () => void) => void): void {
    const slots = this.slots;
    if (!slots) return;
    try {
      for (let slot = next(slots); slot; slot = next(slots)) {
        const e = slots.get(slot)!;
        if (e.stale) throw rolledBack(slot);
        this.flushing = slot;
        // Out first: a `get` during its own flush starts a new round, with a new value. (With `keep`: the same value, and no new round.)
        if (slot[TXN_STATE].keep) e.flushed = true;
        else slots.delete(slot);
        run(slot.name, e.retained, () => refuseAsync(slot![TXN_STATE].flush!(ctx(), e.value as never), `flush of the transaction state ${slot!.name}`));
      }
      // One that was kept has no turn left in which a part that rolled back since would be noticed. And it ends here: a replica's delivery
      // goes on after a flush, and what its next rows fill has a flush of its own.
      for (const [slot, e] of slots) {
        if (!e.flushed) continue;
        if (e.stale) throw rolledBack(slot);
        slots.delete(slot);
      }
    } finally {
      this.flushing = null;
    }
  }

  /** The call is over, returned or thrown. */
  close(): void {
    this.slots = undefined;
    this.clock.used?.delete(this);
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

/** The slot to flush next: the lowest order, then the first name. One without a `flush` never has a turn, nor a second one with `keep`. */
function next(slots: Map<AnySlot, Entry>): AnySlot | undefined {
  let best: AnySlot | undefined;
  for (const [s, e] of slots) {
    if (s[TXN_STATE].flush && !e.flushed && (!best || s.order < best.order || (s.order === best.order && s.name < best.name))) best = s;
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
      defOf(slot);
      if (!values.has(slot)) values.set(slot, created(slot));
      return values.get(slot) as never;
    },
  };
}

function defOf(slot: unknown): AnySlot[typeof TXN_STATE] {
  const def = (slot as AnySlot | null | undefined)?.[TXN_STATE];
  if (!def) throw new EmberError("InvalidTxnState", "ctx.txn.get(slot) takes what defineTxnState(...) returned");
  return def;
}

function created(slot: AnySlot): unknown {
  const value = slot[TXN_STATE].create();
  refuseAsync(value, `create of the transaction state ${slot.name}`);
  return value;
}

const rolledBack = (slot: AnySlot) =>
  new EmberError(
    "TxnStateRolledBack",
    `The transaction state ${slot.name} was used in a part of this mutation that was rolled back (a ctx.db write whose trigger threw, or ctx.sql.transaction) and whose error was caught: it may describe writes that did not happen. Let the error through, or do that part in a nested ctx.runMutation, which has its own state`,
    { slot: slot.name },
  );
