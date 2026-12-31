/**
 * #217 c4a in workerd (docs/design/auth-sharding.md §3, §18 c4a row): the Worker routes `<basePath>/*` across 4 real Auth
 * shards (`AUTH_SHARDS`, `x-auth: shards` and `shards-lazy`), every RPC counted with the shard it reached (the flag's
 * `observeRpc`, review A2 on #376).
 *
 * - a sign-up goes to its email's directory shard; a sign-in for a user homed elsewhere asks the directory shard, then
 *   the home (`credentialHash` → `{ home }`), and is served there: 3 DO calls;
 * - a keyed request without a password plan follows the directory shard's redirect, once;
 * - the reset link and the magic link find their shard by the probe; `/verify-email` by its token's user id;
 * - the home hint is set with the session cookie; the flag at N = 1 sets no route cookie;
 * - `/jwks` is every shard's set: a token signed on shard 3 verifies through it; one shard down answers 503;
 * - a client's `x-ember-auth-route-key` never reaches a shard (every entry point, `disabledPaths` too); a malformed one
 *   reaching a shard is a 400 before anything runs;
 * - the limiter counts a client on `place("rl:" + key) mod N` whichever shard the request reached, and fails closed
 *   when that shard does not answer (`AUTH_BUSY`).
 */
import { env, runInDurableObject } from "cloudflare:test";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importPlaceKey, place, shardOf, type PlaceKey } from "../src/routing.ts";
import type { ShardedAuthStatus } from "../src/shards/admin.ts";
import { busyAnswer, routedRateLimit } from "../src/shards/rate-limit.ts";
import { authStub, uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { takeMail } from "./auth.config.ts";
import { GOOGLE_APIS, google, interceptFetch } from "./plugins/fakes.ts";
import { Client, ORIGIN, rnd } from "./helpers.ts";
import { SHARDS_DOWN, SHARDS_GOOGLE_CLIENT_ID, SHARDS_PLACE_KEY, SHARDS_RPCS, shardsAuth, shardsLazy, shardsN1Auth, shardsRlAuth } from "./worker.ts";

// Google's token endpoint: a code stands for the identity the test gave it (as test/router.test.ts).
const codes = new Map<string, { sub: string; email: string; name: string }>();
interceptFetch("https://oauth2.googleapis.com", async (request) => {
  const who = codes.get(new URLSearchParams(await request.text()).get("code") ?? "");
  if (!who) return Response.json({ error: "invalid_grant" }, { status: 400 });
  const idToken = await google.idToken({ aud: SHARDS_GOOGLE_CLIENT_ID, ...who });
  return Response.json({ access_token: `at-${rnd()}`, token_type: "Bearer", expires_in: 3600, id_token: idToken, scope: "openid email profile" });
});
interceptFetch(GOOGLE_APIS, (r) => google.handle(r));

const N = 4;
const bindings = env as unknown as Record<string, unknown>;
const raw = (k: number, binding = "AUTH_SHARDS") => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, binding, "auth", { shard: k });
const sql = <T = Record<string, unknown>>(k: number, q: string, ...p: unknown[]): Promise<T[]> =>
  runInDurableObject(raw(k), (_i, st) => st.storage.sql.exec(q, ...p).toArray() as T[]);
const dirOf = async (kind: string, key: string, placeKey = SHARDS_PLACE_KEY) => (await place(await importPlaceKey(placeKey), `${kind}:${key}`)) % N;
/** An email whose directory shard is `d`. */
async function emailAt(d: number, domain = "routing.test"): Promise<string> {
  for (;;) {
    const email = `${rnd()}@${domain}`;
    if ((await dirOf("email", email)) === d) return email;
  }
}
const eventually = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 50 });
const PASSWORD = "password-123456";
/** The RPCs the Worker makes to route (the shards' own calls to each other are c2/c3's). */
const ROUTING = new Set(["handle", "credentialHash", "ownsVerification", "getJwks", "consume"]);
const routing = () => SHARDS_RPCS.filter(([, m]) => ROUTING.has(m)).map(([k, m]) => `${m}@${k}`);

/** A user signed up on shard `k` directly (its home), its directory entry active on its email's shard. */
async function homedOn(k: number, d: number) {
  const email = await emailAt(d);
  const res = await raw(k).handle(
    new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "x-ember-auth-shard": String(k) }, body: JSON.stringify({ email, password: PASSWORD, name: "R" }) }),
  );
  expect(res.status).toBe(200);
  const { user, token } = (await res.json()) as { user: { id: string }; token: string };
  await eventually(async () => expect(await sql(d, `SELECT "home", "state" FROM "_ember_auth_dir" WHERE "kind" = 'email' AND "key" = ?`, email)).toEqual([{ home: k, state: 2 }]));
  return { email, user, token };
}

beforeEach(() => {
  SHARDS_RPCS.length = 0;
});
afterEach(() => {
  SHARDS_DOWN.getJwks.clear();
  SHARDS_DOWN.consume.clear();
  SHARDS_DOWN.credentialHash.clear();
});

