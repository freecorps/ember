/**
 * #217 c5a2 (docs/design/auth-sharding.md §6.2, §6.3; #389 F1): c5a1's order walk (`shard-refs-walk.ts`) with **P**, a
 * profile update of U on H, added to A (add a team member), B (add a member, then remove it) and D (U's delete). P's
 * update bumps U's `uver` and queues a `userRow` to every shard H lists live, so every order of the registration's
 * `refAdd`, its answer, the commits, the removal's `refDel`, the update's `userRow` (and O's `refDel` answering it when
 * O no longer references U) and the `userDeleted` is run against `refs.ts` itself.
 *
 * Each order is checked after every step (O's newest row of U, its copy or its registration, never goes back by
 * `uver`; once U is deleted no message queued on H carries its fields) and at its end: c5a1's invariants, no
 * registration left in flight on O, and O's copy equal to H's row at H's `uver` (convergence). D runs in every complete
 * order it is part of, so the convergence is checked by a second walk without D (U alive at every end).
 *
 * Each walk is run twice, from an empty state and from O's mark of an earlier cycle (review B m1): 138,611 complete
 * orders each with D, 9,829 without. Each walk is split into one test per prefix of its tree (a prefix is split further
 * while it holds more than 6,000 orders, and each split is asserted to be every enabled step there), so each test fits
 * the 10 s budget with a wide margin; each asserts its exact count of complete orders, and a test of its own checks the
 * table.
 * Two more walks put U's home on O itself (H = O, Mira r4898984234): its registrations are O's own, and P's update
 * reaches them in place, which the cross-shard walks cannot (there the home holds no registration of U): 275 orders
 * with D, 60 without.
 *
 * Seeds: the code before the walk's two findings (a registration's answer overwriting a newer one; the commit's copy
 * ignoring a newer registration), four rewrites of the feed (no in-flight keep, no strip, no bump, an answer without
 * `uver`) and the home's update leaving its own registration, each walked until its first failing order (caught), the
 * findings also by their own order.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { explore, runOrder, world, type Seed } from "./shard-refs-walk.ts";

type Tree = { [step: string]: Tree | null };

/** The walk with D, partitioned: a leaf is one test's walk, a node lists every step enabled after its prefix. */
const TREE: Tree = {
  "A:start": {
    "A:refAdd#1 at H": {
      "A:answer#1 at O": null,
      "B:start": {
        "A:answer#1 at O": null,
        "B:refAdd#1 at H": {
          "A:answer#1 at O": null,
          "B:answer#1 at O": null,
          "P:update user": null,
          "D:delete user": null,
        },
        "P:update user": null,
        "D:delete user": null,
      },
      "P:update user": null,
      "D:delete user": null,
    },
    "B:start": {
      "A:refAdd#1 at H": {
        "A:answer#1 at O": null,
        "B:refAdd#1 at H": {
          "A:answer#1 at O": null,
          "B:answer#1 at O": null,
          "P:update user": null,
          "D:delete user": null,
        },
        "P:update user": null,
        "D:delete user": null,
      },
      "B:refAdd#1 at H": {
        "A:refAdd#1 at H": {
          "A:answer#1 at O": null,
          "B:answer#1 at O": null,
          "P:update user": null,
          "D:delete user": null,
        },
        "B:answer#1 at O": {
          "A:refAdd#1 at H": null,
          "B:commit": null,
          "P:update user": null,
          "D:delete user": null,
        },
        "P:update user": null,
        "D:delete user": null,
      },
      "P:update user": null,
      "D:delete user": null,
    },
    "P:update user": null,
    "D:delete user": null,
  },
  "B:start": {
    "A:start": {
      "A:refAdd#1 at H": {
        "A:answer#1 at O": null,
        "B:refAdd#1 at H": {
          "A:answer#1 at O": null,
          "B:answer#1 at O": null,
          "P:update user": null,
          "D:delete user": null,
        },
        "P:update user": null,
        "D:delete user": null,
      },
      "B:refAdd#1 at H": {
        "A:refAdd#1 at H": {
          "A:answer#1 at O": null,
          "B:answer#1 at O": null,
          "P:update user": null,
          "D:delete user": null,
        },
        "B:answer#1 at O": {
          "A:refAdd#1 at H": null,
          "B:commit": null,
          "P:update user": null,
          "D:delete user": null,
        },
        "P:update user": null,
        "D:delete user": null,
      },
      "P:update user": null,
      "D:delete user": null,
    },
    "B:refAdd#1 at H": {
      "A:start": {
        "A:refAdd#1 at H": {
          "A:answer#1 at O": null,
          "B:answer#1 at O": null,
          "P:update user": null,
          "D:delete user": null,
        },
        "B:answer#1 at O": {
          "A:refAdd#1 at H": null,
          "B:commit": null,
          "P:update user": null,
          "D:delete user": null,
        },
        "P:update user": null,
        "D:delete user": null,
      },
      "B:answer#1 at O": null,
      "P:update user": {
        "A:start": null,
        "B:answer#1 at O": null,
        "D:delete user": null,
        "H→O": null,
      },
      "D:delete user": null,
    },
    "P:update user": null,
    "D:delete user": null,
  },
  "P:update user": {
    "A:start": null,
    "B:start": null,
    "D:delete user": null,
  },
  "D:delete user": {
    "A:start": null,
    "B:start": null,
    "P:update user": null,
  },
};

