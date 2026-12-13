/**
 * Better Auth's `/admin/list-users` at N Auth shards (#217 c6b, docs/design/auth-sharding.md §4.4, §9, §18 c6): the
 * router's listed scatter, run on the admin's home after the admin plugin's own check. The same users signed up in a true
 * N = 1 (`plain`: the Auth DO with no layout) and at N = 4 (each on its own shard) answer the same page for the same
 * query with a `sortBy`: a search, a filter, an offset (without one, N = 1 answers its table's order and N = 4 each
 * shard's in turn: the same users). Names whose UTF-16 and code-point orders differ, and searches for `%` and `_`, answer
 * N = 1's page too, and so do the pages N = 1's SQLite refuses (a fractional limit: Better Auth's empty list). A non-admin
 * is refused before any scatter; an unbounded page, or one past §9's 10,000 rows, is a 400 before any shard is asked; a
 * shard down fails the page (503), never an empty or partial one. `admin.users`' search is N = 1's at N = 4.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { listShardUsers, listUsers, type AdminAdapter } from "../../src/admin.ts";
import { tierUsers, type TierUsers } from "../../src/shards/admin.ts";
import { LIST_DEPTH } from "../../src/shards/router.ts";
import { cluster, ORIGIN, type Cluster } from "./directory-harness.ts";

const PASSWORD = "list-users-password-1";
afterEach(() => vi.useRealTimers());

interface Signed {
  id: string;
  home: number;
  cookie: string;
}

/**
 * Their names: SQLite orders text by code point and JavaScript by UTF-16 unit, which differ for U+E000 to U+FFFF against
 * astral characters (review A M1); `%` and `_` are LIKE's wildcards, never the adapter's `contains`'.
 */
const NAMES = ["user 10", "\u{1F600} grin", "\uFF21 fullwidth", "plain", "\u{1D518} fraktur", "\uE000 private", "50% off", "snake_case", "user 2", "100%_sure", "user 0"];