describe("/jwks with a shard down (first: no verifier in this isolate has fetched a set yet)", () => {
  it("one shard unreachable: 503 with a code, never a partial set", async () => {
    SHARDS_DOWN.getJwks.add(2);
    for (const which of ["shards", "shards-lazy"]) {
      const res = await new Client().req("/api/auth/jwks", { headers: { "x-auth": which } });
      expect(res.status).toBe(503);
      expect(res.json).toMatchObject({ code: "AuthRemoteUnavailable", message: expect.stringContaining("Auth shard(s) 2") });
      expect(res.headers.get("retry-after")).toBe("1");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    // Back up: the union answers.
    SHARDS_DOWN.getJwks.clear();
    expect((await new Client().req("/api/auth/jwks", { headers: { "x-auth": "shards" } })).status).toBe(200);
  });
});

describe("keyed requests at N = 4 (§3.1 step 2, §3)", () => {
  it("a sign-up goes to its email's directory shard, which creates the user there", async () => {
    for (const which of ["shards", "shards-lazy"]) {
      const email = await emailAt(2);
      SHARDS_RPCS.length = 0;
      const res = await new Client().req("/api/auth/sign-up/email", { headers: { "x-auth": which }, body: { email, password: PASSWORD, name: "U" } });
      expect(res.status).toBe(200);
      expect(shardOf(res.json.user.id, N)).toBe(2);
      expect(routing()).toEqual(["handle@2"]);
    }
  });

  it("a sign-in for a user homed on another shard: credentialHash on the directory shard names the home; 3 DO calls", async () => {
    for (const which of ["shards", "shards-lazy"]) {
      const u = await homedOn(3, 1);
      SHARDS_RPCS.length = 0;
      const c = new Client();
      const res = await c.req("/api/auth/sign-in/email", { headers: { "x-auth": which }, body: { email: u.email, password: PASSWORD } });
      expect(res.status).toBe(200);
      expect(res.json.user.id).toBe(u.user.id);
      expect(shardOf(res.json.token, N)).toBe(3);
      expect(routing()).toEqual(["credentialHash@1", "credentialHash@3", "handle@3"]);
      // The home hint names the session's shard; nothing else (no flow cookie on a sign-in that completes).
      expect([...c.jar.keys()].filter((n) => n.includes("auth_"))).toEqual(["acme.auth_home"]);
      expect(c.jar.get("acme.auth_home")).toMatch(/^3\./);
    }
  });

  it("a sign-in for a user homed on D, or an unknown email, makes the same 3 DO calls: A18's pad on its fixed other shard", async () => {
    const padOf = async (email: string) => (2 + 1 + ((await place(await importPlaceKey(SHARDS_PLACE_KEY), `pad:${JSON.stringify({ email })}`)) % (N - 1))) % N;
    for (const which of ["shards", "shards-lazy"]) {
      const u = await homedOn(2, 2);
      SHARDS_RPCS.length = 0;
      const ok = await new Client().req("/api/auth/sign-in/email", { headers: { "x-auth": which }, body: { email: u.email, password: PASSWORD } });
      expect(ok.status).toBe(200);
      expect(shardOf(ok.json.token, N)).toBe(2);
      const pad = await padOf(u.email);
      expect(pad).not.toBe(2);
      expect([which, routing()]).toEqual([which, ["credentialHash@2", `credentialHash@${pad}`, "handle@2"]]);

      const unknown = await emailAt(2);
      SHARDS_RPCS.length = 0;
      const no = await new Client().req("/api/auth/sign-in/email", { headers: { "x-auth": which }, body: { email: unknown, password: PASSWORD } });
      expect(no.status).toBe(401);
      expect([which, routing()]).toEqual([which, ["credentialHash@2", `credentialHash@${await padOf(unknown)}`, "handle@2"]]);
    }
  });

  it("a POST's ?email= is never read: the DO calls are the body's, whatever the query names (review B-1, probe 381-B)", async () => {
    const u = await homedOn(3, 0);
    const stranger = await emailAt(0);
    const body = await emailAt(2);
    const padOf = async (email: string) => (2 + 1 + ((await place(await importPlaceKey(SHARDS_PLACE_KEY), `pad:${JSON.stringify({ email })}`)) % (N - 1))) % N;
    const expected = ["credentialHash@2", `credentialHash@${await padOf(body)}`, "handle@2"];
    for (const which of ["shards", "shards-lazy"]) {
      for (const q of [u.email, stranger]) {
        SHARDS_RPCS.length = 0;
        const res = await new Client().req(`/api/auth/sign-in/email?email=${encodeURIComponent(q)}`, { headers: { "x-auth": which }, body: { email: body, password: "wrong-password-0" } });
        expect([which, q, res.status]).toEqual([which, q, 401]);
        // The body's unknown email, padded, whether the query names a user registered elsewhere or nobody.
        expect([which, q, routing()]).toEqual([which, q, expected]);
      }
      // The pad's own case, the email in the body: three calls either way.
      SHARDS_RPCS.length = 0;
      await new Client().req("/api/auth/sign-in/email", { headers: { "x-auth": which }, body: { email: u.email, password: "wrong-password-0" } });
      expect(routing()).toEqual(["credentialHash@0", "credentialHash@3", "handle@3"]);
    }
  });

  it("A18's timing pad never changes a sign-in: every other shard down, the sign-in on D is served, the pad dropped, logged and counted (D-83)", async () => {
    // A user homed on its email's directory shard: the lookup there answers itself, so the Worker pads on another shard.
    const u = await homedOn(2, 2);
    for (const k of [0, 1, 3]) SHARDS_DOWN.credentialHash.add(k);
    const errors = vi.spyOn(console, "error");
    try {
      for (const [which, stats] of [["shards", () => shardsAuth.workerStats()], ["shards-lazy", () => shardsLazy.workerStats()]] as const) {
        const before = stats().shardPadFailures ?? 0;
        SHARDS_RPCS.length = 0;
        errors.mockClear();
        const ok = await new Client().req("/api/auth/sign-in/email", { headers: { "x-auth": which }, body: { email: u.email, password: PASSWORD } });
        expect([which, ok.status]).toEqual([which, 200]);
        const bad = await new Client().req("/api/auth/sign-in/email", { headers: { "x-auth": which }, body: { email: u.email, password: "wrong-password-0" } });
        expect([which, bad.status]).toEqual([which, 401]);
        expect(routing().filter((r) => r.startsWith("handle"))).toEqual(["handle@2", "handle@2"]);
        expect([which, (stats().shardPadFailures ?? 0) - before]).toEqual([which, 2]);
        expect(errors.mock.calls.filter((c) => String(c[0]).includes("the timing pad's lookup")).length).toBe(2);
      }
    } finally {
      errors.mockRestore();
    }
    // At N = 1 there is no pad, and no counter.
    expect(shardsN1Auth.workerStats().shardPadFailures).toBeUndefined();
  });

  it("a keyed request without a password plan follows the directory shard's redirect once, body intact", async () => {
    for (const which of ["shards", "shards-lazy"]) {
      const u = await homedOn(2, 0);
      SHARDS_RPCS.length = 0;
      const res = await new Client().req("/api/auth/request-password-reset", { headers: { "x-auth": which }, body: { email: u.email, redirectTo: "/reset" } });
      expect(res.status, res.text).toBe(200);
      expect(routing()).toEqual(["handle@0", "handle@2"]);
      // The home served it: its reset row, its mail.
      expect(takeMail("reset", u.email).token).toBeTruthy();
      expect((await sql(2, `SELECT COUNT(*) AS n FROM "verification" WHERE "identifier" LIKE 'reset-password:%'`))[0]!.n).toBeGreaterThan(0);
    }
  });

  it("a sign-up of an email held elsewhere: its directory shard refuses it (no redirect), nothing created there", async () => {
    const u = await homedOn(2, 0);
    SHARDS_RPCS.length = 0;
    const res = await new Client().req("/api/auth/sign-up/email", { headers: { "x-auth": "shards" }, body: { email: u.email, password: PASSWORD, name: "again" } });
    expect(res.status).toBe(422);
    expect(routing()).toEqual(["handle@0"]);
    expect((await sql(2, `SELECT COUNT(*) AS n FROM "user" WHERE "email" = ?`, u.email))[0]).toEqual({ n: 1 });
    expect((await sql(0, `SELECT COUNT(*) AS n FROM "user" WHERE "email" = ?`, u.email))[0]).toEqual({ n: 0 });
  });
});

describe("a client's routing headers (gotcha 23, §3)", () => {
  it("never reach a shard: neither through a routed path nor `disabledPaths`' forward as is, in either entry point", async () => {
    // A user homed on 3 whose email's directory shard is 0: a client's route key naming that email on a request shard 0
    // serves would have shard 0 answer the home (a 307 naming shard 3), an oracle on whether the email has an account.
    const u = await homedOn(3, 0);
    for (const which of ["shards", "shards-lazy", "shards-disabled", "shards-disabled-lazy"]) {
      SHARDS_RPCS.length = 0;
      const res = await new Client().req("/api/auth/ok", { headers: { "x-auth": which, "x-ember-auth-route-key": `email:${encodeURIComponent(u.email)}`, "x-ember-auth-shard": "2" } });
      expect([which, res.status, res.headers.get("x-ember-auth-route")]).toEqual([which, 200, null]);
      expect([which, routing()]).toEqual([which, ["handle@0"]]);
    }
  });

  it("a malformed route key on a shard is a 400 before anything runs: nothing created (both options and old-Worker headers)", async () => {
    const email = await emailAt(1);
    for (const key of ["email:%E0%A4%A", "email", "email:", "secret:x", ":x"]) {
      // Old-Worker header form
      const res = await raw(1).handle(
        new Request(`${ORIGIN}/api/auth/sign-up/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN, "x-ember-auth-shard": "1", "x-ember-auth-route-key": key },
          body: JSON.stringify({ email, password: PASSWORD, name: "R" }),
        }),
      );
      expect([key, res.status]).toEqual([key, 400]);
      expect(await res.json()).toMatchObject({ code: "AuthBadRouteKey" });
      // New-Worker options form
      const viaOpts = await raw(1).handle(
        new Request(`${ORIGIN}/api/auth/sign-up/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN },
          body: JSON.stringify({ email, password: PASSWORD, name: "R" }),
        }),
        undefined,
        { shard: 1, routeKey: key },
      );
      expect([key, viaOpts.status]).toEqual([key, 400]);
      expect(await viaOpts.json()).toMatchObject({ code: "AuthBadRouteKey" });
    }
    expect(await sql(1, `SELECT COUNT(*) AS n FROM "user" WHERE "email" = ?`, email)).toEqual([{ n: 0 }]);
    expect(await sql(1, `SELECT COUNT(*) AS n FROM "_ember_auth_dir" WHERE "key" = ?`, email)).toEqual([{ n: 0 }]);
  });

  it("old-Worker-new-DO compatibility: x-ember-auth-route-key header still triggers the directory redirect (#250)", async () => {
    const u = await homedOn(3, 0);
    const viaHeader = await raw(0).handle(
      new Request(`${ORIGIN}/api/auth/request-password-reset`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "x-ember-auth-shard": "0", "x-ember-auth-route-key": `email:${encodeURIComponent(u.email)}` },
        body: JSON.stringify({ email: u.email, redirectTo: "/reset" }),
      }),
    );
    expect([viaHeader.status, viaHeader.headers.get("x-ember-auth-route")]).toEqual([307, "3"]);
    const viaOpts = await raw(0).handle(
      new Request(`${ORIGIN}/api/auth/request-password-reset`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email: u.email, redirectTo: "/reset" }),
      }),
      undefined,
      { shard: 0, routeKey: `email:${encodeURIComponent(u.email)}` },
    );
    expect([viaOpts.status, viaOpts.headers.get("x-ember-auth-route")]).toEqual([307, "3"]);
    // Review finding 2: when a new Worker passes `opts.shard`, stray `x-ember-auth-route-key` headers are ignored (and stripped).
    const strayValid = await raw(0).handle(
      new Request(`${ORIGIN}/api/auth/ok`, {
        headers: { "x-ember-auth-route-key": `email:${encodeURIComponent(u.email)}` },
      }),
      undefined,
      { shard: 0 },
    );
    expect([strayValid.status, strayValid.headers.get("x-ember-auth-route")]).toEqual([200, null]);
    const strayBad = await raw(0).handle(
      new Request(`${ORIGIN}/api/auth/ok`, {
        headers: { "x-ember-auth-route-key": "secret:forged" },
      }),
      undefined,
      { shard: 0 },
    );
    expect(strayBad.status).toBe(200);
  });

  it("on a redirect rule, the Worker's own key decides, and the one re-send never shows the client a redirect (review A-1 on #381)", async () => {
    // `u` is homed on 3 with its directory entry on 0; `stranger` has no account, its directory shard is 2.
    const u = await homedOn(3, 0);
    const stranger = await emailAt(2);
    const lie = { "x-ember-auth-route-key": `email:${encodeURIComponent(u.email)}`, "x-ember-auth-shard": "0" };
    for (const which of ["shards", "shards-lazy"]) {
      // The client's key names `u`: were it kept, shard 2 would answer u's home. The Worker's key (stranger's) has none.
      SHARDS_RPCS.length = 0;
      const a = await new Client().req("/api/auth/request-password-reset", { headers: { "x-auth": which, ...lie }, body: { email: stranger, redirectTo: "/reset" } });
      expect([which, a.status, a.headers.get("x-ember-auth-route")]).toEqual([which, 200, null]);
      expect([which, routing()]).toEqual([which, ["handle@2"]]);
      // u's own request: its directory shard answers the redirect, the Worker re-sends it to 3 once, and the client sees
      // the home's answer, never the 307 or its header.
      SHARDS_RPCS.length = 0;
      const b = await new Client().req("/api/auth/request-password-reset", { headers: { "x-auth": which, "x-ember-auth-route-key": `email:${encodeURIComponent(stranger)}` }, body: { email: u.email, redirectTo: "/reset" } });
      expect([which, b.status, b.headers.get("x-ember-auth-route")]).toEqual([which, 200, null]);
      expect([which, routing()]).toEqual([which, ["handle@0", "handle@3"]]);
      takeMail("reset", u.email);
    }
  });

  it("at N = 1, a client's routing headers change nothing and never come back", async () => {
    const res = await new Client().req("/api/auth/ok", { headers: { "x-auth": "shards-n1", "x-ember-auth-route-key": "email:someone%40routing.test", "x-ember-auth-shard": "3" } });
    expect([res.status, res.headers.get("x-ember-auth-route")]).toEqual([200, null]);
  });

  it("a directory lookup that fails on the key's shard is a 503 with nothing served, never \"not found\" (Mira on #381)", async () => {
    const email = await emailAt(1);
    await sql(1, `ALTER TABLE "_ember_auth_dir" RENAME TO "_ember_auth_dir_away"`);
    try {
      SHARDS_RPCS.length = 0;
      const res = await new Client().req("/api/auth/request-password-reset", { headers: { "x-auth": "shards" }, body: { email, redirectTo: "/reset" } });
      expect([res.status, res.headers.get("retry-after"), res.headers.get("x-ember-auth-route")]).toEqual([503, "1", null]);
      expect(res.json).toMatchObject({ code: "AuthRemoteUnavailable" });
      expect(routing()).toEqual(["handle@1"]);
    } finally {
      await sql(1, `ALTER TABLE "_ember_auth_dir_away" RENAME TO "_ember_auth_dir"`);
    }
    // Restored: the same request is served.
    const ok = await new Client().req("/api/auth/request-password-reset", { headers: { "x-auth": "shards" }, body: { email, redirectTo: "/reset" } });
    expect(ok.status).toBe(200);
  });
});

