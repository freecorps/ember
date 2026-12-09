/**
 * Q12's core test (docs/design/get-session-worker.md §7, "Differential against Better Auth"): the same request goes to
 * Better Auth's `/get-session` (`?disableCookieCache=true`, the Auth DO's view) and to the Worker path, with the grant
 * the DO issued on the previous answer. Compared: the body byte for byte; the header set; each cookie set or expired,
 * `session_data`'s content decoded (minus `updatedAt` and expiries); the JWT modulo `iat`/`exp`. Shapes and plugins
 * as the note lists them; each excluded configuration ends at the DO, one plain call.
 */
import { expo } from "@better-auth/expo";
import { createAuthMiddleware } from "better-auth/api";
import { admin, anonymous, captcha, customSession, emailOTP, lastLoginMethod, multiSession, oneTimeToken, organization, phoneNumber, twoFactor, username } from "better-auth/plugins";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { describe, expect, it } from "vitest";
import { decodeSessionData, sessionDataDigest } from "../../src/refresh/cookie.ts";
import { resolvedGetSessionOffReason } from "../../src/refresh/body-version.ts";
import { openBody } from "../../src/refresh/body.ts";
import { openGrant } from "../../src/refresh/grant.ts";
import { BASE, cookieHeader, jarOf, turnstileVerified, world, type CacheMode, type World, type WorldOptions } from "./get-session-world.ts";
import { ISSUER, makePath, SECRET } from "./refresh-fake-do.ts";

const GET_SESSION = `${ISSUER}${BASE}/get-session`;

type Sent = { headers: Record<string, string>; via: "header" | "cookie" };

/** The Worker's answer to the request with `grant`, and Better Auth's to the same request; what the path decided. */
async function both(w: World, sent: Sent, grant: string) {
  const headers = { ...sent.headers };
  if (sent.via === "header") headers["x-ember-grant"] = grant;
  else headers.cookie = [headers.cookie, `${grantCookie(w)}=${encodeURIComponent(grant)}`].filter(Boolean).join("; ");
  const before = structuredClone(w.path.stats);
  const handled = w.fake.calls.handle;
  const worker = await w.path.send(new Request(GET_SESSION, { headers }), {}, undefined, undefined);
  const reason = (Object.keys(w.path.stats.getSessionFallbacks) as Array<keyof typeof before.getSessionFallbacks>).find((k) => w.path.stats.getSessionFallbacks[k] > before.getSessionFallbacks[k]) ?? null;
  const served = w.path.stats.getSessions > before.getSessions;
  const { r: ba } = await w.ba("/get-session", sent.headers, "?disableCookieCache=true");
  return { worker, ba, served, reason, doCalls: w.fake.calls.handle - handled };
}

const grantCookie = (w: World) => `${w.names.sessionToken.name.startsWith("__Secure-") ? "__Secure-" : ""}acme.session_grant`;

/** Cookies a response sets or expires, by name (the grant cookie aside), `session_data` chunks joined and decoded. */
async function cookiesOf(w: World, r: Response) {
  const out: Record<string, string> = {};
  const sd = w.names.sessionData.name;
  const chunks: Array<[string, string]> = [];
  for (const c of r.headers.getSetCookie()) {
    const p = c.split(";")[0]!;
    const name = p.slice(0, p.indexOf("="));
    if (name === grantCookie(w)) continue;
    const expired = /max-age=0/i.test(c);
    if (name === sd || name.startsWith(`${sd}.`)) {
      if (expired) out[name] = "expired";
      else chunks.push([name, p.slice(p.indexOf("=") + 1)]);
      continue;
    }
    out[name] = expired ? "expired" : "set";
  }
  if (chunks.length) {
    const value = chunks.length === 1 && chunks[0]![0] === sd ? chunks[0]![1] : chunks.sort(([a], [b]) => Number(a.split(".").pop()) - Number(b.split(".").pop())).map(([, v]) => v).join("");
    const strategy = w.settings.cookieCache!.strategy;
    const data = await decodeSessionData(decodeURIComponent(value), { strategy, secret: SECRET, version: w.settings.cookieCache!.version ?? "1", now: Date.now() });
    out[sd] = data ? JSON.stringify([data.session, data.user, data.version]) : "undecodable";
    out[`${sd}#chunks`] = String(chunks.length);
  }
  return out;
}

