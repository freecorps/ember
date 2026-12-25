// `ember.prewarm` (#243): with the real Better Auth, which answers tell the Worker whose shard to wake (`minted`), and with
// which claims. What the runtime does with them is in packages/runtime/test/prewarm.test.ts.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { defineAuth, resolveAuthConfig } from "../src/define.ts";
import { emberAuthLazy } from "../src/lazy.ts";
import { tellMinted, type Minted } from "../src/minted.ts";
import { sameStaticSettings, staticSettingsOfResolved } from "../src/settings.ts";
import { Client, ORIGIN, rnd } from "./helpers.ts";
import config from "./auth.config.ts";
import { auth, knownStatic, lazyAuth } from "./worker.ts";

type Told = Parameters<Minted>[];
type Handler = { fetch(request: Request, env?: Record<string, unknown>, ctx?: ExecutionContext, minted?: Minted): Promise<Response | null> };
async function ask(a: Handler, path: string, init: RequestInit = {}) {
  const told: Told = [];
  const ctx = createExecutionContext();
  const res = (await a.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers: { origin: ORIGIN, ...(init.headers as Record<string, string>) } }), env as never, ctx, (...x) => void told.push(x)))!;
  const json = (await res.json().catch(() => null)) as { token?: string } | null;
  await waitOnExecutionContext(ctx);
  return { status: res.status, json, told, headers: res.headers };
}
const bearer = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });

/** A user signed in with `lazy`'s or `auth`'s object, with an active organization. */
async function world(lazy: boolean) {
  const c = new Client();
  const h = lazy ? { "x-lazy": "1" } : {};
  const up = await c.req("/api/auth/sign-up/email", { body: { email: `pw-${rnd()}@x.com`, password: "correct horse battery staple", name: "P" }, headers: h });
  const session = up.headers.get("set-auth-token")!;
  const org = (await c.req("/api/auth/organization/create", { body: { name: "O", slug: `o-${rnd()}` }, headers: h })).json.id as string;
  return { session, org, a: (lazy ? lazyAuth : auth) as Handler };
}

/** The test config with another `ember.prewarm`, as this isolate loads it. */
const withPrewarm = (prewarm: unknown) =>
  defineAuth((e) => {
    const c = resolveAuthConfig(config, e as never) as { ember?: object };
    return { ...c, ember: { ...c.ember, prewarm } } as never;
  });

