/**
 * #217 slice b2 in workerd, on a real Auth DO (docs/design/auth-refresh.md §3, §9 row b2): the epoch (kept on an
 * unchanged boot, a new session column, a journal trigger change; new on a real gap, coverage rollbacks and
 * `migrate()`'s destructive rebuild included); mode authority (D-b8), a failed mode-on boot included; pages (composition, truncation at `MAX_PAGES`, MACs, the safe point),
 * `cv`…`cv2` after one, two and three bumps, `"auto"` W from the bounded live count; `signingKey()`'s open page; the
 * head page (D-b16); the serialization probe (D-b7) as a regression test; mixed versions.
 */
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { FEED_TABLE, MAX_PAGES, pageMacInput, PAGE_SIZE, ROW_BYTES, type AuthFeedPage } from "../src/refresh/feed.ts";
import { grantSubkeys } from "../src/refresh/mint.ts";
import type { AuthRpc } from "../src/worker.ts";
import { takeMail } from "./auth.config.ts";
import { Client, rnd } from "./helpers.ts";
import { feedDefaults, feedSwitch } from "./worker.ts";

type FeedStub = DurableObjectStub & AuthRpc;
const stubOf = (name: string) => env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name)) as unknown as FeedStub;
const fresh = () => {
  const name = `feed-${rnd()}`;
  return { name, stub: stubOf(name) };
};
const sql = <T = Record<string, unknown>>(stub: DurableObjectStub, q: string, ...p: unknown[]) =>
  runInDurableObject(stub, (_i, state) => state.storage.sql.exec(q, ...p).toArray() as T[]);
const meta = async (stub: DurableObjectStub, key: string) => (await sql<{ value: string }>(stub, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, key))[0]?.value ?? null;
const rows = (stub: DurableObjectStub) => sql<{ seq: number; k: string }>(stub, `SELECT seq, k FROM "${FEED_TABLE}" ORDER BY seq`);
const head = async (stub: DurableObjectStub) => Number((await sql<{ seq: number }>(stub, `SELECT seq FROM sqlite_sequence WHERE name = ?`, FEED_TABLE))[0]?.seq ?? 0);
/** A new boot of the same object, with whatever `feedSwitch` says now. */
const reboot = async (stub: DurableObjectStub) => {
  await evictDurableObject(stub);
  await sql(stub, "SELECT 1");
};
const pages = async (stub: FeedStub, from: number) => (await stub.invalidations({ from })) as AuthFeedPage[];
const epochOf = (stub: DurableObjectStub) => meta(stub, "feed_epoch");
const feedObjects = (stub: DurableObjectStub) =>
  sql<{ type: string; name: string }>(stub, `SELECT type, name FROM sqlite_master WHERE name LIKE '_ember_feed_%' OR name LIKE '_ember_auth_feed_%' OR name = ? ORDER BY name`, FEED_TABLE);
/** A refusal, asserted on the object itself (a rejected RPC is also reported as an unhandled rejection of its isolate). */
const refuses = (stub: DurableObjectStub, call: (a: AuthRpc) => Promise<unknown>, re: RegExp) => runInDurableObject(stub, async (i) => expect(call(i as unknown as AuthRpc)).rejects.toThrow(re));

/** A browser on the feed object `name` (`x-auth: feed`). */
class FeedClient extends Client {
  constructor(readonly feed: string) {
    super();
  }
  override req(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    return super.req(path, { ...init, headers: { "x-auth": "feed", "x-feed-name": this.feed, ...init.headers } });
  }
}
async function signedUp(name: string) {
  const c = new FeedClient(name);
  const email = `u-${rnd()}@example.com`;
  const r = await c.req("/api/auth/sign-up/email", { body: { email, password: "correct horse battery staple", name: "U" } });
  expect(r.status, r.text).toBe(200);
  return { c, user: r.json.user as { id: string }, session: (await c.req("/api/auth/get-session")).json.session as { id: string } };
}

const fromB64url = (s: string) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
/** The page's rows: `seq` and the hex of `Kf(k)[0..12]`. */
const decode = (p: AuthFeedPage) => {
  const b = fromB64url(p.rows);
  const out: Array<{ seq: number; h: string }> = [];
  for (let i = 0; i < b.length; i += ROW_BYTES) out.push({ seq: p.n * PAGE_SIZE + ((b[i]! << 8) | b[i + 1]!), h: hex(b.subarray(i + 2, i + ROW_BYTES)) });
  return out;
};
/** `Kf` as the Worker derives it from `signingKey()`'s grant key, and the hash of a row key under it. */
async function kfOf(stub: FeedStub) {
  const kf = (await grantSubkeys((await stub.signingKey()).grant.key, "acme")).feed;
  return {
    kf,
    h: async (k: string) => hex(new Uint8Array(await crypto.subtle.sign("HMAC", kf, new TextEncoder().encode(k)), 0, 12)),
    verify: (p: AuthFeedPage) => {
      const { mac, ...rest } = p;
      return crypto.subtle.verify("HMAC", kf, fromB64url(mac), pageMacInput(rest));
    },
  };
}
/** `n` feed rows written as the triggers write them (bulk, for multi-page answers), `at` = now unless given. */
const addRows = (stub: DurableObjectStub, n: number, at?: number) =>
  sql(
    stub,
    `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) INSERT INTO "${FEED_TABLE}" (k, at) SELECT 's:bulk-' || x, ? FROM c`,
    n,
    at ?? Date.now(),
  );

