/**
 * #217 slice b3, grant issuance on a real Auth DO (docs/design/auth-refresh.md §2.2, §2.5, §5.1, §9 row b3):
 * `handle(…, { refresh, prev })` and `x-ember-refresh` on `/token` and `/get-session`: the binding from the row Better
 * Auth loaded (a bad bearer next to a valid cookie binds the cookie's token), no grant for an api-key session (its
 * header, a second header, a custom getter reading the bearer with 32-character keys: the SQL row check refuses all),
 * `slide` for `updateAge: 0`, `dontRememberMe`, `deferSessionRefresh` and after a slide, `cd`, `cv`, `at`, the internal
 * headers only with the option; the final check (a sign-out while `claims` awaits); `x-ember-grant-reset` on an own
 * write (`/verify-email`, a GET, included) and none for another session's; `tokenSelfInvalidations`; the claims drift
 * check with and without a `claimsVersion` bump, none for another session's `prev`; an unreadable grant key in `handle`.
 */
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FEED_TABLE } from "../src/refresh/feed.ts";
import { hash16, openGrant, type GrantPayload } from "../src/refresh/grant.ts";
import { REFRESH_HEADER, RESET_HEADER, setCookieValue } from "../src/refresh/issue.ts";
import { grantSubkeys } from "../src/refresh/mint.ts";
import type { AuthRpc, AuthStats } from "../src/worker.ts";
import { takeMail } from "./auth.config.ts";
import { Client, ORIGIN, rnd } from "./helpers.ts";
import { feedDefaults, feedSwitch } from "./worker.ts";

type FeedStub = DurableObjectStub & AuthRpc;
const sql = <T = Record<string, unknown>>(stub: DurableObjectStub, q: string, ...p: unknown[]) =>
  runInDurableObject(stub, (_i, state) => state.storage.sql.exec(q, ...p).toArray() as T[]);
const reboot = async (stub: DurableObjectStub) => {
  await evictDurableObject(stub);
  await sql(stub, "SELECT 1");
};

class FeedClient extends Client {
  constructor(readonly feed: string) {
    super();
  }
  override req(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    return super.req(path, { ...init, headers: { "x-auth": "feed", "x-feed-name": this.feed, ...init.headers } });
  }
}

/** A fresh feed object (of `feedSwitch.variant`), a signed-up user, their session row. */
async function world(o: { rememberMe?: boolean } = {}) {
  const name = `grant-${rnd()}`;
  const stub = env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name)) as unknown as FeedStub;
  const c = new FeedClient(name);
  const email = `u-${rnd()}@example.com`;
  const password = "correct horse battery staple";
  expect((await c.req("/api/auth/sign-up/email", { body: { email, password, name: "U" } })).status).toBe(200);
  if (o.rememberMe === false) {
    c.jar.clear();
    expect((await c.req("/api/auth/sign-in/email", { body: { email, password, rememberMe: false } })).status).toBe(200);
  }
  const s = (await c.req("/api/auth/get-session")).json as { session: { id: string; token: string; userId: string; expiresAt: string } };
  const kg = (await grantSubkeys((await stub.signingKey()).grant.key, "acme")).grant;
  return { name, stub, c, email, password, session: s.session, kg };
}
type World = Awaited<ReturnType<typeof world>>;

