/**
 * #217 slice b4 in workerd on a real Auth DO (docs/design/auth-refresh.md §4.3): `rotateJwks({ emergency: true })`
 * deletes every JWT key (each deletion a `kx:` feed row), replaces the grant key, empties the spill (its rows and its
 * folded pages together, or neither) and answers `emergency: true`; `EmberAuth.rotateKeys(env, { emergency })` answers
 * `embeddedJwksStale`, full and lazy, and refuses an answer that does not confirm it (an entry point that dropped the
 * argument). With refresh off (no grant key) nothing generates one.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { FEED_TABLE, FOLDED_TABLE, PAGE_SIZE, SPILL_TABLE, WINDOW_PAGES } from "../src/refresh/feed.ts";
import type { AuthRpc } from "../src/worker.ts";
import { rnd } from "./helpers.ts";
import { feedAuthOf, feedDefaults, feedSwitch, refreshLazy } from "./worker.ts";

type FeedStub = DurableObjectStub & AuthRpc;
const sql = <T = Record<string, unknown>>(stub: DurableObjectStub, q: string, ...p: unknown[]) =>
  runInDurableObject(stub, (_i, state) => state.storage.sql.exec(q, ...p).toArray() as T[]);
const count = async (stub: DurableObjectStub, table: string) => Number((await sql<{ n: number }>(stub, `SELECT count(*) AS n FROM "${table}"`))[0]!.n);
const kidsOf = async (stub: DurableObjectStub) => (await sql<{ id: string }>(stub, `SELECT id FROM jwks ORDER BY "createdAt"`)).map((r) => r.id);
const grantKid = async (stub: DurableObjectStub) => {
  const row = (await sql<{ value: string }>(stub, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'grant_keys'`))[0];
  return row ? (JSON.parse(row.value) as { kid: string }).kid : null;
};
/** Folds one page into the spill: 16 pages of rows, then one more. */
const foldAPage = (stub: DurableObjectStub) =>
  sql(
    stub,
    `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) INSERT INTO "${FEED_TABLE}" (k, at) SELECT 's:' || ? || x, ? FROM c`,
    WINDOW_PAGES * PAGE_SIZE + 1,
    rnd(),
    Date.now(),
  );

afterEach(() => Object.assign(feedSwitch, feedDefaults));

/** A feed object (refresh on) with a grant key, two JWT keys and a folded page in its spill. */
async function world() {
  const name = `emergency-${rnd()}`;
  const stub = env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name)) as unknown as FeedStub;
  await stub.signingKey(); // generates the grant key
  await stub.rotateJwks();
  await foldAPage(stub);
  expect(await count(stub, SPILL_TABLE)).toBeGreaterThan(0);
  expect(await count(stub, FOLDED_TABLE)).toBe(1);
  return { name, stub, kids: await kidsOf(stub), grant: (await grantKid(stub))! };
}

