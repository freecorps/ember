/**
 * Better Auth's `/admin/list-users` at N Auth shards (#217 c6b, docs/design/auth-sharding.md §4.4, §9, §18 c6): the
 * router's listed scatter, run on the admin's home after the admin plugin's own check. The same users signed up in a true
 * N = 1 (`plain`: the Auth DO with no layout) and at N = 4 (each on its own shard) answer the same page for the same
 * query with a `sortBy`: a search, a filter, an offset (without one, N = 1 answers its table's order and N = 4 each
 * shard's in turn: the same users). A non-admin is refused before any scatter; past §9's 10,000 rows the page is refused; a shard down fails the page (503), never an empty or partial one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LIST_DEPTH } from "../../src/shards/router.ts";
import { cluster, ORIGIN, type Cluster } from "./directory-harness.ts";

const PASSWORD = "list-users-password-1";
afterEach(() => vi.useRealTimers());

interface Signed {
  id: string;
  home: number;
  cookie: string;
}

/** The same eleven users in `c` (each on shard `i % n` at N = 4), a second apart, the first an admin; with `trace`, its scatters. */
async function users(c: Cluster): Promise<{ admin: Signed; plain: Signed }> {
  // A second apart from now (the sessions must still be valid when the test reads with the real clock).
  const base = Math.floor(Date.now() / 1000) * 1000 - 60_000;
  const out: Signed[] = [];
  for (let i = 0; i < 11; i++) {
    vi.setSystemTime(base + i * 1000);
    const home = i % c.n;
    const r = await c.call(home, "signUpEmail", { body: { email: `${i % 2 ? "odd" : "even"}${i}@list.test`, password: PASSWORD, name: `user ${10 - i}` }, returnHeaders: true });
    const cookie = r.headers.getSetCookie().map((s: string) => s.split(";")[0]).join("; ");
    out.push({ id: (r.response.user as { id: string }).id, home, cookie });
  }
  const admin = out[0]!;
  c.shards[admin.home]!.store.sql.exec(`UPDATE "user" SET "role" = 'admin', "emailVerified" = 1 WHERE "id" = ?`, admin.id);
  vi.useRealTimers();
  return { admin, plain: out[1]! };
}

const list = async (c: Cluster, as: Signed, query: string) => {
  const res = await c.handle(as.home, new Request(`${ORIGIN}/api/auth/admin/list-users?${query}`, { headers: { origin: ORIGIN, cookie: as.cookie } }));
  const text = await res.text();
  if (!text) throw new Error(`empty ${res.status} ${[...res.headers].join(" ")}`);
  const body = JSON.parse(text) as { users?: Array<Record<string, unknown>>; total?: number; limit?: number; offset?: number; code?: string; message?: string };
  return { status: res.status, body };
};
/** A page without what differs between two worlds by construction (ids, and the times they were read). */
const shown = (b: { users?: Array<Record<string, unknown>>; total?: number; limit?: number; offset?: number }) => ({ ...b, users: b.users?.map(({ id: _, createdAt: _c, updatedAt: _u, ...u }) => u) });

const QUERIES = [
  "sortBy=createdAt&sortDirection=desc&limit=4&offset=3",
  "sortBy=createdAt&limit=5&offset=8",
  "sortBy=name&sortDirection=desc&limit=6",
  "sortBy=email&limit=20&searchValue=odd",
  "sortBy=createdAt&limit=20&searchValue=EVEN1&searchField=email&searchOperator=contains",
  "sortBy=email&limit=20&filterField=emailVerified&filterValue=true",
  "sortBy=createdAt&limit=20&searchValue=nobody",
  "sortBy=createdAt&limit=3&offset=50",
];

describe("/admin/list-users at N = 4: §9's listed scatter (#217 c6b)", () => {
  it("answers N = 1's page for every query: sortBy, a search, a filter, an offset past the end", async () => {
    const one = await cluster(1, { plain: true });
    const four = await cluster(4, { router: {} });
    const [a1, a4] = [await users(one), await users(four)];
    expect([...new Set((await Promise.all([0, 1, 2, 3].map((k) => four.shards[k]!.store.peek(`SELECT COUNT(*) AS n FROM "user"`)))).map((r) => Number(r[0]!.n)))]).toEqual([3, 2]);
    for (const q of QUERIES) {
      const [r1, r4] = [await list(one, a1.admin, q), await list(four, a4.admin, q)];
      expect(r1.status, q).toBe(200);
      expect(r4.status, `${q}: ${JSON.stringify(r4.body)}`).toBe(200);
      expect(shown(r4.body), q).toEqual(shown(r1.body));
    }
    // Without `sortBy` N = 1 answers its table's order and N = 4 each shard's, shard after shard: the same users.
    const [u1, u4] = [await list(one, a1.admin, "limit=50"), await list(four, a4.admin, "limit=50")];
    expect([u4.body.total, u4.body.users!.map((u) => u.email).sort()]).toEqual([u1.body.total, u1.body.users!.map((u) => u.email).sort()]);
    // Not vacuous: the pages hold users of every shard, in Better Auth's order.
    const page = await list(four, a4.admin, "sortBy=createdAt&sortDirection=desc&limit=4&offset=3");
    expect(page.body.users!.map((u) => u.email)).toEqual(["odd7@list.test", "even6@list.test", "odd5@list.test", "even4@list.test"]);
  });

  it("a non-admin is refused by the plugin's own check before any shard is asked", async () => {
    const scatters: number[] = [];
    const c = await cluster(4, { router: { trace: (s, t) => t.to === "scatter" && scatters.push(s) } });
    const { plain, admin } = await users(c);
    const before = c.log.length;
    const r = await list(c, plain, "limit=10");
    expect(r.status).toBe(403);
    expect([scatters, c.log.slice(before).filter((x) => x.op === "remote")]).toEqual([[], []]);
    // The admin's page scatters: one page and one count, each to every shard.
    expect((await list(c, admin, "limit=10")).status).toBe(200);
    expect(scatters).toEqual([admin.home, admin.home]);
  });

  it(`refuses a page past ${LIST_DEPTH} rows of each shard (Better Auth's default limit, 100, included) before any shard is asked`, async () => {
    const c = await cluster(4, { router: {} });
    const { admin } = await users(c);
    const before = c.log.length;
    for (const q of [`limit=10&offset=${LIST_DEPTH - 9}`, `sortBy=createdAt&offset=${LIST_DEPTH - 99}`]) {
      const r = await list(c, admin, q);
      expect([r.status, r.body.code], q).toEqual([500, "AuthNotRoutable"]);
      expect(r.body.message).toContain("GET /api/_ember/auth/users");
    }
    expect(c.log.slice(before).filter((x) => x.op === "remote")).toEqual([]);
    expect((await list(c, admin, `limit=10&offset=${LIST_DEPTH - 10}`)).status).toBe(200);
  });

  it("a shard down fails the page with AUTH_BUSY, never an empty or partial list (Better Auth's own catch answers [] at 200)", async () => {
    const c = await cluster(4, { router: {} });
    const { admin } = await users(c);
    c.down.add((admin.home + 1) % 4);
    for (const q of ["limit=50", "sortBy=createdAt&limit=20&searchValue=nobody"]) {
      const r = await list(c, admin, q);
      expect([r.status, r.body.code], q).toEqual([503, "AUTH_BUSY"]);
    }
  });
});