const JWT_DROP = ["iat", "exp", "nbf", "jti"];
const jwtOf = (r: Response) => {
  const j = r.headers.get("set-auth-jwt");
  if (!j) return null;
  const p = { ...decodeJwt(j) } as Record<string, unknown>;
  for (const k of JWT_DROP) delete p[k];
  return { alg: decodeProtectedHeader(j).alg, p };
};
const IGNORED_HEADERS = new Set(["set-cookie", "set-auth-grant", "content-length"]);
const headerSet = (r: Response) => [...new Set([...r.headers.keys()].filter((k) => !IGNORED_HEADERS.has(k)))].sort();

/** Asserts the Worker served the request with Better Auth's answer, and answers the Worker's grant. */
async function expectSame(w: World, sent: Sent, grant: string, label: string) {
  const { worker, ba, served, reason, doCalls } = await both(w, sent, grant);
  expect({ served, reason, doCalls }, label).toEqual({ served: true, reason: null, doCalls: 0 });
  expect(worker.status, label).toBe(ba.status);
  const [wt, bt] = [await worker.clone().text(), await ba.clone().text()];
  expect(wt, label).toBe(bt);
  expect(headerSet(worker), label).toEqual(headerSet(ba));
  for (const h of headerSet(ba)) if (h !== "set-auth-jwt") expect(worker.headers.get(h), `${label}: ${h}`).toBe(ba.headers.get(h));
  expect(jwtOf(worker), label).toEqual(jwtOf(ba));
  const baCookies = await cookiesOf(w, ba);
  // The one stated difference (§1.3, D-b18): a bearer request without the session cookie gets no `session_data`.
  if (sent.via === "header" && !(sent.headers.cookie ?? "").includes(`${w.names.sessionToken.name}=`)) {
    for (const k of Object.keys(baCookies)) if (k.startsWith(w.names.sessionData.name) && baCookies[k] !== "expired") delete baCookies[k];
  }
  expect(await cookiesOf(w, worker), label).toEqual(baCookies);
  return { worker, ba, grant: worker.headers.get("set-auth-grant")! };
}

/** A signed-in session, then the DO's `/get-session` answer for `sent` and the grant it issued. */
async function seeded(w: World, sent: (s: Awaited<ReturnType<World["session"]>>) => Sent, o: { email?: string; signUp?: Parameters<World["session"]>[1] | undefined; route?: "/get-session" | "/token" | undefined } = {}) {
  const s = await w.session(o.email ?? "a@example.com", o.signUp);
  const req = sent(s);
  const route = o.route ?? "/get-session";
  const { r, cap } = await w.ba(route, req.headers, route === "/get-session" ? "?disableCookieCache=true" : "");
  expect(r.status).toBe(200);
  expect(cap).not.toBeNull();
  const { grant, bk } = await w.grantFor(route, r, cap!, s.token);
  return { s, req, grant, bk };
}

const bearer = (s: { bearer: string }): Sent => ({ headers: { authorization: `Bearer ${s.bearer}` }, via: "header" });
const cookie = (s: { jar: Map<string, string> }): Sent => ({ headers: { cookie: cookieHeader(s.jar), origin: ISSUER }, via: "cookie" });
const bearerWithCookies = (s: { bearer: string; jar: Map<string, string> }): Sent => ({ headers: { authorization: `Bearer ${s.bearer}`, cookie: cookieHeader(s.jar) }, via: "header" });

const CACHES: CacheMode[] = ["compact", "jwe", "off"];
const SHAPES = [
  ["bearer", bearer],
  ["cookie", cookie],
  ["bearer plus cookies", bearerWithCookies],
] as const;