describe("ember.prewarm (#243)", () => {
  for (const lazy of [false, true]) {
    describe(lazy ? "emberAuthLazy" : "emberAuth", () => {
      it("/token and /get-session tell the claims of the JWT they hand out, once, and the answer stays whole", async () => {
        const { session, org, a } = await world(lazy);
        for (const path of ["/api/auth/token", "/api/auth/get-session"]) {
          const r = await ask(a, path, bearer(session));
          expect(r.status).toBe(200);
          expect(r.told, path).toEqual([[expect.objectContaining({ org, sid: expect.any(String) }), { org: "org" }]]);
          // Registered names are no claims of the identity.
          expect(Object.keys(r.told[0]![0])).not.toContain("sub");
          expect(path.endsWith("token") ? r.json!.token : r.headers.get("set-auth-jwt")).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
        }
      });

      it("a parameter that /token does not know changes nothing; another deployment's check of the session tells nothing", async () => {
        const { session, org, a } = await world(lazy);
        expect((await ask(a, "/api/auth/token?whatever=x", bearer(session))).told).toEqual([[expect.objectContaining({ org }), { org: "org" }]]);
        expect(await ask(a, "/api/auth/token?disableCookieCache=true", bearer(session))).toMatchObject({ status: 200, told: [] });
      });

      it("an answer that hands out no JWT tells nothing, whatever the request carries", async () => {
        const { session, a } = await world(lazy);
        const forged = `e30.${btoa(JSON.stringify({ org: "victim", sid: "s", sub: "u" })).replace(/=+$/, "")}.AAAA`;
        const none = await ask(a, "/api/auth/token");
        expect(none).toMatchObject({ status: 401, told: [] });
        const bad = await ask(a, "/api/auth/token?token=" + forged, { headers: { authorization: `Bearer ${forged}`, "set-auth-jwt": forged, "x-ember-grant": forged } });
        expect(bad).toMatchObject({ status: 401, told: [] });
        for (const path of ["/api/auth/ok", "/api/auth/jwks", "/api/auth/list-sessions"]) expect((await ask(a, path, { headers: { authorization: `Bearer ${session}`, "set-auth-jwt": forged } })).told, path).toEqual([]);
        // The session's own claims, whatever else the request says.
        const mine = await ask(a, `/api/auth/token?org=victim&token=${forged}`, { headers: { authorization: `Bearer ${session}`, "set-auth-jwt": forged, "x-ember-shard": "org:victim" } });
        expect(mine.told).toHaveLength(1);
        expect(mine.told[0]![0].org).not.toBe("victim");
      });
    });
  }

  it("prewarm: false tells nothing; a mapping is handed on as it is", async () => {
    const { session } = await world(true);
    const lazyWith = (prewarm: false | Record<string, string>) => emberAuthLazy(async () => ({ default: config }), { project: "acme", strictHashing: true, binding: "AUTH_LAZY", static: { ...knownStatic, prewarm } }) as Handler;
    expect(await ask(lazyWith(false), "/api/auth/token", bearer(session))).toMatchObject({ status: 200, told: [] });
    expect((await ask(lazyWith({ tenant: "org" }), "/api/auth/token", bearer(session))).told).toEqual([[expect.anything(), { tenant: "org" }]]);
  });

  it("the option: checked when the config is defined, in the build's settings, and a difference is seen", () => {
    const define = (prewarm: unknown) => () => defineAuth({ ember: { prewarm: prewarm as never } });
    // A kind is what the runtime reads in a shard's name: no other, or it would be accepted and never woken.
    for (const bad of [true, "org", null, ["org"], { global: "org" }, { "a b": "org" }, { "my-org": "org" }, { _org: "org" }, { ["o".repeat(65)]: "org" }, { org: "" }, { org: 1 }]) expect(define(bad), JSON.stringify(bad)).toThrow(/ember\.prewarm/);
    for (const ok of [undefined, false, {}, { org: "org", tenant: "t" }, { my_Org2: "org", ["o".repeat(64)]: "org" }]) expect(define(ok)).not.toThrow();
    const s = (prewarm?: unknown) => staticSettingsOfResolved({ ember: { prewarm } });
    // The build says what it is, the default too: settings without it are an older CLI's, and no difference.
    expect(s().prewarm).toEqual({ org: "org" });
    expect(s(false).prewarm).toBe(false);
    expect(sameStaticSettings(s(false), s())).toBe(false);
    const { prewarm: _p, ...older } = s();
    for (const x of [s(false), s(), s({ tenant: "t" })]) expect([sameStaticSettings(x, older), sameStaticSettings(older, x)]).toEqual([true, true]);
    expect(sameStaticSettings(s({ org: "org" }), s({ org: "org" }))).toBe(true);
  });

  it("settings from an older CLI, without the option: nothing is woken until this isolate has the config, then what it says", async () => {
    const { session, org } = await world(true);
    const { prewarm: _p, ...older } = knownStatic;
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const [prewarm, told] of [[false, []], [{ tenant: "org" }, [[expect.objectContaining({ org }), { tenant: "org" }]]], [undefined, [[expect.objectContaining({ org }), { org: "org" }]]]] as const) {
        const cfg = withPrewarm(prewarm);
        const a = emberAuthLazy(async () => ({ default: cfg }), { project: "acme", strictHashing: true, binding: "AUTH_LAZY", static: older });
        expect(await ask(a as Handler, "/api/auth/token", bearer(session))).toMatchObject({ status: 200, told: [] });
        expect(a.loaded()).toBe(false);
        await a.load();
        expect((await ask(a as Handler, "/api/auth/token", bearer(session))).told, JSON.stringify(prewarm)).toEqual(told);
      }
      expect(said).not.toHaveBeenCalled();
    } finally {
      said.mockRestore();
    }
  });

  it("the config this isolate loaded decides, not the build's settings", async () => {
    const { session } = await world(true);
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cfg = withPrewarm(false);
    const a = emberAuthLazy(async () => ({ default: cfg }), { project: "acme", strictHashing: true, binding: "AUTH_LAZY", static: knownStatic });
    expect((await ask(a as Handler, "/api/auth/token", bearer(session))).told).toHaveLength(1);
    await a.load();
    expect((await ask(a as Handler, "/api/auth/token", bearer(session))).told).toEqual([]);
    expect(said).toHaveBeenCalledOnce();
    said.mockRestore();
  });

  it("the answer does not wait for its body, nor for anything after it: a body that never ends", async () => {
    for (const [a, binding] of [[auth, "AUTH"], [lazyAuth, "AUTH_LAZY"]] as const) {
      const endless = () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"token":"')) }), { headers: { "content-type": "application/json", "set-cookie": "a=1" } });
      const object = new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : async () => endless()) });
      const ns = { idFromName: (n: string) => n, get: () => object, getByName: () => object };
      const waits: Promise<unknown>[] = [];
      const told: unknown[] = [];
      const res = (await a.fetch(new Request(`${ORIGIN}/api/auth/token`, { headers: { origin: ORIGIN, authorization: "Bearer abcdefgh12345678" } }), { ...env, [binding]: ns } as never, { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never, (...x) => void told.push(x)))!;
      expect([res.status, res.headers.get("set-cookie"), waits.length, told]).toEqual([200, "a=1", 1, []]);
    }
  });
});

