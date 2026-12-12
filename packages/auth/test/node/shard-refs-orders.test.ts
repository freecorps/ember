/**
 * #217 c5a1 (docs/design/auth-sharding.md §6.2, review A F1): every order of §6.2's messages for one user U homed on H
 * and one organization shard O, run against `refs.ts` itself (its triggers and its `register`/`refAdd`/`apply`) on two
 * `node:sqlite` databases, with every step scheduled explicitly (no timer: each process runs to its next yield point
 * and stops there until the driver picks it). Each run reads the clock once, as it starts, for every `now` of its
 * shards; the commit trigger's 60 s window reads SQLite's own clock, so a run that lasted 30 s fails the walk rather
 * than let the window decide an order (review B m2).
 *
 * The processes and their steps:
 * - **A**, a request on O adding a team member for U: it starts (and, unless O already references U, sends `refAdd`
 *   with a fresh `v`), H receives the `refAdd`, O receives H's answer (and registers, or asks again once on `stale`),
 *   then the row commits (or the commit trigger refuses it);
 * - **B**, a request on O adding a member for U and removing it: the same steps, then the removal (the last row's
 *   `refDel`, queued to H);
 * - **D**, U's delete on H (its `userDeleted`, queued to every shard H lists live);
 * - the deliveries of O's queue to H (`refDel`) and of H's queue to O (`userDeleted`), each whenever it holds a message.
 *
 * The harness is `shard-refs-walk.ts` (shared with c5a2's walk, which adds a profile update). Every complete order is run (a depth-first walk that replays each prefix from scratch, one test per prefix of one
 * or two steps so that each fits the test's time budget with a wide margin), twice: from an empty state,
 * and from O's mark of an earlier cycle (O referenced U minutes ago, its last row left, `refDel(5)` delivered: the
 * 10 minutes of retention), so a later `refDel` updates the mark (review B m1). Each order ends in a state checked
 * against §6.2's invariants: no row, no copy and no registration (the user's fields) on O for a deleted user; no row on
 * O without a live reference on H; a copy on O exactly when a row names U there. The reviewer's probe is one of these
 * orders, also run by name. Seeds: the code before each of c5a1-2, c5a1-3, F1, review B's m1 and n1 (its SQL
 * rewritten), each walked until its first failing order (caught).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { shardOf } from "../../src/routing.ts";
import { explore, H, runOrder, U, world, type Seed } from "./shard-refs-walk.ts";

const N = 2;

/**
 * The prefixes the full walks start from (each asserted to be every enabled step there): A's and B's first steps
 * split once more, D's not (its walk is small). A walk per prefix, together every order.
 */
const SPLIT: Record<string, string[] | null> = {
  "A:start": ["A:refAdd#1 at H", "B:start", "D:delete user"],
  "B:start": ["A:start", "B:refAdd#1 at H", "D:delete user"],
  "D:delete user": null,
};
const PREFIXES = Object.entries(SPLIT).flatMap(([first, seconds]) => (seconds ? seconds.map((second) => [first, second]) : [[first]]));

const none: Seed = (q) => q;
/** F1: `register` keeps an answer older than O's own last `refDel` (no check of O's mark). */
const seedF1: Seed = (q) => q.replace(`AND "live" = 0 AND "v" > ?`, `AND "live" = 0 AND "v" > ? AND 0`);
/** c5a1-2: H answers a registration whatever it holds (no `stale`). */
const seedH: Seed = (q) => q.replace(`SELECT "live" FROM "_ember_auth_refs"`, `SELECT 1 AS "live" FROM "_ember_auth_refs"`);
/** c5a1-3: a registration outlives the `refDel` and the row it let in (pending never deleted by a commit or a drop). */
const seedPending: Seed = (q) => q.replace(/DELETE FROM "_ember_auth_ref_pending" WHERE "userId" = (OLD|NEW)\."userId"; /g, "");
/** Review B m1: O's mark frozen at its first `refDel` (the `_d` trigger's upsert never updates it). */
const seedMark: Seed = (q) => q.replace(`ON CONFLICT ("userId", "shard") DO UPDATE SET "v" = excluded."v", "live" = 0, "at" = excluded."at"; `, `ON CONFLICT ("userId", "shard") DO NOTHING; `);
/** Review B n1: the registration written after a `userDeleted` applied on O (no tombstone check with it). */
const seedGone: Seed = (q) => q.replace(`SELECT 1 AS "gone" FROM "_ember_auth_ref_tombs" WHERE "userId" = ?`, `SELECT 1 AS "gone" FROM "_ember_auth_ref_tombs" WHERE 0 AND "userId" = ?`);