afterEach(() => Object.assign(feedSwitch, feedDefaults));

describe("the epoch (§3.2): kept unless a boot finds a real gap", () => {
  it("kept on an unchanged boot, a new session column and a journal trigger change", async () => {
    const { name, stub } = fresh();
    const { c } = await signedUp(name);
    const ep = await epochOf(stub);
    expect(ep).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await meta(stub, "feed_cov")).toBe("1");
    await reboot(stub);
    expect(await epochOf(stub)).toBe(ep);

    // A new session column: migrate() adds it, the session UPDATE trigger is re-created with it, atomically.
    feedSwitch.column = true;
    await reboot(stub);
    expect(await epochOf(stub)).toBe(ep);
    const trig = await sql<{ sql: string }>(stub, `SELECT sql FROM sqlite_master WHERE name = '_ember_feed_session_upd'`);
    expect(trig[0]!.sql).toContain(`"deviceLabel"`);

    // A journal trigger change (separate `triggersCurrent`): the boot drops a stray user journal trigger, epoch kept.
    await sql(stub, `CREATE TRIGGER "_ember_user_journal_update" AFTER UPDATE ON "user" BEGIN SELECT 1; END`);
    await reboot(stub);
    expect(await sql(stub, `SELECT name FROM sqlite_master WHERE name = '_ember_user_journal_update'`)).toEqual([]);
    expect(await epochOf(stub)).toBe(ep);
    // The triggers still write: a sign-out writes its row.
    expect((await c.req("/api/auth/sign-out", { body: {} })).status).toBe(200);
    expect((await rows(stub)).at(-1)!.k).toMatch(/^s:/);
  });

  it("a new epoch when migrate() rebuilds session destructively (DROP + CREATE: its rows go with no feed row)", async () => {
    const { name, stub } = fresh();
    const { c, session } = await signedUp(name);
    expect((await c.req("/api/auth/update-user", { body: { name: "Before" } })).status).toBe(200);
    const ep = await epochOf(stub);
    const before = await head(stub);
    // A required session column with no default on a non-empty table: production's `migrate({ destructive: true })`.
    feedSwitch.rebuild = true;
    await reboot(stub);
    expect(await sql(stub, `SELECT id FROM "session" WHERE id = ?`, session.id)).toEqual([]);
    const next = await epochOf(stub);
    expect(next).not.toBeNull();
    expect(next).not.toBe(ep);
    // The deleted session left no feed row: a grant on it must not verify, which only the new epoch ensures.
    expect(await head(stub)).toBe(0);
    expect(before).toBeGreaterThan(0);
    expect((await feedObjects(stub)).map((o) => o.name)).toContain("_ember_feed_session_del");
    expect((await pages(stub, 0))[0]).toMatchObject({ ep: next, head: 0, floor: 0 });
  });

  for (const [what, gap] of [
    ["the epoch missing", (s: DurableObjectStub) => sql(s, `DELETE FROM "_ember_auth_meta" WHERE "key" = 'feed_epoch'`)],
    ["a feed trigger missing (a crash between a rebuild and the re-create, or a pre-feed release that rebuilt a table)", (s: DurableObjectStub) => sql(s, `DROP TRIGGER "_ember_feed_user_upd"`)],
    ["the feed table missing", (s: DurableObjectStub) => sql(s, `DROP TABLE "${FEED_TABLE}"`)],
    ["a higher coverage (a rollback from a release with a coverage fix)", (s: DurableObjectStub) => sql(s, `UPDATE "_ember_auth_meta" SET "value" = '2' WHERE "key" = 'feed_cov'`)],
    ["a lower coverage (the roll-forward after such a rollback, which wrote its own)", (s: DurableObjectStub) => sql(s, `UPDATE "_ember_auth_meta" SET "value" = '0' WHERE "key" = 'feed_cov'`)],
  ] as const) {
    it(`a new epoch on a real gap: ${what}; a fresh seq space, floor 0, this code's coverage`, async () => {
      const { stub } = fresh();
      await addRows(stub, 5);
      const ep = await epochOf(stub);
      await gap(stub);
      await reboot(stub);
      const next = await epochOf(stub);
      expect(next).not.toBeNull();
      expect(next).not.toBe(ep);
      expect(await meta(stub, "feed_cov")).toBe("1");
      expect(await meta(stub, "feed_floor")).toBe("0");
      expect(await rows(stub)).toEqual([]);
      const [p] = await pages(stub, 0);
      expect(p).toMatchObject({ ep: next, head: 0, floor: 0 });
    });
  }
});

