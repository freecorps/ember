/**
 * The dashboard's user list at N Auth shards (#217 c6b, docs/design/auth-sharding.md §9, §18 c6): each shard's page
 * (`listShardUsers`, its own SQLite: `node:sqlite` here, the Durable Object's in workerd) and the Worker's merge with its
 * opaque cursor (`tierUsers`). The order is SQLite's own: the expected list is one database holding every user, sorted by
 * `ORDER BY createdAt DESC, id DESC`, so ties on `createdAt` and ids whose UTF-16 and code-point orders differ are both
 * checked against SQLite, never against the merge's own comparator. `partial: true` is the dashboard's (D-105): without
 * it the answer is N = 1's, whole (an offset `next`), or a throw. No clock: a missing shard is a rejected promise.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { listShardUsers, type AdminUser, type ShardUsersPage, type UserList, type UserListQuery, type UserPosition, type UserQuery } from "../../src/admin.ts";
import type { AuthEnv } from "../../src/define.ts";
import { LIST_DEPTH, tierUsers, type TierUsers, type WholeUsers } from "../../src/shards/admin.ts";
import type { EmberAuth } from "../../src/worker.ts";

const DDL = `CREATE TABLE "user" ("id" TEXT PRIMARY KEY, "email" TEXT, "name" TEXT, "emailVerified" INTEGER, "image" TEXT, "createdAt" TEXT NOT NULL, "updatedAt" TEXT);
CREATE INDEX "user_createdAt_idx" ON "user" ("createdAt");`;
const sqlOf = (db: DatabaseSync) => ({ exec: (q: string, ...p: unknown[]) => ({ toArray: () => db.prepare(q).all(...(p as never[])) as Record<string, unknown>[] }) });

/** A seeded generator (mulberry32): each case is replayed from its seed. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
/** Ids whose JavaScript (UTF-16) order and SQLite's (code points) differ: an astral character sorts after U+E000 only in the latter. */
const ALPHABET = ["a", "B", "z", "0", "", "\u{1D518}", "é"];

interface World {
  n: number;
  shards: DatabaseSync[];
  /** Every user's id, as SQLite orders the list. */
  expected: string[];
  emails: Map<string, string>;
}

function world(seed: number, n: number, users: number, stamps: number): World {
  const r = rng(seed);
  const shards = Array.from({ length: n }, () => new DatabaseSync(":memory:"));
  const all = new DatabaseSync(":memory:");
  for (const db of [...shards, all]) db.exec(DDL);
  const emails = new Map<string, string>();
  const ids = new Set<string>();
  while (ids.size < users) ids.add(Array.from({ length: 1 + Math.floor(r() * 3) }, () => ALPHABET[Math.floor(r() * ALPHABET.length)]).join("") + `-${ids.size % 7}`);
  for (const id of ids) {
    // Few distinct instants: most users tie with others on `createdAt`, across shards and within one.
    const at = new Date(Date.UTC(2026, 0, 1) + Math.floor(r() * stamps) * 1000).toISOString();
    const email = `u${emails.size}@${r() < 0.3 ? "match" : "other"}.test`;
    emails.set(id, email);
    for (const db of [shards[Math.floor(r() * n)]!, all]) db.prepare(`INSERT INTO "user" VALUES (?, ?, ?, 1, NULL, ?, ?)`).run(id, email, `name ${id}`, at, at);
  }
  const expected = (all.prepare(`SELECT "id" FROM "user" ORDER BY "createdAt" DESC, "id" DESC`).all() as Array<{ id: string }>).map((x) => x.id);
  return { n, shards, expected, emails };
}

/** Each shard's page, as the Durable Object's `adminUsersPage` answers it; `down` rejects for the shards it names. */
const pageOf = (w: World, down: (k: number) => boolean = () => false, asked: number[] = []) => (k: number, o: { q?: string; limit: number; after: UserPosition | null }): Promise<ShardUsersPage> => {
  asked.push(k);
  if (down(k)) return Promise.reject(new Error(`shard ${k} is down`));
  return Promise.resolve({ shard: k, ...listShardUsers(sqlOf(w.shards[k]!), { table: "user", col: (f) => f }, o) });
};