/** Each shape, twice (the second request carries the grant the Worker issued), in world `o`. */
async function servedLikeBetterAuth(o: WorldOptions, label: string, signUp?: Parameters<World["session"]>[1], route?: "/get-session" | "/token") {
  for (const [name, shape] of SHAPES) {
    const w = await world(o);
    const { req, grant, bk } = await seeded(w, shape, { signUp, route });
    expect(bk, `${label} ${name}`).not.toBeNull();
    const first = await expectSame(w, req, grant, `${label} ${name}`);
    await expectSame(w, req, first.grant, `${label} ${name}, again`);
  }
}

/** One `/get-session` the Worker leaves to the DO: its reason and DO calls. */
async function fallsBack(w: World, sent: Sent, grant: string) {
  const { reason, served, doCalls } = await both(w, sent, grant);
  return { reason, served, doCalls };
}

describe("/get-session: the Worker answers what Better Auth answers (differential)", () => {
  for (const cache of CACHES) {
    describe(`cookie cache ${cache}`, () => {
      for (const [name, shape] of SHAPES) {
        it(name, async () => {
          const w = await world({ cache });
          const { req, grant, bk } = await seeded(w, shape);
          expect(bk).toBe(cache === "off" ? "out" : "cc");
          // Twice: the second request carries the grant the Worker issued.
          const first = await expectSame(w, req, grant, `${cache} ${name}`);
          await expectSame(w, req, first.grant, `${cache} ${name}, again`);
        });
      }

      it("a grant issued by /token", () => servedLikeBetterAuth({ cache }, `${cache} /token`, undefined, "/token"));

      it("dont_remember, on a cookie request and on a bearer request with cookies: no session_data, as Better Auth", async () => {
        for (const shape of [cookie, bearerWithCookies]) {
          const w = await world({ cache });
          await w.session("a@example.com");
          const { req, grant, bk } = await seeded(w, shape, { signUp: { signIn: true, rememberMe: false } });
          // Better Auth sets no session_data for it: the body is the answer's.
          expect(bk).toBe("out");
          const first = await expectSame(w, req, grant, `${cache} dont_remember`);
          await expectSame(w, req, first.grant, `${cache} dont_remember, again`);
        }
      });
    });
  }

  for (const cache of ["compact", "jwe"] as const) {
    it(`${cache}: a chunked session_data (a large user) is created in Better Auth's chunks`, async () => {
      // A column outside the claims (`p` stays small); `b` deflates it.
      const w = await world({ cache, config: { user: { additionalFields: { bio: { type: "string", required: false } } } } });
      const { req, grant, bk } = await seeded(w, cookie, { signUp: { extra: { bio: "lorem ipsum ".repeat(600) } } });
      expect(bk).toBe("cc");
      const { worker } = await expectSame(w, req, grant, "chunked");
      const sd = w.names.sessionData.name;
      expect(worker.headers.getSetCookie().filter((c) => c.startsWith(`${sd}.`)).length).toBeGreaterThan(1);
    });
  }

  it("a body past 3,800 bytes is left out: the grant keeps its cookie, and /get-session takes the DO (no-body)", async () => {
    const w = await world({ config: { user: { additionalFields: { bio: { type: "string", required: false } } } } });
    // Random text does not deflate.
    const bio = Array.from(crypto.getRandomValues(new Uint8Array(3000)), (b) => b.toString(36)).join("");
    const { req, grant, bk } = await seeded(w, cookie, { signUp: { extra: { bio } } });
    expect(bk).toBeNull();
    expect(grant.length).toBeLessThanOrEqual(3800);
    expect(await fallsBack(w, req, grant)).toEqual({ reason: "no-body", served: false, doCalls: 1 });
  });

  it("the cookie cache off: a stale session_data the request carries is expired, chunks included, as Better Auth", async () => {
    const w = await world({ cache: "off" });
    const { s, grant } = await seeded(w, cookie);
    const sd = w.names.sessionData.name;
    for (const extra of [{ [sd]: "stale" }, { [`${sd}.0`]: "st", [`${sd}.1`]: "ale" }]) {
      const jar = new Map([...s.jar, ...Object.entries(extra)]);
      const { worker } = await expectSame(w, cookie({ jar }), grant, "stale session_data");
      expect(worker.headers.getSetCookie().filter((c) => c.startsWith(sd) && /max-age=0/i.test(c)).length).toBe(Object.keys(extra).length);
      await expectSame(w, bearerWithCookies({ bearer: s.bearer, jar }), grant, "stale session_data, bearer");
    }
  });

  it("a slide due, and updateAge 0: both end at Better Auth (the DO's answer is the Worker's)", async () => {
    const w = await world({ config: { session: { updateAge: 0 } } });
    const { req, grant } = await seeded(w, cookie);
    expect(await fallsBack(w, req, grant)).toEqual({ reason: "slide-due", served: false, doCalls: 1 });
    const w2 = await world({ config: { session: { updateAge: 3600 } } });
    const s2 = await seeded(w2, bearer);
    w2.clock.t += 3_601_000;
    w2.fake.clock.t = w2.clock.t;
    expect((await fallsBack(w2, s2.req, s2.grant)).reason).toBe("slide-due");
  });

  it("an expired session: the DO answers (null, and the delete)", async () => {
    const w = await world();
    const { req, s } = await seeded(w, cookie);
    const { r, cap } = await w.ba("/get-session", req.headers, "?disableCookieCache=true");
    const { grant } = await w.grantFor("/get-session", r, cap!, s.token, { exp: Date.now() - 1 });
    expect(await fallsBack(w, req, grant)).toEqual({ reason: "expired", served: false, doCalls: 1 });
  });

  it("returned: false fields (session, user, a plugin's session field) and ember.hiddenUserFields", async () => {
    const hiddenPlugin = {
      id: "hidden-field",
      schema: { session: { fields: { pluginSecret: { type: "string", required: false, returned: false, defaultValue: "plugin-secret" } } } },
    };
    const config = {
      session: { additionalFields: { secretNote: { type: "string", required: false, returned: false, defaultValue: "session-secret" }, shownNote: { type: "string", required: false, defaultValue: "shown" } } },
      user: { additionalFields: { hiddenScore: { type: "number", required: false, returned: false, defaultValue: 7 }, phone: { type: "string", required: false, defaultValue: "+1 555" } } },
      plugins: [hiddenPlugin],
      ember: { hiddenUserFields: ["phone"] },
      // The plugin field has a value in the row (a defaultValue alone is not written): `h` is exercised (review A of #364, m1).
      databaseHooks: { session: { create: { before: async (s: Record<string, unknown>) => ({ data: { ...s, pluginSecret: "plugin-secret" } }) } } },
    };
    for (const cache of CACHES) await servedLikeBetterAuth({ config, cache }, `${cache} hidden fields`);
    // The body drops what Better Auth's answer drops; the cc body keeps the plugin field for session_data (`h`).
    const w = await world({ config });
    const { req, grant, s } = await seeded(w, cookie);
    const { worker } = await expectSame(w, req, grant, "hidden");
    const body = (await worker.json()) as { session: Record<string, unknown>; user: Record<string, unknown> };
    expect(Object.keys(body.session)).not.toContain("secretNote");
    expect(Object.keys(body.session)).not.toContain("pluginSecret");
    expect(body.session.shownNote).toBe("shown");
    expect(Object.keys(body.user)).not.toContain("hiddenScore");
    expect(body.user.phone).toBe("+1 555");
    // The row holds the plugin field, and Better Auth 1.7.28 still sets none in session_data: `findSession` applies
    // `parseSessionOutput` (every `returned: false` field, plugins' included) before `setCookieCache`, on `/get-session`
    // and `/token` alike. So the cc body's `h` is empty, and the answers above are compared with the field populated.
    // A Better Auth that starts carrying it in session_data fails here, and then `h` is compared end to end.
    const row = w.store.sql.exec(`SELECT "pluginSecret" FROM "session" WHERE "token" = ?`, s.token).toArray()[0];
    expect(row).toEqual({ pluginSecret: "plugin-secret" });
    const g = (await openGrant(grant, () => w.fake.subkeys.grant))!.payload;
    const b = (await openBody(w.fake.subkeys.body, { sid: g.sid, th: g.th }, g.b!))!;
    expect({ k: b.k, h: b.h, has: "pluginSecret" in b.s }).toEqual({ k: "cc", h: [], has: false });
  });

  it("the claims are the issuing route's (§1.3): a claims reading a returned: false field", async () => {
    const hiddenPlugin = { id: "hidden-field", schema: { session: { fields: { pluginSecret: { type: "string", required: false, returned: false, defaultValue: "plugin-secret" } } } } };
    const config = {
      session: { additionalFields: { secretNote: { type: "string", required: false, returned: false, defaultValue: "session-secret" } } },
      plugins: [hiddenPlugin],
      ember: { claims: (s: { session: Record<string, unknown> }) => ({ note: s.session.secretNote ?? null, plugin: s.session.pluginSecret ?? null }) },
    };
    // Issued by `/get-session`: Better Auth's `/get-session` claims.
    await servedLikeBetterAuth({ config }, "claims, /get-session grant");
    // Issued by `/token`: Better Auth's `/token` claims, whatever `/get-session`'s are.
    const w = await world({ config });
    const { req, grant } = await seeded(w, bearer, { route: "/token" });
    const { worker, ba } = await both(w, req, grant);
    expect(await worker.clone().text()).toBe(await ba.clone().text());
    const { r: token } = await w.ba("/token", req.headers);
    const tokenClaims = decodeJwt(((await token.json()) as { token: string }).token) as Record<string, unknown>;
    for (const k of JWT_DROP) delete tokenClaims[k];
    expect(jwtOf(worker)!.p).toEqual(tokenClaims);
  });
});

