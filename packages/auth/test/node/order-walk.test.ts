/**
 * `order-walk.ts`: the walk that ends a run at a state met before says what a walk of every order in full says, on small
 * parts of the walks that use it (`shard-mirror-orders.test.ts` holds the same for its own). `sameFutures` is what the
 * merging rests on: two orders that meet in one state go on alike, so a state that misses something a later step reads
 * fails here, when one of these orders shows it. Memory of the product's outside its databases that only other orders
 * show is not seen here: `EMBER_WALK_FULL=1` runs them all.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as sync from "../app-sync/walk.ts";
import { sameFutures, walkOrders, type Known, type OrderRun } from "../order-walk.ts";
import * as refs from "./shard-refs-walk.ts";

/**
 * A toy: `a`, `b` and `c` (or `steps`) in every order. A `b` right before a `c` is remembered (its state `forgets` that),
 * and fails the order if `bad`, or enables one more step if `more`.
 */
function toy(o: { steps?: string; bad?: boolean; more?: boolean; forgets?: boolean; ran?: string[][] | undefined } = {}) {
  return async (): Promise<OrderRun<string>> => {
    const done: string[] = [];
    let bc = false;
    return {
      enabled: () => [...(o.steps ?? "abc"), ...(o.more && bc ? ["d"] : [])].filter((s) => !done.includes(s)),
      async run(step) {
        bc ||= step === "c" && done.at(-1) === "b";
        done.push(step);
      },
      state: () => (o.bad && bc && !o.forgets ? null : JSON.stringify([[...done].sort(), done.at(-1) === "b", ...(o.forgets ? [] : [bc])])),
      tally: () => ({ steps: done.length, bc: Number(bc) }),
      end: (order) => (o.ran?.push(order), o.bad && bc ? order.join("") : null),
      release: () => undefined,
    };
  };
}

describe("the walk of every order (order-walk.ts)", () => {
  it("counts each order once and sums its tally, whether its run was merged or not", async () => {
    const [full, merged]: string[][][] = [[], []];
    const steps = "abcde";
    const plain = await walkOrders({ open: toy({ steps, ran: full }), known: null });
    expect(plain).toEqual({ orders: 120, failing: [], tally: { steps: 600, bc: 24 } });
    const known: Known = new Map();
    expect(await walkOrders({ open: toy({ steps, ran: merged }), known })).toEqual(plain);
    expect(full).toHaveLength(120);
    expect(merged!.length).toBeLessThan(80);
    // Again with the states of the first walk: the first one is known, so one order runs. The answer is the same.
    const again: string[][] = [];
    expect(await walkOrders({ open: toy({ steps, ran: again }), known })).toEqual(plain);
    expect(again).toHaveLength(1);
    // The same one each time.
    await walkOrders({ open: toy({ steps, ran: again }), known });
    expect(again[1]).toEqual(again[0]);
  });

  it("a merged run goes on along one order, and throws when that fails or comes to a state not met after the known one", async () => {
    // `b` then `c` first, or last: the state is the same, what was remembered is not.
    const walk = (o: Parameters<typeof toy>[0]) => {
      const known: Known = new Map();
      return walkOrders({ open: toy({ ...o, steps: "acbe" }), known });
    };
    expect(await walk({ bad: true })).toMatchObject({ orders: 24 });
    await expect(walk({ bad: true, forgets: true })).rejects.toThrow("equal states ended differently");
    await expect(walk({ more: true, forgets: true })).rejects.toThrow("equal states went on differently");
  });

  it("names every failing order and the first one's number, however often its states were met", async () => {
    const plain = await walkOrders({ open: toy({ bad: true }), known: null });
    expect(plain.failing).toEqual(["abc", "bca"]);
    const known: Known = new Map();
    for (let i = 0; i < 2; i++) expect(await walkOrders({ open: toy({ bad: true }), known })).toEqual(plain);
    const first = await walkOrders({ open: toy({ bad: true }), from: ["b"], first: true, known: null });
    expect(first).toMatchObject({ orders: 2, failing: ["bca"] });
    expect(await walkOrders({ open: toy({ bad: true }), from: ["b"], first: true, known })).toEqual(first);
  });

  it("sameFutures names an order whose state left something out", async () => {
    expect(await sameFutures(toy({ bad: true }))).toMatchObject({ orders: 6, differs: null });
    expect((await sameFutures(toy({ bad: true, forgets: true }))).differs).not.toBeNull();
  });
});

