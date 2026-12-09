/**
 * The cookie transport of the Worker refresh (#217 b7; docs/design/auth-refresh.md §2.3 check 1, §2.4, §12 row b7),
 * against Better Auth itself: cookie names and attributes (`getCookies`), the session cookie as better-call's
 * `getSignedCookie` reads it and as Better Auth's `/token` decides (a differential over real sign-ups), `Set-Cookie`
 * (better-call's `serializeCookie`), chunking (Better Auth's session store), and `session_data` as Better Auth sets and
 * reads it, compact and JWE. Then the Worker's cookie cases over the fake Auth DO: the grant cookie, `session_data`
 * re-issued under `cd`, `cookie-cache-missing`, `cookie-cache`, bearer requests that carry the cache, `dont_remember`.
 */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createSessionStore, getCookieCache, getCookies } from "better-auth/cookies";
import { parseCookies as bcParseCookies, serializeCookie as bcSerializeCookie, createInternalContext } from "better-call";
import { decodeJwt } from "jose";
import { beforeEach, describe, expect, it } from "vitest";
import { defineAuth, resolveAuthConfig } from "../../src/define.ts";
import { resolveAuthOptions, strictSessionRequest } from "../../src/options.ts";
import { authCookiesOf, chunkSetCookies, decodeSessionData, parseCookies, serializeCookie, signedCookie } from "../../src/refresh/cookie.ts";
import { cookieDigest, setCookieValue } from "../../src/refresh/issue.ts";
import type { AuthRefreshCookieSettings, AuthRefreshStaticSettings } from "../../src/settings.ts";
import { A, CV0, FakeAuth, ISSUER, makePath, PROJECT, refresh, SECRET, type Clock } from "./refresh-fake-do.ts";

type Strategy = "compact" | "jwe";
const pairs = (setCookies: string[]) => setCookies.map((c) => c.split(";")[0]!);