describe("rotateJwks({ emergency: true }) (§4.3)", () => {
  it("deletes every key (kx: rows), replaces the grant key, empties the spill, mints one key; answers emergency: true", async () => {
    const w = await world();
    expect(w.kids.length).toBeGreaterThanOrEqual(2);
    const floor = Number((await sql<{ value: string }>(w.stub, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'feed_floor'`))[0]!.value);
    expect(floor).toBe(PAGE_SIZE);
    const r = await w.stub.rotateJwks({ emergency: true });
    expect(r.emergency).toBe(true);
    expect([...r.deletedKids!].sort()).toEqual([...w.kids].sort());
    const now = await kidsOf(w.stub);
    expect(now).toHaveLength(1);
    expect(w.kids).not.toContain(now[0]);
    expect(r.keys.map((k) => k.kid)).toEqual(now);
    // The grant key replaced: every grant and folded page under the old one is void.
    expect(r.grantKid).toBe(await grantKid(w.stub));
    expect(r.grantKid).not.toBe(w.grant);
    expect((await w.stub.signingKey()).grant.kid).toBe(r.grantKid);
    expect((await w.stub.signingKey()).kid).toBe(now[0]);
    // Every deleted key is a kx: row (isolates drop its cached key and the grants signed under it).
    const kx = (await sql<{ k: string }>(w.stub, `SELECT k FROM "${FEED_TABLE}" WHERE substr(k, 1, 3) = 'kx:'`)).map((x) => x.k.slice(3));
    expect(kx).toEqual(expect.arrayContaining(w.kids));
    expect(await count(w.stub, SPILL_TABLE)).toBe(0);
    expect(await count(w.stub, FOLDED_TABLE)).toBe(0);
    // With no folded page the feed announces no spill range (pages and the filter alike); the floor stays where the exact
    // rows start, so a grant below it is `feed-floor`, never covered by an empty filter.
    const pages = (await w.stub.invalidations({ from: 0 })) as Array<{ floor: number; spill: unknown }>;
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.every((p) => p.spill === null && p.floor === floor)).toBe(true);
    expect(await w.stub.invalidations({ spill: floor })).toBeNull();
    // /jwks no longer lists them.
    expect((await w.stub.getJwks()).keys.map((k) => k.kid)).toEqual(now);
  });

  it("all or nothing: a failure while emptying the folded pages leaves the keys, the grant key and the spill rows as they were", async () => {
    const w = await world();
    const spill = await count(w.stub, SPILL_TABLE);
    await sql(w.stub, `CREATE TRIGGER "test_fold_guard" BEFORE DELETE ON "${FOLDED_TABLE}" BEGIN SELECT RAISE(ABORT, 'test: folded pages locked'); END`);
    await runInDurableObject(w.stub, async (i) => expect((i as unknown as AuthRpc).rotateJwks({ emergency: true })).rejects.toThrow(/folded pages locked/));
    expect(await kidsOf(w.stub)).toEqual(w.kids);
    expect(await grantKid(w.stub)).toBe(w.grant);
    expect(await count(w.stub, SPILL_TABLE)).toBe(spill);
    expect(await count(w.stub, FOLDED_TABLE)).toBe(1);
    expect(await sql(w.stub, `SELECT 1 FROM "${FEED_TABLE}" WHERE substr(k, 1, 3) = 'kx:'`)).toEqual([]);
    // The keys in use still sign and verify.
    expect((await w.stub.getJwks()).keys.map((k) => k.kid).sort()).toEqual([...w.kids].sort());
    await sql(w.stub, `DROP TRIGGER "test_fold_guard"`);
    expect((await w.stub.rotateJwks({ emergency: true })).emergency).toBe(true);
  });

  it("refuses a rotation id next to it (an emergency is never replayed)", async () => {
    const w = await world();
    await runInDurableObject(w.stub, async (i) => expect((i as unknown as AuthRpc).rotateJwks({ emergency: true, rotationId: `id-${crypto.randomUUID()}` })).rejects.toThrow(TypeError));
    expect(await kidsOf(w.stub)).toEqual(w.kids);
  });

  it("refresh off (flag off): no grant key exists and none is generated; the keys and the spill tables still handled", async () => {
    feedSwitch.on = false;
    const name = `emergency-off-${rnd()}`;
    const stub = env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name)) as unknown as FeedStub;
    await stub.rotateJwks();
    const kids = await kidsOf(stub);
    const r = await stub.rotateJwks({ emergency: true });
    expect(r.emergency).toBe(true);
    expect([...r.deletedKids!].sort()).toEqual([...kids].sort());
    expect(r.grantKid).toBeUndefined();
    expect(await grantKid(stub)).toBeNull();
    expect(await kidsOf(stub)).toHaveLength(1);
  });
});

describe("EmberAuth.rotateKeys(env, { emergency: true })", () => {
  it("full: answers embeddedJwksStale with the Auth DO's confirmation", async () => {
    const name = `emergency-full-${rnd()}`;
    const auth = feedAuthOf(name);
    const stub = env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name)) as unknown as FeedStub;
    await stub.rotateJwks();
    const before = await kidsOf(stub);
    const r = await auth.rotateKeys(env as never, { emergency: true });
    expect(r).toMatchObject({ emergency: true, embeddedJwksStale: true });
    expect([...r.deletedKids!].sort()).toEqual([...before].sort());
  });

  it("full and lazy: a rotation id next to `emergency` is refused before anything is sent, never dropped", async () => {
    const name = `emergency-id-${rnd()}`;
    const stub = env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name)) as unknown as FeedStub;
    await stub.rotateJwks();
    const before = await kidsOf(stub);
    await expect(feedAuthOf(name).rotateKeys(env as never, { emergency: true, rotationId: "incident-1" })).rejects.toThrow(TypeError);
    expect(await kidsOf(stub)).toEqual(before);
    const lazyName = `emergency-id-lazy-${rnd()}`;
    await expect(refreshLazy.rotateKeys(lazyEnv(lazyName, false), { emergency: true, rotationId: "incident-1" })).rejects.toThrow(/takes no rotation id/);
    const lazy = env.AUTH_REFRESH_LAZY.get(env.AUTH_REFRESH_LAZY.idFromName(lazyName)) as unknown as FeedStub;
    expect(await kidsOf(lazy)).toEqual([]);
  });

  /** An env whose `AUTH_REFRESH_LAZY` reaches a fresh object; `drop`: the stub's `rotateJwks` loses its argument. */
  const lazyEnv = (name: string, drop: boolean) => {
    const ns = env.AUTH_REFRESH_LAZY;
    const real = () => ns.get(ns.idFromName(name)) as unknown as AuthRpc;
    return {
      ...env,
      AUTH_REFRESH_LAZY: {
        idFromName: (n: string) => ns.idFromName(n),
        get: () => (drop ? { rotateJwks: () => real().rotateJwks() } : real()),
      },
    } as never;
  };

  it("full and lazy: jwks() reads the Auth DO's current set (what --resume writes), the deleted keys gone, newest first", async () => {
    const name = `emergency-jwks-${rnd()}`;
    const auth = feedAuthOf(name);
    const stub = env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name)) as unknown as FeedStub;
    await stub.rotateJwks();
    const r = await auth.rotateKeys(env as never, { emergency: true });
    const set = await auth.jwks(env as never);
    expect(set.keys.map((k) => k.kid)).toEqual(r.keys.map((k) => k.kid));
    expect(set.keys.some((k) => r.deletedKids!.includes(String(k.kid)))).toBe(false);
    expect(set.order).toBe("newest-first");
    const lazyName = `emergency-jwks-lazy-${rnd()}`;
    const lr = await refreshLazy.rotateKeys(lazyEnv(lazyName, false), { emergency: true });
    expect((await refreshLazy.jwks(lazyEnv(lazyName, false))).keys.map((k) => k.kid)).toEqual(lr.keys.map((k) => k.kid));
  });

  it("lazy: answers embeddedJwksStale; an entry point that drops the argument (a plain rotation) is refused, never read as an emergency", async () => {
    const name = `emergency-lazy-${rnd()}`;
    const ok = await refreshLazy.rotateKeys(lazyEnv(name, false), { emergency: true });
    expect(ok).toMatchObject({ emergency: true, embeddedJwksStale: true });
    await expect(refreshLazy.rotateKeys(lazyEnv(name, true), { emergency: true })).rejects.toMatchObject({ code: "emergency_unconfirmed", message: expect.stringMatching(/emergency rotation was not confirmed/) });
  });
});
