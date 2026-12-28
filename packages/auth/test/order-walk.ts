/**
 * The depth-first walk of every order of a protocol's steps, shared by the order walks of `test/node` and
 * `test/app-sync`. A branch is a run of the code itself, replayed from its start.
 *
 * **Every order counts, and no state is walked twice.** Many orders meet in one state: after `A` then `B` two shards
 * often hold what they hold after `B` then `A`. What can follow depends on the state alone, so the orders after it, and
 * that all of them held, are known once they were walked. A run that comes to such a state adds their number and ends
 * there. A count is thus the count of a walk without this, to the unit.
 *
 * It rests on `state()` being the whole state: all that the steps to come, or their checks, can read. A walk writes the
 * full contents of its databases, what its own checks remember, and for each process that waits at a step everything it
 * was given since it began (its position alone says nothing of its locals). Two orders that differ in any of these are
 * two states.
 *
 * **What it cannot hold is the product's own memory** outside its databases: a variable of a module, a field of an object
 * that several requests share, a map keyed by the shard's `sql`. There is none that a step reads today. For the day there
 * is:
 *
 * - A run that comes to a known state goes on along one order (drawn from the state, so always the same one). It has to
 *   hold, and to come only to states that are known after that one: another state, or a failure, throws.
 * - `sameFutures` walks everything and wants equal states to have equal futures. `node/order-walk.test.ts` and
 *   `node/shard-mirror-orders.test.ts` run it on small walks and on parts of the large ones.
 * - Both see such memory only where one of their orders shows it. **`EMBER_WALK_FULL=1` merges nothing**: every order is
 *   run, with the same counts and the same tests.
 *
 * Only a state whose orders all held is remembered. One with a failing order after it is walked again each time, so
 * the failing orders, their number and which comes first are also those of a walk that merges nothing.
 */

import { createHash } from "node:crypto";

export type Tally = Record<string, number>;

/** One run of the protocol, at some step of an order. */
export interface OrderRun<F> {
  /** The steps that may come next, always in the same order for the same state. */
  enabled(): string[];
  run(step: string): Promise<void>;
  /** The whole state as text, or null for a run that already failed (never merged). */
  state(): string | null;
  /** Numbers that only grow along a run and that no step reads, summed over the complete orders. */
  tally?(): Tally;
  /** Ends a complete order: what it broke, or null. */
  end(order: string[]): Promise<F | null> | F | null;
  /** The run is over, complete or not: no step of it runs again. */
  release(): Promise<void> | void;
}

/** Whether to run every order (`EMBER_WALK_FULL=1`): then the walks keep no states. */
export const WALK_FULL = process.env["EMBER_WALK_FULL"] === "1";

/** What is known of a state whose orders all held: how many follow, and what they add to the tally from there. */
export type Known = Map<string, { orders: number; rest: Tally }>;

export interface WalkResult<F> {
  orders: number;
  failing: F[];
  tally: Tally;
}

const add = (to: Tally, t: Tally, times = 1) => {
  for (const [k, n] of Object.entries(t)) to[k] = (to[k] ?? 0) + n * times;
};

class Found extends Error {}

/**
 * Every complete order that starts with `from`. With `first` it stops at the first failing one, `orders` its number.
 * `known` holds the states met: pass the same map to walks of the same protocol, options and seed, or null to merge
 * nothing.
 */
export async function walkOrders<F>(o: { open: () => Promise<OrderRun<F>>; from?: readonly string[] | undefined; first?: boolean | undefined; known: Known | null }): Promise<WalkResult<F>> {
  let orders = 0;
  const failing: F[] = [];
  const total: Tally = {};
  const replay = async (prefix: readonly string[]) => {
    const w = await o.open();
    for (const e of prefix) await w.run(e);
    return w;
  };
  /** One order after a state that is known, whose orders all held: so must this one, through states that are known too. */
  const goOn = async (prefix: string[], w: OrderRun<F>, state: string): Promise<void> => {
    const draw = createHash("sha256").update(state).digest();
    const order = [...prefix];
    for (let next = w.enabled(), i = 0; next.length; next = w.enabled(), i++) {
      const e = next[draw.readUInt16LE((2 * i) % draw.length) % next.length]!;
      await w.run(e);
      order.push(e);
      const to = w.state();
      // A complete order's last state is not kept.
      if (to === null || o.known!.has(to) !== w.enabled().length > 0) throw new Error(`equal states went on differently, so a walk's state() misses something: after ${order.join(", ")}, merged at ${prefix.join(", ")}`);
    }
    const failed = await w.end(order);
    if (failed !== null) throw new Error(`equal states ended differently, so a walk's state() misses something: ${JSON.stringify(failed)}, merged at ${prefix.join(", ")}`);
  };
  const walk = async (prefix: string[], w: OrderRun<F>): Promise<void> => {
    const next = w.enabled();
    if (!next.length) {
      orders++;
      const failed = await w.end(prefix);
      add(total, w.tally?.() ?? {});
      await w.release();
      if (failed !== null) {
        failing.push(failed);
        if (o.first) throw new Found();
      }
      return;
    }
    const here = { ...w.tally?.() };
    const state = o.known ? w.state() : null;
    const met = state === null ? undefined : o.known!.get(state);
    if (met) {
      orders += met.orders;
      add(total, met.rest);
      add(total, here, met.orders);
      await goOn(prefix, w, state!);
      await w.release();
      return;
    }
    const before = { orders, failing: failing.length, total: { ...total } };
    // The last branch goes on in the run at hand, each other one in a run that replays the prefix.
    for (const [i, e] of next.entries()) {
      const run = i === next.length - 1 ? w : await replay(prefix);
      await run.run(e);
      await walk([...prefix, e], run);
    }
    if (state === null || failing.length !== before.failing) return;
    const after = orders - before.orders;
    const rest = { ...total };
    add(rest, before.total, -1);
    add(rest, here, -after);
    o.known!.set(state, { orders: after, rest });
  };
  const from = [...(o.from ?? [])];
  await walk(from, await replay(from)).catch((e: unknown) => {
    if (!(e instanceof Found)) throw e;
  });
  return { orders, failing, tally: total };
}

