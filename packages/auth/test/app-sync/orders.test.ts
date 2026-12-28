/**
 * #217 c5c (docs/design/auth-sharding.md §5.2; #389 F1): the order walk of profile sync to app shards
 * (`walk.ts`), run against the code itself: H's `uver` triggers, the consistent read, `recordSync` and
 * `drainTargets` over the real `_ember_outbox`, and the app shard's inbox. Every walk is run twice, U homed on Auth
 * shard 0 and on Auth shard 1 (V on the other one: #392 Mira W1).
 *
 * - **Hooks and sends** (7,173 orders per homing): U's two updates and its delete, each after-hook a step of its own
 *   (a hook may run after a later write), every sending pass, delivery, lost acknowledgement (one) and apply turn at
 *   `app:x`. Split into one test per prefix of its tree (leaves of at most 543 orders, each asserted exactly; the
 *   tree's nodes are asserted to list every step enabled there, and its leaves to add up).
 * - **A failing subscriber** (182): U's subscriber throws once while V (another source) is updated: V is never held.
 * - **Two targets** (128): U's second update moves it to `app:y` (the per-user `shard` function), one acknowledgement
 *   lost: each target's rows go on whatever the other's state.
 * - **Late rows** (576): the clock jumps 8 days once, so every row sent before it is reconciled through H (the answer
 *   read at H when asked, applied a step later, any step in between).
 *
 * Checked after every step and at the end of each order: `walk.ts`'s I1–I9. Each mechanism is shown to run
 * (its totals pinned: failures, lost acknowledgements, reconciles), and each seeded bug is caught by the invariant it
 * breaks. Timing: ≈ 2 ms per order on the dev laptop, so the largest test (543 orders) takes ≈ 1 s of its 10 s.
 */
import { describe, expect, it } from "vitest";
import { explore, world, type Seed, type WalkOptions } from "./walk.ts";

type Tree = { [step: string]: Tree | number };

/** The hooks-and-sends walk's tree, for U homed on Auth shard `a` (`A0` or `A1`): a leaf is its exact count of orders. */
const sends = (a: string): Tree => ({ [`send ${a}`]: { [`${a}→app:x`]: 456, [`${a}→app:x!`]: 12, "U:h2": 277, "U:w3": 326 } });
const TREE = (a: string): Tree => ({
  "U:w1": {
    "U:h1": {
      "U:w2": { "U:h2": 49, "U:w3": 364, ...sends(a) },
      [`send ${a}`]: { [`${a}→app:x`]: 543, [`${a}→app:x!`]: 15, "U:w2": { [`${a}→app:x`]: 456, [`${a}→app:x!`]: 12, "U:h2": 277, "U:w3": 326 } },
    },
    "U:w2": {
      "U:h1": { "U:h2": 49, "U:w3": 364, ...sends(a) },
      "U:h2": { "U:h1": 49, "U:w3": 364, [`send ${a}`]: { [`${a}→app:x`]: 456, [`${a}→app:x!`]: 12, "U:h1": 277, "U:w3": 326 } },
      "U:w3": { "U:h1": 364, "U:h2": 364, "U:h3": 364 },
    },
  },
});

const leaves = (t: Tree, prefix: string[] = []): Array<[string[], number]> =>
  Object.entries(t).flatMap(([k, v]) => (typeof v === "number" ? [[[...prefix, k], v] as [string[], number]] : leaves(v, [...prefix, k])));
const nodes = (t: Tree, prefix: string[] = []): Array<[string[], string[]]> => [[prefix, Object.keys(t)], ...Object.entries(t).flatMap(([k, v]) => (typeof v === "number" ? [] : nodes(v, [...prefix, k])))];

async function enabledAfter(opts: WalkOptions, prefix: string[]): Promise<string[]> {
  const w = await world({}, opts);
  for (const e of prefix) await w.run(e);
  const enabled = w.enabled();
  await w.finish();
  w.release();
  return enabled;
}