describe("mode authority (D-b8)", () => {
  it('a "do" boot drops the triggers, the table, the spill, the index and the epoch; every RPC refuses; on again is a new epoch', async () => {
    const { name, stub } = fresh();
    const { c } = await signedUp(name);
    const ep = await epochOf(stub);
    const kid = (await stub.signingKey()).grant.kid;
    // The spill tables (b3) are there with the feed.
    expect((await feedObjects(stub)).map((o) => o.name)).toEqual(expect.arrayContaining(["_ember_auth_feed_spill", "_ember_auth_feed_folded"]));
    expect((await feedObjects(stub)).length).toBeGreaterThan(6);

    feedSwitch.on = false;
    await reboot(stub);
    expect(await feedObjects(stub)).toEqual([]);
    expect(await sql(stub, `SELECT "key" FROM "_ember_auth_meta" WHERE "key" IN ('feed_epoch', 'feed_cov', 'feed_floor')`)).toEqual([]);
    // The grant key stays (no grant verifies without a current epoch).
    expect(await stub.authStatus()).toMatchObject({ grantKey: "ok" });
    await refuses(stub, (a) => a.invalidations({ from: 0 }), /^RefreshDisabled/);
    await refuses(stub, (a) => a.signingKey(), /^RefreshDisabled/);
    // Writes write nothing.
    expect((await c.req("/api/auth/sign-out", { body: {} })).status).toBe(200);
    expect(await sql(stub, `SELECT name FROM sqlite_master WHERE name = ?`, FEED_TABLE)).toEqual([]);
    // A second mode-off boot finds nothing and writes nothing.
    await reboot(stub);
    expect(await feedObjects(stub)).toEqual([]);

    feedSwitch.on = true;
    await reboot(stub);
    const next = await epochOf(stub);
    expect(next).not.toBe(ep);
    expect((await stub.signingKey()).grant.kid).toBe(kid);
    expect((await pages(stub, 0))[0]).toMatchObject({ ep: next, kid });
  });

  it("a mode-on boot that cannot install the feed drops it as a mode-off boot would; the next good boot is a new epoch", async () => {
    const { stub } = fresh();
    await addRows(stub, 3);
    const ep = await epochOf(stub);
    // A column a grant depends on cannot be ignored: deriving the triggers fails, so the boot cannot install the feed.
    feedSwitch.ignoreColumns = { session: ["token"] };
    await reboot(stub);
    expect(await feedObjects(stub)).toEqual([]);
    expect(await epochOf(stub)).toBeNull();
    await refuses(stub, (a) => a.invalidations({ from: 0 }), /^RefreshDisabled/);
    feedSwitch.ignoreColumns = {};
    await reboot(stub);
    const next = await epochOf(stub);
    expect(next).not.toBeNull();
    expect(next).not.toBe(ep);
  });
});