/** `handle` as the Worker in `worker` mode calls it, with the client's cookies (or `headers`). */
async function handle(w: World, path: string, o: { opts?: { refresh: boolean; prev?: string } | null; headers?: Record<string, string>; method?: string; body?: unknown } = {}) {
  const headers = new Headers({ origin: ORIGIN, ...(o.headers ?? {}) });
  if (!headers.has("cookie") && w.c.jar.size) headers.set("cookie", w.c.cookieHeader());
  if (o.body !== undefined) headers.set("content-type", "application/json");
  const request = new Request(`${ORIGIN}${path}`, { method: o.method ?? (o.body !== undefined ? "POST" : "GET"), headers, body: o.body !== undefined ? JSON.stringify(o.body) : null });
  const r = o.opts === null ? await w.stub.handle(request) : await w.stub.handle(request, undefined, o.opts ?? { refresh: path.endsWith("/token") });
  const text = await r.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, headers: r.headers, json, text };
}
async function grantOf(w: World, r: { headers: Headers }): Promise<GrantPayload | null> {
  const g = r.headers.get(REFRESH_HEADER);
  if (!g) return null;
  return (await openGrant(g, () => w.kg))!.payload;
}
const stats = (w: World) => runInDurableObject(w.stub, (i) => (i as unknown as AuthRpc).stats()) as Promise<AuthStats>;
const headOf = async (w: World) => Number((await sql<{ seq: number }>(w.stub, `SELECT seq FROM sqlite_sequence WHERE name = ?`, FEED_TABLE))[0]?.seq ?? 0);
const expiresAtOf = async (w: World, sid: string) => new Date(String((await sql<{ e: string }>(w.stub, `SELECT "expiresAt" AS e FROM "session" WHERE id = ?`, sid))[0]!.e)).getTime();

/**
 * Holds the next `ember.claims` call (inside the DO) until `release()`. Plain flags polled on each side's own timers:
 * workerd refuses a DO resuming on a promise the test created (I/O of another context).
 */
function holdClaims() {
  const g = { entered: false, open: false };
  const tick = () => new Promise((r) => setTimeout(r, 2));
  feedSwitch.claimsHold = async () => {
    feedSwitch.claimsHold = undefined;
    g.entered = true;
    while (!g.open) await tick();
  };
  return {
    inside: async () => {
      while (!g.entered) await tick();
    },
    release: () => void (g.open = true),
  };
}

afterEach(() => {
  Object.assign(feedSwitch, feedDefaults);
  vi.restoreAllMocks();
});

