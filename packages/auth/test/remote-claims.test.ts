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
  const session = () => Response.json({ session: { id: "s1", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }, user: { id: "u1", email: "u@x.test", name: "U", emailVerified: true } });
  /** What each route answers (absent: 404), and which were asked. */
  const origin = (routes: Record<string, () => Response | Promise<Response>>, o: Partial<SsoSettings> = {}) => {
    const asked: string[] = [];
    const auth = remoteAuth({
      from: HERE,
      fetch: (async (input: RequestInfo | URL) => {
        const route = new URL(String(input)).pathname.replace("/api/auth/", "");
        asked.push(route);
        return (await routes[route]?.()) ?? new Response("no such route", { status: 404 });
      }) as typeof fetch,
      ...o,
    });
    return { auth, asked };
  };
  const keys = () => Response.json({ keys: [jwk] });

  it("no `/token` and no JWTs: the session's identity, as before", async () => {
    for (const jwks of [undefined, () => Response.json({ keys: [] })]) {
      const { auth, asked } = origin({ "get-session": session, ...(jwks ? { jwks } : {}) });
      for (let i = 0; i < 3; i++) expect(await auth.verify("opaque")).toMatchObject({ subject: "u1", claims: { sid: "s1", email: "u@x.test" } });
      // Whether it has JWTs is asked once in a while.
      expect(asked.filter((r) => r === "jwks")).toHaveLength(1);
    }
    expect(logged).toEqual([]);
  });

  it("no `/token`, but JWTs that are accepted here: its session tokens are refused, and the log says what to do; not once the app says so", async () => {
    for (const o of [{ jwks: { keys: [] as JWK[] } }, {}]) {
      if (o.jwks) o.jwks.keys.push(jwk);
      const { auth, asked } = origin({ "get-session": session, jwks: keys }, o);
      for (const sensitive of [false, true]) expect(await auth.verify("opaque", { sensitive })).toBeNull();
      expect(await auth.verify(await mint({ tier: "banned" }))).toMatchObject({ claims: { tier: "banned" } });
      expect(asked).toContain("token");
      expect(logged).toEqual([expect.stringMatching(/session tokens of https:\/\/origin\.test are refused.*auth\.sessionsWithoutClaims/)]);
      logged = [];
      const { auth: said } = origin({ "get-session": session, jwks: keys }, { ...o, sessionsWithoutClaims: true });
      expect(await said.verify("opaque")).toMatchObject({ subject: "u1", claims: { sid: "s1" } });
      expect(logged).toEqual([]);
    }
  });

  it("no `/token`, and no word on its keys: could not check", async () => {
    for (const jwks of [() => new Response("down", { status: 503 }), () => new Response("<html>")]) {
      await expect(origin({ "get-session": session, jwks }).auth.verify("opaque")).rejects.toMatchObject({ code: "AuthUnavailable" });
    }
  });

  it("a `/token` that is there never falls back to the session alone", async () => {
    const said: [string, () => Response | Promise<Response>, "null" | "throws"][] = [
      ["a refusal", () => new Response("no", { status: 401 }), "null"],
      ["null", () => Response.json(null), "null"],
      ["a 500", () => new Response("no", { status: 500 }), "throws"],
      ["a 429", () => new Response("no", { status: 429 }), "throws"],
      ["a page", () => new Response("<html>"), "throws"],
      ["no token in it", () => Response.json({ ok: true }), "throws"],
      ["an opaque one", () => Response.json({ token: "opaque" }), "throws"],
      ["another issuer's JWT", async () => Response.json({ token: await mint({}, { iss: "https://other.test" }) }), "throws"],
    ];
    for (const [name, token, then] of said) {
      const { auth, asked } = origin({ token, "get-session": session, jwks: keys }, { sessionsWithoutClaims: true });
      if (then === "null") expect(await auth.verify("opaque"), name).toBeNull();
      else await expect(auth.verify("opaque"), name).rejects.toMatchObject({ code: "AuthUnavailable" });
      expect(asked, name).not.toContain("get-session");
    }
  });

  it("an origin that hangs has ten seconds, then it could not check; its headers alone are no answer", async () => {
    vi.useFakeTimers();
    try {
      const never = () => new Promise<Response>(() => undefined);
      const half = () => new Response(new ReadableStream({ start: () => undefined }), { headers: { "content-type": "application/json" } });
      const good = async () => Response.json({ token: await mint() });
      for (const routes of [{ token: never }, { token: half }, { "get-session": never }, { token: good, "get-session": never }, { "get-session": session, jwks: never }]) {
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
