// `ember.prewarm` (#243): with the real Better Auth, which answers tell the Worker whose shard to wake (`minted`), and with
// which claims. What the runtime does with them is in packages/runtime/test/prewarm.test.ts.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { defineAuth } from "../src/define.ts";
import { emberAuthLazy } from "../src/lazy.ts";
import type { Minted } from "../src/minted.ts";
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

      it("Better Auth ignores the renewal mark, and a marked renewal tells nothing; any other value is no mark", async () => {
        const { session, org, a } = await world(lazy);
        const marked = await ask(a, "/api/auth/token?renewal=1", bearer(session));
        expect(marked).toMatchObject({ status: 200, told: [] });
        const plain = await ask(a, "/api/auth/token?renewal=0&whatever=x", bearer(session));
        expect(plain.told).toEqual([[expect.objectContaining({ org }), { org: "org" }]]);
        const claims = (t: string) => { const { iat: _i, exp: _e, ...c } = JSON.parse(atob(t.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))); return c; };
        expect(claims(marked.json!.token!)).toEqual(claims(plain.json!.token!));
        // Another deployment's check of the session (remoteAuth).
        expect((await ask(a, "/api/auth/token?disableCookieCache=true", bearer(session))).told).toEqual([]);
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
    for (const bad of [true, "org", null, ["org"], { global: "org" }, { "a b": "org" }, { org: "" }, { org: 1 }]) expect(define(bad), JSON.stringify(bad)).toThrow(/ember\.prewarm/);
    for (const ok of [undefined, false, {}, { org: "org", tenant: "t" }]) expect(define(ok)).not.toThrow();
    const s = (prewarm?: unknown) => staticSettingsOfResolved({ ember: { prewarm } });
    expect(s()).not.toHaveProperty("prewarm");
    expect(s(false).prewarm).toBe(false);
    expect(sameStaticSettings(s(false), s())).toBe(false);
    expect(sameStaticSettings(s({ org: "org" }), s({ org: "org" }))).toBe(true);
  });
});