describe("token-only links (§3.1 steps 3 and 5)", () => {
  it("a reset link finds its shard by the probe, which reads and never consumes", async () => {
    const u = await homedOn(1, 3);
    const c = new Client();
    expect((await c.req("/api/auth/request-password-reset", { headers: { "x-auth": "shards" }, body: { email: u.email, redirectTo: "/reset" } })).status).toBe(200);
    const { token } = takeMail("reset", u.email);
    SHARDS_RPCS.length = 0;
    const res = await c.req("/api/auth/reset-password", { headers: { "x-auth": "shards-lazy" }, body: { token, newPassword: "new-password-123456" } });
    expect(res.status).toBe(200);
    expect(routing().filter((r) => r.startsWith("ownsVerification")).sort()).toEqual([0, 1, 2, 3].map((k) => `ownsVerification@${k}`));
    expect(routing().filter((r) => r.startsWith("handle"))).toEqual(["handle@1"]);
    expect((await c.req("/api/auth/sign-in/email", { headers: { "x-auth": "shards" }, body: { email: u.email, password: "new-password-123456" } })).status).toBe(200);
  });

  it("a magic link (stored plain) finds its shard by the probe; an unknown token reaches shard 0's INVALID_TOKEN", async () => {
    const email = await emailAt(2);
    const c = new Client();
    expect((await c.req("/api/auth/sign-in/magic-link", { headers: { "x-auth": "shards" }, body: { email } })).status).toBe(200);
    const { token } = takeMail("magic-link", email);
    SHARDS_RPCS.length = 0;
    const res = await c.req(`/api/auth/magic-link/verify?token=${token}`, { headers: { "x-auth": "shards" } });
    expect(res.status).toBe(200);
    expect(routing().filter((r) => r.startsWith("handle"))).toEqual(["handle@2"]);
    SHARDS_RPCS.length = 0;
    const bad = await c.req(`/api/auth/magic-link/verify?token=${"x".repeat(32)}`, { headers: { "x-auth": "shards" } });
    expect(bad.status).toBeGreaterThanOrEqual(300);
    expect(routing().filter((r) => r.startsWith("handle"))).toEqual(["handle@0"]);
  });

  it("/verify-email goes to the shard its token's user id names", async () => {
    const email = await emailAt(1);
    const c = new Client();
    expect((await c.req("/api/auth/sign-up/email", { headers: { "x-auth": "shards" }, body: { email, password: PASSWORD, name: "V" } })).status).toBe(200);
    expect((await c.req("/api/auth/send-verification-email", { headers: { "x-auth": "shards" }, body: { email } })).status).toBe(200);
    const { token } = takeMail("verify", email);
    SHARDS_RPCS.length = 0;
    const res = await c.req(`/api/auth/verify-email?token=${token}`, { headers: { "x-auth": "shards" } });
    expect(res.status).toBe(200);
    expect(routing()).toEqual(["handle@1"]);
    expect((await sql(1, `SELECT "emailVerified" FROM "user" WHERE "email" = ?`, email))[0]).toEqual({ emailVerified: 1 });
  });
});