const noop = () => createAuthMiddleware(async () => undefined);

describe("/get-session with plugins (differential)", () => {
  const SERVED: Record<string, unknown[]> = {
    "multi-session": [multiSession()],
    "one-time-token": [oneTimeToken()],
    "last-login-method": [lastLoginMethod()],
    expo: [expo()],
    "captcha, default endpoints": [captcha({ provider: "cloudflare-turnstile", secretKey: "s" })],
    anonymous: [anonymous()],
    "two-factor": [twoFactor()],
    username: [username()],
    "email-otp": [emailOTP({ sendVerificationOTP: async () => undefined })],
    "phone-number": [phoneNumber({ sendOTP: () => undefined })],
    organization: [organization()],
    admin: [admin()],
  };
  for (const [name, plugins] of Object.entries(SERVED)) {
    it(`${name}: served, identical (jwt and bearer are Ember's own)`, () =>
      turnstileVerified(async () => {
        const config = { plugins };
        const w = await world({ config });
        expect(w.settings.getSession).toEqual({ on: true });
        for (const cache of CACHES) await servedLikeBetterAuth({ config, cache }, `${name} ${cache}`);
      }));
  }

  it("all of them at once (admin's impersonatedBy and organization's activeOrganizationId on the session)", () =>
    turnstileVerified(async () => {
    const config = { plugins: Object.values(SERVED).flat() };
    await servedLikeBetterAuth({ config }, "all plugins");
    const w = await world({ config });
    // The Auth DO's boot check (review A of #364, B2): no official plugin's init disables /get-session or changes its
    // output schema, so none turns Q12 off at the DO.
    expect(resolvedGetSessionOffReason(w.ctx.options, w.options)).toBeNull();
    const { req, grant } = await seeded(w, cookie);
    const { worker } = await expectSame(w, req, grant, "all plugins");
    const body = (await worker.json()) as { session: Record<string, unknown> };
    expect(body.session).toHaveProperty("impersonatedBy");
    expect(body.session).toHaveProperty("activeOrganizationId");
    }));

  it("multi-session: a switch to another session is token-mismatch (the DO answers)", async () => {
    const w = await world({ config: { plugins: [multiSession()] } });
    const a = await w.session("a@example.com");
    const b = await w.session("b@example.com");
    // One browser: both sessions' cookies, B active.
    const jar = new Map([...a.jar, ...b.jar]);
    const multi = (s: typeof a) => `${w.names.sessionToken.name}_multi-${s.token.toLowerCase()}`;
    jar.set(multi(a), a.jar.get(w.names.sessionToken.name)!);
    jar.set(multi(b), b.jar.get(w.names.sessionToken.name)!);
    const { r, cap } = await w.ba("/get-session", { cookie: cookieHeader(jar) }, "?disableCookieCache=true");
    const { grant } = await w.grantFor("/get-session", r, cap!, b.token);
    expect((await both(w, cookie({ jar }), grant)).served).toBe(true);
    const set = await w.post("/multi-session/set-active", { sessionToken: a.token }, { cookie: cookieHeader(jar) });
    expect(set.status).toBe(200);
    jarOf(set.headers.getSetCookie(), jar);
    expect(await fallsBack(w, cookie({ jar }), grant)).toEqual({ reason: "token-mismatch", served: false, doCalls: 1 });
  });

  it("app hooks with getSession: true: served (the hooks run only on DO answers)", async () => {
    const config = { hooks: { before: noop(), after: noop() } };
    const w = await world({ config, refresh: { getSession: true } });
    expect(w.settings.getSession).toEqual({ on: true, hooks: ["hooks.before", "hooks.after"] });
    await servedLikeBetterAuth({ config, refresh: { getSession: true } }, "hooks, opt-in");
  });
});