describe("tellMinted (#243)", () => {
  const JWT = `e30.${btoa(JSON.stringify({ org: "o1" })).replace(/=+$/, "")}.AAAA`;
  const answer = (init: ResponseInit = {}) => Response.json({ token: JWT }, init);
  /** What is told, once everything it left to `ctx.waitUntil` and to the microtasks is over. */
  async function told(o: { path?: string; response?: Response; ctx?: unknown; minted?: Minted } = {}) {
    const out: unknown[] = [];
    const waits: Promise<unknown>[] = [];
    const ctx = "ctx" in o ? o.ctx : { waitUntil: (p: Promise<unknown>) => void waits.push(p) };
    tellMinted(new Request(`${ORIGIN}/api/auth${o.path ?? "/token"}`), o.response ?? answer(), "/api/auth", { org: "org" }, ctx as never, o.minted ?? ((...x) => void out.push(x)));
    await Promise.all(waits);
    await new Promise((ok) => setTimeout(ok, 0));
    return out;
  }

  it("only a 200 of a route that hands out a JWT", async () => {
    expect(await told()).toEqual([[{ org: "o1" }, { org: "org" }]]);
    for (const status of [201, 401, 500]) expect(await told({ response: answer({ status }) }), String(status)).toEqual([]);
    // Any other route's body may have a `token` of its own: a session's, or an app's.
    for (const path of ["/verify-email", "/one-time-token/generate", "/token/x", "/get-session"]) expect(await told({ path }), path).toEqual([]);
  });

  it("without a `waitUntil` nothing is read or told", async () => {
    for (const ctx of [undefined, null, {}]) {
      const response = answer();
      expect(await told({ ctx, response })).toEqual([]);
      expect(response.bodyUsed).toBe(false);
    }
  });

  it("never throws, whatever fails: the answer goes out with its cookies", async () => {
    const over = { waitUntil: () => { throw new Error("the request is over"); } };
    const response = answer({ headers: { "set-cookie": "a=1" } });
    await expect(told({ ctx: over, response })).resolves.toBeDefined();
    expect([await response.json(), response.headers.get("set-cookie")]).toEqual([{ token: JWT }, "a=1"]);
    const read = answer();
    await read.text();
    await expect(told({ response: read })).resolves.toEqual([]);
    await expect(told({ minted: () => { throw new Error("no"); } })).resolves.toEqual([]);
  });
});