/** Better Auth as the Auth DO runs it (Ember's resolved options), on a memory database, with the cookie cache. */
async function realAuth(o: { strategy?: Strategy; version?: string; advanced?: Record<string, unknown>; cookieCache?: boolean } = {}) {
  const config = defineAuth({
    emailAndPassword: { enabled: true },
    ...(o.advanced ? { advanced: o.advanced } : {}),
    session: { cookieCache: { enabled: o.cookieCache ?? true, strategy: o.strategy ?? "compact", ...(o.version ? { version: o.version } : {}) } },
  } as never);
  const resolved = resolveAuthOptions(resolveAuthConfig(config, {}), { project: PROJECT });
  const db: Record<string, Array<Record<string, unknown>>> = { user: [], session: [], account: [], verification: [], jwks: [] };
  const auth = betterAuth({ ...resolved, database: memoryAdapter(db), secret: SECRET, baseURL: ISSUER, rateLimit: { enabled: false } });
  const options = (await auth.$context).options;
  const names = getCookies(options);
  const post = (path: string, body: unknown) =>
    auth.handler(new Request(`${ISSUER}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ISSUER }, body: JSON.stringify(body) }));
  /** A sign-up (or a sign-in of it): the session token, the cookies Better Auth set, and `cd` as the Auth DO computes it. */
  const session = async (email: string, o2: { name?: string; rememberMe?: boolean; signIn?: boolean } = {}) => {
    const r = o2.signIn ? await post("/sign-in/email", { email, password: "correct horse battery", rememberMe: o2.rememberMe ?? true }) : await post("/sign-up/email", { email, password: "correct horse battery", name: o2.name ?? email, rememberMe: o2.rememberMe ?? true });
    expect(r.status).toBe(200);
    const set = r.headers.getSetCookie();
    const jar = new Map(pairs(set).map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)] as const));
    const signed = decodeURIComponent(jar.get(names.sessionToken.name)!);
    const cd = await cookieDigest(setCookieValue(set, names.sessionData.name), o.strategy ?? "compact", SECRET);
    // `cd` is undefined only with the cookie cache off, where no test binds one.
    return { token: signed.slice(0, signed.lastIndexOf(".")), set, jar, cd: cd as string, header: pairs(set).join("; ") };
  };
  const sidOf = (token: string) => String(db.session!.find((s) => s.token === token)?.id);
  /** The session Better Auth's `/token` mints for, as the Auth DO asks it; null: 401. */
  const minted = async (headers: Record<string, string>): Promise<string | null> => {
    const r = await auth.handler(strictSessionRequest(new Request(`${ISSUER}/api/auth/token`, { headers }), "/api/auth"));
    return r.status === 200 ? String(decodeJwt(((await r.json()) as { token: string }).token).sid) : null;
  };
  const readCache = (cookie: string) => getCookieCache(new Headers({ cookie }), { secret: SECRET, strategy: o.strategy ?? "compact", cookiePrefix: PROJECT, isSecure: true, ...(o.version ? { version: o.version } : {}) });
  return { auth, options, names, session, sidOf, minted, readCache, db };
}

describe("Better Auth's cookie rules, replicated (differentials)", () => {
  it("names and attributes: authCookiesOf is getCookies for every advanced option the static settings carry", async () => {
    const configs: Array<{ advanced?: Record<string, unknown>; baseURL?: string; settings: AuthRefreshCookieSettings }> = [
      { settings: {} },
      { baseURL: "http://app.test", settings: {} },
      { advanced: { useSecureCookies: false }, settings: { useSecureCookies: false } },
      { baseURL: "http://app.test", advanced: { useSecureCookies: true }, settings: { useSecureCookies: true } },
      { advanced: { crossSubDomainCookies: { enabled: true } }, settings: { crossSubDomain: {} } },
      { advanced: { crossSubDomainCookies: { enabled: true, domain: "example.com" } }, settings: { crossSubDomain: { domain: "example.com" } } },
      { advanced: { defaultCookieAttributes: { sameSite: "none", partitioned: true } }, settings: { defaultAttributes: { sameSite: "none", partitioned: true } } },
      {
        advanced: { cookies: { session_token: { name: "sid", attributes: { path: "/app", sameSite: "strict" } }, session_data: { name: "sd", attributes: { maxAge: 99 } }, dont_remember: { name: "dr" } } },
        settings: { cookies: { session_token: { name: "sid", attributes: { path: "/app", sameSite: "strict" } }, session_data: { name: "sd", attributes: { maxAge: 99 } }, dont_remember: { name: "dr" } } },
      },
    ];
    for (const c of configs) {
      const baseURL = c.baseURL ?? ISSUER;
      const ba = getCookies({ baseURL, advanced: { cookiePrefix: PROJECT, ...c.advanced }, session: { cookieCache: { maxAge: 120 } } } as never);
      const mine = authCookiesOf(c.settings, { prefix: PROJECT, issuer: baseURL, basePath: "/api/auth", cookieCacheMaxAge: 120 });
      const { maxAge: _m, ...tokenAttrs } = ba.sessionToken.attributes as Record<string, unknown>;
      expect(mine.sessionToken, JSON.stringify(c)).toEqual({ name: ba.sessionToken.name, attributes: tokenAttrs });
      expect(mine.sessionData, JSON.stringify(c)).toEqual({ name: ba.sessionData.name, attributes: ba.sessionData.attributes });
      expect(mine.dontRemember, JSON.stringify(c)).toEqual({ name: ba.dontRememberToken.name, attributes: ba.dontRememberToken.attributes });
      // The grant cookie mirrors the session cookie's Secure, SameSite, Domain and Partitioned (§2.4).
      const t = ba.sessionToken.attributes as Record<string, unknown>;
      expect(mine.grant).toEqual({
        name: `${ba.sessionToken.name.startsWith("__Secure-") ? "__Secure-" : ""}${PROJECT}.session_grant`,
        attributes: { httpOnly: true, path: "/api/auth", secure: t.secure, sameSite: t.sameSite, ...(t.domain ? { domain: t.domain } : {}), ...(t.partitioned ? { partitioned: true } : {}) },
      });
    }
  });

  it("serializeCookie and parseCookies are better-call's", () => {
    const attrs = [{}, { maxAge: 0 }, { maxAge: 12.7, path: "/", httpOnly: true, secure: true, sameSite: "lax" }, { domain: "a.test", sameSite: "none" }, { partitioned: true }, { sameSite: "strict", path: "/x" }];
    for (const name of ["a.session_grant", "__Secure-a.session_grant", "__Host-x"]) {
      for (const a of attrs) for (const v of ["", "eg1.k.p.m", "a b;c=d/é"]) expect(serializeCookie(name, v, a), `${name} ${JSON.stringify(a)}`).toBe(bcSerializeCookie(name, v, a as never));
    }
    for (const h of ['a=1; b=2', 'a=1; a=2', ' a = "q" ;b=%41', "a=%E0%A4%A; b", "x; a=1", "=1; a=2", "a==1", "a=1;;b=2", ""]) {
      expect([...parseCookies(h)], h).toEqual([...bcParseCookies(h)]);
    }
  });

  it("signedCookie is better-call's getSignedCookie (null where it answers false)", async () => {
    const value = "tok0123456789abcdefghijklmnopqrstu";
    const sig = (await bcSerializeCookieSigned(value)).sig;
    // A value with dots of its own: the signature starts after the last one, for both.
    const dotted = "tok.with.dots";
    const dsig = (await bcSerializeCookieSigned(dotted)).sig;
    const cases = [
      `${value}.${sig}`,
      // Unpadded (43 characters, the `=` dropped), and padded but one character short: both refused by both.
      `${value}.${sig.slice(0, -1)}`,
      `${value}.${sig.slice(0, -2)}=`,
      `${value}.${"A".repeat(43)}=`,
      `.${sig}`,
      `${value}`,
      `${value}.${sig}.x`,
      `x.${value}.${sig}`,
      `${value}.${encodeURIComponent(sig)}`,
      `${dotted}.${dsig}`,
      `${dotted}.${dsig.slice(0, -1)}`,
    ];
    expect(sig).toMatch(/^[A-Za-z0-9+/]{43}=$/); // what serializeSignedCookie writes: 44 characters, padded
    for (const c of cases) {
      const header = `n=${c}; n=other`;
      const ctx = await createInternalContext({ headers: new Headers({ cookie: header }) } as never, { options: {}, path: "/" } as never);
      const theirs = await ctx.getSignedCookie("n", SECRET);
      expect(await signedCookie(parseCookies(header), "n", SECRET), c).toBe(theirs || null);
    }
    // The cases that verify do verify (the differential is not all nulls).
    expect(await signedCookie(parseCookies(`n=${value}.${sig}`), "n", SECRET)).toBe(value);
    expect(await signedCookie(parseCookies(`n=${dotted}.${dsig}`), "n", SECRET)).toBe(dotted);
  });

  it("chunkSetCookies is Better Auth's session store chunk(): sizes, names, the request's own chunks expired", () => {
    const spec = authCookiesOf({}, { prefix: PROJECT, issuer: ISSUER, basePath: "/api/auth", cookieCacheMaxAge: 300 }).sessionData;
    for (const len of [10, 4000, 4100, 9000, 20_000, 500_000]) {
      for (const sent of ["", `${spec.name}=x`, `${spec.name}.0=a; ${spec.name}.1=b; ${spec.name}.2=c; ${spec.name}.01=d`]) {
        const value = "v".repeat(len);
        const headers = new Headers(sent ? { cookie: sent } : {});
        const set: string[] = [];
        const ctx = { headers, context: { logger: { warn() {}, debug() {} } }, setCookie: (n: string, v: string, a: object) => set.push(bcSerializeCookie(n, v, a as never)) };
        const store = createSessionStore(spec.name, spec.attributes as never, ctx as never);
        store.setCookies(store.chunk(value, spec.attributes as never));
        expect(chunkSetCookies(spec, value, parseCookies(sent)), `${len} ${sent}`).toEqual(set);
      }
    }
  });
});

/** better-call's own signature of a value (`serializeSignedCookie`), to build signed cookies the way Better Auth does. */
async function bcSerializeCookieSigned(value: string) {
  const { serializeSignedCookie } = await import("better-call");
  const c = await serializeSignedCookie("n", value, SECRET);
  const v = decodeURIComponent(c.split(";")[0]!.slice(2));
  return { sig: v.slice(v.lastIndexOf(".") + 1) };
}

describe("check 1 for cookie requests against Better Auth (differential)", () => {
  for (const secure of [true, false]) {
    it(`the session cookie the Worker takes is the one Better Auth's /token uses (${secure ? "__Secure-" : "plain"} names)`, async () => {
      const ba = await realAuth(secure ? {} : { advanced: { useSecureCookies: false } });
      const [a, b] = [await ba.session("a@example.com"), await ba.session("b@example.com")];
      const name = ba.names.sessionToken.name;
      const plain = name.replace(/^__Secure-/, "");
      const other = secure ? plain : `__Secure-${name}`;
      const av = a.jar.get(name)!;
      const bv = b.jar.get(name)!;
      const headers: Record<string, string> = {
        "A's cookie": `${name}=${av}`,
        "A's, quoted": `${name}="${av}"`,
        "A's, decoded": `${name}=${decodeURIComponent(av)}`,
        "B's first, then A's": `${name}=${bv}; ${name}=${av}`,
        "A's under the other name (a tossed cookie)": `${other}=${av}`,
        "the other name first, then B's": `${other}=${av}; ${name}=${bv}`,
        "a bad signature": `${name}=${encodeURIComponent(`${a.token}.${"A".repeat(43)}=`)}`,
        "an unpadded signature": `${name}=${av.replace(/(%3D)+$/i, "")}`,
        "the token alone": `${name}=${a.token}`,
        "B's session_data next to A's cookie": `${name}=${av}; ${ba.names.sessionData.name}=${b.jar.get(ba.names.sessionData.name)}`,
        "no session cookie": `x=1`,
      };
      const ck = authCookiesOf(secure ? {} : { useSecureCookies: false }, { prefix: PROJECT, issuer: ISSUER, basePath: "/api/auth", cookieCacheMaxAge: 300 });
      expect(ck.sessionToken.name).toBe(name);
      for (const [label, cookie] of Object.entries(headers)) {
        const worker = await signedCookie(parseCookies(cookie), ck.sessionToken.name, SECRET);
        const theirs = await ba.minted({ cookie });
        expect(worker === null ? null : ba.sidOf(worker), label).toBe(theirs);
      }
    });
  }

  it("decodeSessionData accepts what Better Auth's getCookieCache accepts, compact and JWE, and returns the content cd hashes", async () => {
    for (const strategy of ["compact", "jwe"] as const) {
      const ba = await realAuth({ strategy, version: "3" });
      const a = await ba.session("a@example.com");
      const raw = decodeURIComponent(a.jar.get(ba.names.sessionData.name)!);
      const now = Date.now();
      const d = await decodeSessionData(raw, { strategy, secret: SECRET, version: "3", now });
      expect(d).not.toBeNull();
      expect(await ba.readCache(a.header)).not.toBeNull();
      const { sessionDataDigest } = await import("../../src/refresh/cookie.ts");
      expect(await sessionDataDigest(d!)).toBe(a.cd);
      // Another version, another secret, tampered, or past its expiry: refused, as Better Auth refuses it.
      expect(await decodeSessionData(raw, { strategy, secret: SECRET, version: "4", now })).toBeNull();
      expect(await decodeSessionData(raw, { strategy, secret: `${SECRET}x`, version: "3", now })).toBeNull();
      expect(await decodeSessionData(`${raw.slice(0, -3)}AAA`, { strategy, secret: SECRET, version: "3", now })).toBeNull();
      expect(await decodeSessionData(raw, { strategy, secret: SECRET, version: "3", now: now + 301_000 })).toBeNull();
    }
  });
});