describe("/get-session: each configuration that turns the Worker path off is one plain DO call", () => {
  const OFF: Record<string, WorldOptions> = {
    "getSession: false": { refresh: { getSession: false } },
    'disabledPaths: ["/get-session"]': { config: { disabledPaths: ["/get-session"] } },
    customSession: { config: { plugins: [customSession(async (s) => s)] } },
    "a plugin's /get-session after-hook": { config: { plugins: [{ id: "decorate", hooks: { after: [{ matcher: (c: { path?: string }) => c.path === "/get-session", handler: noop() }] } }] } },
    "a plugin onRequest outside the audited list": { config: { plugins: [{ id: "gate", onRequest: async () => undefined }] } },
    "a plugin onResponse": { config: { plugins: [{ id: "tap", onResponse: async () => undefined }] } },
    "a plugin middleware on /**": { config: { plugins: [{ id: "mw", middlewares: [{ path: "/**", middleware: noop() }] }] } },
    'captcha on ["/get-session"]': { config: { plugins: [captcha({ provider: "cloudflare-turnstile", secretKey: "s", endpoints: ["/get-session"] })] } },
    'captcha on ["/*"]': { config: { plugins: [captcha({ provider: "cloudflare-turnstile", secretKey: "s", endpoints: ["/*"] })] } },
    "app hooks without getSession: true": { config: { hooks: { after: noop() } } },
    deferSessionRefresh: { config: { session: { deferSessionRefresh: true } } },
    storeAccountCookie: { config: { account: { storeAccountCookie: true } } },
    "a function cookieCache.version": { config: { session: { cookieCache: { version: () => "2" } } } },
    "a customRules key: exact": { config: { rateLimit: { customRules: { "/get-session": { window: 10, max: 5 } } } } },
    "a customRules key: glob": { config: { rateLimit: { customRules: { "/get-*": { window: 10, max: 5 } } } } },
    "a customRules key: function": { config: { rateLimit: { customRules: { "/get-session": async () => ({ window: 10, max: 5 }) } } } },
  };
  for (const [name, o] of Object.entries(OFF)) {
    it(name, async () => {
      const w = await world(o);
      expect(w.settings.getSession?.on, name).toBe(false);
      expect(w.settings.getSession?.why, name).toEqual(expect.any(String));
      const s = await w.session("a@example.com");
      const grant = await w.fake.grant(s.token, { b: "x", bk: "cc" });
      for (const shape of SHAPES.map(([, f]) => f)) {
        const before = w.fake.handled.length;
        expect(await fallsBack(w, shape(s), grant), name).toEqual({ reason: "off", served: false, doCalls: 1 });
        expect(w.fake.handled.slice(before)).toEqual([{ refresh: false }]);
      }
      // No body is issued while the path is off, and the claims version carries no `~b`.
      const { r, cap } = await w.ba("/get-session", bearer(s).headers, "?disableCookieCache=true");
      if (r.status === 200 && cap) expect((await w.grantFor("/get-session", r, cap, s.token)).bk).toBeNull();
    });
  }
});