describe("pages (§3.3)", () => {
  it("composition and truncation at MAX_PAGES pages: one safe point, closed pages exact, the last page holds the head, MACs under Kf", async () => {
    const { stub } = fresh();
    const { h, verify } = await kfOf(stub);
    await addRows(stub, (MAX_PAGES + 1) * PAGE_SIZE + 9);
    const top = await head(stub);
    expect(top).toBe((MAX_PAGES + 1) * PAGE_SIZE + 9);
    const first = await pages(stub, 0);
    expect(first.map((p) => p.n)).toEqual([...Array(MAX_PAGES).keys()]);
    for (const p of first) {
      expect(p).toMatchObject({ head: top, closed: true, floor: 0, spill: null, cv: "0", cv1: null, cv2: null });
      expect(p.at).toBe(first[0]!.at);
      expect(await verify(p)).toBe(true);
    }
    // Page 0 starts at seq 1 (AUTOINCREMENT); every row's offset and keyed hash.
    const r0 = decode(first[0]!);
    expect(r0).toHaveLength(PAGE_SIZE - 1);
    expect(r0[0]).toEqual({ seq: 1, h: await h("s:bulk-1") });
    expect(r0.at(-1)).toEqual({ seq: PAGE_SIZE - 1, h: await h(`s:bulk-${PAGE_SIZE - 1}`) });
    expect(decode(first[MAX_PAGES - 1]!)).toHaveLength(PAGE_SIZE);
    // The rest: page MAX_PAGES closed, the next one open and holding the head.
    const rest = await pages(stub, MAX_PAGES);
    expect(rest.map((p) => [p.n, p.closed])).toEqual([
      [MAX_PAGES, true],
      [MAX_PAGES + 1, false],
    ]);
    expect(decode(rest[1]!).at(-1)!.seq).toBe(top);
    // A tampered field fails the MAC.
    expect(await verify({ ...rest[1]!, head: top + 1 })).toBe(false);
    expect(await verify({ ...rest[1]!, rows: rest[0]!.rows })).toBe(false);
    // `from` past the head answers the head's page; below the floor, from the floor.
    expect((await pages(stub, 99)).map((p) => p.n)).toEqual([MAX_PAGES + 1]);
    // A page that ends exactly at the head is closed, and is the head's page.
    const { stub: s2 } = fresh();
    await addRows(s2, PAGE_SIZE - 1);
    expect((await pages(s2, 0)).map((p) => [p.n, p.closed, p.head])).toEqual([[0, true, PAGE_SIZE - 1]]);
  });

  it("cv…cv2 after one, two and three bumps; W from the bounded live count (expired rows not counted)", async () => {
    const { name, stub } = fresh();
    for (let i = 0; i < 3; i++) await signedUp(name);
    // Two expired sessions Better Auth has not deleted yet: not counted.
    await sql(stub, `UPDATE "session" SET "expiresAt" = ? WHERE rowid IN (SELECT rowid FROM "session" LIMIT 1)`, new Date(Date.now() - 60_000).toISOString());
    const [p0] = await pages(stub, 0);
    expect(p0).toMatchObject({ cv: "0", cvW: 0, cv1: null, cvAt1: null, cvW1: null, cv2: null });

    feedSwitch.claimsVersion = 1;
    await reboot(stub);
    const [p1] = await pages(stub, 0);
    // 2 live sessions / 150 per second.
    expect(p1).toMatchObject({ cv: "1", cvW: Math.ceil(2000 / 150), cv1: "0", cvAt1: p0!.cvAt, cvW1: 0, cv2: null });
    expect(p1!.cvAt).toBeGreaterThanOrEqual(p0!.cvAt);

    // An unchanged version records nothing new.
    await reboot(stub);
    expect((await pages(stub, 0))[0]).toMatchObject({ cv: "1", cvAt: p1!.cvAt, cvW: p1!.cvW });

    feedSwitch.claimsVersion = 2;
    feedSwitch.claimsRollout = 60_000;
    await reboot(stub);
    const [p2] = await pages(stub, 0);
    expect(p2).toMatchObject({ cv: "2", cvW: 60_000, cv1: "1", cvAt1: p1!.cvAt, cvW1: p1!.cvW, cv2: "0" });

    feedSwitch.claimsVersion = 3;
    feedSwitch.claimsRollout = "auto";
    await reboot(stub);
    const [p3] = await pages(stub, 0);
    expect(p3).toMatchObject({ cv: "3", cv1: "2", cvAt1: p2!.cvAt, cvW1: 60_000, cv2: "1" });
  });

  it('"auto" at the limit (150 · reconfirmAfter live sessions): cvW null, no turns', async () => {
    const { name, stub } = fresh();
    await signedUp(name);
    feedSwitch.reconfirmAfterMs = 1000;
    feedSwitch.claimsVersion = 1;
    const uid = (await sql<{ id: string }>(stub, `SELECT id FROM "user" LIMIT 1`))[0]!.id;
    const future = new Date(Date.now() + 86_400_000).toISOString();
    await sql(
      stub,
      `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 149) INSERT INTO "session" (id, token, userId, expiresAt, createdAt, updatedAt) SELECT 'bulk-' || x, 'tok-' || x, ?, ?, ?, ? FROM c`,
      uid,
      future,
      future,
      future,
    );
    await reboot(stub);
    expect((await pages(stub, 0))[0]).toMatchObject({ cv: "1", cvW: null, cv1: "0" });
    // One under the limit: W = 149 / 150 s.
    const { stub: s2, name: n2 } = fresh();
    feedSwitch.claimsVersion = 0;
    await signedUp(n2);
    feedSwitch.claimsVersion = 1;
    await reboot(s2);
    expect((await pages(s2, 0))[0]).toMatchObject({ cvW: Math.ceil(1000 / 150) });
  });

  it("signingKey() carries the open page under a safe point read before the key, new on every call (the key memoized)", async () => {
    const { name, stub } = fresh();
    const { h, verify } = await kfOf(stub);
    const a = await stub.signingKey();
    const { c, session } = await signedUp(name);
    expect((await c.req("/api/auth/sign-out", { body: {} })).status).toBe(200);
    const b = await stub.signingKey();
    expect(b.kid).toBe(a.kid);
    expect(b.grant).toEqual(a.grant);
    expect(b.page!.head).toBeGreaterThan(a.page!.head);
    expect(b.page!.at).toBeGreaterThanOrEqual(a.page!.at);
    expect(b.page).toMatchObject({ n: Math.floor(b.page!.head / PAGE_SIZE), closed: false, ep: await epochOf(stub), kid: a.grant.kid });
    expect(await verify(b.page!)).toBe(true);
    expect(decode(b.page!).map((r) => r.h)).toContain(await h(`s:${session.id}`));
  });
});

describe("signingKey() and the prune (b2, B1)", () => {
  it("a prune between the safe point and the page: the point is stale and the call starts over, never an empty page below the floor", async () => {
    const { stub } = fresh();
    await stub.signingKey();
    // The last seq of page 0 holds a revocation older than feedRetention.
    const old = Date.now() - 2 * 3600_000;
    await addRows(stub, 1, old);
    await sql(stub, `UPDATE sqlite_sequence SET seq = ? WHERE name = ?`, PAGE_SIZE - 2, FEED_TABLE);
    await addRows(stub, 1, old);
    expect(await head(stub)).toBe(PAGE_SIZE - 1);
    // Between the key and its page: one write opens page 1, then an answer prunes page 0 (all of it older). Both run in
    // the object (the hook is awaited inside its `signingKey()`), as another event would.
    const { k, pruned } = await runInDurableObject(stub, async (outer, state) => {
      const inner = (outer as unknown as { inner: AuthRpc }).inner;
      let pruned: AuthFeedPage[] = [];
      feedSwitch.beforeKeyPage = async () => {
        feedSwitch.beforeKeyPage = undefined;
        state.storage.sql.exec(`INSERT INTO "${FEED_TABLE}" (k, at) VALUES ('s:bulk-new', ?)`, Date.now());
        pruned = (await inner.invalidations({ from: 0 })) as AuthFeedPage[];
      };
      return { k: await inner.signingKey(), pruned };
    });
    expect(pruned[0]!.floor).toBe(PAGE_SIZE);
    // Before the fix: page 0, head PAGE_SIZE - 1, floor 0, no rows, closed, a valid MAC.
    expect(k.page).toMatchObject({ n: 1, head: PAGE_SIZE, floor: PAGE_SIZE });
    expect(decode(k.page!).map((r) => r.seq)).toEqual([PAGE_SIZE]);
  });

  it("a feed that cannot be read costs the page, never the key", async () => {
    const { stub } = fresh();
    const a = await stub.signingKey();
    expect(a.page).toBeDefined();
    await sql(stub, `DELETE FROM "_ember_auth_meta" WHERE "key" = 'feed_epoch'`);
    const b = await stub.signingKey();
    expect(b.page).toBeUndefined();
    expect(b.grant).toEqual(a.grant);
    expect(b.kid).toBe(a.kid);
  });
});

