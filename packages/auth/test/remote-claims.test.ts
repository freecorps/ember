/**
 * #651 with remote auth: a session token of the origin has the claims that the origin's JWTs have, because it is exchanged
 * for one at its `/token`. First against a real Ember origin (`claimsAuth`), then against made-up ones.
 */
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteAuth, type SsoSettings } from "../src/remote.ts";
import { ORIGIN, rnd } from "./helpers.ts";
import { claimsAuth, claimsSwitch } from "./worker.ts";

const { error } = console;
let logged: string[] = [];
beforeEach(() => void ((logged = []), (console.error = (...a: unknown[]) => void logged.push(a.join(" ")))));
afterEach(() => void ((console.error = error), (claimsSwitch.claims = () => ({}))));

describe("an Ember origin", () => {
  const asked: string[] = [];
  const sso = remoteAuth({
    from: ORIGIN,
    // Without its signal: the request goes to the Auth object by RPC, which carries none.
    fetch: (async (input: RequestInfo | URL, { signal: _signal, ...init }: RequestInit = {}) => (asked.push(new URL(String(input)).pathname), (await claimsAuth.fetch(new Request(input, init)))!)) as typeof fetch,
  });
  const signedUp = async () => {
    const res = (await claimsAuth.fetch(new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ email: `r-${rnd()}@x.test`, password: "correct horse battery staple", name: "Remy" }) })))!;
    expect(res.status).toBe(200);
    const token = res.headers.get("set-auth-token")!;
    const at = async (path: string, method = "GET") => (await claimsAuth.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method, headers: { origin: ORIGIN, authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) })))!;
    return { token, at, jwt: async () => ((await (await at("/token")).json()) as { token: string }).token };
  };

  it("a session token gives the identity of a JWT minted now, its claims of `ember.claims` included", async () => {
    claimsSwitch.claims = ({ user }) => ({ tier: "gold", email: undefined, of: user.id });
    const u = await signedUp();
    const { iat: _iat, exp: jwtExp, ...byJwt } = (await sso.verify(await u.jwt()))!;
    const { exp, ...bySession } = (await sso.verify(u.token))!;
    expect(byJwt.claims).toMatchObject({ tier: "gold", sid: expect.any(String) });
    expect(byJwt.claims).not.toHaveProperty("email");
    expect(bySession).toEqual(byJwt);
    // It ends as the JWT does, not with the session, and a socket's shard asks again.
    expect(Math.abs(exp! - jwtExp!)).toBeLessThan(10);
    expect(sso.renews()).toBe(true);
    claimsSwitch.claims = () => ({ tier: "banned" });
    for (const sensitive of [false, true]) expect((await sso.verify(u.token, { sensitive }))?.claims?.tier).toBe("banned");
  });

  it("a sensitive check asks for the session too; one that ended is no session", async () => {
    const u = await signedUp();
    asked.length = 0;
    expect(await sso.verify(u.token)).not.toBeNull();
    expect(asked.filter((p) => !p.endsWith("/jwks"))).toEqual(["/api/auth/token"]);
    asked.length = 0;
    expect(await sso.verify(u.token, { sensitive: true })).not.toBeNull();
    expect(asked.sort()).toEqual(["/api/auth/get-session", "/api/auth/token"]);
    expect((await u.at("/sign-out", "POST")).status).toBe(200);
    for (const sensitive of [false, true]) expect(await sso.verify(u.token, { sensitive })).toBeNull();
  });

  it("nothing between the two may keep its answer", async () => {
    const u = await signedUp();
    for (const path of ["/token", "/token?disableCookieCache=true"]) expect((await u.at(path)).headers.get("cache-control")).toBe("no-store");
  });

  it("a socket's renewal goes by the token too: there is no asking by the session's id", async () => {
    const u = await signedUp();
    const first = (await sso.verify(u.token))!;
    claimsSwitch.claims = () => ({ tier: "banned" });
    for (const used of [false, true]) {
      asked.length = 0;
      const again = await sso.verify(u.token, { renewal: { subject: first.subject, sid: first.claims!.sid as string, used } });
      expect(again).toMatchObject({ subject: first.subject, claims: { tier: "banned", sid: first.claims!.sid } });
      expect(again!.exp).toBeGreaterThanOrEqual(first.exp!);
      expect(asked).toEqual(["/api/auth/token"]);
    }
    expect((await u.at("/sign-out", "POST")).status).toBe(200);
    expect(await sso.verify(u.token, { renewal: { subject: first.subject, sid: first.claims!.sid as string, used: true } })).toBeNull();
  });

  it("`ember.claims` failing there: could not check, never an identity without them", async () => {
    const u = await signedUp();
    claimsSwitch.claims = () => { throw new Error("injected"); };
    await expect(sso.verify(u.token)).rejects.toMatchObject({ code: "AuthUnavailable" });
  });
});