describe("G10 and a cookieCache.version change (§1.3, §1.6)", () => {
  const sessionDataOf = (w: World, r: Response) => {
    const sd = w.names.sessionData.name;
    const parts = pairsOf(r.headers.getSetCookie()).filter(([k]) => k === sd || k.startsWith(`${sd}.`));
    return parts.length ? decodeURIComponent(parts.map(([, v]) => v).join("")) : null;
  };
  const pairsOf = (set: string[]) => set.filter((c) => !/max-age=0/i.test(c)).map((c) => c.split(";")[0]!).map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)] as const);
  const cdOf = async (w: World, grant: string) => (await openGrant(grant, () => w.fake.subkeys.grant))!.payload.cd;

  it("G10: a cookie /token without session_data is served from a cc b, which creates it (Better Auth reads it); without b, cookie-cache-missing", async () => {
    const w = await world();
    const { s, grant } = await seeded(w, cookie);
    const jar = new Map(s.jar);
    jar.delete(w.names.sessionData.name);
    jar.set(grantCookie(w), encodeURIComponent(grant));
    const before = structuredClone(w.path.stats);
    const r = await w.path.send(new Request(`${ISSUER}${BASE}/token`, { headers: { cookie: cookieHeader(jar) } }), {}, undefined, undefined);
    expect(w.path.stats.refreshes).toBe(before.refreshes + 1);
    expect(w.fake.calls.handle).toBe(0);
    const value = sessionDataOf(w, r)!;
    const data = (await decodeSessionData(value, { strategy: "compact", secret: SECRET, version: "1", now: Date.now() }))!;
    expect(await sessionDataDigest(data)).toBe(await cdOf(w, grant));
    // Better Auth's own reader takes it: its cookie-cache answer is the session's.
    const next = jarOf(r.headers.getSetCookie(), new Map(jar));
    const { r: cached } = await w.ba("/get-session", { cookie: cookieHeader(next) });
    expect(((await cached.json()) as { session: { id: string } }).session.id).toBe(data.session.id);
    // A grant without b: the DO, once.
    jar.set(grantCookie(w), encodeURIComponent(await w.fake.grant(s.token, { sid: data.session.id as string, sub: data.user.id as string })));
    const missing = await w.path.send(new Request(`${ISSUER}${BASE}/token`, { headers: { cookie: cookieHeader(jar) } }), {}, undefined, undefined);
    expect(missing.status).toBe(200);
    expect(w.path.stats.refreshFallbacks["cookie-cache-missing"]).toBe(before.refreshFallbacks["cookie-cache-missing"] + 1);
    expect(w.fake.calls.handle).toBe(1);
  });

  it("during a version change, the session_data created carries b.v and digests to cd", async () => {
    const w = await world({ config: { session: { cookieCache: { version: "1" } } } });
    const { req, grant } = await seeded(w, cookie);
    // A Worker built from the new config (version "2"), the grant's turn not come.
    const path = makePath(w.fake, w.clock, { settings: { ...w.settings, cookieCache: { ...w.settings.cookieCache!, version: "2" } } });
    const r = await path.send(new Request(GET_SESSION, { headers: { ...req.headers, cookie: `${req.headers.cookie}; ${grantCookie(w)}=${encodeURIComponent(grant)}` } }), {}, undefined, undefined);
    expect(path.stats.getSessions).toBe(1);
    const data = (await decodeSessionData(sessionDataOf(w, r)!, { strategy: "compact", secret: SECRET, version: "1", now: Date.now() }))!;
    expect(data.version).toBe("1");
    expect(await sessionDataDigest(data)).toBe(await cdOf(w, grant));
  });
});