describe("the head page (D-b16)", () => {
  it("a quiet hour, a prune, one write: a grant from before a revocation inside page(head) still finds the row", async () => {
    const { name, stub } = fresh();
    const alice = await signedUp(name);
    const bob = await signedUp(name);
    const { h } = await kfOf(stub);
    // A "grant" of Alice's session established here: its seq is this safe head.
    const seq = (await pages(stub, 0)).at(-1)!.head;
    expect((await alice.c.req("/api/auth/sign-out", { body: {} })).status).toBe(200);
    // An hour (and a minute, for the prune's own throttle) of quiet, then a prune.
    feedSwitch.offset = 3_700_000;
    const pruned = await pages(stub, 0);
    expect(pruned.at(-1)!.floor).toBeLessThanOrEqual(seq);
    // One unrelated write lands in the same page again.
    expect((await bob.c.req("/api/auth/update-user", { body: { name: "Bobby" } })).status).toBe(200);
    const p = (await pages(stub, Math.floor(seq / PAGE_SIZE))).find((x) => x.n === Math.floor(seq / PAGE_SIZE))!;
    expect(p.floor).toBeLessThanOrEqual(seq);
    const found = decode(p).filter((r) => r.seq > seq).map((r) => r.h);
    expect(found).toContain(await h(`s:${alice.session.id}`));
    expect(found).toContain(await h(`u:${bob.user.id}`));
  });

  it("the prune deletes whole pages below page(head) whose newest row is older than feedRetention, never the head's", async () => {
    const { stub } = fresh();
    const old = Date.now() - 2 * 3600_000;
    await addRows(stub, 3 * PAGE_SIZE, old);
    await addRows(stub, 10, old);
    const top = await head(stub);
    const ps = await pages(stub, 0);
    expect(ps[0]!.floor).toBe(Math.floor(top / PAGE_SIZE) * PAGE_SIZE);
    expect(ps.map((p) => p.n)).toEqual([Math.floor(top / PAGE_SIZE)]);
    expect(decode(ps[0]!)).toHaveLength(top - 3 * PAGE_SIZE + 1);
    const left = await rows(stub);
    expect(left[0]!.seq).toBe(3 * PAGE_SIZE);
    // A page that holds a recent row stops the prune there.
    const { stub: s2 } = fresh();
    await addRows(s2, PAGE_SIZE + 5, old);
    await addRows(s2, 2);
    await addRows(s2, PAGE_SIZE, old);
    expect((await pages(s2, 0))[0]!.floor).toBe(PAGE_SIZE);
  });
});

describe("the serialization probe (D-b7)", () => {
  it("a transaction that awaits a timer and a fetch delays a concurrent RPC; inside it the safe point is the transaction's start", async () => {
    const { name, stub } = fresh();
    const { session } = await signedUp(name);
    const before = await head(stub);
    const order: string[] = [];
    const inTx = runInDurableObject(stub, async (outer) => {
      const instance = (outer as unknown as { inner: unknown }).inner;
      const ctx = await (instance as unknown as { auth: { $context: Promise<{ adapter: { transaction<R>(fn: (tx: { update(q: object): Promise<unknown> }) => Promise<R>): Promise<R> } }> } }).auth.$context;
      return ctx.adapter.transaction(async (tx) => {
        const t0 = Date.now();
        await tx.update({ model: "session", where: [{ field: "id", value: session.id }], update: { activeOrganizationId: "org-probe" } });
        // The awaits under test. The RPC is already queued behind this request (below), so their length orders
        // nothing: it runs after "tx-end" only because workerd holds it until the transaction ends.
        await new Promise((r) => setTimeout(r, 50));
        await fetch("https://ember-probe.invalid/").catch(() => null);
        // The row is allocated (visible on this connection) but not committed: the safe point stays at the open.
        const p = ((await (instance as unknown as AuthRpc).invalidations({ from: 0 })) as AuthFeedPage[]).at(-1)!;
        order.push("tx-end");
        return { p, t0 };
      });
    });
    // Sent at once, on the same stub, after the request that runs the transaction: a Durable Object receives one
    // stub's calls in the order they were made (E-order), so the RPC is queued behind it from the start, with no head
    // start on the clock. (It can't be sent from a promise the transaction resolves: that continuation runs in this
    // object's I/O context, where the test's stub refuses to be used.) Had it run before the transaction opened, its
    // head would be `before`, not `before + 1`.
    const outside = stub.invalidations({ from: 0 }).then((p) => (order.push("rpc"), (p as AuthFeedPage[]).at(-1)!));
    const { p, t0 } = await inTx;
    const after = await outside;
    // workerd serializes the async transaction: the concurrent RPC ran after it (if this changes, the safe point rule
    // above still holds, and this test says so).
    expect(order).toEqual(["tx-end", "rpc"]);
    expect(p.head).toBe(before);
    expect(p.at).toBeLessThanOrEqual(t0);
    expect(after.head).toBe(before + 1);
  });
});