/** The same eleven users in `c` (each on shard `i % n` at N = 4), a second apart, the first an admin; with `trace`, its scatters. */
async function users(c: Cluster): Promise<{ admin: Signed; plain: Signed }> {
  // A second apart from now (the sessions must still be valid when the test reads with the real clock).
  const base = Math.floor(Date.now() / 1000) * 1000 - 60_000;
  const out: Signed[] = [];
  for (let i = 0; i < 11; i++) {
    vi.setSystemTime(base + i * 1000);
    const home = i % c.n;
    const r = await c.call(home, "signUpEmail", { body: { email: `${i % 2 ? "odd" : "even"}${i}@list.test`, password: PASSWORD, name: NAMES[i] }, returnHeaders: true });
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
  // Code-point order across shards, page by page (UTF-16's would skip and repeat users across offsets).
  ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((o) => `sortBy=name&limit=1&offset=${o}`),
  "sortBy=name&sortDirection=desc&limit=3&offset=4",
  "sortBy=email&limit=20&searchValue=odd",
  "sortBy=createdAt&limit=20&searchValue=EVEN1&searchField=email&searchOperator=contains",
  "sortBy=email&limit=20&filterField=emailVerified&filterValue=true",
  "sortBy=createdAt&limit=20&searchValue=nobody",
  "sortBy=createdAt&limit=3&offset=50",
  // `%` and `_` match themselves, as N = 1's `contains` (instr) does.
  "sortBy=createdAt&searchField=name&searchValue=%25",
  "sortBy=createdAt&searchField=name&searchValue=_",
  "sortBy=createdAt&searchField=name&searchValue=0%25_",
  // No limit: the factory's default (100); a negative offset reads as 0, as N = 1's SQLite does.
  "sortBy=createdAt",
  "sortBy=name&limit=4&offset=-3",
  // Pages N = 1's SQLite refuses: Better Auth's own empty list, at N = 4 too (never an AUTH_BUSY).
  "sortBy=createdAt&limit=1.5",
  "sortBy=createdAt&limit=4&offset=2.5",
  "limit=Infinity",
  "sortBy=nosuchfield&limit=5",
  "sortBy=createdAt&filterField=nosuchfield&filterValue=x",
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

  it(`refuses (400) an unbounded page, or one holding past ${LIST_DEPTH} rows of all the shards together (Better Auth's default limit, 100, included), before any shard is asked (review A B1, re-check B MA-2)`, async () => {
    const c = await cluster(4, { router: {} });
    const { admin, plain } = await users(c);
    const before = c.log.length;
    // A negative LIMIT is SQLite's "no limit": every user of every shard (review A B1), however the offset makes it pass.
    // At N = 4, 4 × (offset + limit) ≤ 10,000: offset + limit ≤ 2,500.
    for (const q of ["limit=-1", "sortBy=name&limit=-1", "limit=-20000&offset=19999", "limit=2501", "limit=10&offset=2491", `sortBy=createdAt&offset=${LIST_DEPTH / 4 - 99}`, `limit=10&offset=${LIST_DEPTH - 9}`]) {
      const r = await list(c, admin, q);
      expect([r.status, r.body.code], q).toEqual([400, "AuthListTooDeep"]);
      expect(r.body.message).toContain("GET /api/_ember/auth/users");
    }
    // A non-admin still meets the plugin's own 403 first.
    expect((await list(c, plain, "limit=-1")).status).toBe(403);
    // Better Auth counts only after its page (Mira 4905302542): a refused page asks no shard for its page or its count,
    // so a shard down changes nothing in the refusal (never an AUTH_BUSY).
    c.down.add((admin.home + 1) % 4);
    expect((await list(c, admin, "limit=2501")).body.code).toBe("AuthListTooDeep");
    c.down.clear();
    expect(c.log.slice(before).filter((x) => x.op === "remote")).toEqual([]);
    for (const q of ["limit=2500", "limit=10&offset=2490", "sortBy=createdAt&offset=2400"]) expect((await list(c, admin, q)).status, q).toBe(200);
  });

  it("sortBy a field with ties walks every user exactly once at N = 4, page after page, the same users as N = 1 (re-check B MA-1)", async () => {
    const one = await cluster(1, { plain: true });
    const four = await cluster(4, { router: {} });
    const [a1, a4] = [await users(one), await users(four)];
    // Ties on every sortable field an admin picks: two roles, verified or not, three names.
    for (const c of [one, four]) {
      for (const s of c.shards) {
        const rows = s.store.peek(`SELECT "id", "email" FROM "user"`) as Array<{ id: string; email: string }>;
        for (const r of rows) {
          const i = Number(/\d+/.exec(r.email)![0]);
          if (i === 0) continue;
          s.store.sql.exec(`UPDATE "user" SET "role" = ?, "emailVerified" = ?, "name" = ? WHERE "id" = ?`, i % 3 ? "user" : "member", i % 2, `tie ${i % 3}`, r.id);
        }
      }
    }
    for (const sortBy of ["emailVerified", "role", "name", "image"]) {
      for (const dir of ["asc", "desc"]) {
        for (const limit of [1, 3]) {
          const walk = async (c: Cluster, as: Signed) => {
            const got: string[] = [];
            for (let offset = 0; offset < 11; offset += limit) got.push(...(await list(c, as, `sortBy=${sortBy}&sortDirection=${dir}&limit=${limit}&offset=${offset}`)).body.users!.map((u) => String(u.email)));
            return got;
          };
          const [n1, n4] = [await walk(one, a1.admin), await walk(four, a4.admin)];
          const at = `${sortBy} ${dir} limit ${limit}`;
          expect(n4.length, at).toBe(11);
          expect(new Set(n4).size, at).toBe(11);
          expect([...n4].sort(), at).toEqual([...n1].sort());
        }
      }
    }
    // The walks above catch a shard cutting its ties in another order than the merge's only for this fixture's ids:
    // their tags are an HMAC of the email under the harness's fixed key, so their order is fixed, but not chosen. This
    // case holds for any ids: shard 1's first two users (odd1, then odd5, in its row order) tie first, in each
    // direction. In the one where the merge's id order puts odd1 second, a shard cutting by `name` alone answers odd1
    // on pages 0 and 1; in the other, a shard whose id tie runs one way only (always ascending) does.
    const [x, y] = ["odd1@list.test", "odd5@list.test"].map((m) => String(four.shards[1]!.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, m)[0]!.id));
    for (const dir of ["asc", "desc"] as const) {
      for (const s of four.shards) {
        for (const r of s.store.peek(`SELECT "id", "email" FROM "user"`) as Array<{ id: string; email: string }>) {
          s.store.sql.exec(`UPDATE "user" SET "name" = ? WHERE "id" = ?`, r.id === x || r.id === y ? (dir === "asc" ? "a tie" : "z tie") : `n ${r.email}`, r.id);
        }
      }
      const got: string[] = [];
      for (let offset = 0; offset < 11; offset++) got.push(...(await list(four, a4.admin, `sortBy=name&sortDirection=${dir}&limit=1&offset=${offset}`)).body.users!.map((u) => String(u.email)));
      // The merge's order of the pair: by id, in the page's direction.
      const first = (x! > y!) === (dir === "asc") ? ["odd5@list.test", "odd1@list.test"] : ["odd1@list.test", "odd5@list.test"];
      expect([got.slice(0, 2), new Set(got).size], dir).toEqual([first, 11]);
    }
  });

  it("a page N = 1's SQLite refuses (a fractional limit or offset, an unknown field) answers Better Auth's empty list before any shard is asked, never an AUTH_BUSY (review A m2)", async () => {
    const c = await cluster(4, { router: {} });
    const { admin } = await users(c);
    const before = c.log.length;
    for (const q of ["limit=1.5", "sortBy=name&limit=4&offset=0.5", "limit=Infinity", "sortBy=nosuchfield&limit=5"]) expect(await list(c, admin, q), q).toEqual({ status: 200, body: { users: [], total: 0 } });
    expect(c.log.slice(before).filter((x) => x.op === "remote")).toEqual([]);
  });

  it("admin.users' search matches `%` and `_` as themselves at N = 4, as at N = 1 (Mira 4905015928), with and without `partial`", async () => {
    const one = await cluster(1, { plain: true });
    const four = await cluster(4, { router: {} });
    await users(one);
    await users(four);
    const adapter = (await one.shards[0]!.auth.$context).adapter as unknown as AdminAdapter;
    const page = (k: number, o: { q?: string; limit: number; after: [string | number, string] | null }) => Promise.resolve({ shard: k, ...listShardUsers(four.shards[k]!.store.sql, { table: "user", col: (f) => f }, o) });
    const shown = (u: Array<{ email: string | null; name: string | null }>) => u.map((x) => [x.email, x.name]);
    for (const q of ["%", "_", "0%_", "50%", "e_c", "%%", "USER"]) {
      const n1 = await listUsers(adapter, { q, limit: 50 });
      const w4 = (await tierUsers({ n: 4 }, { q, limit: 50 }, page)) as { users: Array<{ email: string | null; name: string | null }>; total: number; next: number | null };
      const p4 = (await tierUsers({ n: 4 }, { q, limit: 50, partial: true }, page)) as TierUsers;
      expect([shown(w4.users), w4.total, w4.next], q).toEqual([shown(n1.users), n1.total, n1.next]);
      expect([shown(p4.users), p4.total], q).toEqual([shown(n1.users), n1.total]);
    }
    // Not vacuous: `%` finds the two names holding it, not everyone (LIKE's wildcard would).
    expect((await listUsers(adapter, { q: "%" })).users.map((u) => u.name).sort()).toEqual(["100%_sure", "50% off"]);
  });

  it("the scatter writes nothing on the shards it asks (review A n4): a page, a sort with an offset, a search, an exact email", async () => {
    const c = await cluster(4, { router: {} });
    const { admin } = await users(c);
    // `total_changes()`: every row the connection inserted, updated or deleted, index and trigger rows included.
    const changes = () => c.shards.map((s) => Number(s.store.peek(`SELECT total_changes() AS n`)[0]!.n));
    const before = changes();
    const asked = c.log.length;
    for (const q of ["limit=5", "sortBy=createdAt&limit=3&offset=2", "sortBy=name&searchField=name&searchValue=user", "filterField=email&filterValue=odd5@list.test"]) expect((await list(c, admin, q)).status, q).toBe(200);
    expect(new Set(c.log.slice(asked).filter((x) => x.op === "remote").map((x) => x.to)).size).toBe(3);
    const after = changes();
    for (let k = 0; k < 4; k++) if (k !== admin.home) expect(after[k], `shard ${k}`).toBe(before[k]);
  });

  it("a shard down fails the page with AUTH_BUSY, never an empty or partial list (Better Auth's own catch answers [] at 200)", async () => {
    // A shard lost between the page and its count (Mira 4905302542): the count's scatter fails closed too.
    let downAtCount: number | null = null;
    const c = await cluster(4, { router: { trace: (_s, t) => t.op === "count" && t.to === "scatter" && downAtCount !== null && c.down.add(downAtCount) } });
    const { admin } = await users(c);
    downAtCount = (admin.home + 2) % 4;
    const r = await list(c, admin, "limit=50");
    expect([r.status, r.body.code, r.body.total]).toEqual([503, "AUTH_BUSY", undefined]);
    downAtCount = null;
    c.down.clear();
    c.down.add((admin.home + 1) % 4);
    for (const q of ["limit=50", "sortBy=createdAt&limit=20&searchValue=nobody"]) {
      const r = await list(c, admin, q);
      expect([r.status, r.body.code], q).toEqual([503, "AUTH_BUSY"]);
    }
  });
});