/**
 * What the merging rests on, checked: every order walked in full, each state met again has to go on as it did the first
 * time (the same steps, to the same states, with the same end). Returns the orders, the number of states and the
 * first steps of a run that went on differently from an equal state, or null. `futures` holds what followed each state:
 * the parts of one walk can share it, as they share `known`.
 */
export async function sameFutures<F>(open: () => Promise<OrderRun<F>>, from: readonly string[] = [], futures = new Map<string, string>()): Promise<{ orders: number; states: number; met: number; differs: string[] | null }> {
  let orders = 0;
  let met = 0;
  let differs: string[] | null = null;
  const replay = async (prefix: readonly string[]) => {
    const w = await open();
    for (const e of prefix) await w.run(e);
    return w;
  };
  const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("base64");
  const walk = async (prefix: string[], w: OrderRun<F>): Promise<string> => {
    const next = w.enabled();
    const state = w.state();
    const here = { ...w.tally?.() };
    let future: unknown;
    if (!next.length) {
      orders++;
      const end = await w.end(prefix);
      const rest = { ...w.tally?.() };
      add(rest, here, -1);
      future = [end === null, rest];
      await w.release();
    } else {
      const after: unknown[] = [];
      for (const [i, e] of next.entries()) {
        const run = i === next.length - 1 ? w : await replay(prefix);
        await run.run(e);
        const step = { ...run.tally?.() };
        add(step, here, -1);
        after.push([e, step, run.state() === null ? null : digest(run.state()), await walk([...prefix, e], run)]);
      }
      future = after;
    }
    const f = digest(future);
    if (state !== null) {
      const known = futures.get(state);
      if (known !== undefined) met++;
      if (known !== undefined && known !== f) differs ??= prefix;
      futures.set(state, known ?? f);
    }
    return f;
  };
  await walk([...from], await replay(from));
  return { orders, states: futures.size, met, differs };
}

type Row = Record<string, unknown>;

/**
 * A database's whole contents as text, its tables in the order of `tables`, each in its own scan order. A value that is
 * the real clock's (between `clock.from` and now) is written `now`: it differs from run to run, and a walk that uses
 * the real clock has to show that no step tells two of them apart.
 */
export function contents(read: (table: string) => Row[], tables: readonly string[], clock?: { from: number }): string {
  const until = Date.now() + 1;
  return JSON.stringify(
    tables.map((t) => {
      const rows = read(t).map((r) => Object.values(r));
      if (clock) for (const r of rows) for (let i = 0; i < r.length; i++) if (typeof r[i] === "number" && (r[i] as number) >= clock.from && (r[i] as number) <= until) r[i] = "now";
      return rows;
    }),
  );
}

/** What a statement answers: Cloudflare's cursor, or the server package's driver. */
type Result = { toArray(): Row[] } | { rows: unknown[] };

/** What a run's shards share: which process runs now, and whether the run is over. */
export interface Running {
  /** Everything the process that runs now was given since it began, or null when what runs holds nothing between steps. */
  given: unknown[] | null;
  over: boolean;
}

/**
 * `sql` for one run, with the rows of each statement also written to what the running process was given: what it may
 * still hold of them when it waits. **One object for all of a shard's processes**, as a Durable Object has one: the
 * product may keep memory by it. No statement runs once the run is over: a process left waiting in it cannot write to a
 * database that another run has.
 */
export function noted<S extends { exec(q: string, ...params: never[]): Result }>(sql: S, run: Running): S {
  const exec = (q: string, ...params: never[]) => {
    if (run.over) throw new Error(`a statement of a run that is over: ${q}`);
    const r = sql.exec(q, ...params);
    run.given?.push("rows" in r ? r.rows : r.toArray());
    return r;
  };
  return { ...sql, exec };
}
