/**
 * The dashboard's user list at N = 4 (#217 c6b, docs/design/auth-sharding.md §9): `EmberAuth.admin.users` through both
 * entry points asks each Auth shard's `adminUsersPage` (its own SQLite, newest first, ties by id) and merges the pages
 * with the opaque cursor. Users signed up on every shard, their `createdAt` then set to three instants so most of them
 * tie; the expected order is SQLite's own over every shard's rows. With `partial: true` (D-105, the dashboard's): a shard
 * down keeps its position and is named, before or after it gave rows; a search that finds nothing with a shard down is
 * refused; `shard` lists one shard. Without it: N = 1's whole answer, offsets, a shard down thrown.
 *
 * Isolated (vitest.config.ts `ISOLATED_AUTH`): its own users in `AUTH_SHARDS`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { TierUsers } from "../src/shards/admin.ts";
import { authStub, uncountedAuthStub } from "../src/stub.ts";
import type { AdminUser, UserQuery } from "../src/admin.ts";
import type { AuthRpc } from "../src/worker.ts";
import { ORIGIN, rnd } from "./helpers.ts";
import { shardsAuth, shardsLazy, SHARDS_DOWN } from "./worker.ts";

const bindings = env as unknown as Record<string, unknown>;
const e = env as never;
const raw = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const sql = (k: number, q: string, ...p: unknown[]) => runInDurableObject(raw(k), (_i, st) => st.storage.sql.exec(q, ...p).toArray());

/** Each user's id and shard, and every id as SQLite orders `(createdAt DESC, id DESC)` over all the shards' rows. */
let homes: Map<string, number>;
let expected: string[];

beforeAll(async () => {
  homes = new Map();
  for (let i = 0; i < 14; i++) {
    const k = (i * 3) % 4;
    const res = await authStub<AuthRpc>(bindings, "AUTH_SHARDS", "auth", { shard: k }).handle(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "x-ember-auth-shard": String(k) },
        body: JSON.stringify({ email: `${i % 3 ? "plain" : "found"}-${rnd()}@users.test`, password: "password-123456", name: `U${i}` }),
      }),
    );
    expect(res.status).toBe(200);
    homes.set(((await res.json()) as { user: { id: string } }).user.id, k);
  }
  // Three instants for fourteen users, by their order of sign-up, never by their random ids: ties within a shard and
  // across shards. The newest five (shards 0, 3, 2, 1, 0) tie, so the first two pages of three always hold one of
  // shard 2's users, and shard 2 keeps one or two older ones for after it is down (one when its middle user's id is
  // the highest of the middle five, which then also comes on page 1): the mid-walk test's non-vacuity.
  const rows: Array<[string, string]> = [];
  for (const [i, [id, k]] of [...homes].entries()) {
    const at = new Date(Date.UTC(2026, 0, 1) + (2 - Math.min(2, Math.floor(i / 5))) * 1000).toISOString();
    await sql(k, `UPDATE "user" SET "createdAt" = ? WHERE "id" = ?`, at, id);
    rows.push([at, id]);
  }
  expected = (await sql(0, `SELECT json_extract("value", '$[1]') AS id FROM json_each(?) ORDER BY json_extract("value", '$[0]') DESC, json_extract("value", '$[1]') DESC`, JSON.stringify(rows))).map((r) => String(r.id));
});
afterEach(() => SHARDS_DOWN.adminUsersPage.clear());

type Auth = typeof shardsAuth | typeof shardsLazy;
async function walk(auth: Auth, q: UserQuery, before?: (page: number) => void): Promise<TierUsers[]> {
  const pages: TierUsers[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    before?.(i);
    const p = (await auth.admin.users(e, { ...q, ...(cursor ? { cursor } : {}), partial: true })) as TierUsers;
    pages.push(p);
    if (p.next === null) return pages;
    cursor = p.next;
  }
  throw new Error("the list did not end");
}
const ids = (pages: TierUsers[]) => pages.flatMap((p) => p.users.map((u) => u.id));