/** `admin.users` with `partial: true` (D-105): the dashboard's, the cursor's. */
const paged = (layout: { n: number }, q: UserQuery, page: ReturnType<typeof pageOf>) => tierUsers(layout, { ...q, partial: true }, page) as Promise<TierUsers>;
/** Without it: N = 1's answer at every N. */
const whole = (layout: { n: number }, q: UserQuery, page: ReturnType<typeof pageOf>) => tierUsers(layout, q, page) as Promise<WholeUsers>;

/** Every page from the first, following `next`; `down(page, shard)` takes shards out page by page. */
async function walk(w: World, q: UserQuery, down: (page: number, k: number) => boolean = () => false): Promise<TierUsers[]> {
  const pages: TierUsers[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 1000; i++) {
    const p = await paged({ n: w.n }, { ...q, ...(cursor ? { cursor } : {}) }, pageOf(w, (k) => down(i, k)));
    pages.push(p);
    if (p.next === null) return pages;
    cursor = p.next;
  }
  throw new Error("the list did not end");
}

const ids = (pages: TierUsers[]) => pages.flatMap((p) => p.users.map((u) => u.id));

describe("tierUsers: the merged list at N Auth shards (§9)", () => {
  it("equals SQLite's order of every user over random spreads, ties on createdAt, ids out of UTF-16 order and page sizes: no duplicate, no skip (§18 c6)", async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const n = [2, 4, 8][seed % 3]!;
      const w = world(seed, n, 5 + (seed * 7) % 60, 1 + (seed % 5));
      const limit = 1 + (seed % 9);
      const pages = await walk(w, { limit });
      expect(ids(pages), `seed ${seed}`).toEqual(w.expected);
      for (const p of pages) expect(p.users.length, `seed ${seed}`).toBeLessThanOrEqual(limit);
      expect(pages.every((p) => p.total === w.expected.length && p.shards === n && !p.missingShards)).toBe(true);
    }
  });

  it("a search (`q`) is the same order over the matching users only, and its total theirs", async () => {
    const w = world(7, 4, 50, 3);
    const match = w.expected.filter((id) => w.emails.get(id)!.includes("@match."));
    const pages = await walk(w, { limit: 4, q: "MATCH" });
    expect(ids(pages)).toEqual(match);
    expect(pages[0]!.total).toBe(match.length);
  });

  it("a shard missing from a page keeps its position: its users come on a later page and none is skipped; no total then (§9)", async () => {
    const w = world(11, 4, 40, 2);
    // Shard 2 misses the first two pages, then answers.
    const pages = await walk(w, { limit: 5 }, (page, k) => k === 2 && page < 2);
    expect(pages[0]!.missingShards).toEqual([{ shard: 2, error: "shard 2 is down" }]);
    expect(pages[0]!.total).toBeUndefined();
    expect(pages.at(-1)!.total).toBe(40);
    const got = ids(pages);
    expect(got.length).toBe(new Set(got).size);
    expect([...got].sort()).toEqual([...w.expected].sort());
    // Without the missing shard the first pages are still in the order of the shards that answered.
    const others = w.expected.filter((id) => !w.shards[2]!.prepare(`SELECT 1 FROM "user" WHERE "id" = ?`).get(id));
    expect(ids(pages.slice(0, 2))).toEqual(others.slice(0, 10));
  });

  it("an empty page with a shard missing is refused, never a 'no user' (a search that finds none on the shards that answered)", async () => {
    const w = world(3, 4, 30, 2);
    await expect(paged({ n: 4 }, { q: "nobody-at-all" }, pageOf(w, (k) => k === 1))).rejects.toMatchObject({ code: "AuthRemoteUnavailable" });
    await expect(paged({ n: 4 }, {}, pageOf(w, () => true))).rejects.toMatchObject({ code: "AuthRemoteUnavailable" });
    // Every shard answering, nothing found is an answer.
    expect(await paged({ n: 4 }, { q: "nobody-at-all" }, pageOf(w))).toEqual({ users: [], total: 0, next: null, shards: 4 });
  });

  it("an answer stamped for another shard is missing, never merged (gotcha 23)", async () => {
    const w = world(5, 2, 10, 2);
    const p = await paged({ n: 2 }, { limit: 50 }, (k, o) => pageOf(w)(k === 1 ? 0 : k, o).then((a) => ({ ...a, shard: k === 1 ? 0 : a.shard })));
    expect(p.missingShards).toEqual([{ shard: 1, error: "AuthMisrouted: Auth shard 1 answered as shard 0" }]);
  });

  it("`shard` lists one shard, in the same order, asking only it; its cursor is refused for another shard or every shard", async () => {
    const w = world(9, 4, 40, 2);
    const asked: number[] = [];
    const first = await paged({ n: 4 }, { shard: 3, limit: 3 }, pageOf(w, () => false, asked));
    expect(asked).toEqual([3]);
    const own = (w.shards[3]!.prepare(`SELECT "id" FROM "user" ORDER BY "createdAt" DESC, "id" DESC`).all() as Array<{ id: string }>).map((x) => x.id);
    expect(ids(await walk(w, { shard: 3, limit: 3 }))).toEqual(own);
    await expect(paged({ n: 4 }, { shard: 1, cursor: first.next! }, pageOf(w))).rejects.toMatchObject({ code: "AuthBadCursor" });
    await expect(paged({ n: 4 }, { cursor: first.next! }, pageOf(w))).rejects.toMatchObject({ code: "AuthBadCursor" });
    for (const shard of [-1, 4, 1.5, Number.NaN]) await expect(paged({ n: 4 }, { shard }, pageOf(w))).rejects.toMatchObject({ code: "AuthBadCursor" });
  });

  it("refuses a tampered cursor, one of another N, and a numeric offset, asking no shard", async () => {
    const w = world(13, 4, 20, 2);
    const asked: number[] = [];
    const { next } = await paged({ n: 4 }, { limit: 3 }, pageOf(w));
    const raw = JSON.parse(Buffer.from(next!, "base64url").toString()) as { p: unknown[] };
    const forged = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    for (const cursor of ["not-a-cursor", next!.slice(1), forged({ ...raw, n: 8 }), forged({ ...raw, p: raw.p.slice(1) }), forged({ ...raw, p: [[1, 2], null, null, null] }), forged({ ...raw, p: [[null, "x"], null, null, null] }), forged({ ...raw, v: 2 })]) {
      await expect(paged({ n: 4 }, { cursor }, pageOf(w, () => false, asked)), cursor).rejects.toMatchObject({ code: "AuthBadCursor" });
    }
    await expect(paged({ n: 4 }, { cursor: 50 }, pageOf(w, () => false, asked))).rejects.toMatchObject({ code: "AuthBadCursor", message: expect.stringContaining("not by an offset") });
    expect(asked).toEqual([]);
  });

  it("a shard missing mid-walk, after it gave rows, keeps its place: no duplicate, no skip (review A M2, seed S1)", async () => {
    const w = world(17, 4, 40, 5);
    // Shard 1 answers pages 0 and 1, misses pages 2 and 3, then answers again.
    const pages = await walk(w, { limit: 4 }, (page, k) => k === 1 && (page === 2 || page === 3));
    const onShard1 = new Set((w.shards[1]!.prepare(`SELECT "id" FROM "user"`).all() as Array<{ id: string }>).map((x) => x.id));
    // Not vacuous: shard 1 had given users before it went missing, and was named on the pages it missed.
    expect(ids(pages.slice(0, 2)).filter((id) => onShard1.has(id)).length).toBeGreaterThan(0);
    expect(pages.slice(2, 4).map((p) => p.missingShards)).toEqual([[{ shard: 1, error: "shard 1 is down" }], [{ shard: 1, error: "shard 1 is down" }]]);
    const got = ids(pages);
    expect(got.length).toBe(new Set(got).size);
    expect([...got].sort()).toEqual([...w.expected].sort());
  });

  it("a page whose positions do not match its users is a shard missing, never merged nor put in the cursor (Mira 4905015926)", async () => {
    const w = world(19, 2, 10, 2);
    const short = await paged({ n: 2 }, { limit: 50 }, (k, o) => pageOf(w)(k, o).then((a) => (k === 1 ? { ...a, at: a.at.slice(1) } : a)));
    expect(short.missingShards).toEqual([{ shard: 1, error: "AuthBadAnswer: Auth shard 1 answered a page whose positions do not match its users" }]);
    expect(short.users.every((u) => !w.shards[1]!.prepare(`SELECT 1 FROM "user" WHERE "id" = ?`).get(u.id))).toBe(true);
    // A NULL `createdAt` has no place in the walk: the shard is missing, named.
    const nul = await paged({ n: 2 }, { limit: 50 }, (k, o) => pageOf(w)(k, o).then((a) => (k === 1 ? { ...a, at: a.at.map(([, id]) => [null, id] as unknown as UserPosition) } : a)));
    expect(nul.missingShards?.map((m) => m.shard)).toEqual([1]);
    // The cursor it answered holds only the answering shard's position, and is accepted.
    const next = await paged({ n: 2 }, { limit: 50, cursor: nul.next! }, pageOf(w));
    expect(next.missingShards).toBeUndefined();
  });

  it("the list ends on the page that shows each shard's last user, never with an extra empty round (Mira 4905015940)", async () => {
    for (const [n, users, limit] of [[1, 4, 4], [2, 8, 4], [4, 12, 3], [4, 9, 3]] as const) {
      const w = world(23 + users, n, users, 3);
      const asked: number[] = [];
      const pages: TierUsers[] = [];
      for (let cursor: string | null | undefined; cursor !== null; ) {
        const p = await paged({ n }, { limit, ...(cursor ? { cursor } : {}) }, pageOf(w, () => false, asked));
        pages.push(p);
        cursor = p.next;
      }
      expect(ids(pages), `${n} ${users} ${limit}`).toEqual(w.expected);
      // Exactly ceil(users / limit) pages: a last page of exactly `limit` users ends the list itself.
      expect(pages.length, `${n} ${users} ${limit}`).toBe(Math.ceil(users / limit));
      expect(asked.length).toBe(pages.length * n);
    }
  });
});