const ORDERS: Record<string, number> = {
  "A:start, A:refAdd#1 at H, A:answer#1 at O": 990,
  "A:start, A:refAdd#1 at H, B:start, A:answer#1 at O": 1638,
  "A:start, A:refAdd#1 at H, B:start, B:refAdd#1 at H, A:answer#1 at O": 990,
  "A:start, A:refAdd#1 at H, B:start, B:refAdd#1 at H, B:answer#1 at O": 3750,
  "A:start, A:refAdd#1 at H, B:start, B:refAdd#1 at H, P:update user": 1675,
  "A:start, A:refAdd#1 at H, B:start, B:refAdd#1 at H, D:delete user": 513,
  "A:start, A:refAdd#1 at H, B:start, P:update user": 2631,
  "A:start, A:refAdd#1 at H, B:start, D:delete user": 143,
  "A:start, A:refAdd#1 at H, P:update user": 3575,
  "A:start, A:refAdd#1 at H, D:delete user": 319,
  "A:start, B:start, A:refAdd#1 at H, A:answer#1 at O": 1638,
  "A:start, B:start, A:refAdd#1 at H, B:refAdd#1 at H, A:answer#1 at O": 990,
  "A:start, B:start, A:refAdd#1 at H, B:refAdd#1 at H, B:answer#1 at O": 3750,
  "A:start, B:start, A:refAdd#1 at H, B:refAdd#1 at H, P:update user": 1675,
  "A:start, B:start, A:refAdd#1 at H, B:refAdd#1 at H, D:delete user": 513,
  "A:start, B:start, A:refAdd#1 at H, P:update user": 2631,
  "A:start, B:start, A:refAdd#1 at H, D:delete user": 143,
  "A:start, B:start, B:refAdd#1 at H, A:refAdd#1 at H, A:answer#1 at O": 990,
  "A:start, B:start, B:refAdd#1 at H, A:refAdd#1 at H, B:answer#1 at O": 3750,
  "A:start, B:start, B:refAdd#1 at H, A:refAdd#1 at H, P:update user": 1675,
  "A:start, B:start, B:refAdd#1 at H, A:refAdd#1 at H, D:delete user": 513,
  "A:start, B:start, B:refAdd#1 at H, B:answer#1 at O, A:refAdd#1 at H": 3750,
  "A:start, B:start, B:refAdd#1 at H, B:answer#1 at O, B:commit": 5037,
  "A:start, B:start, B:refAdd#1 at H, B:answer#1 at O, P:update user": 2791,
  "A:start, B:start, B:refAdd#1 at H, B:answer#1 at O, D:delete user": 285,
  "A:start, B:start, B:refAdd#1 at H, P:update user": 5477,
  "A:start, B:start, B:refAdd#1 at H, D:delete user": 473,
  "A:start, B:start, P:update user": 1443,
  "A:start, B:start, D:delete user": 30,
  "A:start, P:update user": 2069,
  "A:start, D:delete user": 58,
  "B:start, A:start, A:refAdd#1 at H, A:answer#1 at O": 1638,
  "B:start, A:start, A:refAdd#1 at H, B:refAdd#1 at H, A:answer#1 at O": 990,
  "B:start, A:start, A:refAdd#1 at H, B:refAdd#1 at H, B:answer#1 at O": 3750,
  "B:start, A:start, A:refAdd#1 at H, B:refAdd#1 at H, P:update user": 1675,
  "B:start, A:start, A:refAdd#1 at H, B:refAdd#1 at H, D:delete user": 513,
  "B:start, A:start, A:refAdd#1 at H, P:update user": 2631,
  "B:start, A:start, A:refAdd#1 at H, D:delete user": 143,
  "B:start, A:start, B:refAdd#1 at H, A:refAdd#1 at H, A:answer#1 at O": 990,
  "B:start, A:start, B:refAdd#1 at H, A:refAdd#1 at H, B:answer#1 at O": 3750,
  "B:start, A:start, B:refAdd#1 at H, A:refAdd#1 at H, P:update user": 1675,
  "B:start, A:start, B:refAdd#1 at H, A:refAdd#1 at H, D:delete user": 513,
  "B:start, A:start, B:refAdd#1 at H, B:answer#1 at O, A:refAdd#1 at H": 3750,
  "B:start, A:start, B:refAdd#1 at H, B:answer#1 at O, B:commit": 5037,
  "B:start, A:start, B:refAdd#1 at H, B:answer#1 at O, P:update user": 2791,
  "B:start, A:start, B:refAdd#1 at H, B:answer#1 at O, D:delete user": 285,
  "B:start, A:start, B:refAdd#1 at H, P:update user": 5477,
  "B:start, A:start, B:refAdd#1 at H, D:delete user": 473,
  "B:start, A:start, P:update user": 1443,
  "B:start, A:start, D:delete user": 30,
  "B:start, B:refAdd#1 at H, A:start, A:refAdd#1 at H, A:answer#1 at O": 990,
  "B:start, B:refAdd#1 at H, A:start, A:refAdd#1 at H, B:answer#1 at O": 3750,
  "B:start, B:refAdd#1 at H, A:start, A:refAdd#1 at H, P:update user": 1675,
  "B:start, B:refAdd#1 at H, A:start, A:refAdd#1 at H, D:delete user": 513,
  "B:start, B:refAdd#1 at H, A:start, B:answer#1 at O, A:refAdd#1 at H": 3750,
  "B:start, B:refAdd#1 at H, A:start, B:answer#1 at O, B:commit": 5037,
  "B:start, B:refAdd#1 at H, A:start, B:answer#1 at O, P:update user": 2791,
  "B:start, B:refAdd#1 at H, A:start, B:answer#1 at O, D:delete user": 285,
  "B:start, B:refAdd#1 at H, A:start, P:update user": 5477,
  "B:start, B:refAdd#1 at H, A:start, D:delete user": 473,
  "B:start, B:refAdd#1 at H, B:answer#1 at O": 3879,
  "B:start, B:refAdd#1 at H, P:update user, A:start": 5477,
  "B:start, B:refAdd#1 at H, P:update user, B:answer#1 at O": 1002,
  "B:start, B:refAdd#1 at H, P:update user, D:delete user": 115,
  "B:start, B:refAdd#1 at H, P:update user, H→O": 1280,
  "B:start, B:refAdd#1 at H, D:delete user": 909,
  "B:start, P:update user": 2733,
  "B:start, D:delete user": 58,
  "P:update user, A:start": 2069,
  "P:update user, B:start": 2733,
  "P:update user, D:delete user": 20,
  "D:delete user, A:start": 58,
  "D:delete user, B:start": 58,
  "D:delete user, P:update user": 20,
};