describe("the reference walks (shard-refs-walk.ts)", () => {
  // As in the walks: `register`'s 2 s deadline never fires.
  beforeAll(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterAll(() => vi.useRealTimers());
  const none: refs.Seed = (q) => q;

  it.each([
    ["c5a1's, from O's mark of an earlier cycle", {}, true, ["A:start", "A:refAdd#1 at H"], 616],
    ["with an update and U's delete, U homed on O", { update: true, local: true }, false, [], 275],
    ["with an update and U's delete, two registrations crossing it", { update: true }, false, ["A:start", "A:refAdd#1 at H", "B:start", "B:refAdd#1 at H", "D:delete user"], 513],
    ["with an update, U alive at the end", { update: true, noDelete: true }, false, ["A:start", "A:refAdd#1 at H"], 1187],
  ] as const)("orders that meet in one state go on alike: %s", async (_name, opts, prior, from, orders) => {
    const r = await sameFutures(refs.runs(none, prior, opts), from);
    expect(r).toMatchObject({ orders, differs: null });
    expect(r.met).toBeGreaterThan(0);
  });

  it("orders that meet in one state go on alike: every order with an update, U alive at the end", async () => {
    // By parts, since a run has to end within half the registration window: the walk's own first run is open throughout.
    const open = refs.runs(none, false, { update: true, noDelete: true });
    const after = async (path: string[]) => {
      const w = await open();
      for (const e of path) await w.run(e);
      const next = w.enabled().map((e) => [...path, e]);
      await w.release();
      return next;
    };
    const futures = new Map<string, string>();
    let orders = 0;
    for (const first of await after([]))
      for (const from of await after(first)) {
        const r = await sameFutures(open, from, futures);
        expect(r.differs).toBeNull();
        orders += r.orders;
      }
    expect(orders).toBe(9829);
  }, 60_000);

  // The first: a run that broke an invariant on its way comes to the state of one that did not, and is not merged into it.
  it.each([
    [
      "a registration's answer replaces a newer one",
      (q: string) =>
        q
          .replace(`CASE WHEN excluded."uver" > "_ember_auth_ref_pending"."uver" THEN excluded."row" ELSE "_ember_auth_ref_pending"."row" END`, `excluded."row"`)
          .replace(`MAX(excluded."uver", "_ember_auth_ref_pending"."uver")`, `excluded."uver"`),
      { update: true, noDelete: true },
      ["A:start", "A:refAdd#1 at H", "B:start", "P:update user"],
    ],
    ["the home's update leaves its own registration", (q: string) => q.replace(/UPDATE "_ember_auth_ref_pending" SET "row" = json_object[^;]*; END/, "END"), { update: true, local: true, noDelete: true }, []],
    ["no bump at the update", (q: string) => q.replace(`DO UPDATE SET "uver" = "uver" + 1, "deleted" = 0`, `DO UPDATE SET "uver" = "uver", "deleted" = 0`), { update: true, noDelete: true }, ["A:start", "A:refAdd#1 at H"]],
    ["no strip of the queued rows at the delete", (q: string) => q.replace(/UPDATE "_ember_auth_queue" SET "msg" = json_object\('t', 'userRow'[^;]*; /, ""), { update: true }, ["B:start", "B:refAdd#1 at H", "P:update user", "D:delete user"]],
  ] as const)("seeded (%s): the same failing orders, in the same order, as a walk that merges nothing", async (_name, seed, opts, from) => {
    const plain = await refs.explore(seed, { opts, from, merge: false });
    expect(plain.failing.length).toBeGreaterThan(0);
    expect(await refs.explore(seed, { opts, from })).toEqual(plain);
  });
});

describe("the profile sync walk (app-sync/walk.ts)", () => {
  it.each([
    ["a failing subscriber", { home: 0, script: ["name"], v: true, throws: 1 }, [], 182],
    ["two targets, an acknowledgement lost", { home: 1, script: ["name", "team"], lost: 1 }, [], 128],
    ["late rows", { home: 0, script: ["name", "delete"], late: true }, [], 576],
    ["hooks and sends", { home: 1, script: ["name", "name", "delete"], lost: 1 }, ["U:w1", "U:w2", "U:h1", "send A1", "U:h2"], 277],
  ] as const)("orders that meet in one state go on alike: %s", async (_name, opts, from, orders) => {
    const r = await sameFutures(sync.runs({}, opts), from);
    expect(r).toMatchObject({ orders, differs: null });
    expect(r.met).toBeGreaterThan(0);
  });

  it.each<[string, sync.Seed, sync.WalkOptions]>([
    ["the row and its uver read across a yield", { splitRead: true }, { home: 1, script: ["name", "name"] }],
    ["the mark recorded apart from its rows", { splitRecord: true }, { home: 1, script: ["name", "team"] }],
    ["one head for every target", { sql: (q) => q.replace(`WHERE x."shard" = o."shard")`, `WHERE o."shard" IS NOT NULL)`) }, { home: 1, script: ["name", "team"], lost: 1 }],
  ])("seeded (%s): the same failing orders, in the same order, as a walk that merges nothing", async (_name, seed, opts) => {
    const plain = await sync.explore(seed, opts, { merge: false });
    expect(plain.failing.length).toBeGreaterThan(0);
    expect(await sync.explore(seed, opts)).toEqual(plain);
  });
});