describe("the Worker's cookie transport (b7)", () => {
  let clock: Clock;
  let fake: FakeAuth;
  beforeEach(async () => {
    clock = { t: Date.now() };
    fake = await new FakeAuth(clock).init();
  });

  const settingsOf = (cc: AuthRefreshStaticSettings["cookieCache"] | null, cookie: AuthRefreshCookieSettings = {}): AuthRefreshStaticSettings => ({
    mode: "worker",
    feedMaxAgeMs: A,
    reconfirmAfterMs: 86_400_000,
    jwtTtlS: 300,
    requireSignature: false,
    apiKeyHeaders: [],
    apiKeyCustomGetter: false,
    feedRetentionMs: 3_600_000,
    cookie,
    ...(cc ? { cookieCache: cc } : {}),
  });
  const pathOf = (cc: AuthRefreshStaticSettings["cookieCache"] | null, strategy: Strategy = "compact") =>
    makePath(fake, clock, { cache: () => null, settings: settingsOf(cc === null ? null : (cc ?? { maxAge: 300, strategy, version: "1" })) });
  const req = (cookie: string | null, o: { bearer?: string; grant?: string } = {}) =>
    new Request(`${ISSUER}/api/auth/token`, { headers: { ...(cookie ? { cookie } : {}), ...(o.bearer ? { authorization: `Bearer ${o.bearer}` } : {}), ...(o.grant ? { "x-ember-grant": o.grant } : {}) } });
  /** The jar after an answer: its `Set-Cookie`s applied (an empty value or `Max-Age=0` removes). */
  const apply = (jar: Map<string, string>, set: string[]) => {
    const next = new Map(jar);
    for (const sc of set) {
      const [pair = "", ...attrs] = sc.split(";");
      const i = pair.indexOf("=");
      const [k, v] = [pair.slice(0, i), pair.slice(i + 1)];
      if (v === "" || attrs.some((a) => /max-age=0$/i.test(a.trim()))) next.delete(k);
      else next.set(k, v);
    }
    return next;
  };
  const header = (jar: Map<string, string>) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const GRANT = `__Secure-${PROJECT}.session_grant`;

  for (const strategy of ["compact", "jwe"] as const) {
    it(`a cookie request mints: the grant cookie, and session_data re-issued (${strategy}) that Better Auth reads, refresh after refresh`, async () => {
      const ba = await realAuth({ strategy });
      const a = await ba.session("a@example.com");
      const path = pathOf(undefined, strategy);
      let jar = new Map(a.jar);
      jar.set(GRANT, encodeURIComponent(await fake.grant(a.token, { cd: a.cd })));
      let last = "";
      for (let i = 0; i < 10; i++) {
        clock.t += 2_000;
        const r = await path.send(req(header(jar)), {}, undefined, undefined);
        expect(path.stats.refreshes, `refresh ${i}`).toBe(i + 1);
        const set = r.headers.getSetCookie();
        // The grant cookie, with the session cookie's attributes; `set-auth-grant` as for a bearer client.
        const g = set.find((c) => c.startsWith(`${GRANT}=`))!;
        expect(g).toMatch(new RegExp(`^${GRANT}=eg1\\.[^;]+; Max-Age=\\d+; Path=/api/auth; HttpOnly; Secure; SameSite=Lax$`));
        expect(decodeURIComponent(g.split(";")[0]!.slice(GRANT.length + 1))).toBe(r.headers.get("set-auth-grant"));
        expect(set.filter((c) => c.startsWith(ba.names.sessionData.name))).toHaveLength(1);
        jar = apply(jar, set);
        const sd = jar.get(ba.names.sessionData.name)!;
        expect(sd).not.toBe(last);
        last = sd;
        // Better Auth reads the re-issued cache, and its content is what the DO bound to the grant (`cd`).
        const cache = await ba.readCache(header(jar));
        expect(cache, `refresh ${i}`).not.toBeNull();
        expect(await cookieDigest(sd, strategy, SECRET)).toBe(a.cd);
      }
      expect(fake.calls.handle).toBe(0);
    });
  }

  it("a chunked session_data is read whole and re-issued in Better Auth's chunks", async () => {
    const ba = await realAuth();
    const a = await ba.session("long@example.com", { name: "n".repeat(6000) });
    const name = ba.names.sessionData.name;
    expect([...a.jar.keys()].filter((k) => k.startsWith(`${name}.`)).length).toBeGreaterThan(1);
    const jar = new Map(a.jar);
    jar.set(GRANT, encodeURIComponent(await fake.grant(a.token, { cd: a.cd })));
    const r = await pathOf(undefined).send(req(header(jar)), {}, undefined, undefined);
    const next = apply(jar, r.headers.getSetCookie());
    expect([...next.keys()].filter((k) => k.startsWith(`${name}.`)).length).toBeGreaterThan(1);
    expect(await ba.readCache(header(next))).not.toBeNull();
    expect(await cookieDigest(setCookieValue(r.headers.getSetCookie(), name), "compact", SECRET)).toBe(a.cd);
  });

  it("cookie-cache-missing: a cookie request without session_data takes the DO path once; the DO's answer restores it", async () => {
    const ba = await realAuth();
    const a = await ba.session("a@example.com");
    const path = pathOf(undefined);
    const grant = await fake.grant(a.token, { cd: a.cd });
    fake.answerHeaders = async () => [["x-ember-refresh", grant], ...a.set.filter((c) => c.startsWith(ba.names.sessionData.name)).map((c) => ["set-cookie", c] as [string, string])];
    const jar = new Map(a.jar);
    jar.delete(ba.names.sessionData.name);
    // Q12 off (these settings have no `getSession`): b6's decision at check 1, before any grant or key (review A of #364,
    // m3). With Q12 on, G10 decides it after check 4: a request without any grant is `no-grant`, one whose grant carries
    // no `"cc"` body `cookie-cache-missing`.
    const gsPath = makePath(fake, clock, { cache: () => null, settings: { ...settingsOf({ maxAge: 300, strategy: "compact", version: "1" }), getSession: { on: true } } });
    expect(await refresh(gsPath, req(header(jar)))).toMatchObject({ minted: false, reason: "no-grant" });
    expect(await refresh(gsPath, req(header(new Map([...jar, [GRANT, encodeURIComponent(grant)]]))))).toMatchObject({ minted: false, reason: "cookie-cache-missing" });
    const calls = fake.calls.signingKey;
    const first = await refresh(path, req(header(jar)));
    expect(first).toMatchObject({ minted: false, reason: "cookie-cache-missing" });
    expect(fake.calls.signingKey, "decided at check 1: no key fetch").toBe(calls);
    expect(path.stats.refreshFallbacks["cookie-cache-missing"]).toBe(1);
    // The DO answer carried the grant: the grant cookie goes with it, for a cookie request.
    const r = await path.send(req(header(jar)), {}, undefined, undefined);
    const restored = apply(jar, r.headers.getSetCookie());
    expect(restored.get(GRANT)).toBeDefined();
    expect((await refresh(path, req(header(restored)))).minted).toBe(true);
  });

  it("cookie-cache: a session_data whose content is not the grant's cd, or a function version, takes the DO path", async () => {
    const ba = await realAuth();
    const a = await ba.session("a@example.com");
    const jar = new Map(a.jar);
    jar.set(GRANT, encodeURIComponent(await fake.grant(a.token, { cd: "AAAAAAAAAAAAAAAAAAAAAA" })));
    expect(await refresh(pathOf(undefined), req(header(jar)))).toMatchObject({ minted: false, reason: "cookie-cache" });
    // Another session's (valid) cache next to my cookie.
    const other = await ba.session("a@example.com", { signIn: true });
    jar.set(GRANT, encodeURIComponent(await fake.grant(a.token, { cd: a.cd })));
    jar.set(ba.names.sessionData.name, other.jar.get(ba.names.sessionData.name)!);
    expect(await refresh(pathOf(undefined), req(header(jar)))).toMatchObject({ minted: false, reason: "cookie-cache" });
    // A function version: the Worker cannot tell the version, so a cookie request never mints.
    jar.set(ba.names.sessionData.name, a.jar.get(ba.names.sessionData.name)!);
    expect(await refresh(pathOf({ maxAge: 300, strategy: "compact", version: null }), req(header(jar)))).toMatchObject({ minted: false, reason: "cookie-cache" });
  });

  it("the cookie cache off: a cookie request mints without session_data and sets none", async () => {
    const ba = await realAuth({ cookieCache: false });
    const a = await ba.session("a@example.com");
    const jar = new Map(a.jar);
    expect([...jar.keys()].some((k) => k.includes("session_data"))).toBe(false);
    jar.set(GRANT, encodeURIComponent(await fake.grant(a.token)));
    const r = await pathOf(null).send(req(header(jar)), {}, undefined, undefined);
    expect(r.headers.getSetCookie().map((c) => c.split("=")[0])).toEqual([GRANT]);
  });

  it("bearer requests: session_data they carry is re-issued when it matches cd and left alone otherwise; the session cookie without it is cookie-cache-missing; no cookie, no cookie set", async () => {
    const ba = await realAuth();
    const a = await ba.session("a@example.com");
    const path = pathOf(undefined);
    const good = await fake.grant(a.token, { cd: a.cd });
    const r1 = await path.send(req(a.header, { bearer: a.token, grant: good }), {}, undefined, undefined);
    expect(path.stats.refreshes).toBe(1);
    // No grant cookie for a bearer request (its grant travels in `set-auth-grant`), the cache re-issued.
    expect(r1.headers.getSetCookie().map((c) => c.split("=")[0])).toEqual([ba.names.sessionData.name]);
    const r2 = await path.send(req(a.header, { bearer: a.token, grant: await fake.grant(a.token, { cd: "AAAAAAAAAAAAAAAAAAAAAA" }) }), {}, undefined, undefined);
    expect(path.stats.refreshes).toBe(2);
    expect(r2.headers.getSetCookie()).toEqual([]);
    const jar = new Map(a.jar);
    jar.delete(ba.names.sessionData.name);
    expect(await refresh(path, req(header(jar), { bearer: a.token, grant: good }))).toMatchObject({ reason: "cookie-cache-missing" });
    const r3 = await path.send(req(null, { bearer: a.token, grant: good }), {}, undefined, undefined);
    expect(path.stats.refreshes).toBe(3);
    expect(r3.headers.getSetCookie()).toEqual([]);
  });

  it("dont_remember: Better Auth sets no cache on /token for it, so the Worker neither needs nor re-issues one", async () => {
    const ba = await realAuth();
    await ba.session("a@example.com");
    const a = await ba.session("a@example.com", { signIn: true, rememberMe: false });
    expect(a.jar.get(ba.names.dontRememberToken.name)).toBeDefined();
    const jar = new Map(a.jar);
    jar.delete(ba.names.sessionData.name);
    // The premise: Better Auth's own `/token` for this jar sets no `session_data`.
    const theirs = await ba.auth.handler(strictSessionRequest(new Request(`${ISSUER}/api/auth/token`, { headers: { cookie: header(jar) } }), "/api/auth"));
    expect(theirs.status).toBe(200);
    expect(theirs.headers.getSetCookie().some((c) => c.startsWith(ba.names.sessionData.name))).toBe(false);
    jar.set(GRANT, encodeURIComponent(await fake.grant(a.token, { cd: a.cd })));
    const path = pathOf(undefined);
    const r = await path.send(req(header(jar)), {}, undefined, undefined);
    expect(r.headers.getSetCookie().map((c) => c.split("=")[0])).toEqual([GRANT]);
    // The grant cookie lives as long as Better Auth's own session cookie for such a session: the browser session (no
    // Max-Age), never on disk past it, since the grant carries the user's claims (b6-16).
    const attrs = (c: string) => c.split(";").slice(1).map((x) => x.trim().split("=")[0]!.toLowerCase());
    const sessionCookie = a.set.find((c) => c.startsWith(`${ba.names.sessionToken.name}=`))!;
    expect(attrs(sessionCookie)).not.toContain("max-age");
    expect(attrs(sessionCookie)).not.toContain("expires");
    const grantCookie = r.headers.getSetCookie()[0]!;
    expect(attrs(grantCookie)).toEqual(["path", "httponly", "secure", "samesite"]);
    // The same for a DO answer to such a request (here `/get-session` with a grant), and for a sign-in that sets
    // dont_remember; a remembered session's grant cookie keeps its Max-Age.
    fake.answerHeaders = async () => ({ "x-ember-refresh": await fake.grant(a.token, { cd: a.cd }) });
    const viaDo = await path.send(new Request(`${ISSUER}/api/auth/get-session`, { headers: { cookie: header(jar) } }), {}, undefined, undefined);
    expect(attrs(viaDo.headers.getSetCookie().find((c) => c.startsWith(`${GRANT}=`))!)).toEqual(["path", "httponly", "secure", "samesite"]);
    const remembered = new Map(jar);
    remembered.delete(ba.names.dontRememberToken.name);
    const kept = await path.send(new Request(`${ISSUER}/api/auth/get-session`, { headers: { cookie: header(remembered) } }), {}, undefined, undefined);
    expect(attrs(kept.headers.getSetCookie().find((c) => c.startsWith(`${GRANT}=`))!)).toContain("max-age");
    const dr = a.set.find((c) => c.startsWith(`${ba.names.dontRememberToken.name}=`))!;
    fake.answerHeaders = async () => [["x-ember-refresh", await fake.grant(a.token, { cd: a.cd })], ["set-cookie", dr]];
    const signIn = await path.send(new Request(`${ISSUER}/api/auth/get-session`, { headers: { cookie: header(remembered) } }), {}, undefined, undefined);
    expect(attrs(signIn.headers.getSetCookie().find((c) => c.startsWith(`${GRANT}=`))!)).toEqual(["path", "httponly", "secure", "samesite"]);
  });

  it("the grant cookie goes when the answer expires the session cookie, and on a reset; a grant cookie past 3,800 bytes is not set", async () => {
    const ba = await realAuth();
    const a = await ba.session("a@example.com");
    const path = pathOf(undefined);
    const out = await ba.auth.handler(new Request(`${ISSUER}/api/auth/sign-out`, { method: "POST", headers: { cookie: a.header, origin: ISSUER } }));
    const r = await path.answer(out, new Request(`${ISSUER}/api/auth/sign-out`, { method: "POST", headers: { cookie: a.header } }), {});
    expect(r.headers.getSetCookie().find((c) => c.startsWith(`${GRANT}=`))).toBe(`${GRANT}=; Max-Age=0; Path=/api/auth; HttpOnly; Secure; SameSite=Lax`);
    const reset = await path.answer(new Response(null, { headers: { "x-ember-grant-reset": "1" } }), new Request(`${ISSUER}/api/auth/update-user`, { method: "POST", headers: { cookie: a.header } }), {});
    expect(reset.headers.get("set-auth-grant")).toBe("");
    expect(reset.headers.getSetCookie()).toEqual([`${GRANT}=; Max-Age=0; Path=/api/auth; HttpOnly; Secure; SameSite=Lax`]);
    const big = await fake.grant(a.token, { cd: a.cd, p: { blob: "x".repeat(2900) } });
    expect(big.length).toBeGreaterThan(3800);
    const jar = new Map(a.jar);
    jar.set(GRANT, encodeURIComponent(big));
    const m = await path.send(req(header(jar)), {}, undefined, undefined);
    expect(m.headers.get("set-auth-grant")).toBeTruthy();
    expect(m.headers.getSetCookie().some((c) => c.startsWith(`${GRANT}=`))).toBe(false);
  });

  it("a cookie request sends its grant as x-ember-grant or as the grant cookie; the header wins", async () => {
    const ba = await realAuth();
    const a = await ba.session("a@example.com");
    const path = pathOf(undefined);
    const jar = new Map(a.jar);
    jar.set(GRANT, "garbage");
    expect(await refresh(path, req(header(jar), { grant: await fake.grant(a.token, { cd: a.cd }) }))).toMatchObject({ minted: true });
    expect(await refresh(path, req(header(jar)))).toMatchObject({ minted: false, reason: "bad-grant" });
  });

  it("cookieCache.version folded into cv: a grant from before the version changed is claims-version", async () => {
    const ba = await realAuth();
    const a = await ba.session("a@example.com");
    const jar = new Map(a.jar);
    jar.set(GRANT, encodeURIComponent(await fake.grant(a.token, { cd: a.cd })));
    // The DO's pages now carry `0:2` (claimsVersion 0, cookieCache.version "2"), past the rollout.
    fake.cv = { ...fake.cv, cv: "0:2", cvAt: clock.t - 1, cvW: 0 };
    expect(await refresh(pathOf(undefined), req(header(jar)))).toMatchObject({ minted: false, reason: "claims-version" });
  });

  it("a deploy that changes cookieCache.version, inside its rollout: bearer grants wait their turn, cookie requests renew at once (cookie-cache)", async () => {
    // Sessions and grants under version "1" (cv "0"); then the deploy: the DO's pages carry `0:2` with a rollout open
    // (an hour, this grant's turn at its middle), and the Worker's static settings read session_data under "2".
    const ba = await realAuth();
    const a = await ba.session("a@example.com");
    const g = await fake.grant(a.token, { cd: a.cd });
    fake.cv = { cv: "0:2", cvAt: clock.t - 1, cvW: 3_600_000, cv1: CV0, cvAt1: 0, cvW1: 0, cv2: null };
    const path = pathOf({ maxAge: 300, strategy: "compact", version: "2" });
    // A bearer request: its grant's turn has not come, so the Worker serves it; the old session_data it carries does
    // not decode under "2" and is left alone (never re-issued, never a fallback), as for any cd mismatch.
    const bearer = await path.send(req(header(new Map(a.jar)), { bearer: a.token, grant: g }), {}, undefined, undefined);
    expect({ status: bearer.status, cookies: bearer.headers.getSetCookie(), refreshes: path.stats.refreshes }).toEqual({ status: 200, cookies: [], refreshes: 1 });
    // A cookie request: Better Auth's own reader refuses a session_data of another version, and so does the Worker,
    // so it takes the DO path at its next refresh whatever its turn, the DO answer re-creating it under "2".
    const jar = new Map(a.jar);
    jar.set(GRANT, encodeURIComponent(g));
    expect(await refresh(path, req(header(jar)))).toMatchObject({ minted: false, reason: "cookie-cache" });
    expect(await ba.readCache(header(jar))).not.toBeNull(); // still valid under "1": the refusal is the version alone
  });
});