const leaves = (t: Tree, prefix: string[] = []): string[][] =>
  Object.entries(t).flatMap(([step, sub]) => (sub ? leaves(sub, [...prefix, step]) : [[...prefix, step]]));
/** The tree's inner nodes, each with the steps it splits on. A leaf is not one: its prefix is an order's start
 *  whose rest `explore` walks in full (and the leaves' counts are pinned), so it has no split of its own to check. */
const nodes = (t: Tree, prefix: string[] = []): Array<[string[], string[]]> => [
  [prefix, Object.keys(t)],
  ...Object.entries(t).flatMap(([step, sub]) => (sub ? nodes(sub, [...prefix, step]) : [])),
];
/** The walk without D: U is never deleted, so every order ends checked for the copy's convergence. */
const TREE_KEPT: Tree = {
  "A:start": { "A:refAdd#1 at H": null, "B:start": null, "P:update user": null },
  "B:start": { "A:start": null, "B:refAdd#1 at H": null, "P:update user": null },
  "P:update user": { "A:start": null, "B:start": null },
};
const ORDERS_KEPT: Record<string, number> = {
  "A:start, A:refAdd#1 at H": 1187,
  "A:start, B:start": 2764,
  "A:start, P:update user": 94,
  "B:start, A:start": 2764,
  "B:start, B:refAdd#1 at H": 2684,
  "B:start, P:update user": 121,
  "P:update user, A:start": 94,
  "P:update user, B:start": 121,
};