describe("tierUsers without `partial`: N = 1's whole answer at every N (D-105)", () => {
  it("pages by offset as N = 1 does: the same users in SQLite's order, the total, `next` an offset, null at the end", async () => {
    for (const seed of [2, 6, 31]) {
      const w = world(seed, 4, 23, 3);
      const got: string[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const p: WholeUsers = await whole({ n: 4 }, { limit: 5, cursor: offset }, pageOf(w));
        expect(Object.keys(p).sort()).toEqual(["next", "total", "users"]);
        expect(p.total).toBe(23);
        got.push(...p.users.map((u) => u.id));
        expect(p.next).toBe(got.length < 23 ? got.length : null);
        offset = p.next;
      }
      expect(got).toEqual(w.expected);
    }
  });

  it("a shard missing throws AuthRemoteUnavailable, never a partial page typed whole; deep, opaque or one-shard pages are partial's", async () => {
    const w = world(29, 4, 20, 2);
    await expect(whole({ n: 4 }, {}, pageOf(w, (k) => k === 3))).rejects.toMatchObject({ code: "AuthRemoteUnavailable" });
    const asked: number[] = [];
    // N × (offset + limit) rows held at most 10,000: 2,500 at N = 4 (re-check B MA-2).
    await expect(whole({ n: 4 }, { cursor: 2451, limit: 50 }, pageOf(w, () => false, asked))).rejects.toMatchObject({ code: "AuthListTooDeep" });
    const { next } = await paged({ n: 4 }, { limit: 3 }, pageOf(w));
    await expect(whole({ n: 4 }, { cursor: next! }, pageOf(w, () => false, asked))).rejects.toMatchObject({ code: "AuthBadCursor" });
    await expect(whole({ n: 4 }, { shard: 1 }, pageOf(w, () => false, asked))).rejects.toMatchObject({ code: "AuthBadCursor" });
    expect(asked).toEqual([]);
    expect((await whole({ n: 4 }, { cursor: 2450, limit: 50 }, pageOf(w))).users).toEqual([]);
  });

  it(`holds at most ${LIST_DEPTH} rows a page at N = 64, all shards together (re-check B MA-2): an offset page past it refused before any call, a cursor page cut to fit`, async () => {
    const w = world(37, 64, 400, 4);
    const asked: number[] = [];
    // 64 × 157 = 10,048 rows: refused; 64 × 156 = 9,984: answered.
    await expect(whole({ n: 64 }, { limit: 157 }, pageOf(w, () => false, asked))).rejects.toMatchObject({ code: "AuthListTooDeep" });
    await expect(whole({ n: 64 }, { limit: 50, cursor: 107 }, pageOf(w, () => false, asked))).rejects.toMatchObject({ code: "AuthListTooDeep" });
    expect(asked).toEqual([]);
    expect((await whole({ n: 64 }, { limit: 156 }, pageOf(w))).users.map((u) => u.id)).toEqual(w.expected.slice(0, 156));
    // The cursor asks each shard for at most 156 users (64 × 156 ≤ 10,000): pages of 155, every user once, in order.
    const limits: number[] = [];
    const sized = (k: number, o: { q?: string; limit: number; after: UserPosition | null }) => (limits.push(o.limit), pageOf(w)(k, o));
    const pages: TierUsers[] = [];
    for (let cursor: string | null | undefined; cursor !== null; ) {
      const p = await paged({ n: 64 }, { limit: 200, ...(cursor ? { cursor } : {}) }, sized);
      pages.push(p);
      cursor = p.next;
    }
    expect([...new Set(limits)]).toEqual([156]);
    expect(pages.map((p) => p.users.length)).toEqual([155, 155, 90]);
    expect(ids(pages)).toEqual(w.expected);
    // At N = 4 the page is the limit asked.
    expect((await paged({ n: 4 }, { limit: 200 }, pageOf(world(41, 4, 300, 3)))).users.length).toBe(200);
  });
});

/**
 * D-105's types (re-check C BL-C1), checked by `tsgo -b`, never called. A query whose `partial` may be true (a
 * `UserListQuery`, spread or not) matches no overload: never typed as the whole answer. `partial: true` is `UserList`;
 * an explicit `partial: false` is the whole answer, as without it (re-check D nit 1); `ReturnType` stays N = 1's.
 */
function typePins(users: EmberAuth["admin"]["users"], env: AuthEnv, q: UserListQuery): void {
  // @ts-expect-error a `UserListQuery` is never the whole answer's call
  void users(env, q);
  // @ts-expect-error nor spread into one
  void users(env, { ...q, limit: 5 });
  const asked: Promise<UserList> = users(env, { ...q, partial: true });
  // @ts-expect-error `partial: true` is typed `UserList`: no `total: number`
  const askedWhole: Promise<{ total: number }> = users(env, { partial: true });
  const off: Promise<{ users: AdminUser[]; total: number; next: number | null }> = users(env, { partial: false });
  // `ReturnType` reads the last overload: N = 1's answer (a `UserList` here would not compile).
  const whole: { users: AdminUser[]; total: number; next: number | null } = {} as Awaited<ReturnType<typeof users>>;
  void [asked, askedWhole, off, whole];
}
void typePins;