describe("EmberAuth.admin.users at N = 4 (§9)", () => {
  it("pages every shard's users in SQLite's order, ties on createdAt by id, through both entry points", async () => {
    expect(new Set(homes.values()).size).toBe(4);
    for (const auth of [shardsAuth, shardsLazy]) {
      const pages = await walk(auth, { limit: 4 });
      expect(ids(pages)).toEqual(expected);
      expect(pages.map((p) => [p.total, p.shards, p.missingShards])).toEqual(pages.map(() => [14, 4, undefined]));
      expect(pages[0]!.users[0]).toMatchObject({ id: expected[0], email: expect.stringContaining("@users.test"), createdAt: expect.any(Number) });
    }
  });

  it("a shard down keeps its position and is named: its users come later, none skipped, no total meanwhile", async () => {
    const pages = await walk(shardsAuth, { limit: 3 }, (i) => (i === 0 ? SHARDS_DOWN.adminUsersPage.add(2) : SHARDS_DOWN.adminUsersPage.clear()));
    expect(pages[0]!.missingShards).toEqual([{ shard: 2, error: expect.stringContaining("test: Auth shard 2 is down") }]);
    expect(pages[0]!.total).toBeUndefined();
    const got = ids(pages);
    expect([got.length, new Set(got).size, [...got].sort()]).toEqual([14, 14, [...expected].sort()]);
    expect(ids(pages.slice(0, 1))).toEqual(expected.filter((id) => homes.get(id) !== 2).slice(0, 3));
  });

  it("a search finds the matching users; none found with a shard down is refused, not answered empty", async () => {
    const found = expected.filter((id) => [...homes.keys()].indexOf(id) % 3 === 0);
    expect(ids(await walk(shardsLazy, { q: "FOUND-", limit: 2 }))).toEqual(found);
    SHARDS_DOWN.adminUsersPage.add(1);
    await expect(shardsAuth.admin.users(e, { q: "nobody-here", partial: true })).rejects.toMatchObject({ code: "AuthRemoteUnavailable" });
  });

  it("`shard` lists that shard only; a tampered cursor and a numeric offset are refused", async () => {
    expect(ids(await walk(shardsAuth, { shard: 1, limit: 2 }))).toEqual(expected.filter((id) => homes.get(id) === 1));
    const first = (await shardsAuth.admin.users(e, { limit: 2, partial: true })) as TierUsers;
    await expect(shardsAuth.admin.users(e, { cursor: first.next!.slice(0, -3), partial: true })).rejects.toMatchObject({ code: "AuthBadCursor" });
    await expect(shardsAuth.admin.users(e, { cursor: 2, partial: true })).rejects.toMatchObject({ code: "AuthBadCursor" });
  });

  it("a shard down mid-walk, after it gave rows, keeps its place: no duplicate, no skip (review A M2)", async () => {
    const pages = await walk(shardsLazy, { limit: 3 }, (i) => (i === 2 ? SHARDS_DOWN.adminUsersPage.add(2) : SHARDS_DOWN.adminUsersPage.clear()));
    // Not vacuous: shard 2 gave users on pages 0 and 1, and was named on page 2.
    expect(ids(pages.slice(0, 2)).some((id) => homes.get(id) === 2)).toBe(true);
    expect(pages[2]!.missingShards?.map((m) => m.shard)).toEqual([2]);
    const got = ids(pages);
    expect([got.length, new Set(got).size, [...got].sort()]).toEqual([14, 14, [...expected].sort()]);
  });
});

describe("EmberAuth.admin.users without `partial` at N = 4: N = 1's whole answer (D-105)", () => {
  it("pages by offset in SQLite's order with the total, through both entry points; a shard down throws, never a partial page", async () => {
    for (const auth of [shardsAuth, shardsLazy]) {
      const got: string[] = [];
      for (let cursor: number | null = 0; cursor !== null; ) {
        // The type of N = 1 (review A m4): existing code reading `total` as a number and `next` as an offset compiles.
        const p: { users: AdminUser[]; total: number; next: number | null } = await auth.admin.users(e, { limit: 4, cursor });
        // `ReturnType` reads the last overload, the default call's (re-check B nit 1).
        const typed: { total: number; next: number | null } = {} as Awaited<ReturnType<typeof auth.admin.users>>;
        void typed;
        const [total, next]: [number, number | null] = [p.total, p.next];
        expect(total).toBe(14);
        got.push(...p.users.map((u) => u.id));
        cursor = next;
      }
      expect(got).toEqual(expected);
    }
    SHARDS_DOWN.adminUsersPage.add(3);
    await expect(shardsAuth.admin.users(e, { limit: 4 })).rejects.toMatchObject({ code: "AuthRemoteUnavailable" });
  });
});