/** U homed on O (H = O, Mira r4898984234): registrations with no RPC, P's update reaching them in place. */
const TREE_LOCAL: Tree = { "A:start": null, "B:start": null, "P:update user": null, "D:delete user": null };
const ORDERS_LOCAL: Record<string, number> = { "A:start": 92, "B:start": 134, "P:update user": 43, "D:delete user": 6 };
const TREE_LOCAL_KEPT: Tree = { "A:start": null, "B:start": null, "P:update user": null };
const ORDERS_LOCAL_KEPT: Record<string, number> = { "A:start": 20, "B:start": 30, "P:update user": 10 };

const update = { update: true };
const kept = { update: true, noDelete: true };
const local = { update: true, local: true };
const localKept = { update: true, local: true, noDelete: true };
const WALKS = [
  { walk: "with U's delete", opts: update, tree: TREE, orders: ORDERS, total: 138_611 },
  { walk: "without a delete", opts: kept, tree: TREE_KEPT, orders: ORDERS_KEPT, total: 9_829 },
  { walk: "with U homed on O and its delete", opts: local, tree: TREE_LOCAL, orders: ORDERS_LOCAL, total: 275 },
  { walk: "with U homed on O, without a delete", opts: localKept, tree: TREE_LOCAL_KEPT, orders: ORDERS_LOCAL_KEPT, total: 60 },
] as const;

const none: Seed = (q) => q;
/** Found by the walk: a registration's answer replaces a newer one's (two requests' answers cross a `userRow`). */
const seedPendingReplace: Seed = (q) =>
  q
    .replace(`CASE WHEN excluded."uver" > "_ember_auth_ref_pending"."uver" THEN excluded."row" ELSE "_ember_auth_ref_pending"."row" END`, `excluded."row"`)
    .replace(`MAX(excluded."uver", "_ember_auth_ref_pending"."uver")`, `excluded."uver"`);
/** Found by the walk: the commit keeps the copy there and drops a newer registration (c5a1's `INSERT OR IGNORE`). */
const seedCommitIgnores: Seed = (q) =>
  q.replace(`DO UPDATE SET "row" = excluded."row", "uver" = excluded."uver", "rep" = excluded."rep" WHERE excluded."uver" > "_ember_auth_member_users"."uver"`, `DO NOTHING`);
