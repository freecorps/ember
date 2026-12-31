/**
 * #217 slice b1 in workerd (docs/design/auth-refresh.md §4.1, §4.3, §9): `Auth.signingKey()` over RPC, behind the
 * internal test flag, through the full and the lazy `Auth` classes; the imports non-extractable; a JWT rotation while an
 * isolate holds the old key; `rotateJwks`' `wrappedUnder` and the re-wrap at boot and in the rotation (D-b12); an
 * unreadable grant key logged, counted and reported; a rotation id applied once (two calls at once, a restart, a call
 * that stopped before answering); the lazy class forwarding every argument.
 */
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { symmetricEncrypt } from "better-auth/crypto";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { describe, expect, it, vi } from "vitest";
import { importSigningKey, mintJwt } from "../src/refresh/mint.ts";
import type { AuthRpc, EmberAuthSettings } from "../src/worker.ts";
import { ORIGIN, rnd } from "./helpers.ts";
import { refreshAuth, refreshLazy, ROTATED_SECRET } from "./worker.ts";

const stubOf = (ns: DurableObjectNamespace, name: string) => ns.get(ns.idFromName(name)) as unknown as DurableObjectStub & AuthRpc;
/**
 * A refusal, asserted on the object itself: under the test runner, any RPC method that rejects (an existing one like
 * `lookupSession` too) is also reported as an unhandled rejection of the object's isolate, failing the run.
 */
const refused = (stub: DurableObjectStub, re: RegExp) => runInDurableObject(stub, async (instance) => expect((instance as unknown as AuthRpc).signingKey()).rejects.toThrow(re));
/** When this file started: no Auth DO it reaches booted before. */
const T0 = Date.now();
/** A time in ms between T0 and now (asserted when read: a DO's boot time is not known in advance). */
const since = { asymmetricMatch: (x: unknown) => Number.isInteger(x) && (x as number) >= T0 && (x as number) <= Date.now(), toString: () => "a time since this file started", toAsymmetricMatcher: () => "a time since this file started" };
/**
 * `authStatus()` of an Auth DO serving the Worker refresh mode (#217 b5) with no session and `claimsVersion` 0 never
 * bumped: the grant key fields plus the claims version record (its start time the DO's first boot), the live sessions,
 * D-b22's reconfirmation rate and whether it is beyond the supported scale.
 */