describe("Expo OAuth through the authorization proxy at N = 4 (§3.1 steps 4 and 5)", () => {
  it("the app starts on a shard, the in-app browser's proxy call finds it by the probe, the callback by the flow cookie", async () => {
    const app = new Client();
    const begun = await app.req("/api/auth/sign-in/social", { headers: { "x-auth": "shards", "expo-origin": "myapp://" }, body: { provider: "google", callbackURL: "myapp://home" } });
    expect(begun.status, begun.text).toBe(200);
    const k = Number(app.jar.get("acme.auth_route")!.split(".")[0]);
    // The in-app browser shares no cookie with the app: the proxy routes by the state's owner.
    const browser = new Client();
    SHARDS_RPCS.length = 0;
    const proxy = await browser.req(`/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(begun.json.url)}`, { headers: { "x-auth": "shards-lazy" } });
    expect(proxy.status, proxy.text).toBe(302);
    expect(routing().filter((r) => r.startsWith("ownsVerification")).sort()).toEqual([0, 1, 2, 3].map((s) => `ownsVerification@${s}`));
    expect(routing().filter((r) => r.startsWith("handle"))).toEqual([`handle@${k}`]);
    expect(browser.jar.get("acme.auth_route")).toMatch(new RegExp(`^${k}\\.`));
    // Google's redirect back, in the in-app browser: its flow cookie names the shard, no probe.
    const state = new URL(begun.json.url).searchParams.get("state")!;
    const code = `code-${rnd()}`;
    const email = `${rnd()}@expo.test`;
    codes.set(code, { sub: `sub-${rnd()}`, email, name: "Expo" });
    SHARDS_RPCS.length = 0;
    const cb = await browser.req(`/api/auth/callback/google?code=${code}&state=${encodeURIComponent(state)}`, { headers: { "x-auth": "shards" } });
    expect(cb.status, cb.text).toBe(302);
    expect(cb.headers.get("location")).toMatch(/^myapp:\/\/home/);
    expect(routing()).toEqual([`handle@${k}`]);
  });
});