for (const home of [0, 1] as const) {
  const a = `A${home}`;
  describe(`U homed on Auth shard ${home}, V on Auth shard ${1 - home}`, () => {
    const opts: WalkOptions = { home, script: ["name", "name", "delete"], lost: 1 };

    describe("hooks and sends: U's two updates and its delete, one acknowledgement lost", () => {
      for (const [prefix, count] of leaves(TREE(a))) {
        it(`${prefix.join(" > ")}: ${count} orders, every invariant held`, async () => {
          const r = await explore({}, opts, { from: prefix });
          expect(r.failing).toEqual([]);
          expect(r.orders).toBe(count);
        });
      }

      it("the tree lists every step enabled at each of its nodes, and its leaves add up to 7,173 orders", async () => {
        for (const [prefix, keys] of nodes(TREE(a))) expect([prefix, (await enabledAfter(opts, prefix)).sort()]).toEqual([prefix, [...keys].sort()]);
        expect(leaves(TREE(a)).reduce((s, [, n]) => s + n, 0)).toBe(7_173);
      });
    });

    it("a failing subscriber: U's throws once while V is updated on its own home; 182 orders, V never held", async () => {
      const r = await explore({}, { home, script: ["name"], v: true, throws: 1 });
      expect(r.failing).toEqual([]);
      expect(r.orders).toBe(182);
      expect(r.counts).toEqual({ applied: 364, failed: 182, reconciled: 0, delivered: 364, lostAcks: 0 });
    });

    it("two targets: U moves from app:x to app:y, one acknowledgement lost; 128 orders", async () => {
      const r = await explore({}, { home, script: ["name", "team"], lost: 1 });
      expect(r.failing).toEqual([]);
      expect(r.orders).toBe(128);
      expect(r.counts).toEqual({ applied: 218, failed: 0, reconciled: 0, delivered: 328, lostAcks: 82 });
    });

    it("late rows: the clock jumps 8 days once; every late row is reconciled through H; 576 orders", async () => {
      const r = await explore({}, { home, script: ["name", "delete"], late: true });
      expect(r.failing).toEqual([]);
      expect(r.orders).toBe(576);
      expect(r.counts).toEqual({ applied: 672, failed: 0, reconciled: 422, delivered: 1128, lostAcks: 0 });
    });
  });
}

describe("seeded bugs, each walked to its first failing order", () => {
  const A: WalkOptions = { home: 1, script: ["name", "name", "delete"], lost: 1 };
  const seeds: Array<[string, Seed, WalkOptions, RegExp]> = [
    ["the hook pairs the row and its uver read across a yield (no consistent read)", { splitRead: true }, A, /^I2 /],
    ["the inbox mark is recorded apart from its rows (a crash between)", { splitRecord: true }, A, /^I9: app:x holds/],
    ["the apply takes the oldest row first (arrival order)", { sql: (q) => q.replace(`ORDER BY "uver" DESC, "pseq" DESC LIMIT 1`, `ORDER BY "pseq" ASC LIMIT 1`) }, A, /^I7: /],
    ["the inbox has no due time (the alarm candidate reads nothing)", { sql: (q) => q.replace(`SELECT MIN("next_at") AS m FROM "_ember_auth_inbox"`, `SELECT NULL AS m`) }, A, /inbox has rows and no due time/],
    [
      "the inbox waits while any user backs off (a failing user holds another)",
      { sql: (q) => q.replace(`SELECT "userId" FROM "_ember_auth_inbox" WHERE "next_at" <= ? ORDER BY "next_at" LIMIT ?`, `SELECT "userId" FROM "_ember_auth_inbox" WHERE "next_at" <= ?1 AND NOT EXISTS (SELECT 1 FROM "_ember_auth_inbox" WHERE "next_at" > ?1) ORDER BY "next_at" LIMIT ?2`) },
      { home: 1, script: ["name"], v: true, throws: 1 },
      /^I6' /,
    ],
    [
      "the event as sent (newest first drops the user's create at a new target)",
      { sql: (q) => q.replace(`SELECT 1 AS x FROM "_ember_auth_sync" WHERE "userId" = ? AND "deleted" = 0`, `SELECT 1 AS x WHERE ? IS NOT NULL`) },
      { home: 1, script: ["name", "team"], lost: 1 },
      /^I10: /,
    ],
    ["one head for every target (a target held behind another)", { sql: (q) => q.replace(`WHERE x."shard" = o."shard")`, `WHERE o."shard" IS NOT NULL)`) }, { home: 1, script: ["name", "team"], lost: 1 }, /^I8 /],
  ];
  for (const [name, seed, opts, caught] of seeds) {
    it(`caught: ${name}`, async () => {
      const r = await explore(seed, opts, { first: true });
      expect(r.failing.length).toBe(1);
      expect(r.failing[0]!.violations.some((v) => caught.test(v))).toBe(true);
    });
  }
});
