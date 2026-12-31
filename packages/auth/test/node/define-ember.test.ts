/**
 * `defineAuth`'s `ember.passwordRules` / `ember.hiddenUserFields` / `ember.fetchTimeoutMs`: validation, static settings,
 * the hidden rule; and the genericOAuth plugin as `resolveAuthOptions` hands it to Better Auth (`generic-oauth.ts`).
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { BetterAuthPlugin } from "better-auth";
import { organization } from "better-auth/plugins";
import { authReplicaSpec, authStaticSettings, authTablesManifest, defineAuth, userJournalDDL } from "../../src/index.ts";
import { sameStaticSettings } from "../../src/settings.ts";
import { authTokenNotes, codegenOptions } from "../../src/codegen.ts";
import { schemaDDL } from "../../src/ddl.ts";
import { resolveAuthConfig } from "../../src/define.ts";
import { resolveAuthOptions, sessionFromRow, strictSessionRequest, withoutCachedSession, signsIn, withoutSession } from "../../src/options.ts";

const secretPlugin = { id: "vault", schema: { user: { fields: { vaultSecret: { type: "string", required: false } } } } } as unknown as BetterAuthPlugin;
const bad = (ember: unknown) => () => defineAuth({ emailAndPassword: { enabled: true }, ember: ember as never });

describe("defineAuth: ember.passwordRules", () => {
  it("accepts rules by email, username, phoneNumber and session, with keyField", () => {
    expect(() =>
      defineAuth({
        ember: {
          passwordRules: {
            "/a": { hash: ["password"] },
            "/b": { verify: { field: "secret", by: "email", keyField: "login" } },
            "/c": { hash: ["newPassword"], verify: { field: "current", by: "session" } },
            "/d": { verify: { field: "pin", by: "username" } },
            "/e": { verify: { field: "pin", by: "phoneNumber" } },
          },
        },
      }),
    ).not.toThrow();
  });

  it("refuses malformed rules with a message naming the entry", () => {
    expect(bad({ passwordRules: [] })).toThrow(/ember\.passwordRules: must be an object of rules by endpoint path/);
    expect(bad({ passwordRules: { "my/sign-in": { hash: ["password"] } } })).toThrow(/rule "my\/sign-in": the key is the endpoint path relative to basePath and starts with "\/"/);
    expect(bad({ passwordRules: { "/x": {} } })).toThrow(/rule "\/x" needs hash and\/or verify/);
    expect(bad({ passwordRules: { "/x": { hash: "password" } } })).toThrow(/rule "\/x": hash must be an array of body field names/);
    expect(bad({ passwordRules: { "/x": { verify: { field: "password", by: "nickname" } } } })).toThrow(/verify\.by must be one of "email", "username", "phoneNumber", "session" \(got "nickname"\)/);
    expect(bad({ passwordRules: { "/x": { verify: { by: "email" } } } })).toThrow(/verify\.field must be the body field holding the password/);
    expect(bad({ passwordRules: { "/x": { verify: { field: "p", by: "email", key: "login" } } } })).toThrow(/verify has an unknown key "key"/);
    expect(bad({ passwordRules: { "/x": { hash: ["p"], check: true } } })).toThrow(/unknown key "check"/);
  });

  it("travels in the static settings (what the CLI embeds) and takes part in the build/runtime comparison", () => {
    const rules = { "/vault/unlock": { verify: { field: "secret", by: "email" as const } } };
    const s = authStaticSettings(defineAuth({ emailAndPassword: { enabled: true }, ember: { passwordRules: rules } }))!;
    expect(s.worker).toEqual({ hasher: "default", passwordRules: rules, rateLimit: null });
    const without = authStaticSettings(defineAuth({ emailAndPassword: { enabled: true } }))!;
    expect(without.worker).toEqual({ hasher: "default", rateLimit: null });
    expect(sameStaticSettings(s, without)).toBe(false);
  });
});

describe("ember.jwtTtl and how long a revocation is remembered", () => {
  it("codegen warns where a token may outlive it: past 24 hours less a minute, or no duration", () => {
    const notes = (jwtTtl?: string | number) => authTokenNotes(defineAuth({ emailAndPassword: { enabled: true }, ember: { ...(jwtTtl === undefined ? {} : { jwtTtl }) } }));
    for (const ok of [undefined, "5m", "1h", "1439m"]) expect(notes(ok)).toEqual([]);
    for (const long of ["1440m", "24h", "7d"]) expect(notes(long)).toEqual([expect.stringContaining(`ember.jwtTtl ("${long}") is longer than that`)]);
    expect(notes(1_900_000_000)).toEqual([expect.stringMatching(/ember\.jwtTtl \(1900000000\) is no duration/)]);
  });

  it("the build's settings and the config differ in it, unless an older CLI made the build", () => {
    const s = (jwtTtl: string) => authStaticSettings(defineAuth({ ember: { jwtTtl } }))!;
    const { tokenTtl: _, ...older } = s("5m");
    expect([sameStaticSettings(s("5m"), s("1h")), sameStaticSettings(older, s("1h"))]).toEqual([false, true]);
  });
});

describe("defineAuth: ember.commands", () => {
  it("accepts the three options, and a config without them", () => {
    for (const commands of [undefined, {}, { system: ["billing", "ops"], userShard: "user", orgMemberUsers: true }]) expect(bad({ commands })).not.toThrow();
  });

  it("refuses anything else: a kind has one class, and a mistyped option is no silent no", () => {
    expect(bad({ commands: ["billing"] })).toThrow(/defineAuth: ember\.commands must be an object/);
    expect(bad({ commands: { orgMembersUsers: true } })).toThrow(/ember\.commands\.orgMembersUsers is not an option/);
    for (const system of ["billing", ["billing:1"], [""], [1]]) expect(bad({ commands: { system } })).toThrow(/\.system must be an array of shard kinds/);
    for (const userShard of ["", "user:", 1, null, "global"]) expect(bad({ commands: { userShard } })).toThrow(/\.userShard must be a shard kind/);
    expect(bad({ commands: { orgMemberUsers: "yes" } })).toThrow(/\.orgMemberUsers must be true or false/);
    expect(bad({ commands: { system: ["org"] } })).toThrow(/\.system lists "org", the kind of the organizations' shards/);
    expect(bad({ commands: { system: ["team"] }, replicate: { organization: { shard: "team" } } })).toThrow(/\.system lists "team"/);
    expect(bad({ commands: { system: ["user"], userShard: "user" } })).toThrow(/\.system lists "user"/);
    expect(bad({ commands: { userShard: "org" } })).toThrow(/\.userShard is "org", the kind of the organizations' shards/);
  });
});

describe("defineAuth: ember.hiddenUserFields", () => {
  it("must be an array of names", () => {
    expect(bad({ hiddenUserFields: "vaultSecret" })).toThrow(/ember\.hiddenUserFields must be an array of user field names/);
    expect(bad({ hiddenUserFields: [""] })).toThrow(/hiddenUserFields/);
  });

  it("hides the field from auth:user and its replica; a name that is not a user field fails at codegen", async () => {
    const { organization } = await import("better-auth/plugins");
    const cfg = defineAuth({ plugins: [organization(), secretPlugin], ember: { hiddenUserFields: ["vaultSecret"], replicate: { organization: true } } });
    const user = authTablesManifest(cfg).find((t) => t.model === "user")!;
    expect(user.fields.find((f) => f.name === "vaultSecret")?.hidden).toBe(true);
    expect(user.fields.find((f) => f.name === "email")?.hidden).toBe(false);
    const replica = authReplicaSpec(cfg)!.tables.find((t) => t.model === "user")!;
    expect(replica.fields.map((f) => f.name)).not.toContain("vaultSecret");
    expect(Object.keys(replica.columns)).not.toContain("vaultSecret");

    const typo = defineAuth({ plugins: [secretPlugin], ember: { hiddenUserFields: ["vault_secret"] } });
    expect(() => authTablesManifest(typo)).toThrow(/hiddenUserFields names "vault_secret", which is not a field of the user model/);
  });

  it("the function form defineAuth((env) => ...) hides it too (auth:user and its replica)", async () => {
    const { organization } = await import("better-auth/plugins");
    const cfg = defineAuth(() => ({ plugins: [organization(), secretPlugin], ember: { hiddenUserFields: ["vaultSecret"], replicate: { organization: true } } }));
    expect(authTablesManifest(cfg).find((t) => t.model === "user")!.fields.find((f) => f.name === "vaultSecret")?.hidden).toBe(true);
    expect(authReplicaSpec(cfg)!.tables.find((t) => t.model === "user")!.fields.map((f) => f.name)).not.toContain("vaultSecret");
  });

  it("the user journal's delete row leaves hidden fields out", () => {
    const options = codegenOptions(defineAuth({ plugins: [secretPlugin] }));
    const plain = userJournalDDL(options).join("\n");
    expect(plain).toContain("'vaultSecret'");
    const hidden = userJournalDDL(options, new Set(["vaultSecret"])).join("\n");
    expect(hidden).not.toContain("vaultSecret");
    expect(hidden).toContain("'email'");
  });

  it("the user journal's delete row has an id it refers to as text, also an integer one (#765)", () => {
    const deleted = (serial: boolean) => {
      const options = codegenOptions(defineAuth({
        ...(serial ? { advanced: { database: { generateId: "serial" as const } } } : {}),
        user: { additionalFields: { homeOrg: { type: "string", required: false, references: { model: "organization", field: "id" } }, age: { type: "number", required: false } } },
        plugins: [organization()],
      }));
      const db = new DatabaseSync(":memory:");
      for (const s of [...[schemaDDL(options)].flat(), ...userJournalDDL(options)]) db.exec(s);
      db.exec(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES ('5', 'Synthetic', 's', '2026-01-01T00:00:00.000Z')`);
      for (const [id, org] of [["7", "'5'"], ["8", "NULL"]]) db.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt", "homeOrg", "age") VALUES ('${id}', 'Synthetic', '${id}@example.test', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ${org}, 40)`);
      db.exec(`DELETE FROM "user"`);
      return db.prepare(`SELECT "data" FROM "_ember_user_journal" WHERE "event" = 'delete' ORDER BY "user_id"`).all().map((r) => { const { homeOrg, age } = JSON.parse(String(r.data)) as Record<string, unknown>; return [homeOrg, age]; });
    };
    expect(deleted(true)).toEqual([["5", 40], [null, 40]]);
    expect(deleted(false)).toEqual(deleted(true));
  });
});

describe("resolveAuthOptions: the password hooks", () => {
  const password = { hash: async () => "h", verify: async () => true };
  it("are installed without emailAndPassword (a plugin's password endpoints only), email sign-in staying off", () => {
    const o = resolveAuthOptions(defineAuth({ plugins: [secretPlugin] }), { project: "p", password });
    expect(o.emailAndPassword?.password).toBe(password);
    expect(o.emailAndPassword?.enabled).toBe(false);
  });
  it("keep the app's emailAndPassword settings", () => {
    const o = resolveAuthOptions(defineAuth({ emailAndPassword: { enabled: true, minPasswordLength: 12 } }), { project: "p", password });
    expect(o.emailAndPassword).toMatchObject({ enabled: true, minPasswordLength: 12, password });
  });
  it("leave emailAndPassword alone without a plan", () => {
    expect(resolveAuthOptions(defineAuth({}), { project: "p" }).emailAndPassword).toBeUndefined();
  });
});

describe("strictSessionRequest", () => {
  const flag = (path: string) => new URL(strictSessionRequest(new Request(`https://a.test/api/auth${path}`), "/api/auth").url).searchParams.get("disableCookieCache");
  it("puts disableCookieCache on the routes that mint a JWT, trailing slash included (skipTrailingSlashes)", () => {
    expect(flag("/token")).toBe("true");
    expect(flag("/token/")).toBe("true");
    expect(flag("/get-session/")).toBe("true");
    expect(flag("/sign-in/email")).toBeNull();
  });
});

describe("withoutCachedSession, sessionFromRow", () => {
  const TOKEN = "p.session_token";
  const emptied = (cookie: string, name = "p.session_data", token = TOKEN) => withoutCachedSession(new Headers({ cookie }), name, token).get("cookie");
  it("empties the cookie cache and its chunks, secure or not, and leaves every other cookie as it is", () => {
    expect(emptied("p.session_token=t.s; p.session_data=v; theme=dark")).toBe("p.session_token=t.s; p.session_data=; theme=dark");
    expect(emptied("p.session_data.0=a;p.session_data.1=b=c")).toBe("p.session_data.0=;p.session_data.1=");
    for (const name of ["p.session_data", "__Secure-p.session_data"]) expect(emptied("__Secure-p.session_data=v; p.session_data=w; __Secure-p.session_data.12=x", name)).toBe("__Secure-p.session_data=; p.session_data=; __Secure-p.session_data.12=");
    // Twice the same name, spaces around it, and chunk numbers that only a loose reader takes.
    expect(emptied("p.session_data=v;  p.session_data =w; p.session_data.0x=y; p.session_data.a.1=z")).toBe("p.session_data=;  p.session_data =; p.session_data.0x=; p.session_data.a.1=");
    const others = "xp.session_data=v; p.session_data2=w; p.session_data-0=x; q=p.session_data; p.session_token=t";
    expect(emptied(others)).toBe(others);
    expect(emptied("mine=v; p.session_data=w", "mine")).toBe("mine=; p.session_data=w");
  });
  it("a route that may sign in, and a request without the session it names", () => {
    const signs = (path: string) => signsIn(new URL(`https://a.test${path}`), "/api/auth");
    for (const p of ["/sign-in/email", "/sign-up/email", "/callback/google", "/verify-email", "/two-factor/verify-totp", "/sso/callback/acme", "/multi-session/set-active", "/passkey/verify-registration"]) expect([p, signs(`/api/auth${p}`)]).toEqual([p, true]);
    for (const p of ["/api/auth/list-sessions", "/api/auth/token", "/api/auth/sign-out", "/api/auth/two-factor/enable", "/other/sign-in/email"]) expect([p, signs(p)]).toEqual([p, false]);
    const sent = new Headers({ cookie: `a=1; ${TOKEN}=t.s; ${TOKEN}_multi-x=t.s`, authorization: "Bearer t.s", origin: "https://a.test" });
    const left = { cookie: `a=1; ${TOKEN}=; ${TOKEN}_multi-x=t.s`, origin: "https://a.test" };
    expect(Object.fromEntries(withoutSession(sent, TOKEN, true))).toEqual(left);
    expect(Object.fromEntries(withoutSession(sent, TOKEN, false))).toEqual({ ...left, authorization: "Bearer t.s" });
  });
  it("names of the app's own that begin as the cache's do: only a chunk's is emptied, and never the session's token", () => {
    expect(emptied("app=v; app.0=w; app.sid=t.s; app.theme=dark", "app", "app.sid")).toBe("app=; app.0=; app.sid=t.s; app.theme=dark");
    // A token named as a chunk: the first is the one Better Auth takes; another one of that name could only be a cache.
    expect(emptied("app.1=t.s; app.1=v; app.0=w", "app", "app.1")).toBe("app.1=t.s; app.1=; app.0=");
    expect(emptied("__Secure-app.1=t.s; __Secure-app=v", "__Secure-app", "__Secure-app.1")).toBe("__Secure-app.1=t.s; __Secure-app=");
  });
  it("is the same object without a cache, and no reader of Better Auth's finds one in what it gives", async () => {
    const { getCookieCache } = await import("better-auth/cookies");
    const none = new Headers({ cookie: "p.session_token=t.s" });
    expect(withoutCachedSession(none, "p.session_data", TOKEN)).toBe(none);
    const once = withoutCachedSession(new Headers({ cookie: "p.session_data=v" }), "p.session_data", TOKEN);
    expect(withoutCachedSession(once, "p.session_data", TOKEN)).toBe(once);
    const secret = "s".repeat(32);
    const config = { secret, cookiePrefix: "p", isSecure: false } as const;
    const session = { session: { id: "i", token: "t", userId: "u", expiresAt: new Date(Date.now() + 60_000), createdAt: new Date(), updatedAt: new Date() }, user: { id: "u", email: "e@example.test", emailVerified: true, name: "n", createdAt: new Date(), updatedAt: new Date() }, updatedAt: Date.now(), version: "1" };
    const { createHMAC } = await import("@better-auth/utils/hmac");
    const expiresAt = Date.now() + 60_000;
    const signature = await createHMAC("SHA-256", "base64urlnopad").sign(secret, JSON.stringify({ ...session, expiresAt }));
    const value = Buffer.from(JSON.stringify({ session, expiresAt, signature })).toString("base64url");
    const half = value.length >> 1;
    for (const cookie of [`p.session_data=${value}`, `p.session_data.0=${value.slice(0, half)}; p.session_data.1=${value.slice(half)}`, `p.session_data.a.0x=${value}`]) {
      const headers = new Headers({ cookie });
      expect(await getCookieCache(headers, config), cookie.slice(0, 24)).toMatchObject({ session: { id: "i" } });
      expect(await getCookieCache(withoutCachedSession(headers, "p.session_data", TOKEN), config)).toBeNull();
    }
  });
  it("every request has an empty cache, one of a route that mints the flag too, and a second time changes nothing", async () => {
    const of = (path: string) => sessionFromRow(new Request(`https://a.test/api/auth${path}`, { method: "POST", headers: { cookie: "p.session_data=v" }, body: "b" }), "/api/auth", "p.session_data", TOKEN);
    const token = of("/token");
    expect([token.url, token.headers.get("cookie")]).toEqual(["https://a.test/api/auth/token?disableCookieCache=true", "p.session_data="]);
    expect(sessionFromRow(token, "/api/auth", "p.session_data", TOKEN)).toBe(token);
    const other = of("/update-user");
    expect([other.url, other.method, other.headers.get("cookie"), await other.text()]).toEqual(["https://a.test/api/auth/update-user", "POST", "p.session_data=", "b"]);
  });
});

describe("defineAuth: ember.fetchTimeoutMs", () => {
  it("whole milliseconds from 0, or false; the Auth object's bound defaults to 10 s and 0/false turn it off", async () => {
    const { DEFAULT_FETCH_TIMEOUT_MS, fetchTimeoutOf } = await import("../../src/define.ts");
    for (const v of [-1, 1.5, "1000", Number.NaN, Infinity, 2 ** 31, true]) {
      expect(bad({ fetchTimeoutMs: v }), String(v)).toThrow(/ember\.fetchTimeoutMs must be a whole number of milliseconds from 0 to 2147483647, or false/);
    }
    expect(DEFAULT_FETCH_TIMEOUT_MS).toBe(10_000);
    expect(fetchTimeoutOf(defineAuth({}))).toBe(10_000);
    expect(fetchTimeoutOf(defineAuth({ ember: { fetchTimeoutMs: 2_500 } }))).toBe(2_500);
    expect(fetchTimeoutOf(defineAuth({ ember: { fetchTimeoutMs: 0 } }))).toBe(0);
    expect(fetchTimeoutOf(defineAuth({ ember: { fetchTimeoutMs: false } }))).toBe(0);
  });
});

describe("genericOAuth: discovery off Better Auth's init", () => {
  it("init returns at once with the discovery providers pending, then the background discovery installs them", async () => {
    const { genericOAuth } = await import("better-auth/plugins");
    const discoveryUrl = "https://idp.example/.well-known/openid-configuration";
    const plugin = genericOAuth({
      config: [
        { providerId: "oidc", clientId: "c", clientSecret: "s", discoveryUrl },
        { providerId: "plain", clientId: "c", clientSecret: "s", authorizationUrl: "https://idp.example/authorize", tokenUrl: "https://idp.example/token" },
      ],
    }) as unknown as BetterAuthPlugin;
    const resolved = resolveAuthOptions(defineAuth({ plugins: [plugin] }), { project: "acme" });
    const wrapped = resolved.plugins!.find((p) => p.id === "generic-oauth")!;
    // Ember's two: the 502 of a provider still pending, and sign-out / account-info waiting on a background discovery.
    expect(wrapped.hooks?.before?.length).toBe((plugin.hooks?.before?.length ?? 0) + 2);

    let answer!: (r: Response) => void;
    const requested: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      requested.push(String(input instanceof Request ? input.url : input));
      return new Promise<Response>((r) => (answer = r));
    }) as typeof fetch;
    try {
      const errors: string[] = [];
      const ctx = { socialProviders: [] as { id: string }[], logger: { error: (m: string) => errors.push(m), warn() {} }, baseURL: "http://localhost" };
      // The IdP has not answered: init does not wait for it.
      const result = (await wrapped.init!(ctx as never)) as { context: { socialProviders: { id: string }[]; genericOAuthPendingDiscovery: Map<string, unknown> } };
      expect(result.context.socialProviders.map((p) => p.id)).toEqual(["plain"]);
      expect([...result.context.genericOAuthPendingDiscovery.keys()]).toEqual(["oidc"]);
      const tick = () => new Promise((r) => setTimeout(r, 5));
      for (let i = 0; i < 50 && requested.length === 0; i++) await tick();
      expect(requested).toEqual([discoveryUrl]);
      answer(
        Response.json({
          issuer: "https://idp.example",
          authorization_endpoint: "https://idp.example/authorize",
          token_endpoint: "https://idp.example/token",
          jwks_uri: "https://idp.example/jwks",
          id_token_signing_alg_values_supported: ["RS256"],
        }),
      );
      for (let i = 0; i < 50 && ctx.socialProviders.length < 2; i++) await tick();
      expect(ctx.socialProviders.map((p) => p.id)).toEqual(["oidc", "plain"]);
      expect(result.context.genericOAuthPendingDiscovery.size).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("fetchTimeoutOf: a config that did not go through defineAuth", () => {
  it("an invalid ember.fetchTimeoutMs is refused, not read as 'off'", async () => {
    const { fetchTimeoutOf } = await import("../../src/define.ts");
    for (const v of [true, "1000", Number.NaN, Infinity, -1, 1.5, null]) {
      expect(() => fetchTimeoutOf({ ember: { fetchTimeoutMs: v } }), String(v)).toThrow(/ember\.fetchTimeoutMs must be a whole number of milliseconds/);
    }
    expect(fetchTimeoutOf({})).toBe(10_000);
    expect(fetchTimeoutOf({ ember: {} })).toBe(10_000);
    expect(fetchTimeoutOf({ ember: { fetchTimeoutMs: 1_234 } })).toBe(1_234);
    expect(fetchTimeoutOf({ ember: { fetchTimeoutMs: false } })).toBe(0);
  });
});

describe("genericOAuth: background discovery and a request's retry", () => {
  const discoveryUrl = "https://idp.example/.well-known/openid-configuration";
  const document = () =>
    Response.json({
      issuer: "https://idp.example",
      authorization_endpoint: "https://idp.example/authorize",
      token_endpoint: "https://idp.example/token",
      jwks_uri: "https://idp.example/jwks",
      id_token_signing_alg_values_supported: ["RS256"],
    });
  type Ctx = { socialProviders: { id: string }[]; genericOAuthPendingDiscovery?: Map<string, unknown>; logger: unknown; baseURL: string };
  type HookArg = { context: Ctx; body?: unknown; query?: unknown; params?: unknown; path?: string };

  async function setup() {
    const { genericOAuth } = await import("better-auth/plugins");
    const plugin = genericOAuth({ config: [{ providerId: "oidc", clientId: "c", clientSecret: "s", discoveryUrl }] }) as unknown as BetterAuthPlugin;
    const wrapped = resolveAuthOptions(defineAuth({ plugins: [plugin] }), { project: "acme" }).plugins!.find((p) => p.id === "generic-oauth")!;
    const answers: Array<(r: Response) => void> = [];
    globalThis.fetch = (() => new Promise<Response>((r) => answers.push(r))) as typeof fetch;
    const errors: string[] = [];
    const ctx: Ctx = { socialProviders: [], logger: { error: (m: string) => errors.push(m), warn() {}, info() {}, debug() {} }, baseURL: "http://localhost" };
    const result = (await wrapped.init!(ctx as never)) as { context: Ctx };
    // What Better Auth does with init's result.
    Object.assign(ctx, result.context);
    const hooks = wrapped.hooks!.before! as unknown as Array<{ matcher: (c: HookArg) => boolean; handler: (c: HookArg) => Promise<unknown> }>;
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 100 && !ok(); i++) await tick();
    };
    return { ctx, hooks, answers, errors, until, tick };
  }

  const realFetch = globalThis.fetch;
  const restore = () => (globalThis.fetch = realFetch);

  for (const first of ["background", "request"] as const) {
    it(`both discoveries in flight, the ${first} one answers first: the provider is installed exactly once`, async () => {
      try {
        const { ctx, hooks, answers, errors, until, tick } = await setup();
        await until(() => answers.length === 1); // the background discovery
        // A sign-in names the pending provider: the plugin's own hook retries the discovery for it.
        const request = { context: ctx, body: { provider: "oidc" }, path: "/sign-in/social" };
        expect(hooks[0]!.matcher(request)).toBe(true);
        const retry = hooks[0]!.handler(request);
        await until(() => answers.length === 2);
        const [background, retried] = answers;
        if (first === "background") {
          background!(document());
          await until(() => ctx.socialProviders.length > 0);
          retried!(document());
        } else {
          retried!(document());
          await retry;
          background!(document());
        }
        await retry;
        for (let i = 0; i < 10; i++) await tick();
        expect(ctx.socialProviders.map((p) => p.id)).toEqual(["oidc"]);
        expect(ctx.genericOAuthPendingDiscovery!.size).toBe(0);
        expect(errors).toEqual([]);
      } finally {
        restore();
      }
    });
  }

  it("the background discovery's probe writes nothing on the live context", async () => {
    try {
      const { ctx, answers, until, tick } = await setup();
      const pending = ctx.genericOAuthPendingDiscovery!;
      const keys = Object.keys(ctx).sort();
      await until(() => answers.length === 1);
      answers[0]!(document());
      await until(() => ctx.socialProviders.length > 0);
      for (let i = 0; i < 5; i++) await tick();
      // Same fields, same pending map (only emptied), the one provider added to the same list.
      expect(Object.keys(ctx).sort()).toEqual(keys);
      expect(ctx.genericOAuthPendingDiscovery).toBe(pending);
      expect(ctx.socialProviders.map((p) => p.id)).toEqual(["oidc"]);
    } finally {
      restore();
    }
  });

  it("the 502 hook answers sign-in style requests; a callback to a pending provider is left to the core's error redirect", async () => {
    try {
      const { ctx, hooks } = await setup();
      const failClearly = hooks[1]!; // after the plugin's own retry hook
      expect(failClearly.matcher({ context: ctx, body: { provider: "oidc" } })).toBe(true);
      expect(failClearly.matcher({ context: ctx, body: { providerId: "oidc" } })).toBe(true);
      expect(failClearly.matcher({ context: ctx, query: { provider: "oidc" } })).toBe(true);
      // The plugin's own retry hook does run on the callback (it reads params.id) ...
      expect(hooks[0]!.matcher({ context: ctx, params: { id: "oidc" }, path: "/callback/:id" })).toBe(true);
      // ... but a browser coming back from the IdP gets the core's redirect with `error`, not a JSON 502.
      expect(failClearly.matcher({ context: ctx, params: { id: "oidc" }, path: "/callback/:id" })).toBe(false);
    } finally {
      restore();
    }
  });
});

describe("the name of the session's cookie", () => {
  const cookies = (session_token: string, session_data?: string, enabled?: boolean) => () =>
    defineAuth({ advanced: { cookies: { session_token: { name: session_token }, ...(session_data ? { session_data: { name: session_data } } : {}) } }, ...(enabled === undefined ? {} : { session: { cookieCache: { enabled } } }) });
  it.each([["app", "app"], ["app.0", "app"], ["app.1", "app"], ["app.x.2", "app"], ["shop.session_data", undefined], ["shop.session_data.1", undefined]])("defineAuth refuses %s beside %s: the cache's, or a part of it", (token, data) => {
    expect(cookies(token, data)).toThrow(/advanced\.cookies\.session_token\.name ".+" is also the name of (a part of )?the session_data cookie/);
  });
  it.each([["app.sid", "app"], ["app1", "app"], ["app.1", "other"], ["sid", undefined], ["shop.1", undefined]])("%s beside %s is fine", (token, data) => {
    expect(cookies(token, data)).not.toThrow();
  });
  it("without a cookie cache there is nothing to clash with", () => expect(cookies("app.1", "app", false)).not.toThrow());
});

describe("genericOAuth: one instance per config", () => {
  it("defineAuth refuses a second genericOAuth plugin (it would replace the first one's pending discoveries)", async () => {
    const { genericOAuth } = await import("better-auth/plugins");
    const oidc = genericOAuth({ config: [{ providerId: "oidc", clientId: "c", clientSecret: "s", discoveryUrl: "https://idp.example/.well-known/openid-configuration" }] });
    const manual = genericOAuth({ config: [{ providerId: "plain", clientId: "c", clientSecret: "s", authorizationUrl: "https://idp.example/a", tokenUrl: "https://idp.example/t" }] });
    expect(() => defineAuth({ plugins: [oidc, manual] as unknown as BetterAuthPlugin[] })).toThrow(/plugin "generic-oauth" is listed twice/);
  });
});

describe("waitAtMost", () => {
  it("resolves when the promise does, or at the deadline without cancelling it; no deadline at 0", async () => {
    const { waitAtMost } = await import("../../src/fetch-timeout.ts");
    let done = false;
    const slow = new Promise<void>((r) => setTimeout(() => ((done = true), r()), 200));
    const t0 = Date.now();
    await waitAtMost(slow, 30);
    expect(Date.now() - t0).toBeLessThan(150);
    expect(done).toBe(false);
    await slow;
    expect(done).toBe(true);
    await waitAtMost(Promise.resolve(), 1_000);
    let late = false;
    await waitAtMost(new Promise<void>((r) => setTimeout(() => ((late = true), r()), 40)), 0);
    expect(late).toBe(true);
  });
});

describe("defineAuth's factory env (D-r18, review A7)", () => {
  it("never sees the runtime's EMBER_REPLICAS; every other binding, live", () => {
    let saw: Record<string, unknown> | null = null;
    const factory = defineAuth((env) => ((saw = env as Record<string, unknown>), { emailAndPassword: { enabled: true } }));
    const env: Record<string, unknown> = { A: 1, EMBER_REPLICAS: {} };
    resolveAuthConfig(factory, env as never);
    expect(saw!.EMBER_REPLICAS).toBeUndefined();
    expect("EMBER_REPLICAS" in saw!).toBe(false);
    expect({ ...saw! }).toEqual({ A: 1 });
    env.B = 2;
    expect(saw!.B).toBe(2);
    // Without the binding yet: still a view, and a binding added later never shows through it.
    const plain: Record<string, unknown> = { A: 1 };
    resolveAuthConfig(factory, plain as never);
    expect(saw).not.toBe(plain);
    plain.EMBER_REPLICAS = {};
    expect(saw!.EMBER_REPLICAS).toBeUndefined();
    expect({ ...saw! }).toEqual({ A: 1 });
  });
});