const refreshStatus = (grantKey: "ok" | "unreadable", wrappedUnder: number | null) => ({
  grantKey,
  wrappedUnder,
  claimsVersion: { cv: "0", cvAt: since, cvW: 0, cv1: null, cvAt1: null, cvW1: null, cv2: null, open: false, previousOpen: false },
  sessions: 0,
  reconfirmRate: 0,
  beyondSupportedScale: false,
  // #217 Q12 off in these objects (`feedSwitch.getSession` false): no grant body, and no boot reason.
  getSession: { on: false },
});
/** With a second secret bound, what else is encrypted under the first (#299): nothing in these objects. */
const NOTHING_ELSE = { encrypted: { newest: 1, under: {}, state: "done", countedAt: expect.any(Number) } };
const grantRow = async (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_i, state) => {
    const row = state.storage.sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'grant_keys'`).toArray()[0];
    return row ? (JSON.parse(String(row.value)) as { kid: string; key: string }) : null;
  });

describe("Auth.signingKey(): the internal test flag", () => {
  it("refused without it (RefreshDisabled), full and lazy, and nothing is generated", async () => {
    for (const ns of [env.AUTH, env.AUTH_LAZY]) {
      const stub = stubOf(ns, "auth");
      await refused(stub, /RefreshDisabled/);
      expect(await stub.authStatus()).toMatchObject({ grantKey: "absent" });
    }
  });

  it("the refusal reaches a Worker caller over RPC with RefreshDisabled in its message", async () => {
    const res = await SELF.fetch("https://auth.test/__test/signing-key?ns=AUTH_LAZY&name=auth");
    const body = (await res.json()) as { ok: boolean; name: string; message: string; text: string };
    expect(body.ok).toBe(false);
    expect(body.message).toMatch(/^RefreshDisabled: /);
    expect(body.text).toMatch(/RefreshDisabled/);
  });

  it("the public options cannot turn it on: an EmberAuthSettings key or an ember key of the flag's name does nothing", async () => {
    const stub = stubOf(env.AUTH_PUBLIC_FLAG, `public-${rnd()}`);
    await refused(stub, /RefreshDisabled/);
    expect(await stub.authStatus()).toEqual({ grantKey: "absent", wrappedUnder: null });
    // Not a published option either.
    // @ts-expect-error the flag is no EmberAuthSettings property (refresh/test-flag.ts)
    const settings: EmberAuthSettings = { project: "acme", internalRefreshForTests: true };
    expect(settings).toBeTruthy();
  });
});

for (const [name, ns, auth] of [
  ["emberAuth", () => env.AUTH_REFRESH, refreshAuth],
  ["emberAuthLazy", () => env.AUTH_REFRESH_LAZY, refreshLazy],
] as const) {
  describe(`Auth.signingKey() with the flag (${name})`, () => {
    it("answers the newest JWT key and a grant key generated once, wrapped at rest; the imports are non-extractable", async () => {
      const stub = stubOf(ns(), `keys-${rnd()}`);
      // From b2 the grant key is generated at the feed's first install (docs/design/auth-refresh.md §2.1), at boot.
      expect(await stub.authStatus()).toMatchObject({ grantKey: "ok" });
      const first = await stub.signingKey();
      expect((await stub.getJwks()).keys.map((k) => k.kid)).toEqual([first.kid]);
      expect(first.grant.kid).toMatch(/^[0-9a-f]{8}$/);
      const again = await stub.signingKey();
      // The key is memoized; the open page (b2) carries a new safe point on every call.
      const { page: p1, ...k1 } = first;
      const { page: p2, ...k2 } = again;
      expect(k2).toEqual(k1);
      expect(p1 && p2 && p2.at >= p1.at).toBe(true);
      const stored = (await grantRow(stub))!;
      expect(stored.kid).toBe(first.grant.kid);
      expect(stored.key).not.toContain(first.grant.key);
      expect(await stub.authStatus()).toEqual(refreshStatus("ok", 0));
      expect((await stub.stats()).grantKeyUnreadable).toBe(0);

      const imported = await importSigningKey(first, "acme");
      expect(imported.key.extractable).toBe(false);
      expect(imported.key.usages).toEqual(["sign"]);
      const { body, ...macs } = imported.grant.keys;
      expect(Object.keys(macs).sort()).toEqual(["cache", "feed", "grant"]);
      for (const k of Object.values(macs)) {
        expect(k.extractable).toBe(false);
        expect(k.algorithm).toMatchObject({ name: "HMAC" });
      }
      // `Kb` (#217 Q12, get-session-worker.md §1.2): an HKDF key each grant body derives its own AES-GCM key from.
      expect(body.extractable).toBe(false);
      expect(body.algorithm).toMatchObject({ name: "HKDF" });
      expect(body.usages).toEqual(["deriveKey"]);
    });

    it("a JWT rotation while an isolate holds the old key: its tokens verify, the next fetch returns the new key, the grant key unchanged", async () => {
      // The Worker's own verifier and `rotateKeys` reach the DO named "auth".
      const stub = stubOf(ns(), "auth");
      const old = await stub.signingKey();
      const held = await importSigningKey(old, "acme");
      const iat = Math.floor(Date.now() / 1000);
      const token = await mintJwt(held, { p: { sid: "s-1", email: "a@example.com", name: "A", emailVerified: true }, sub: "user-1", iat, ttl: 300, issuer: ORIGIN });
      expect((await auth.verify(token))?.subject).toBe("user-1");

      const rotated = await auth.rotateKeys();
      expect(rotated.wrappedUnder).toBe(0);
      const next = await stub.signingKey();
      expect(next.kid).not.toBe(old.kid);
      expect(next.grant).toEqual(old.grant);
      expect(rotated.keys.map((k) => k.kid)).toEqual(expect.arrayContaining([old.kid, next.kid]));
      // The held key's token still verifies (the retired key stays published), in the Worker and against /jwks.
      expect((await auth.verify(token))?.subject).toBe("user-1");
      await expect(jwtVerify(token, createLocalJWKSet(await stub.getJwks()), { issuer: ORIGIN, audience: ORIGIN })).resolves.toBeTruthy();
      expect(await auth.status()).toEqual(refreshStatus("ok", 0));
    });
  });
}

describe("D-b12 in the Auth DO: re-wrap at boot and in rotateJwks", () => {
  /** Plants a grant key wrapped as before any rotation (bare hex under generation 0), then runs `fn` in the DO. */
  async function planted(name: string) {
    const stub = stubOf(env.AUTH_REFRESH_R1, name);
    const key = "A".repeat(43);
    const legacy = await symmetricEncrypt({ key: env.EMBER_AUTH_SECRET, data: key });
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES ('grant_keys', ?)`, JSON.stringify({ kid: "0badc0de", key: legacy }));
    });
    expect(await stub.authStatus()).toEqual({ ...refreshStatus("ok", 0), ...NOTHING_ELSE });
    return { stub, key };
  }

  it("a boot finding the grant key as bare hex while generation 1 is bound re-wraps it under $ba$1$", async () => {
    const { stub, key } = await planted(`boot-${rnd()}`);
    await runInDurableObject(stub, async (instance) => (instance as unknown as { boot(): Promise<void> }).boot());
    expect((await grantRow(stub))!.key.startsWith("$ba$1$")).toBe(true);
    expect((await stub.signingKey()).grant).toEqual({ kid: "0badc0de", key });
    expect((await stub.authStatus()).wrappedUnder).toBe(1);
  });

  it("rotateJwks re-wraps it too and answers wrappedUnder", async () => {
    const { stub, key } = await planted(`rotate-${rnd()}`);
    const r = await stub.rotateJwks();
    expect(r.wrappedUnder).toBe(1);
    expect(r.keys.length).toBeGreaterThan(0);
    expect((await grantRow(stub))!.key.startsWith("$ba$1$")).toBe(true);
    expect((await stub.signingKey()).grant).toEqual({ kid: "0badc0de", key });
    // The rotated secret is bound: the new JWT key is minted under it as well.
    const jwk = await runInDurableObject(stub, (_i, state) => String(state.storage.sql.exec(`SELECT "privateKey" FROM "jwks" ORDER BY "createdAt" DESC LIMIT 1`).one().privateKey));
    expect(JSON.parse(jwk).startsWith("$ba$1$")).toBe(true);
  });

  it("an unreadable grant key: signingKey() refuses, logged once per wake, each refusal counted once, reported by authStatus", async () => {
    const stub = stubOf(env.AUTH_REFRESH, `gone-${rnd()}`);
    await stub.signingKey();
    // Wrapped under a generation that is not bound (deleted by hand).
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(`UPDATE "_ember_auth_meta" SET "value" = ? WHERE "key" = 'grant_keys'`, JSON.stringify({ kid: "deadbeef", key: "$ba$7$00ff" }));
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await refused(stub, /GrantKeyUnreadable/);
      await refused(stub, /GrantKeyUnreadable/);
      // Only readable material counts: the JWT key's generation 0, never the grant key's 7.
      expect(await stub.authStatus()).toEqual(refreshStatus("unreadable", 0));
      expect(await stub.authStatus()).toEqual(refreshStatus("unreadable", 0));
      // Two refusals; status reads count nothing; a rotation that cannot re-wrap it counts once.
      expect((await stub.stats()).grantKeyUnreadable).toBe(2);
      expect((await stub.rotateJwks()).wrappedUnder).toBe(0);
      expect((await stub.stats()).grantKeyUnreadable).toBe(3);
      expect(logged.mock.calls.filter((c) => String(c[0]).includes("grant key unreadable"))).toHaveLength(1);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("rotateJwks with a rotation id (one per CLI run, §4.3): applied once, its answer replayed", () => {
  const kids = (stub: DurableObjectStub) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(`SELECT "id" FROM "jwks" ORDER BY "createdAt"`).toArray().map((r) => String(r.id)));
  const record = (stub: DurableObjectStub, value: unknown) =>
    runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES ('last_rotation', ?)`, JSON.stringify(value));
    });
  const id = (c: string) => `run-${c.repeat(22)}`;

  it("two calls at once (each yielding 30 ms before its mint) and a call after a restart, with the same id: one key, replayed", async () => {
    // AUTH_REFRESH's rotations wait 30 ms before minting: without the one-at-a-time chain both calls would mint.
    const stub = stubOf(env.AUTH_REFRESH, `rotation-id-${rnd()}`);
    await stub.rotateJwks();
    const before = await kids(stub);
    const [a, b] = await Promise.all([stub.rotateJwks({ rotationId: id("a") }), stub.rotateJwks({ rotationId: id("a") })]);
    const after = await kids(stub);
    expect(after).toHaveLength(before.length + 1);
    expect([a.replayed, b.replayed].sort()).toEqual([true, undefined]);
    expect(b.keys).toEqual(a.keys);
    expect(a.keys.map((k) => k.kid)).toContain(after.at(-1));
    await evictDurableObject(stub);
    const c = await stub.rotateJwks({ rotationId: id("a") });
    expect(c.replayed).toBe(true);
    expect(c.keys).toEqual(a.keys);
    expect(c.wrappedUnder).toBe(a.wrappedUnder);
    expect(await kids(stub)).toEqual(after);
    // Another id rotates again, and so does a call without one (as before #217).
    expect((await stub.rotateJwks({ rotationId: id("b") })).replayed).toBeUndefined();
    await stub.rotateJwks();
    expect(await kids(stub)).toHaveLength(after.length + 2);
  });

  it("rotateJwksOnce (keys/rotate-once's method): the id required, applied once, full and lazy", async () => {
    for (const ns of [env.AUTH_REFRESH, env.AUTH_REFRESH_LAZY]) {
      const stub = stubOf(ns, `rotate-once-${rnd()}`);
      await stub.rotateJwks();
      const before = await kids(stub);
      const a = await stub.rotateJwksOnce(id("f"));
      const b = await stub.rotateJwksOnce(id("f"));
      expect([a.replayed, b.replayed]).toEqual([undefined, true]);
      expect(await kids(stub)).toHaveLength(before.length + 1);
      // A missing id is refused before anything is minted (asserted on the object: see `refused`).
      await runInDurableObject(stub, async (instance) => expect((instance as unknown as AuthRpc).rotateJwksOnce("")).rejects.toThrow(/rotation id is required/));
      expect(await kids(stub)).toHaveLength(before.length + 1);
    }
  });

  it("a replay answers the Auth DO's keys now: a rotation without an id in between (the dashboard's) is in it", async () => {
    const stub = stubOf(env.AUTH_REFRESH, `rotation-fresh-${rnd()}`);
    const first = await stub.rotateJwks({ rotationId: id("e") });
    await stub.rotateJwks();
    const now = await kids(stub);
    const again = await stub.rotateJwks({ rotationId: id("e") });
    expect(again.replayed).toBe(true);
    expect(await kids(stub)).toEqual(now);
    expect(again.keys.map((k) => k.kid).sort()).toEqual([...now].sort());
    expect(again.keys).toHaveLength(first.keys.length + 1);
  });

  it("an id recorded by a call that stopped: after its mint, no second key; before it, one mint", async () => {
    const stub = stubOf(env.AUTH_REFRESH, `rotation-resume-${rnd()}`);
    await stub.rotateJwks();
    await stub.rotateJwks();
    const all = await kids(stub);
    // The call that minted the newest key stopped before answering (the object restarted).
    await record(stub, { id: id("c"), before: all.slice(0, -1) });
    await evictDurableObject(stub);
    const r = await stub.rotateJwks({ rotationId: id("c") });
    expect(r.replayed).toBe(true);
    expect(await kids(stub)).toEqual(all);
    expect(r.keys.map((k) => k.kid)).toContain(all.at(-1));
    // Recorded before its mint, which never happened: this call mints, once.
    await record(stub, { id: id("d"), before: all });
    const m = await stub.rotateJwks({ rotationId: id("d") });
    expect(m.replayed).toBeUndefined();
    const now = await kids(stub);
    expect(now).toHaveLength(all.length + 1);
    expect((await stub.rotateJwks({ rotationId: id("d") })).replayed).toBe(true);
    expect(await kids(stub)).toEqual(now);
  });
});

describe("#298: more than 100 jwks rows in the Auth DO", () => {
  type Row = { id: string; createdAt: string; expiresAt: string | null };
  // Oldest first (rowids are not: each rotation moves its key first by rowid, for a rollback's 100-row reads).
  const rows = (stub: DurableObjectStub) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(`SELECT "id", "createdAt", "expiresAt" FROM "jwks" ORDER BY "createdAt", rowid DESC`).toArray() as Row[]);
  const isLive = (r: Row) => r.expiresAt === null || new Date(r.expiresAt).getTime() > Date.now();
  const DAY = 24 * 60 * 60 * 1000;

  it("the first key a fresh Auth DO mints goes through the adapter's onCreate (full and lazy): the front follows it", async () => {
    for (const ns of [env.AUTH_REFRESH, env.AUTH_REFRESH_LAZY]) {
      const stub = stubOf(ns, `first-mint-${rnd()}`);
      // The first call boots the object (its jwks pass on the empty table writes the mark), then mints the first key.
      const kid = (await stub.signingKey()).kid;
      const state = await runInDurableObject(stub, (_i, st) => ({
        jwks: st.storage.sql.exec(`SELECT rowid AS r, "id" FROM "jwks"`).toArray(),
        meta: st.storage.sql.exec(`SELECT "key", "value" FROM "_ember_auth_meta" WHERE "key" LIKE 'jwks%' ORDER BY "key"`).toArray(),
      }));
      expect(state.jwks).toEqual([{ r: 0, id: kid }]);
      // `jwks_front` is written only by `noteJwksRowid`, which only the adapter's onCreate calls for this insert.
      expect(state.meta).toEqual([
        { key: "jwks_front", value: "0" },
        { key: "jwks_rowid", value: "0" },
      ]);
    }
  });

  it("110 rotations, then a restart: every key published, the newest signs and nothing is minted; the boot deletes past-grace rows and retires surplus live keys", async () => {
    const stub = stubOf(env.AUTH_REFRESH_LAZY, `jwks-many-${rnd()}`);
    let last: Awaited<ReturnType<AuthRpc["rotateJwks"]>> | undefined;
    for (let i = 0; i < 110; i++) last = await stub.rotateJwks();
    let all = await rows(stub);
    expect(all).toHaveLength(110);
    expect(all.filter(isLive)).toHaveLength(1);
    const newest = all.filter(isLive)[0]!.id;
    // The rotation's answer (what the CLI copies into EMBER_AUTH_JWKS) and /jwks: all 110 keys, the newest included.
    expect(last!.keys.map((k) => k.kid).sort()).toEqual(all.map((r) => r.id).sort());
    expect((await stub.getJwks()).keys.map((k) => k.kid).sort()).toEqual(all.map((r) => r.id).sort());
    // Better Auth signs with the newest key, and so does the Worker's minter; nothing is minted.
    for (let i = 0; i < 3; i++) {
      const signed = await stub.api("signJWT", { body: { payload: { sub: "user-1" } } });
      expect(signed.ok).toBe(true);
      const token = (signed as { value: { token: string } }).value.token;
      expect(decodeProtectedHeader(token).kid).toBe(newest);
      await expect(jwtVerify(token, createLocalJWKSet(await stub.getJwks()))).resolves.toBeTruthy();
    }
    expect((await stub.signingKey()).kid).toBe(newest);
    expect(await rows(stub)).toHaveLength(110);

    // A table as the truncated reads left it: 15 keys past the grace period, 3 extra live keys (older than the newest).
    await runInDurableObject(stub, (_i, state) => {
      for (const r of all.slice(0, 15)) state.storage.sql.exec(`UPDATE "jwks" SET "expiresAt" = ? WHERE "id" = ?`, new Date(Date.now() - 31 * DAY).toISOString(), r.id);
      for (const r of all.slice(50, 53)) state.storage.sql.exec(`UPDATE "jwks" SET "expiresAt" = NULL WHERE "id" = ?`, r.id);
    });
    await evictDurableObject(stub);
    const jwks = await stub.getJwks();
    all = await rows(stub);
    expect(all).toHaveLength(95);
    expect(all.filter(isLive).map((r) => r.id)).toEqual([newest]);
    expect(jwks.keys.map((k) => k.kid).sort()).toEqual(all.map((r) => r.id).sort());
    expect((await stub.signingKey()).kid).toBe(newest);
    // The next rotation answers the whole set again.
    const next = await stub.rotateJwks();
    all = await rows(stub);
    expect(all).toHaveLength(96);
    expect(next.keys.map((k) => k.kid).sort()).toEqual(all.map((r) => r.id).sort());
    // Newest first in the answer (the CLI keeps the newest that fit in EMBER_AUTH_JWKS), marked so in the set, and first
    // by rowid; the Auth DO's own <basePath>/jwks (when the Worker's cache cannot answer) is the same marked set.
    expect(next.keys.map((k) => k.kid)).toEqual([...all].reverse().map((r) => r.id));
    expect(next.order).toBe("newest-first");
    expect((await stub.getJwks()).order).toBe("newest-first");
    const served = (await (await stub.handle(new Request("https://app.example/api/auth/jwks"))).json()) as { keys: Array<{ kid: string }>; order?: string };
    expect(served).toEqual({ keys: next.keys, order: "newest-first" });
    // Only the body changes: the status, its text and every header Better Auth's answer carries are its own; the length
    // is the new body's, if any. Better Auth 1.7.28's /jwks sets only its content type, so the headers an app's hooks
    // would add (caching, CORS, its own) are added here, around Better Auth's handler in the full class (`inner`).
    type Inner = { inner: { auth: { handler(r: Request): Promise<Response>; realHandler?: (r: Request) => Promise<Response> } } };
    const hooked = { "cache-control": "public, max-age=17", "access-control-allow-origin": "https://app.example", vary: "Origin", "x-app-hook": "1" };
    await runInDurableObject(stub, (instance) => {
      const a = (instance as unknown as Inner).inner.auth;
      const real = a.handler.bind(a);
      a.realHandler = real;
      a.handler = async (r: Request) => {
        const res = await real(r);
        const headers = new Headers(res.headers);
        for (const [k, v] of Object.entries(hooked)) headers.set(k, v);
        return new Response(res.body, { status: res.status, statusText: "Keys", headers });
      };
    });
    const request = () => new Request("https://app.example/api/auth/jwks", { headers: { origin: "https://app.example" } });
    const meta = async (res: Response) => ({
      status: res.status,
      statusText: res.statusText,
      headers: [...res.headers].filter(([k]) => k !== "content-length").sort(([a], [b]) => (a < b ? -1 : 1)),
      length: res.headers.get("content-length"),
      body: await res.text(),
    });
    const own = await runInDurableObject(stub, async (instance) => meta(await (instance as unknown as Inner).inner.auth.handler(request())));
    const relayed = await meta(await stub.handle(request()));
    await runInDurableObject(stub, (instance) => {
      const a = (instance as unknown as Inner).inner.auth;
      a.handler = a.realHandler!;
    });
    expect(own.status).toBe(200);
    expect(own.statusText).toBe("Keys");
    expect(Object.fromEntries(own.headers)).toMatchObject({ ...hooked, "content-type": expect.stringMatching(/^application\/json/) });
    expect({ ...relayed, body: undefined, length: undefined }).toEqual({ ...own, body: undefined, length: undefined });
    expect(relayed.length === null || Number(relayed.length) === new TextEncoder().encode(relayed.body).length).toBe(true);
    expect(JSON.parse(relayed.body)).toEqual({ keys: next.keys, order: "newest-first" });
    expect((JSON.parse(own.body) as { keys: unknown[] }).keys).toHaveLength(next.keys.length);
    expect(await runInDurableObject(stub, (_i, state) => state.storage.sql.exec(`SELECT "id" FROM "jwks" ORDER BY rowid LIMIT 1`).one().id)).toBe(all.at(-1)!.id);
  }, 60_000);

  it("a recovery with more than 100 recorded signing keys binds them as one parameter: the Auth DO's 100-parameter limit never fails it", async () => {
    const stub = stubOf(env.AUTH_REFRESH_LAZY, `jwks-signed-${rnd()}`);
    // The table as a rollback left it (100 published keys, 200 minted past them, the signing key last), with 150 of the
    // 200 recorded as keys this version signed with after a failed pass (`jwks_signed`), and no completed pass since.
    const signing = (await stub.signingKey()).kid;
    const SIGNED = 150;
    await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      const day = 24 * 60 * 60 * 1000;
      sql.exec(`DELETE FROM "_ember_auth_meta" WHERE "key" IN ('jwks_rowid', 'jwks_front')`);
      sql.exec(`UPDATE "jwks" SET rowid = 1000000, "createdAt" = ? WHERE "id" = ?`, new Date().toISOString(), signing);
      const copy = (n: number, offset: number, id: string, expiresAt: string | null, at: number) =>
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ` +
            `INSERT INTO "jwks" (rowid, "id", "publicKey", "privateKey", "createdAt", "expiresAt", "alg", "crv") ` +
            `SELECT ? + i, ? || i, "publicKey", "privateKey", strftime('%Y-%m-%dT%H:%M:%fZ', (? + i) / 1000.0, 'unixepoch'), ?, 'EdDSA', 'Ed25519' FROM n, "jwks" WHERE "id" = ?`,
          n,
          offset,
          id,
          at,
          expiresAt,
          signing,
        );
      copy(100, 0, "published-", new Date(Date.now() - day).toISOString(), Date.now() - 3 * day);
      copy(200, 100, "minted-", new Date(Date.now() - 60_000).toISOString(), Date.now() - 2 * day);
      const recorded = Array.from({ length: SIGNED }, (_, i) => `minted-${i + 1}`);
      sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES ('jwks_signed', ?)`, JSON.stringify(recorded));
    });
    expect(await rows(stub)).toHaveLength(301);
    await evictDurableObject(stub);
    const jwks = await stub.getJwks();
    const kids = jwks.keys.map((k) => k.kid!);
    // Kept: the signing key, the 100 published keys and the 150 recorded ones; the other 50 moved out.
    expect(await rows(stub)).toHaveLength(1 + 100 + SIGNED);
    expect(kids).toContain(signing);
    for (let i = 1; i <= 200; i++) expect(kids.includes(`minted-${i}`), `minted-${i}`).toBe(i <= SIGNED);
    // The completed pass cleared the record.
    expect(await runInDurableObject(stub, (_i, state) => state.storage.sql.exec(`SELECT 1 FROM "_ember_auth_meta" WHERE "key" = 'jwks_signed'`).toArray())).toEqual([]);
  }, 60_000);

  it("the first boot after an outage of 50,000 keys: the boot moves them out at once, keeps the signing key first and the published keys; the rest goes in batches", async () => {
    const stub = stubOf(env.AUTH_REFRESH_LAZY, `jwks-outage-${rnd()}`);
    // A real key to sign with (minted through Better Auth), then the table as a version before #298 left it: 100 keys
    // it published (copies, retired), 50,000 it minted one per signature (copies, live, never published), the signing
    // key last by rowid and newest. The first boot already ran (on the empty table): its mark and front are removed, as a
    // version before #298 never wrote them.
    const signing = (await stub.signingKey()).kid;
    const SURPLUS = 50_000;
    await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      const day = 24 * 60 * 60 * 1000;
      sql.exec(`DELETE FROM "_ember_auth_meta" WHERE "key" IN ('jwks_rowid', 'jwks_front')`);
      sql.exec(`UPDATE "jwks" SET rowid = 1000000, "createdAt" = ? WHERE "id" = ?`, new Date().toISOString(), signing);
      const copy = (n: number, offset: number, id: string, expiresAt: string | null, at: number) =>
        sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ` +
            `INSERT INTO "jwks" (rowid, "id", "publicKey", "privateKey", "createdAt", "expiresAt", "alg", "crv") ` +
            `SELECT ? + i, ? || i, "publicKey", "privateKey", strftime('%Y-%m-%dT%H:%M:%fZ', (? + i) / 1000.0, 'unixepoch'), ?, 'EdDSA', 'Ed25519' FROM n, "jwks" WHERE "id" = ?`,
          n,
          offset,
          id,
          at,
          expiresAt,
          signing,
        );
      copy(100, 0, "published-", new Date(Date.now() - day).toISOString(), Date.now() - 3 * day);
      copy(SURPLUS, 100, "bug-", null, Date.now() - 2 * day);
    });
    expect(await rows(stub)).toHaveLength(100 + SURPLUS + 1);
    await evictDurableObject(stub);
    const t0 = Date.now();
    const jwks = await stub.getJwks();
    const bootMs = Date.now() - t0;
    // At once: the signing key and the 100 published keys, the signing key first (a rollback's first 100 rows).
    const all = await rows(stub);
    expect(all).toHaveLength(101);
    expect(all.filter(isLive).map((r) => r.id)).toEqual([signing]);
    expect(jwks.keys).toHaveLength(101);
    expect(jwks.keys[0]!.kid).toBe(signing);
    const firstRows = await runInDurableObject(stub, (_i, state) => state.storage.sql.exec(`SELECT "id" FROM "jwks" ORDER BY rowid LIMIT 100`).toArray().map((r) => String(r.id)));
    expect(firstRows[0]).toBe(signing);
    expect((await stub.signingKey()).kid).toBe(signing);
    const signed = await stub.api("signJWT", { body: { payload: { sub: "user-1" } } });
    expect(decodeProtectedHeader((signed as { value: { token: string } }).value.token).kid).toBe(signing);
    expect(await rows(stub)).toHaveLength(101);
    // The moved table: JWKS_BATCH (10,000) rows deleted per boot, then dropped.
    const left = () =>
      runInDurableObject(stub, (_i, state) => {
        const t = state.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE name = '_ember_jwks_unpublished_1'`).toArray().length;
        return t ? Number(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM "_ember_jwks_unpublished_1"`).one().n) : null;
      });
    expect(await left()).toBe(100 + SURPLUS + 1 - 10_000);
    let boots = 1;
    while ((await left()) !== null) {
      await evictDurableObject(stub);
      await stub.getJwks();
      boots++;
    }
    expect(boots).toBe(Math.ceil((100 + SURPLUS + 1) / 10_000));
    expect(await rows(stub)).toHaveLength(101);
    console.log(`#298 workerd: first boot over ${100 + SURPLUS + 1} rows answered getJwks in ${bootMs} ms; drained in ${boots} boots`);
  }, 120_000);
});

describe("the lazy Auth class forwards every argument", () => {
  it("each RPC reaches the full class with all the arguments it was given", async () => {
    const methods = ["handle", "credentialHash", "rateLimitCheck", "lookupSession", "getJwks", "stats", "userForSync", "rotateJwks", "rotateJwksOnce", "signingKey", "authStatus", "api", "importUsers", "importAuthTables", "adminUsers", "adminSessions", "adminRevoke"] as const;
    const args = ["a", { b: 1 }, ["c"], "extra"];
    await runInDurableObject(stubOf(env.AUTH_REFRESH_LAZY, `forward-${rnd()}`), async (instance) => {
      const lazy = instance as unknown as Record<string, (...a: unknown[]) => Promise<unknown>> & { inner: Record<string, unknown> };
      for (const m of methods) {
        const spy = vi.spyOn(lazy.inner as Record<string, () => Promise<unknown>>, m).mockResolvedValue(m);
        expect(await lazy[m]!(...args)).toBe(m);
        expect(spy, m).toHaveBeenCalledWith(...args);
        spy.mockRestore();
      }
    });
  });
});