describe("made-up origins", () => {
  const HERE = "https://origin.test";
  let key: CryptoKey;
  let jwk: JWK;
  beforeAll(async () => {
    const pair = await generateKeyPair("EdDSA", { crv: "Ed25519" });
    key = pair.privateKey as CryptoKey;
    jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "EdDSA" };
  });
  const mint = (claims: Record<string, unknown> = {}, o: { iss?: string; exp?: false } = {}) => {
    const j = new SignJWT(claims).setProtectedHeader({ alg: "EdDSA", kid: "k1" }).setSubject("u1").setIssuer(o.iss ?? HERE).setIssuedAt();
    return (o.exp === false ? j : j.setExpirationTime("5m")).sign(key);
  };
  const session = (id = "s1", user = "u1") => Response.json({ session: { id, expiresAt: new Date(Date.now() + 86_400_000).toISOString() }, user: { id: user, email: "u@x.test", name: "U", emailVerified: true } });
  /** What each route answers (absent: 404), and which were asked. */
  const origin = (routes: Record<string, () => Response | Promise<Response>>, o: Partial<SsoSettings> = {}) => {
    const asked: string[] = [];
    const sent: { url: URL; init: RequestInit }[] = [];
    const auth = remoteAuth({
      from: HERE,
      fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(String(input));
        const route = url.pathname.replace("/api/auth/", "");
        asked.push(route);
        sent.push({ url, init });
        return (await routes[route]?.()) ?? new Response("no such route", { status: 404 });
      }) as typeof fetch,
      ...o,
    });
    return { auth, asked, sent };
  };
  const keys = () => Response.json({ keys: [jwk] });

  it("no `/token` and no JWTs: the session's identity, as before", async () => {
    for (const jwks of [undefined, () => Response.json({ keys: [] })]) {
      const { auth, asked } = origin({ "get-session": () => session(), ...(jwks ? { jwks } : {}) });
      for (let i = 0; i < 3; i++) {
        const id = await auth.verify("opaque");
        expect(id).toMatchObject({ subject: "u1", claims: { sid: "s1", email: "u@x.test" } });
        // Not the session's end, which is a day away: an open socket asks again.
        expect(id!.exp).toBeLessThan(Date.now() / 1000 + 301);
      }
      // What it does not have is asked once in a while.
      expect(asked).toEqual(["token", "jwks", "get-session", "get-session", "get-session"]);
    }
    expect(logged).toEqual([]);
  });

  it("no `/token`, but JWTs that are accepted here: its session tokens are refused, and the log says what to do; not once the app says so", async () => {
    for (const o of [{ jwks: { keys: [] as JWK[] } }, {}]) {
      if (o.jwks) o.jwks.keys.push(jwk);
      const { auth, asked } = origin({ "get-session": () => session(), jwks: keys }, o);
      for (const sensitive of [false, true]) expect(await auth.verify("opaque", { sensitive })).toBeNull();
      expect(await auth.verify(await mint({ tier: "banned" }))).toMatchObject({ claims: { tier: "banned" } });
      expect(asked).toContain("token");
      expect(logged).toEqual([expect.stringMatching(/session tokens of https:\/\/origin\.test are refused.*auth\.sessionsWithoutClaims/)]);
      logged = [];
      const { auth: said } = origin({ "get-session": () => session(), jwks: keys }, { ...o, sessionsWithoutClaims: true });
      expect(await said.verify("opaque")).toMatchObject({ subject: "u1", claims: { sid: "s1" } });
      expect(logged).toEqual([]);
    }
  });

  it("no `/token`, and no word on its keys: could not check", async () => {
    for (const jwks of [() => new Response("down", { status: 503 }), () => new Response("<html>")]) {
      await expect(origin({ "get-session": () => session(), jwks }).auth.verify("opaque")).rejects.toMatchObject({ code: "AuthUnavailable" });
    }
  });

  it("a `/token` that is there never falls back to the session alone; only a 401 or null is about the token", async () => {
    const said: [string, () => Response | Promise<Response>][] = [
      ["a page", () => new Response("<html>")],
      ["no token in it", () => Response.json({ ok: true })],
      ["an opaque one", () => Response.json({ token: "opaque" })],
      ["another issuer's JWT", async () => Response.json({ token: await mint({}, { iss: "https://other.test" }) })],
      ["a JWT and more than there is room for", async () => Response.json({ token: await mint(), pad: "x".repeat(1 << 20) })],
      ...[301, 302, 304, 307, 400, 403, 408, 425, 429, 500, 503].map((status): [string, () => Response] => [`a ${status}`, () => new Response(null, { status })]),
    ];
    for (const [name, token] of said) {
      const { auth, asked } = origin({ token, "get-session": () => session(), jwks: keys }, { sessionsWithoutClaims: true });
      await expect(auth.verify("opaque"), name).rejects.toMatchObject({ code: "AuthUnavailable" });
      expect(asked, name).not.toContain("get-session");
    }
    for (const status of [302, 400, 403, 404, 429, 500]) await expect(origin({ "get-session": () => new Response(null, { status }) }).auth.verify("opaque"), `get-session ${status}`).rejects.toMatchObject({ code: "AuthUnavailable" });
    expect(logged.filter((l) => l.includes("rate limit"))).toHaveLength(2); // one origin each
  });

  it("a `/token` that refuses is believed when `get-session` knows no session either", async () => {
    // Better Auth answers 401 there also when its session store is down, and `get-session` a 500.
    const live: [string, () => Response, "null" | "throws"][] = [
      ["null", () => Response.json(null), "null"],
      ["a 401", () => new Response("no", { status: 401 }), "null"],
      ["a session", () => session(), "throws"],
      ["a 500", () => new Response("down", { status: 500 }), "throws"],
      ["nothing there", () => new Response("no", { status: 404 }), "throws"],
    ];
    for (const refusal of [() => new Response("no", { status: 401 }), () => Response.json(null)]) {
      for (const sensitive of [false, true]) {
        for (const [name, get, then] of live) {
          const said = origin({ token: refusal, "get-session": get, jwks: keys }).auth.verify("opaque", { sensitive });
          if (then === "null") expect(await said, name).toBeNull();
          else await expect(said, name).rejects.toMatchObject({ code: "AuthUnavailable" });
        }
      }
    }
  });

  it("what it sends: no redirect followed, no grant, an address of its own each time, and no use of a session that nobody used", async () => {
    const { auth, sent } = origin({ token: async () => Response.json({ token: await mint({ sid: "s1" }) }), "get-session": () => session(), jwks: keys });
    await auth.verify("opaque", { sensitive: true });
    const n = sent.length;
    expect(sent.map((r) => r.url.pathname).sort()).toEqual(["/api/auth/get-session", "/api/auth/jwks", "/api/auth/token"]);
    await auth.verify("opaque", { sensitive: true, renewal: { subject: "u1", sid: "s1", used: false } });
    for (const [i, { url, init }] of sent.entries()) {
      expect(init.redirect).toBe("manual");
      if (url.pathname.endsWith("/jwks")) continue;
      expect(url.searchParams.get("disableCookieCache")).toBe("true");
      expect(url.searchParams.get("disableRefresh")).toBe(i < n ? null : "true");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer opaque");
      expect(new Headers(init.headers).get("x-ember-grant")).toBe(url.pathname.endsWith("/token") ? "none" : null);
    }
    expect(new Set(sent.map((r) => r.url.searchParams.get("n"))).size).toBe(5); // the keys' has none
  });

  it("a `/token` that is gone for a moment (a deploy there): could not check, never a session without its claims", async () => {
    const gone = () => new Response("no such route", { status: 404 });
    const good = async () => Response.json({ token: await mint({ banned: true }) });
    let up = true;
    const routes = { token: () => (up ? good() : gone()), "get-session": () => session(), jwks: () => (up ? keys() : gone()) };
    for (const o of [{}, { sessionsWithoutClaims: true }]) {
      up = true;
      const { auth } = origin(routes, o);
      expect(await auth.verify("opaque")).toMatchObject({ claims: { banned: true } });
      up = false;
      await expect(auth.verify("opaque")).rejects.toMatchObject({ code: "AuthUnavailable" });
      up = true;
      expect(await auth.verify("opaque")).toMatchObject({ claims: { banned: true } });
    }
    // The same when all that was seen of it is a JWT.
    const { auth } = origin(routes);
    expect(await auth.verify(await mint({ banned: true }))).not.toBeNull();
    up = false;
    await expect(auth.verify("opaque")).rejects.toMatchObject({ code: "AuthUnavailable" });
    // Nothing seen of it yet: no claims, for five minutes at most.
    const id = await origin(routes).auth.verify("opaque");
    expect(id!.exp).toBeLessThan(Date.now() / 1000 + 301);
  });

  it("an issuer that is not the origin of `from`: the error names it and the setting", async () => {
    const iss = "https://issuer.test";
    const routes = { token: async () => Response.json({ token: await mint({}, { iss }) }), jwks: keys };
    await expect(origin(routes).auth.verify("opaque")).rejects.toThrow(/its issuer is "https:\/\/issuer\.test", and "https:\/\/origin\.test" is expected: set auth\.issuer in ember\.json/);
    expect(logged).toEqual([expect.stringContaining("set auth.issuer in ember.json")]);
    expect(await origin(routes, { issuer: iss }).auth.verify("opaque")).toMatchObject({ subject: "u1", issuer: iss });
  });

  it("answers about two sessions or two users: could not check", async () => {
    const of = (sid: string | undefined, live: () => Response) => origin({ token: async () => Response.json({ token: await mint(sid ? { sid } : {}) }), "get-session": live, jwks: keys }).auth;
    for (const auth of [of("s1", () => session("s2")), of(undefined, () => session("s1", "u2"))]) await expect(auth.verify("opaque", { sensitive: true })).rejects.toMatchObject({ code: "AuthUnavailable" });
    expect(await of(undefined, () => session()).verify("opaque", { sensitive: true })).toMatchObject({ subject: "u1" });
    const renewal = { subject: "u1", sid: "s2", used: true };
    await expect(of("s1", () => session()).verify("opaque", { renewal })).rejects.toMatchObject({ code: "AuthUnavailable" });
    await expect(origin({ "get-session": () => session() }).auth.verify("opaque", { renewal })).rejects.toMatchObject({ code: "AuthUnavailable" });
  });

  it("an origin that hangs has ten seconds, then it could not check; its headers alone are no answer", async () => {
    vi.useFakeTimers();
    try {
      const never = () => new Promise<Response>(() => undefined);
      const half = () => new Response(new ReadableStream({ start: () => undefined }), { headers: { "content-type": "application/json" } });
      const good = async () => Response.json({ token: await mint() });
      for (const routes of [{ token: never }, { token: half }, { "get-session": never }, { token: good, "get-session": never }, { "get-session": () => session(), jwks: never }]) {
        const said = origin(routes).auth.verify("opaque", { sensitive: "get-session" in routes }).then(() => "an answer", (e: { code?: string }) => e.code);
        await vi.advanceTimersByTimeAsync(9_900);
        expect(await Promise.race([said, Promise.resolve("waiting")]), JSON.stringify(Object.keys(routes))).toBe("waiting");
        await vi.advanceTimersByTimeAsync(200);
        expect(await said).toBe("AuthUnavailable");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("a renewal answered with somebody else's JWT is no renewal", async () => {
    const { auth } = origin({ token: async () => Response.json({ token: await mint({ sid: "s1" }) }), jwks: keys });
    expect(await auth.verify("opaque", { renewal: { subject: "u1", sid: "s1", used: true } })).toMatchObject({ subject: "u1" });
    expect(await auth.verify("opaque", { renewal: { subject: "u2", sid: "s1", used: true } })).toBeNull();
  });

  it("a JWT without `sid` or without an end: the same claims, and an end all the same", async () => {
    const { auth } = origin({ token: async () => Response.json({ token: await mint({ tier: "gold" }, { exp: false }) }), jwks: keys });
    const id = await auth.verify("opaque");
    expect(id).toMatchObject({ subject: "u1", issuer: HERE });
    expect(id!.claims).toEqual({ tier: "gold" });
    expect(id!.exp).toBeGreaterThan(Date.now() / 1000 + 250);
    expect(id!.exp).toBeLessThan(Date.now() / 1000 + 350);
  });
});