describe("x-ember-refresh (§2.2)", () => {
  it("a grant on /token: sid, sub, th from the row, (seq, at) = conf the safe point before the endpoint, cv, ep, iat backdated by S, p the JWT's claims, cd the session_data it set", async () => {
    const w = await world();
    const head = await headOf(w);
    const t0 = Date.now();
    const r = await handle(w, "/api/auth/token");
    expect(r.status).toBe(200);
    const g = (await grantOf(w, r))!;
    const jwt = JSON.parse(atob((r.json as { token: string }).token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
    expect(g).toMatchObject({ v: 1, sid: w.session.id, sub: w.session.userId, th: await hash16(w.session.token), cv: "0", seq: head });
    expect(g.ep).toBe(String((await sql<{ value: string }>(w.stub, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'feed_epoch'`))[0]!.value));
    expect(g.at).toBe(g.conf);
    expect(g.at).toBeGreaterThanOrEqual(t0 - 5);
    expect(g.iat).toBe(Math.floor((g.at - 1000) / 1000));
    expect(g.exp).toBe(await expiresAtOf(w, w.session.id));
    const { iat: _i, exp: _e, iss: _s, aud: _a, sub: _u, ...claims } = jwt;
    expect(g.p).toEqual(claims);
    expect(g.p).toMatchObject({ sid: w.session.id, plan: "free" });
    // `cd`: the session_data this answer set, decoded (compact strategy here).
    const value = setCookieValue((r.headers as Headers).getSetCookie(), "acme.session_data")!;
    const data = JSON.parse(atob(decodeURIComponent(value).replaceAll("-", "+").replaceAll("_", "/"))).session;
    expect(g.cd).toBe(await hash16(JSON.stringify([data.session, data.user, data.version])));
    expect(r.headers.get(RESET_HEADER)).toBeNull();
  });

  it("a grant on /get-session (with its set-auth-jwt); none without the option, none with the mode off", async () => {
    const w = await world();
    const r = await handle(w, "/api/auth/get-session", { opts: { refresh: false } });
    expect(r.status).toBe(200);
    expect(r.headers.get("set-auth-jwt")).toBeTruthy();
    expect((await grantOf(w, r))?.sid).toBe(w.session.id);
    // An older Worker passes no option: no internal header at all.
    for (const path of ["/api/auth/token", "/api/auth/get-session"]) {
      const plain = await handle(w, path, { opts: null });
      expect(plain.status).toBe(200);
      expect(plain.headers.get(REFRESH_HEADER)).toBeNull();
      expect(plain.headers.get(RESET_HEADER)).toBeNull();
    }
    // A DO that does not serve the mode (D-b8) ignores the option.
    feedSwitch.on = false;
    await reboot(w.stub);
    const off = await handle(w, "/api/auth/token");
    expect(off.status).toBe(200);
    expect(off.headers.get(REFRESH_HEADER)).toBeNull();
  });

  it("binding from the row Better Auth loaded: a bad-signature bearer next to a valid cookie binds the cookie's token", async () => {
    const w = await world();
    const r = await handle(w, "/api/auth/token", { headers: { authorization: `Bearer ${"x".repeat(32)}.badsignature` } });
    expect(r.status).toBe(200);
    expect((await grantOf(w, r))!.th).toBe(await hash16(w.session.token));
    // A bearer alone (the signed token Better Auth hands out) binds that token.
    const signed = decodeURIComponent(w.c.jar.get("acme.session_token")!);
    const b = await handle(w, "/api/auth/token", { headers: { authorization: `Bearer ${signed}`, cookie: "" } });
    expect(b.status).toBe(200);
    expect((await grantOf(w, b))!.th).toBe(await hash16(w.session.token));
  });

  it("client-fresh (x-ember-grant: none): iat is the DO JWT's own", async () => {
    const w = await world();
    const r = await handle(w, "/api/auth/token", { headers: { "x-ember-grant": "none" } });
    const jwt = JSON.parse(atob((r.json as { token: string }).token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { iat: number };
    expect((await grantOf(w, r))!.iat).toBe(jwt.iat);
  });

  it("no grant for an api-key session: its header, a second header, a custom getter reading the bearer with 32-character keys", async () => {
    feedSwitch.variant = "apikey";
    const w = await world();
    const created = await w.c.req("/api/auth/api-key/create", { body: { name: "k" } });
    expect(created.status, created.text).toBe(200);
    const key = (created.json as { key: string }).key;
    expect(key).toMatch(/^[A-Za-z0-9]{32}$/);
    for (const headers of [{ "x-api-key": key }, { "x-second-key": key }, { authorization: `Bearer ${key}` }]) {
      const r = await handle(w, "/api/auth/token", { headers: { ...headers, cookie: "" } });
      expect(r.status, `${JSON.stringify(headers)}: ${r.text}`).toBe(200);
      expect((r.json as { token?: string }).token).toBeTruthy();
      expect(r.headers.get(REFRESH_HEADER)).toBeNull();
    }
  });

  it("slide: updateAge 0 is due at once; dontRememberMe and deferSessionRefresh never slide; after a slide the grant holds the slid session", async () => {
    feedSwitch.variant = "updateAge0";
    let w = await world();
    let g = (await grantOf(w, await handle(w, "/api/auth/token")))!;
    expect(g.slide).toBeGreaterThanOrEqual(g.at);
    expect(g.slide).toBeLessThanOrEqual(Date.now());

    feedSwitch.variant = "defer";
    w = await world();
    expect((await grantOf(w, await handle(w, "/api/auth/token")))!.slide).toBe(0);

    feedSwitch.variant = undefined;
    w = await world({ rememberMe: false });
    expect(w.c.jar.has("acme.dont_remember")).toBe(true);
    expect((await grantOf(w, await handle(w, "/api/auth/token")))!.slide).toBe(0);

    // The default (7 days, updateAge 1 day): a session last slid more than a day ago slides on this /token.
    w = await world();
    const day = 86_400_000;
    const stale = new Date(Date.now() + 7 * day - day - 60_000).toISOString();
    await sql(w.stub, `UPDATE "session" SET "expiresAt" = ? WHERE id = ?`, stale, w.session.id);
    g = (await grantOf(w, await handle(w, "/api/auth/token")))!;
    const slid = await expiresAtOf(w, w.session.id);
    expect(slid).toBeGreaterThan(new Date(stale).getTime());
    expect(g.exp).toBe(slid);
    expect(g.slide).toBe(slid - 7 * day + day);
    // Not slid: the next is due a day after the last.
    g = (await grantOf(w, await handle(w, "/api/auth/token")))!;
    expect(g.exp).toBe(slid);

    // /get-session slides too, and its grant holds the slid session (Better Auth's answer), not the row it read: the
    // hook's `ctx.path` is the route without the base path (`dispatchAuthEndpoint`: `path: endpoint.path`).
    w = await world();
    await sql(w.stub, `UPDATE "session" SET "expiresAt" = ? WHERE id = ?`, stale, w.session.id);
    g = (await grantOf(w, await handle(w, "/api/auth/get-session", { opts: { refresh: false } })))!;
    const slidGet = await expiresAtOf(w, w.session.id);
    expect(slidGet).toBeGreaterThan(new Date(stale).getTime());
    expect(g.exp).toBe(slidGet);
    expect(g.slide).toBe(slidGet - 7 * day + day);
  });

  it("slide in Better Auth's units: expiresIn 3600 s and updateAge 600 s give a slide due 600 s after the session's start", async () => {
    feedSwitch.variant = "short";
    const w = await world();
    const exp = await expiresAtOf(w, w.session.id);
    const g = (await grantOf(w, await handle(w, "/api/auth/token")))!;
    expect(g.exp).toBe(exp);
    expect(exp - Date.now()).toBeGreaterThan(3500_000);
    expect(exp - Date.now()).toBeLessThanOrEqual(3600_000);
    expect(g.slide).toBe(exp - 3600_000 + 600_000);
  });
});

describe("refusals: no grant, the answer unchanged", () => {
  it("p over 3,000 bytes of JSON; an answer that is not a 200 (a signed-out /token); a request with no session", async () => {
    feedSwitch.claimsImage = true;
    const w = await world();
    await sql(w.stub, `UPDATE "user" SET "image" = ? WHERE id = ?`, `https://img.example/${"a".repeat(3000)}`, w.session.userId);
    const big = await handle(w, "/api/auth/token");
    expect(big.status).toBe(200);
    expect((big.json as { token?: string }).token).toBeTruthy();
    expect(big.headers.get(REFRESH_HEADER)).toBeNull();
    // Just under the bound: a grant.
    await sql(w.stub, `UPDATE "user" SET "image" = ? WHERE id = ?`, `https://img.example/${"a".repeat(2000)}`, w.session.userId);
    expect((await handle(w, "/api/auth/token")).headers.get(REFRESH_HEADER)).toBeTruthy();
    // No session: Better Auth's 401 (or `null`), no header.
    const anon = await handle(w, "/api/auth/token", { headers: { cookie: "" } });
    expect(anon.status).toBe(401);
    expect(anon.headers.get(REFRESH_HEADER)).toBeNull();
    const none = await handle(w, "/api/auth/get-session", { headers: { cookie: "" }, opts: { refresh: false } });
    expect(none.json).toBeNull();
    expect(none.headers.get(REFRESH_HEADER)).toBeNull();
  });
});

describe("the final check (§2.2 step 6)", () => {
  it("a sign-out committed while claims awaits turns /token into Better Auth's 401: no grant, none of the answer's headers, the session cookies expired", async () => {
    const w = await world();
    const hold = holdClaims();
    const pending = handle(w, "/api/auth/token");
    await hold.inside();
    const other = new FeedClient(w.name);
    other.jar = new Map(w.c.jar);
    expect((await other.req("/api/auth/sign-out", { body: {} })).status).toBe(200);
    hold.release();
    const r = await pending;
    expect(r.status).toBe(401);
    expect(r.headers.get(REFRESH_HEADER)).toBeNull();
    expect(r.headers.get("set-auth-jwt")).toBeNull();
    const cookies = r.headers.getSetCookie();
    // No session_data built from the deleted session; the session cookies expired as Better Auth's no-session path does.
    expect(setCookieValue(cookies, "acme.session_data")).toBeNull();
    expect(cookies.some((c) => /^acme\.session_token=;/.test(c) && /max-age=0/i.test(c))).toBe(true);
    expect(cookies.some((c) => /^acme\.session_data=;/.test(c) && /max-age=0/i.test(c))).toBe(true);
    // The same without the race: Better Auth's own answer to a signed-out /token.
    const plain = await handle(w, "/api/auth/token", { opts: null });
    expect(plain.status).toBe(401);
    expect(r.text).toBe(plain.text);
  });

  it("/get-session: its no-session answer (null), without set-auth-jwt or a grant", async () => {
    const w = await world();
    const hold = holdClaims();
    const pending = handle(w, "/api/auth/get-session", { opts: { refresh: false } });
    await hold.inside();
    const other = new FeedClient(w.name);
    other.jar = new Map(w.c.jar);
    expect((await other.req("/api/auth/sign-out", { body: {} })).status).toBe(200);
    hold.release();
    const r = await pending;
    expect(r.status).toBe(200);
    expect(r.json).toBeNull();
    expect(r.headers.get("set-auth-jwt")).toBeNull();
    expect(r.headers.get(REFRESH_HEADER)).toBeNull();
    expect(setCookieValue(r.headers.getSetCookie(), "acme.session_data")).toBeNull();
  });

  it("a /token answer that wrote its own session's or user's row counts in tokenSelfInvalidations (and keeps its grant)", async () => {
    const w = await world();
    const before = (await stats(w)).tokenSelfInvalidations;
    const hold = holdClaims();
    const pending = handle(w, "/api/auth/token");
    await hold.inside();
    await sql(w.stub, `UPDATE "user" SET "name" = 'Renamed' WHERE id = ?`, w.session.userId);
    hold.release();
    const r = await pending;
    expect(r.status).toBe(200);
    expect(r.headers.get(REFRESH_HEADER)).toBeTruthy();
    expect((await stats(w)).tokenSelfInvalidations).toBe(before + 1);
    // A plain /token writes nothing of its own.
    await handle(w, "/api/auth/token");
    expect((await stats(w)).tokenSelfInvalidations).toBe(before + 1);
  });
});

describe("x-ember-grant-reset (§5.1)", () => {
  it("on the caller's own write (update-user, set-active, /verify-email as a GET); none for another session's write, none on /token", async () => {
    const w = await world();
    const own = await handle(w, "/api/auth/update-user", { opts: { refresh: false }, body: { name: "New" } });
    expect(own.status).toBe(200);
    expect(own.headers.get(RESET_HEADER)).toBe("1");
    const org = await w.c.req("/api/auth/organization/create", { body: { name: "O", slug: `o-${rnd()}` } });
    expect(org.status, org.text).toBe(200);
    // Each organization/create makes the new one active: back to the first writes the session row.
    expect((await w.c.req("/api/auth/organization/create", { body: { name: "P", slug: `p-${rnd()}` } })).status).toBe(200);
    const active = await handle(w, "/api/auth/organization/set-active", { opts: { refresh: false }, body: { organizationId: (org.json as { id: string }).id } });
    expect(active.status, active.text).toBe(200);
    expect(active.headers.get(RESET_HEADER)).toBe("1");
    // A read writes nothing.
    expect((await handle(w, "/api/auth/list-sessions", { opts: { refresh: false } })).headers.get(RESET_HEADER)).toBeNull();

    // /verify-email (GET): the user row's emailVerified.
    const send = await w.c.req("/api/auth/send-verification-email", { body: { email: w.email } });
    expect(send.status, send.text).toBe(200);
    const mail = takeMail("verify", w.email);
    const verify = await handle(w, `/api/auth/verify-email?token=${mail.token}`, { opts: { refresh: false } });
    expect(verify.status, verify.text).toBeLessThan(400);
    expect(verify.headers.get(RESET_HEADER)).toBe("1");

    // A second session of the same user revokes the first: the caller's own rows are untouched.
    const second = new FeedClient(w.name);
    expect((await second.req("/api/auth/sign-in/email", { body: { email: w.email, password: w.password } })).status).toBe(200);
    const w2 = { ...w, c: second };
    const revoke = await handle(w2, "/api/auth/revoke-session", { opts: { refresh: false }, body: { token: w.session.token } });
    expect(revoke.status, revoke.text).toBe(200);
    expect(revoke.headers.get(RESET_HEADER)).toBeNull();
    // /token is excluded (its expired-session delete answers 401 anyway).
    const hold = holdClaims();
    const pending = handle(w2, "/api/auth/token");
    await hold.inside();
    await sql(w.stub, `UPDATE "user" SET "name" = 'Again' WHERE id = ?`, w.session.userId);
    hold.release();
    const t = await pending;
    expect(t.status).toBe(200);
    expect(t.headers.get(RESET_HEADER)).toBeNull();
  });
});

describe("the claims drift check (§2.5)", () => {
  it("a claim on an ignored column changes with no row: counted and logged; with a claimsVersion bump, or another session's prev: nothing", async () => {
    feedSwitch.claimsImage = true;
    feedSwitch.ignoreColumns = { user: ["image"] };
    const w = await world();
    const warn = vi.spyOn(console, "warn");
    const g1 = (await handle(w, "/api/auth/token")).headers.get(REFRESH_HEADER)!;
    expect((await openGrant(g1, () => w.kg))!.payload.p.img).toBeNull();
    const head = await headOf(w);
    await sql(w.stub, `UPDATE "user" SET "image" = 'https://img.example/a.png' WHERE id = ?`, w.session.userId);
    expect(await headOf(w)).toBe(head); // ignored: no feed row
    const r = await handle(w, "/api/auth/token", { opts: { refresh: true, prev: g1 } });
    expect(r.status).toBe(200);
    expect((await stats(w)).claimsDrift).toBe(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("claims changed") && String(c[0]).includes("img"))).toBe(true);
    // The same prev again with matching claims: no drift.
    const g2 = r.headers.get(REFRESH_HEADER)!;
    const afterDrift = (await stats(w)).claimsDrift;
    await handle(w, "/api/auth/token", { opts: { refresh: true, prev: g2 } });
    expect((await stats(w)).claimsDrift).toBe(afterDrift);

    // Another session's prev: nothing.
    const other = await world();
    await sql(w.stub, `UPDATE "user" SET "image" = 'https://img.example/b.png' WHERE id = ?`, w.session.userId);
    const foreign = (await handle(other, "/api/auth/token")).headers.get(REFRESH_HEADER)!;
    await handle(w, "/api/auth/token", { opts: { refresh: true, prev: foreign } });
    expect((await stats(w)).claimsDrift).toBe(1);

    // A claimsVersion bump explains the change: nothing (counters restart with the new wake).
    feedSwitch.claimsVersion = 1;
    await reboot(w.stub);
    await sql(w.stub, `UPDATE "user" SET "image" = 'https://img.example/c.png' WHERE id = ?`, w.session.userId);
    await handle(w, "/api/auth/token", { opts: { refresh: true, prev: g2 } });
    expect((await stats(w)).claimsDrift).toBe(0);
  });
});

describe("an unreadable grant key in handle (b1-7)", () => {
  it("no grant, logged once per wake, each refusal counted; the answer is unchanged", async () => {
    const w = await world();
    const err = vi.spyOn(console, "error");
    await sql(w.stub, `UPDATE "_ember_auth_meta" SET "value" = ? WHERE "key" = 'grant_keys'`, JSON.stringify({ kid: "deadbeef", key: "$ba$7$00ff" }));
    const before = (await stats(w)).grantKeyUnreadable;
    for (let i = 0; i < 2; i++) {
      const r = await handle(w, "/api/auth/token");
      expect(r.status).toBe(200);
      expect((r.json as { token?: string }).token).toBeTruthy();
      expect(r.headers.get(REFRESH_HEADER)).toBeNull();
    }
    expect((await stats(w)).grantKeyUnreadable).toBe(before + 2);
    expect(err.mock.calls.filter((c) => String(c[0]).includes("grant key unreadable"))).toHaveLength(1);
  });
});