/** The full walks' states: the seed and whether O starts with an earlier cycle's mark. */
const STATES = [
  ["an empty state", none, false],
  ["O's mark of an earlier cycle (review B m1)", none, true],
  ["an empty state, H's `stale` removed (O's check covers it: H holds a newer refDel than an answer only after O recorded it)", seedH, false],
] as const;
/** The exact count of complete orders per state and prefix: a different count is a different walk. */
const ORDERS: Record<string, Record<string, number>> = {
  "an empty state": {
    "A:start, A:refAdd#1 at H": 616,
    "A:start, B:start": 1443,
    "A:start, D:delete user": 10,
    "B:start, A:start": 1443,
    "B:start, B:refAdd#1 at H": 1280,
    "B:start, D:delete user": 10,
    "D:delete user": 20,
  },
  "O's mark of an earlier cycle (review B m1)": {
    "A:start, A:refAdd#1 at H": 616,
    "A:start, B:start": 1443,
    "A:start, D:delete user": 10,
    "B:start, A:start": 1443,
    "B:start, B:refAdd#1 at H": 1280,
    "B:start, D:delete user": 10,
    "D:delete user": 20,
  },
  "an empty state, H's `stale` removed (O's check covers it: H holds a newer refDel than an answer only after O recorded it)": {
    "A:start, A:refAdd#1 at H": 616,
    "A:start, B:start": 1443,
    "A:start, D:delete user": 10,
    "B:start, A:start": 1443,
    "B:start, B:refAdd#1 at H": 1280,
    "B:start, D:delete user": 10,
    "D:delete user": 20,
  },
};

/** The reviewer's probe (review A, F1): H answers A's `refAdd`; B adds and removes a member, its `refDel` reaches H; then A's answer reaches O. */
const PROBE = ["A:start", "A:refAdd#1 at H", "B:start", "B:refAdd#1 at H", "B:answer#1 at O", "B:commit", "B:remove", "O→H", "A:answer#1 at O"];

describe("c5a1: every order of §6.2's messages for one user and one organization shard (review A F1)", () => {
  // `register`'s 2 s deadline never fires: a request waits at its step for as long as the walk takes elsewhere.
  beforeAll(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterAll(() => vi.useRealTimers());
  it("the user is homed on H, not O", () => expect(shardOf(U, N)).toBe(H));

  it("the reviewer's probe: A's answer, older than B's refDel that H already applied, is stale; A registers again and the user's delete reaches its row", async () => {
    const r = await runOrder(none, PROBE);
    expect(r.order.slice(PROBE.length, PROBE.length + 2)).toEqual(["A:refAdd#2 at H", "A:answer#2 at O"]);
    expect(r.outs).toEqual(["A: committed", "B: removed", "D: deleted"]);
    expect(r.violations).toEqual([]);
  });

  it("seeded (F1, no check of O's last refDel): the probe leaves A's team member for a deleted user", async () => {
    const r = await runOrder(seedF1, PROBE);
    expect(r.outs).toEqual(["A: committed", "B: removed", "D: deleted"]);
    expect(r.violations).toEqual(["rows of a deleted user on O: teamMember", "the copy of a deleted user on O"]);
  });

  it("the full walks' prefixes are every enabled step where they split: together they cover every order", async () => {
    for (const prior of [false, true]) {
      expect((await world(none, prior)).enabled()).toEqual(Object.keys(SPLIT));
      for (const [first, seconds] of Object.entries(SPLIT)) {
        if (!seconds) continue;
        const w = await world(none, prior);
        await w.run(first);
        expect(w.enabled(), first).toEqual(seconds);
      }
    }
  });

  // The full walks, one `it` per state and prefix (each well within the test's time budget, every order kept), each
  // pinned to its exact count of complete orders (`ORDERS`); the table itself is checked on its own, below.
  for (const [state, seed, prior] of STATES) {
    for (const from of PREFIXES) {
      it(`every order from ${state} starting with ${from.join(", ")} holds the invariants (${ORDERS[state]![from.join(", ")]} orders)`, async () => {
        const t0 = performance.now();
        const { orders, failing } = await explore(seed, { prior, from });
        console.log(`c5a1 orders from ${state}, ${from.join(", ")}: ${orders} complete orders in ${Math.round(performance.now() - t0)} ms`);
        expect(failing.slice(0, 3)).toEqual([]);
        expect(orders).toBe(ORDERS[state]![from.join(", ")]);
      });
    }
  }

  it("the pinned counts: per state, one per prefix of the partition, summing to every complete order (4,822)", () => {
    for (const [state] of STATES) {
      expect(Object.keys(ORDERS[state]!), state).toEqual(PREFIXES.map((f) => f.join(", ")));
      expect(Object.values(ORDERS[state]!).reduce((a, b) => a + b, 0), state).toBe(4822);
    }
    expect(Object.keys(ORDERS)).toEqual(STATES.map(([state]) => state));
  });

  // Each seed walks until its first failing order (caught), from the state that shows it.
  for (const [name, seed, prior] of [
    ["F1 (no check of O's last refDel)", seedF1, false],
    ["c5a1-3 (a registration outlives the refDel)", seedPending, false],
    ["c5a1-2 (the registration before it: H's `stale` and O's check both gone)", (q: string) => seedF1(seedH(q)), false],
    ["review B m1 (O's mark frozen at its first refDel), from an earlier cycle's mark", seedMark, true],
    ["review B n1 (a registration written after userDeleted)", seedGone, false],
  ] as const) {
    it(`seeded (${name}): caught by an order`, async () => {
      const t0 = performance.now();
      const { orders, failing } = await explore(seed, { prior, first: true });
      console.log(`c5a1 orders, seed ${name}: caught at order ${orders} in ${Math.round(performance.now() - t0)} ms: ${JSON.stringify(failing[0] ?? null)}`);
      expect(failing).toHaveLength(1);
    });
  }
});