describe("/jwks on Auth shards (§15 row 10, D-80)", () => {
  it("is every shard's set: a token signed on shard 3 verifies through the Worker's /jwks", async () => {
    const u = await homedOn(3, 0);
    const t = await new Client().req("/api/auth/token", { headers: { "x-auth": "shards", authorization: `Bearer ${u.token}` } });
    expect(t.status).toBe(200);
    const jwt = t.json.token as string;
    expect(shardOf(decodeProtectedHeader(jwt).kid, N)).toBe(3);
    for (const which of ["shards", "shards-lazy"]) {
      const res = await new Client().req("/api/auth/jwks", { headers: { "x-auth": which } });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
      expect((await jwtVerify(jwt, createLocalJWKSet(res.json), { issuer: ORIGIN, audience: ORIGIN })).payload.sub).toBe(u.user.id);
      // Exactly the shards' own sets.
      const own = (await Promise.all([0, 1, 2, 3].map((k) => raw(k).getJwks()))).flatMap((s) => s.keys.map((key) => key.kid)).sort();
      expect(res.json.keys.map((key: { kid: string }) => key.kid).sort()).toEqual(own);
    }
    // The Worker's verifier checks it against shard 3's cache.
    const { shardsAuth } = await import("./worker.ts");
    expect((await shardsAuth.verifyDetailed(jwt))?.identity.subject).toBe(u.user.id);
  });
});