describe("mixed versions", () => {
  it("an older Worker ignores signingKey()'s page: the b1 fields are unchanged; an older Auth DO has no such RPC", async () => {
    const { stub } = fresh();
    const k = await stub.signingKey();
    expect(Object.keys(k).sort()).toEqual(["alg", "grant", "jwk", "kid", "page"]);
    // A pre-feed Auth DO (here: a Durable Object without the method) has no such RPC: the Worker's call rejects (the
    // fallback). Asserted on the object, as `refuses` does: a rejected RPC is also reported as an uncaught error.
    const box = env.SQLBOX.get(env.SQLBOX.idFromName(`old-${rnd()}`));
    await runInDurableObject(box, (i) => {
      expect((i as unknown as Partial<AuthRpc>).invalidations).toBeUndefined();
      expect((i as unknown as Partial<AuthRpc>).signingKey).toBeUndefined();
    });
  });

  it("a pre-feed release in between: one that kept the triggers leaves the epoch and the rows; one that rebuilt a table is a gap", async () => {
    const { name, stub } = fresh();
    const { c } = await signedUp(name);
    const ep = await epochOf(stub);
    // The pre-feed release ran, never touching the feed: its writes still wrote rows (triggers are SQLite's).
    expect((await c.req("/api/auth/update-user", { body: { name: "Renamed" } })).status).toBe(200);
    await reboot(stub);
    expect(await epochOf(stub)).toBe(ep);
    expect((await rows(stub)).at(-1)!.k).toMatch(/^u:/);
    // One that rebuilt the user table dropped its triggers: writes meanwhile wrote nothing, so the next boot is a gap.
    await sql(stub, `DROP TRIGGER "_ember_feed_user_upd"`);
    expect((await c.req("/api/auth/update-user", { body: { name: "Again" } })).status).toBe(200);
    await reboot(stub);
    expect(await epochOf(stub)).not.toBe(ep);
  });
});

/**
 * §3.1's completeness table, writer by writer, through the real endpoint or RPC (this config's writers; the plugins'
 * in `test/plugins/feed.test.ts`): the rows each one adds, in the same transaction (a write and its row commit or roll
 * back together: the last test).
 */