/** A `userRow` that reaches O while a registration is in flight is dropped (no keep, §6.3 step 2). */
const seedNoKeep: Seed = (q) =>
  q.replace(`UPDATE "_ember_auth_ref_inflight" SET "row" = ?, "rep" = ?, "uver" = ? WHERE "userId" = ? AND "uver" < ?`, `UPDATE "_ember_auth_ref_inflight" SET "row" = ?, "rep" = ?, "uver" = ? WHERE "userId" = ? AND "uver" < ? AND 0`);
/** U's delete leaves its queued `userRow`s with the user's fields (no strip). */
const seedNoStrip: Seed = (q) => q.replace(/UPDATE "_ember_auth_queue" SET "msg" = json_object\('t', 'userRow'[^;]*; /, "");
/** The user's update leaves `uver` as it was (no bump). */
const seedNoBump: Seed = (q) => q.replace(`DO UPDATE SET "uver" = "uver" + 1, "deleted" = 0`, `DO UPDATE SET "uver" = "uver", "deleted" = 0`);
/** The home's update leaves its own registration of the user as it was (H = O). */
const seedLocalPending: Seed = (q) => q.replace(/UPDATE "_ember_auth_ref_pending" SET "row" = json_object[^;]*; END/, "END");
/** The home's update overwrites its own registration with no `uver` check (Mira r4898984234's finding). */
const seedLocalNoGuard: Seed = (q) =>
  q.replace(/(UPDATE "_ember_auth_ref_pending" SET "row" = json_object[^;]*) AND "uver" < \(SELECT "uver" FROM "_ember_auth_user_meta" WHERE "userId" = NEW\."id"\); END/, "$1; END");
/** `refAdd`'s answer carries no `uver` (0). */
const seedAnswerNoUver: Seed = (q) => q.replace(`SELECT "uver", "deleted" FROM "_ember_auth_user_meta"`, `SELECT 0 AS "uver", "deleted" FROM "_ember_auth_user_meta"`);

/** The walk's first finding: B's answer (after P, uver 2) registers, then A's (before P, uver 1) reaches O. */
const RACE = ["A:start", "A:refAdd#1 at H", "B:start", "P:update user", "B:refAdd#1 at H", "B:answer#1 at O", "A:answer#1 at O"];
/** Its second: A commits (copy at uver 1), P's update, then B registers at uver 2 and commits. */
const COMMIT = ["A:start", "A:refAdd#1 at H", "B:start", "A:answer#1 at O", "A:commit", "P:update user", "B:refAdd#1 at H", "B:answer#1 at O", "B:commit"];

describe("c5a2: every order of §6.2's and §6.3's messages with a profile update (#389 F1)", () => {
  // `register`'s 2 s deadline never fires: a request waits at its step for as long as the walk takes elsewhere.
  beforeAll(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterAll(() => vi.useRealTimers());

  for (const [name, order, seed, violation] of [
    ["two registrations' answers cross P's update: the newer answer stays", RACE, seedPendingReplace, "A:answer#1 at O: O's row of U went back from uver 2 to 1"],
    ["a commit after P's update: the copy takes the newer registration", COMMIT, seedCommitIgnores, "B:commit: O's row of U went back from uver 2 to 1"],
  ] as const) {
    it(`the walk's finding by its order, ${name}; seeded, the order fails`, async () => {
      expect((await runOrder(none, order, update)).violations).toEqual([]);
      const r = await runOrder(seed, order, update);
      expect(r.violations.some((v) => v.startsWith(violation)), r.violations.join("; ")).toBe(true);
    });
  }

  for (const { walk, opts, tree, orders: pinned, total } of WALKS) {
    const prefixes = leaves(tree);
    it(`the prefixes of the walk ${walk} are every enabled step where they split: together they cover every order`, async () => {
      for (const prior of [false, true]) {
        for (const [prefix, steps] of nodes(tree)) {
          const w = await world(none, prior, opts);
          for (const e of prefix) await w.run(e);
          expect(w.enabled(), prefix.join(", ")).toEqual(steps);
        }
      }
    });

    for (const [state, prior] of [
      ["an empty state", false],
      ["O's mark of an earlier cycle (review B m1)", true],
    ] as const) {
      for (const from of prefixes) {
        const key = from.join(", ");
        it(`every order ${walk} from ${state} starting with ${key} holds the invariants (${pinned[key]} orders)`, async () => {
          const t0 = performance.now();
          const { orders, failing } = await explore(none, { prior, from, opts });
          console.log(`c5a2 orders ${walk} from ${state}, ${key}: ${orders} complete orders in ${Math.round(performance.now() - t0)} ms`);
          expect(failing.slice(0, 3)).toEqual([]);
          expect(orders).toBe(pinned[key]);
        });
      }
    }

    it(`the pinned counts of the walk ${walk}: one per prefix of the partition, summing to every complete order (${total.toLocaleString("en")})`, () => {
      expect(Object.keys(pinned)).toEqual(prefixes.map((f) => f.join(", ")));
      expect(Object.values(pinned).reduce((a, b) => a + b, 0)).toBe(total);
    });
  }

  // Each seed walks until its first failing order (caught), in the walk that shows it, by the invariant it breaks (review
  // A nit 1 on #392: an unrelated violation does not count).
  const back = (step: string) => new RegExp(`^${step}: O's row of U went back from uver 2 to 1$`);
  /** The final check: O's copy at `o` with U's old name, H at `hv` with the new one. */
  const stale = (o: number, hv: number, name = "U") => new RegExp(`^O's copy at uver ${o} \\(.*"name":"${name}".*\\), H at ${hv} \\(.*"name":"U2".*\\)$`);
  for (const [name, seed, opts, violation] of [
    ["a registration's answer replaces a newer one", seedPendingReplace, update, back("A:answer#1 at O")],
    ["the commit drops a newer registration", seedCommitIgnores, update, back("B:commit")],
    ["no strip of the queued rows at the delete", seedNoStrip, update, /^D:delete user: a deleted user's fields queued on H$/],
    ["no in-flight keep", seedNoKeep, kept, stale(1, 2)],
    ["no bump at the update", seedNoBump, kept, stale(1, 1)],
    ["an answer without uver", seedAnswerNoUver, kept, stale(0, 2, "U2")],
    ["the home's update leaves its own registration (U homed on O)", seedLocalPending, localKept, stale(1, 2)],
  ] as const) {
    it(`seeded (${name}): caught by an order, by the invariant it breaks`, async () => {
      const t0 = performance.now();
      const { orders, failing } = await explore(seed, { first: true, opts });
      console.log(`c5a2 orders, seed ${name}: caught at order ${orders} in ${Math.round(performance.now() - t0)} ms: ${JSON.stringify(failing[0] ?? null)}`);
      expect(failing).toHaveLength(1);
      expect(failing[0]!.violations.some((v) => violation.test(v)), failing[0]!.violations.join("; ")).toBe(true);
    });
  }

  // Mira r4898984234: the trigger's update of the home's own registration takes the row only when newer. No order
  // reaches a registration newer than it: the trigger bumps `uver` first, and a registration holds a `uver` the home
  // wrote before. So the check is defence in depth (the rule every other writer of the row follows), and the seed
  // without it passes every order of the walk that reaches the statement (the one above catches its removal).
  it("seeded (the home's update overwrites its registration without the uver check): no order tells, the bump makes it newer", async () => {
    const ddl = `UPDATE "_ember_auth_ref_pending" SET "row" = json_object('id', NEW."id"), "uver" = (SELECT "uver" FROM "_ember_auth_user_meta" WHERE "userId" = NEW."id") WHERE "userId" = NEW."id" AND "uver" < (SELECT "uver" FROM "_ember_auth_user_meta" WHERE "userId" = NEW."id"); END`;
    expect(seedLocalNoGuard(ddl)).not.toBe(ddl);
    const { orders, failing } = await explore(seedLocalNoGuard, { opts: localKept });
    expect(failing).toEqual([]);
    expect(orders).toBe(60);
  });
});