describe("the flag at N = 1 (byte-identical routing)", () => {
  it("sets no route cookie and sends no routing header", async () => {
    const c = new Client();
    const email = `${rnd()}@n1.test`;
    expect((await c.req("/api/auth/sign-up/email", { headers: { "x-auth": "shards-n1" }, body: { email, password: PASSWORD, name: "N" } })).status).toBe(200);
    expect((await c.req("/api/auth/sign-in/email", { headers: { "x-auth": "shards-n1" }, body: { email, password: PASSWORD } })).status).toBe(200);
    expect([...c.jar.keys()].some((n) => n.includes("auth_route") || n.includes("auth_home"))).toBe(false);
    expect(SHARDS_RPCS).toEqual([]);
  });
});

describe("the limiter on Auth shards (D-c9, D-c14)", () => {
  const rlSql = <T = Record<string, unknown>>(k: number, q: string, ...p: unknown[]): Promise<T[]> =>
    runInDurableObject(raw(k, "AUTH_SHARDS_RL"), (_i, st) => st.storage.sql.exec(q, ...p).toArray() as T[]);
  const RL_KEY = "3d".repeat(32);
  const signIn = (ip: string, email: string) => new Client().req("/api/auth/sign-in/email", { headers: { "x-auth": "shards-rl", "cf-connecting-ip": ip }, body: { email, password: PASSWORD } });
  /** Emails whose directory shards differ, so each sign-in reaches another shard. */
  const spread = async () => Promise.all([0, 1, 2, 3].map(async (d) => { for (;;) { const e = `${rnd()}@rl.test`; if ((await dirOf("email", e, RL_KEY)) === d) return e; } }));

  it("one client's budget is one budget: counted on place(rl:key) mod N whichever shard the request reached", async () => {
    const ip = "198.51.100.77";
    const statuses = [];
    for (const email of await spread()) statuses.push((await signIn(ip, email)).status);
    // Better Auth's sign-in rule: 3 per 10 s.
    expect(statuses).toEqual([401, 401, 401, 429]);
    const rows = await Promise.all([0, 1, 2, 3].map((k) => rlSql<{ key: string; count: number }>(k, `SELECT "key", "count" FROM "rateLimit" WHERE "key" LIKE ?`, `${ip}%`)));
    const own = rows.findIndex((r) => r.length > 0);
    expect(rows.map((r) => r.length)).toEqual([0, 1, 2, 3].map((k) => (k === own ? 1 : 0)));
    expect(rows[own]![0]!.count).toBe(3);
    expect(own).toBe(await dirOf("rl", rows[own]![0]!.key, RL_KEY));
    // Each shard other than the counter's asked it (`consume`, counted per shard); the counter's own consumed locally.
    expect(SHARDS_RPCS.filter(([, m]) => m === "consume").map(([k]) => k)).toEqual([0, 1, 2].map(() => own));
  });

  it("a route with a path parameter has one bucket on one shard, whatever the value (#291)", async () => {
    const ip = "198.51.100.90";
    for (let n = 0; n < 8; n++) await new Client().req(`/api/auth/callback/p${n}`, { headers: { "x-auth": "shards-rl", "cf-connecting-ip": ip } });
    const rows = await Promise.all([0, 1, 2, 3].map((k) => rlSql<{ key: string; count: number }>(k, `SELECT "key", "count" FROM "rateLimit" WHERE "key" LIKE ?`, `${ip}|%`)));
    const own = await dirOf("rl", `${ip}|/callback/:id 100/10s`, RL_KEY);
    expect(rows).toEqual([0, 1, 2, 3].map((k) => (k === own ? [{ key: `${ip}|/callback/:id 100/10s`, count: 8 }] : [])));
  });

  it("a real consume sent to a shard that does not own the key: AuthMisrouted (500, logged), never AUTH_BUSY (Mira r4861249473)", async () => {
    const key = "198.51.100.79|/sign-in/email";
    const own = await dirOf("rl", key, RL_KEY);
    const rule = { window: 10, max: 3 };
    const send = (k: number, m: { key: string; rule: typeof rule }) => authStub<AuthRpc>(bindings, "AUTH_SHARDS_RL", "auth", { shard: k }).consume(m);
    // The shard itself, through the RPC: a value naming the misroute, and no count.
    const wrong = (own + 1) % N;
    expect(await send(wrong, { key, rule })).toEqual({ misrouted: expect.stringMatching(/^AuthMisrouted: /) });
    expect(await rlSql(wrong, `SELECT 1 FROM "rateLimit" WHERE "key" = ?`, key)).toEqual([]);
    // A caller whose placement disagrees with the shards' (another K_place) sends the key to a shard that is not its
    // own: the limiter's answer is 500 AUTH_MISROUTED, logged; never AUTH_BUSY.
    let other: PlaceKey | undefined;
    let disagree = "";
    for (let i = 0; !disagree; i++) {
      other ??= await importPlaceKey("4e".repeat(32));
      const k = `198.51.100.80|/sign-in/email#${i}`;
      if ((await place(other, `rl:${k}`)) % N !== (await dirOf("rl", k, RL_KEY))) disagree = k;
    }
    const target = (await place(other!, `rl:${disagree}`)) % N;
    const rl = routedRateLimit({ n: N, self: (target + 1) % N, placeKey: async () => other!, local: async () => ({ allowed: true, retryAfter: null }), remote: send });
    const errors = vi.spyOn(console, "error");
    try {
      const e = await rl.consume(disagree, rule).then(() => null, (x: unknown) => x);
      const res = busyAnswer(e);
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ code: "AuthMisrouted" });
      expect(errors.mock.calls.some((c) => String(c[0]).startsWith("ember: auth rate limit: AuthMisrouted: "))).toBe(true);
      // The same caller with that shard down: AUTH_BUSY.
      SHARDS_DOWN.consume.add(target);
      const busy = await rl.consume(disagree, rule).then(() => null, (x: unknown) => x);
      expect(busyAnswer(busy).status).toBe(503);
    } finally {
      errors.mockRestore();
    }
  });

  it("the counter's shard does not answer: the request fails closed, AUTH_BUSY 503, nothing served", async () => {
    const ip = "198.51.100.78";
    const emails = await spread();
    // The key's shard, from a first request (the counter's row).
    await signIn(ip, emails[0]!);
    const own = (await Promise.all([0, 1, 2, 3].map((k) => rlSql(k, `SELECT 1 FROM "rateLimit" WHERE "key" LIKE ?`, `${ip}%`)))).findIndex((r) => r.length > 0);
    // §9's status (#217 c6a, #407): each shard's AUTH_BUSY answers, by shard.
    const busy = async () => Object.fromEntries(((await shardsRlAuth.status(env as never)) as ShardedAuthStatus).shards.map((l) => [l.shard, l.authBusy]));
    const before = await busy();
    SHARDS_DOWN.consume.add(own);
    const res = await signIn(ip, emails[(own + 1) % N]!);
    expect(res.status).toBe(503);
    expect(res.json).toMatchObject({ code: "AUTH_BUSY" });
    expect(res.headers.get("retry-after")).toBe("1");
    // Counted once, on the shard that answered it: the email's directory shard (`spread`).
    expect(await busy()).toEqual({ ...before, [(own + 1) % N]: before[(own + 1) % N]! + 1 });
  });

  it("a sign-in through a home redirect counts once, on place(rl:key) mod N, and the 4th is refused before the redirect (#288, Mira 4933900292)", async () => {
    // A user homed on shard 3 whose email's directory shard is 1: every sign-in asks shard 1, which names the home.
    let email = "";
    for (;;) {
      email = `${rnd()}@rl.test`;
      if ((await dirOf("email", email, RL_KEY)) === 1) break;
    }
    const res = await raw(3, "AUTH_SHARDS_RL").handle(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "x-ember-auth-shard": "3" }, body: JSON.stringify({ email, password: PASSWORD, name: "R" }) }),
    );
    expect(res.status).toBe(200);
    await eventually(async () => expect(await rlSql(1, `SELECT "home", "state" FROM "_ember_auth_dir" WHERE "kind" = 'email' AND "key" = ?`, email)).toEqual([{ home: 3, state: 2 }]));

    const ip = "198.51.100.83";
    const statuses: number[] = [];
    const routes: string[][] = [];
    for (let i = 0; i < 4; i++) {
      SHARDS_RPCS.length = 0;
      statuses.push((await signIn(ip, email)).status);
      routes.push(SHARDS_RPCS.filter(([, m]) => m === "credentialHash" || m === "handle").map(([k, m]) => `${m}@${k}`));
    }
    // One budget, counted once per request: the directory shard's early check takes the slot (the bucket lives on
    // place(rl:key) mod N, whichever shard asks), and the home shard does not count the re-send again. A second count
    // there would refuse the 2nd sign-in already ([200, 429, …]).
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(routes.slice(0, 3)).toEqual([0, 1, 2].map(() => ["credentialHash@1", "credentialHash@3", "handle@3"]));
    // The 4th is refused on the directory shard, before the redirect: the home shard never sees it.
    expect(routes[3]).toEqual(["credentialHash@1"]);
    const key = `${ip}|/sign-in/email`;
    expect(await rlSql<{ count: number }>(await dirOf("rl", key, RL_KEY), `SELECT "count" FROM "rateLimit" WHERE "key" = ?`, key)).toEqual([{ count: 3 }]);
  });

  it("refused sign-in and sign-up at N = 4 (#288): 0 scrypt, 0 handle, 0 pad, counted once on place(rl:key) mod N", async () => {
    const signInIp = "198.51.100.81";
    const emails = await spread();
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await signIn(signInIp, emails[i]!)).status);
    // 4th sign-in: refused before scrypt, before A18 pad, before handle.
    SHARDS_RPCS.length = 0;
    const w0 = shardsRlAuth.workerStats();
    const r4 = await signIn(signInIp, emails[3]!);
    statuses.push(r4.status);
    expect(statuses).toEqual([401, 401, 401, 429]);
    expect(r4.json).toEqual({ message: "Too many requests. Please try again later." });
    expect(Number(r4.headers.get("x-retry-after"))).toBeGreaterThan(0);
    expect(shardsRlAuth.workerStats().workerVerifies - w0.workerVerifies).toBe(0);
    expect(shardsRlAuth.workerStats().workerHashes - w0.workerHashes).toBe(0);
    expect(SHARDS_RPCS.filter(([, m]) => m === "handle")).toEqual([]);
    // Only the single credentialHash on directory shard 3 (no A18 pad on a second shard).
    expect(SHARDS_RPCS.filter(([, m]) => m === "credentialHash")).toEqual([[3, "credentialHash"]]);
    const ownIn = await dirOf("rl", `${signInIp}|/sign-in/email`, RL_KEY);
    expect(await rlSql<{ key: string; count: number }>(ownIn, `SELECT "key", "count" FROM "rateLimit" WHERE "key" = ?`, `${signInIp}|/sign-in/email`)).toEqual([
      { key: `${signInIp}|/sign-in/email`, count: 3 },
    ]);

    // Same on /sign-up/email (hash-only): 3 allowed then 429 with 0 scrypt and 0 handle.
    const signUpIp = "198.51.100.82";
    const suEmails = await spread();
    const suStatuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await new Client().req("/api/auth/sign-up/email", {
        headers: { "x-auth": "shards-rl", "cf-connecting-ip": signUpIp },
        body: { email: suEmails[i]!, password: PASSWORD, name: `S${i}` },
      });
      suStatuses.push(r.status);
    }
    SHARDS_RPCS.length = 0;
    const w1 = shardsRlAuth.workerStats();
    const su4 = await new Client().req("/api/auth/sign-up/email", {
      headers: { "x-auth": "shards-rl", "cf-connecting-ip": signUpIp },
      body: { email: suEmails[3]!, password: PASSWORD, name: "S3" },
    });
    suStatuses.push(su4.status);
    expect(suStatuses).toEqual([200, 200, 200, 429]);
    expect(su4.json).toEqual({ message: "Too many requests. Please try again later." });
    expect(shardsRlAuth.workerStats().workerHashes - w1.workerHashes).toBe(0);
    expect(SHARDS_RPCS.filter(([, m]) => m === "handle")).toEqual([]);
    expect(SHARDS_RPCS.filter(([, m]) => m === "rateLimitCheck")).toEqual([[3, "rateLimitCheck"]]);
    const ownUp = await dirOf("rl", `${signUpIp}|/sign-up/email`, RL_KEY);
    expect(await rlSql<{ key: string; count: number }>(ownUp, `SELECT "key", "count" FROM "rateLimit" WHERE "key" = ?`, `${signUpIp}|/sign-up/email`)).toEqual([
      { key: `${signUpIp}|/sign-up/email`, count: 3 },
    ]);
  });
});