describe("completeness (§3.1)", () => {
  const PASSWORD = "correct horse battery staple";
  /** The feed keys a step adds. */
  async function added(stub: DurableObjectStub, step: () => Promise<unknown>) {
    const h = await head(stub);
    await step();
    return (await rows(stub)).filter((r) => r.seq > h).map((r) => r.k);
  }
  async function user(name: string) {
    const email = `m-${rnd()}@example.com`;
    const a = new FeedClient(name);
    const r = await a.req("/api/auth/sign-up/email", { body: { email, password: PASSWORD, name: "M" } });
    expect(r.status, r.text).toBe(200);
    const sessionOf = async (c: FeedClient) => (await c.req("/api/auth/get-session")).json.session as { id: string; token: string };
    const b = new FeedClient(name);
    expect((await b.req("/api/auth/sign-in/email", { body: { email, password: PASSWORD } })).status).toBe(200);
    return { email, id: r.json.user.id as string, a, b, sa: await sessionOf(a), sb: await sessionOf(b) };
  }
  const sorted = (ks: string[]) => [...ks].sort();

  it("session deletes: sign-out, revoke-session, revoke-sessions, revoke-other-sessions", async () => {
    const { name, stub } = fresh();
    let u = await user(name);
    expect(await added(stub, () => u.a.req("/api/auth/sign-out", { body: {} }))).toEqual([`s:${u.sa.id}`]);
    expect(await added(stub, () => u.a.req("/api/auth/revoke-session", { body: { token: u.sb.token } }))).toEqual([]); // signed out: refused
    u = await user(name);
    expect(await added(stub, () => u.a.req("/api/auth/revoke-session", { body: { token: u.sb.token } }))).toEqual([`s:${u.sb.id}`]);
    u = await user(name);
    expect(sorted(await added(stub, () => u.a.req("/api/auth/revoke-sessions", { body: {} })))).toEqual(sorted([`s:${u.sa.id}`, `s:${u.sb.id}`]));
    u = await user(name);
    expect(await added(stub, () => u.a.req("/api/auth/revoke-other-sessions", { body: {} }))).toEqual([`s:${u.sb.id}`]);
  });

  it("change-password with revokeOtherSessions and reset-password with revokeSessionsOnPasswordReset: every old session", async () => {
    const { name, stub } = fresh();
    let u = await user(name);
    const changed = await added(stub, async () =>
      expect((await u.a.req("/api/auth/change-password", { body: { currentPassword: PASSWORD, newPassword: "a new password 123", revokeOtherSessions: true } })).status).toBe(200),
    );
    expect(sorted(changed)).toEqual(sorted([`s:${u.sa.id}`, `s:${u.sb.id}`]));
    // Without the option: no session ends, no row (the account row is not a claim).
    u = await user(name);
    expect(await added(stub, () => u.a.req("/api/auth/change-password", { body: { currentPassword: PASSWORD, newPassword: "a new password 123" } }))).toEqual([]);
    u = await user(name);
    expect((await new FeedClient(name).req("/api/auth/request-password-reset", { body: { email: u.email, redirectTo: "/reset" } })).status).toBe(200);
    const { token } = takeMail("reset", u.email);
    const reset = await added(stub, async () => expect((await new FeedClient(name).req("/api/auth/reset-password", { body: { token, newPassword: "reset password 456" } })).status).toBe(200));
    expect(sorted(reset)).toEqual(sorted([`s:${u.sa.id}`, `s:${u.sb.id}`]));
  });

  it("user updates: update-user, change-email, verify-email; a no-op write and an ignoreColumns column write none", async () => {
    const { name, stub } = fresh();
    const u = await user(name);
    expect(await added(stub, () => u.a.req("/api/auth/update-user", { body: { name: "Renamed" } }))).toEqual([`u:${u.id}`]);
    // Only `updatedAt` changes.
    expect(await added(stub, () => u.a.req("/api/auth/update-user", { body: { name: "Renamed" } }))).toEqual([]);
    const next = `n-${rnd()}@example.com`;
    expect(await added(stub, async () => expect((await u.a.req("/api/auth/change-email", { body: { newEmail: next } })).status).toBe(200))).toEqual([`u:${u.id}`]);
    const verify = await added(stub, async () => {
      const mail = takeMail("verify", next);
      expect((await new FeedClient(name).req(`/api/auth/verify-email?token=${mail.token}`)).status).toBeLessThan(400);
    });
    expect(verify).toContain(`u:${u.id}`);
    expect(verify.every((k) => k === `u:${u.id}`)).toBe(true);

    const ignoring = fresh();
    feedSwitch.ignoreColumns = { user: ["image"], session: ["userAgent"] };
    const v = await user(ignoring.name);
    expect(await added(ignoring.stub, () => v.a.req("/api/auth/update-user", { body: { image: "https://img.example/a.png" } }))).toEqual([]);
    expect(await added(ignoring.stub, () => sql(ignoring.stub, `UPDATE "session" SET "userAgent" = 'other' WHERE "id" = ?`, v.sa.id))).toEqual([]);
    expect(await added(ignoring.stub, () => v.a.req("/api/auth/update-user", { body: { name: "Still" } }))).toEqual([`u:${v.id}`]);
  });

  it("delete-user: the user and each of its sessions", async () => {
    const { name, stub } = fresh();
    const u = await user(name);
    const rowsOf = await added(stub, async () => expect((await u.a.req("/api/auth/delete-user", { body: { password: PASSWORD } })).status).toBe(200));
    expect(sorted(rowsOf)).toEqual(sorted([`u:${u.id}`, `s:${u.sa.id}`, `s:${u.sb.id}`]));
  });

  it("session claim columns: organization set-active, update-session; members and an organization delete write none", async () => {
    const { name, stub } = fresh();
    const u = await user(name);
    const other = await user(name);
    const created = await u.a.req("/api/auth/organization/create", { body: { name: "Org", slug: `org-${rnd()}` } });
    expect(created.status, created.text).toBe(200);
    const orgId = created.json.id as string;
    // `create` sets the creator's active organization (a claim column): its row.
    expect((await rows(stub)).map((r) => r.k)).toContain(`s:${u.sa.id}`);
    expect(await added(stub, () => u.b.req("/api/auth/organization/set-active", { body: { organizationId: orgId } }))).toEqual([`s:${u.sb.id}`]);
    const members = await added(stub, async () => {
      const inv = await u.a.req("/api/auth/organization/invite-member", { body: { email: other.email, role: "member", organizationId: orgId } });
      expect(inv.status, inv.text).toBe(200);
      takeMail("invite", other.email);
      expect((await other.a.req("/api/auth/organization/accept-invitation", { body: { invitationId: inv.json.id } })).status).toBe(200);
    });
    // Accepting sets the invitee's active organization: a session row, never a member or organization row.
    expect(members.every((k) => k === `s:${other.sa.id}`)).toBe(true);
    expect(
      await added(stub, () => u.a.req("/api/auth/organization/update-member-role", { body: { memberIdOrEmail: other.email, role: "admin", organizationId: orgId } })),
    ).toEqual([]);
    const deleted = await added(stub, async () => expect((await u.a.req("/api/auth/organization/delete", { body: { organizationId: orgId } })).status).toBe(200));
    expect(deleted.every((k) => k.startsWith("s:"))).toBe(true);

    feedSwitch.column = true;
    const withColumn = fresh();
    const w = await user(withColumn.name);
    const upd = await w.a.req("/api/auth/update-session", { body: { deviceLabel: "laptop" } });
    expect(upd.status, upd.text).toBe(200);
    expect((await rows(withColumn.stub)).at(-1)!.k).toBe(`s:${w.sa.id}`);
  });

  it("Ember's adminRevoke; importUsers writes none; api keys write none", async () => {
    const { name, stub } = fresh();
    const u = await user(name);
    expect(sorted(await added(stub, () => stub.adminRevoke({ userId: u.id })))).toEqual(sorted([`s:${u.sa.id}`, `s:${u.sb.id}`]));
    const v = await user(name);
    expect(await added(stub, () => stub.adminRevoke({ userId: v.id, sessionId: v.sb.id }))).toEqual([`s:${v.sb.id}`]);
    const id = `usr_${rnd()}`;
    const imported = await added(stub, async () =>
      expect(await stub.importUsers({ users: [{ id, email: `i-${rnd()}@x.test`, name: "I", emailVerified: 1, image: null, createdAt: Date.now(), updatedAt: Date.now() }] })).toMatchObject({ ok: true, users: 1 }),
    );
    expect(imported).toEqual([]);
    const keys = await added(stub, async () => {
      const created = await v.a.req("/api/auth/api-key/create", { body: { name: "ci" } });
      expect(created.status, created.text).toBe(200);
      expect((await v.a.req("/api/auth/api-key/update", { body: { keyId: created.json.id, enabled: false } })).status).toBe(200);
      expect((await v.a.req("/api/auth/api-key/delete", { body: { keyId: created.json.id } })).status).toBe(200);
    });
    expect(keys).toEqual([]);
  });

  it("expiry: a slide writes none, a shortened expiry one, the expired-session delete on read one", async () => {
    const { name, stub } = fresh();
    const u = await user(name);
    // Past `updateAge`: the next read slides (expiresAt later, updatedAt now).
    const soon = new Date(Date.now() + 3600_000).toISOString();
    expect(await added(stub, () => sql(stub, `UPDATE "session" SET "expiresAt" = ? WHERE "id" = ?`, soon, u.sa.id))).toEqual([`s:${u.sa.id}`]);
    const slid = await added(stub, async () => expect((await u.a.req("/api/auth/get-session")).json.session.expiresAt).not.toBe(soon));
    expect(slid).toEqual([]);
    expect(await sql(stub, `SELECT "expiresAt" FROM "session" WHERE "id" = ? AND "expiresAt" > ?`, u.sa.id, soon)).toHaveLength(1);
    // A later expiry without a slide's other columns: none either.
    expect(await added(stub, () => sql(stub, `UPDATE "session" SET "expiresAt" = ? WHERE "id" = ?`, new Date(Date.now() + 9e9).toISOString(), u.sa.id))).toEqual([]);
    const past = new Date(Date.now() - 1000).toISOString();
    expect(await added(stub, () => sql(stub, `UPDATE "session" SET "expiresAt" = ? WHERE "id" = ?`, past, u.sb.id))).toEqual([`s:${u.sb.id}`]);
    const read = await added(stub, async () => expect((await u.b.req("/api/auth/get-session")).json).toBeNull());
    expect(read.every((k) => k === `s:${u.sb.id}`)).toBe(true);
    expect(await sql(stub, `SELECT 1 FROM "session" WHERE "id" = ?`, u.sb.id)).toEqual([]);
  });

  it("jwks: a rotation writes k: for the key it retires, never for the new one; a privateKey re-wrap none; a delete kx:", async () => {
    const { stub } = fresh();
    const { kid } = await stub.signingKey();
    const rotated = await added(stub, () => stub.rotateJwks());
    expect(rotated).toEqual([`k:${kid}`]);
    const { kid: next } = await stub.signingKey();
    expect(next).not.toBe(kid);
    expect(await added(stub, () => sql(stub, `UPDATE "jwks" SET "privateKey" = "privateKey" || '' WHERE "id" = ?`, next))).toEqual([]);
    expect(await added(stub, () => sql(stub, `UPDATE "jwks" SET "privateKey" = 'x' || "privateKey" WHERE "id" = ?`, kid))).toEqual([]);
    expect(await added(stub, () => sql(stub, `DELETE FROM "jwks" WHERE "id" = ?`, kid))).toEqual([`kx:${kid}`]);
  });

  it("a rolled-back write leaves no row and no head move; a committed one commits its row with it", async () => {
    const { name: n2, stub: s2 } = fresh();
    const v = await user(n2);
    const h = await head(s2);
    await runInDurableObject(s2, (_i, state) => {
      expect(() =>
        state.storage.transactionSync(() => {
          state.storage.sql.exec(`UPDATE "user" SET "name" = 'rolled back' WHERE "id" = ?`, v.id);
          state.storage.sql.exec(`DELETE FROM "session" WHERE "id" = ?`, v.sa.id);
          throw new Error("rollback");
        }),
      ).toThrow("rollback");
    });
    expect(await head(s2)).toBe(h);
    expect((await rows(s2)).filter((r) => r.seq > h)).toEqual([]);
    expect(await added(s2, () => sql(s2, `UPDATE "user" SET "name" = 'committed' WHERE "id" = ?`, v.id))).toEqual([`u:${v.id}`]);
  });
});
