/**
 * A session that ended is over for every endpoint of the Auth object, whatever its browser still holds: the session is the
 * row's, never the cookie cache's (`withoutCachedSession`). First a walk over every endpoint that the apps here have, by
 * both ways into Better Auth (HTTP and `auth.api`), so that a new plugin or a new Better Auth is in it by itself; then
 * each way in which a session ends, at one Auth object and at N = 4.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { createEmailVerificationToken, getSessionFromCtx } from "better-auth/api";
import { afterEach, describe, expect, it } from "vitest";
import { randomAlnum, shardOf, taggedRandom } from "../../src/routing.ts";
import { DEVICE_CLIENT, ember, linkedAccounts, magicLinks, otps } from "./auth.config.ts";
import { ORIGIN, password, rnd } from "./helpers.ts";
import { MAIN, tenantWorld } from "./tenant-world.ts";
import { auth as plug, cmdShardName, tenantFour, tenantHooks, tenantOne } from "./worker.ts";

/** What the sampler uses of a zod schema (Better Auth's own zod, which this package does not depend on). */
type Schema = { toJSONSchema(o: { io: "input"; unrepresentable: "any" }): unknown };
type Endpoint = { path?: string; options?: { method?: string | string[]; body?: Schema; query?: Schema; metadata?: { SERVER_ONLY?: boolean; allowedMediaTypes?: string[] } } };
type Data = Record<string, unknown>;
interface World { auth: typeof plug; n: number; prefix: string; stub(k: number): DurableObjectStub }
const worlds: Record<string, World> = {
  "every plugin, N = 1": { auth: plug, n: 1, prefix: "plug", stub: () => plug.stub() as unknown as DurableObjectStub },
  "organizations, N = 1": { auth: tenantOne as never, n: 1, prefix: "plug-tenant", stub: () => env.AUTH_TENANT_ONE.get(env.AUTH_TENANT_ONE.idFromName("auth")) },
  "organizations, N = 4": { auth: tenantFour as never, n: 4, prefix: "plug-tenant", stub: (k) => env.AUTH_TENANT_FOUR.get(env.AUTH_TENANT_FOUR.idFromName(cmdShardName(k))) },
};

afterEach(() => {
  ember.seen = undefined;
  ember.before = undefined;
  ember.readAfter = false;
  tenantHooks.remote = undefined;
});

/** An address of its own per request: the limits by address are not what is tested. */
const address = () => `10.${Array.from(crypto.getRandomValues(new Uint8Array(3))).join(".")}`;

function browserOf(w: World) {
  const home = (id: string) => (w.n === 1 ? 0 : shardOf(id, w.n));
  const sql = (id: string, q: string, ...a: SqlStorageValue[]) => runInDurableObject(w.stub(home(id)), (_i, s) => s.storage.sql.exec(q, ...a).toArray());
  /** A request with these cookies; the jar is as the answer leaves it. */
  async function req(jar: Map<string, string>, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const r = (await w.auth.fetch(new Request(`${ORIGIN}/api/auth${path}`, {
      method, redirect: "manual",
      headers: { origin: ORIGIN, "cf-connecting-ip": address(), ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}), ...(body === undefined ? {} : { "content-type": body instanceof URLSearchParams ? "application/x-www-form-urlencoded" : "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: body instanceof URLSearchParams ? String(body) : JSON.stringify(body) }),
    }), env as never))!;
    for (const c of r.headers.getSetCookie()) {
      const [pair = "", ...attrs] = c.split(";");
      const i = pair.indexOf("=");
      if (i === pair.length - 1 || attrs.some((a) => /^\s*max-age=0$/i.test(a))) jar.delete(pair.slice(0, i));
      else jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text, headers: r.headers };
  }
  async function signUp() {
    const jar = new Map<string, string>();
    const email = `ended-${rnd()}@example.test`;
    const r = await req(jar, "POST", "/sign-up/email", { email, password, name: "User" });
    expect(r.status, r.text).toBe(200);
    return { jar, email, id: r.json.user.id as string };
  }
  async function signIn(email: string, pw = password) {
    const jar = new Map<string, string>();
    const r = await req(jar, "POST", "/sign-in/email", { email, password: pw });
    expect(r.status, r.text).toBe(200);
    return { jar, bearer: r.headers.get("set-auth-token")! };
  }
  /** A new session of `user` in a browser of its own, cache included, without the cost of a password. */
  let secret: string | undefined;
  async function another(user: string, org: string | null) {
    const secret = await secretOf();
    const [id, token, at] = [w.n === 1 ? randomAlnum(32) : taggedRandom(home(user)), w.n === 1 ? randomAlnum(32) : taggedRandom(home(user)), new Date().toISOString()];
    await sql(user, `INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt", "activeOrganizationId") VALUES (?, ?, ?, ?, ?, ?, ?)`, id, user, token, new Date(Date.now() + 86_400_000).toISOString(), at, at, org);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
    const jar = new Map([[`${w.prefix}.session_token`, encodeURIComponent(`${token}.${sig}`)]]);
    const r = await req(jar, "GET", "/get-session");
    expect(r.json, r.text).not.toBeNull(); // (its shape is the app's: `customSession`)
    expect(jar.has(`${w.prefix}.session_data`)).toBe(true);
    return { jar, id, token };
  }
  /** Better Auth's own secret in the object. */
  const secretOf = async () => (secret ??= await runInDurableObject(w.stub(0), async (i) => (await (i as unknown as { auth: { $context: Promise<{ secret: string }> } }).auth.$context).secret));
  return { home, sql, req, signUp, signIn, another, secretOf };
}

/** A value that `schema` accepts: what it requires, and what `known` has a value for. */
function sample(schema: Schema | undefined, known: Data): unknown {
  if (!schema) return undefined;
  type Json = { type?: string | string[]; properties?: Record<string, Json>; required?: string[]; anyOf?: Json[]; oneOf?: Json[]; allOf?: Json[]; not?: Json; enum?: unknown[]; const?: unknown; items?: Json; format?: string; minLength?: number; minItems?: number };
  const of = (j: Json, key = ""): unknown => {
    if (Object.hasOwn(known, key)) return known[key];
    if (j.const !== undefined) return j.const;
    if (j.enum) return j.enum[0];
    if (j.allOf) return Object.assign({}, ...j.allOf.map((part) => of(part, key)));
    const one = j.anyOf ?? j.oneOf;
    if (one?.length) return of(one[0]!, key);
    const type = Array.isArray(j.type) ? j.type[0] : j.type;
    if (type === "object") {
      const props = Object.entries(j.properties ?? {});
      if (!props.length) return { name: "Sampled" };
      return Object.fromEntries(props.filter(([k, v]) => !v.not && (j.required?.includes(k) || Object.hasOwn(known, k))).map(([k, v]) => [k, of(v, k)]));
    }
    if (type === "array") return j.minItems ? [of(j.items ?? {}, key)] : [];
    if (type === "number" || type === "integer") return 1;
    if (type === "boolean") return false;
    if (j.format === "email") return `sampled-${rnd()}@example.test`;
    if (/phone/i.test(key)) return `+55${Math.floor(1e10 + Math.random() * 8e10)}`; // (one of its own per call: attempts are counted)
    if (j.format === "uri" || /url|uri/i.test(key)) return `${ORIGIN}/sampled`;
    return "sampled".padEnd(j.minLength ?? 0, "x");
  };
  return of(schema.toJSONSchema({ io: "input", unrepresentable: "any" }) as Json);
}

/**
 * What the walk does not prove, and why: an endpoint of a new plugin or a new Better Auth that the sampled call does not take
 * as far as the session fails the test until it is here, or has a call of its own (`own` below).
 */
const NOT_PROVEN = new Set<string>(Object.values({
  "the endpoint reads no session (a plugin's hook may)": [
    "signUpEmail", "signInEmail", "signInUsername", "isUsernameAvailable", "signInPhoneNumber", "sendPhoneNumberOTP", "signInMagicLink", "requestPasswordReset", "requestPasswordResetCallback", "resetPassword",
    "requestPasswordResetPhoneNumber", "resetPasswordPhoneNumber", "getSiweNonce", "getNonce", "verifySiweMessage", "oneTapCallback", "verifyPasskeyAuthentication", "deviceCode", "deviceToken", "stripeWebhook",
    "getJwks", "ok", "error", "generateOpenAPISchema", "openAPIReference", "getOAuthServerConfig", "getOpenIdConfig", "spMetadata", "expoAuthorizationProxy",
    "sendVerificationOTP", "checkVerificationOTP", "signInEmailOTP", "requestPasswordResetEmailOTP", "forgetPasswordEmailOTP", "resetPasswordEmailOTP",
    "auth.api signJWT", "auth.api verifyJWT", "auth.api verifyApiKey", "auth.api deleteAllExpiredApiKeys", "auth.api consumePhoneNumberOTP",
  ],
  "the session's row by the signed token, or by another cookie or value, never the cache": ["signOut", "listDeviceSessions", "setActiveSession", "verifyOneTimeToken", "oauth2EndSession", "oauth2EndSessionConfirmation"],
  "another credential than a session: a directory's, a client's, an access token": [
    "createSCIMGroup", "deleteSCIMGroup", "getSCIMGroup", "listSCIMGroups", "patchSCIMGroup", "replaceSCIMGroup", "createSCIMUser", "deleteSCIMUser", "getSCIMUser", "listSCIMUsers", "patchSCIMUser", "replaceSCIMUser",
    "getSCIMServiceProviderConfig", "getSCIMSchemas", "getSCIMSchema", "getSCIMResourceTypes", "getSCIMResourceType",
    "oauth2Token", "oauth2Introspect", "oauth2Revoke", "oauth2UserInfo", "getOAuthClientPublicPrelogin", "rotateClientKeys",
  ],
  "a server's own call, which has no caller": [
    "auth.api createSCIMManagedConnection", "auth.api listSCIMManagedConnections", "auth.api getSCIMManagedConnection", "auth.api rotateSCIMManagedCredential", "auth.api revokeSCIMManagedCredential",
    "auth.api listSCIMManagedConnectionEvents", "auth.api decommissionSCIMManagedConnection", "auth.api decommissionSCIMConnection", "auth.api reconcileSCIMProjection",
    "auth.api createVerificationOTP", "auth.api getVerificationOTP", "auth.api generateTOTP", "auth.api viewBackupCodes",
  ],
  "parameters in its path, which `auth.api` here has no way to give (the call throws)": ["auth.api adminGetOAuthResource", "auth.api adminUpdateOAuthResource", "auth.api adminDeleteOAuthResource", "auth.api adminLinkClientResource", "auth.api adminUnlinkClientResource"],
  "may read one, after an answer of a third party, a code or another user, which the walk has not": ["callbackOAuth", "signInSocial", "signInSSO", "callbackSSO", "callbackSSOShared", "acsEndpoint", "sloEndpoint", "magicLinkVerify", "verifyPhoneNumber", "verifyEmailOTP", "auth.api addMember"],
  "off without `deferSessionRefresh`": ["HTTP POST getSession"],
}).flat());

describe.each(Object.entries(worlds))("%s", (_name, w) => {
  const b = browserOf(w);

  it("no endpoint takes the session of a browser whose session ended, over HTTP or by a server-side call", async () => {
    const u = await b.signUp();
    const org = (await b.req(u.jar, "POST", "/organization/create", { name: "Org", slug: `ended-${rnd()}` })).json.id as string;
    const endpoints = await runInDurableObject(w.stub(0), (i) => Object.entries((i as unknown as { auth: { api: Record<string, Endpoint> } }).auth.api));
    const known: Data = { organizationId: org, organizationSlug: "ended", role: "member", newEmail: `new-${rnd()}@example.test`, slug: `s-${rnd()}`, permission: { member: ["create"] }, permissions: { member: ["create"] }, currentPassword: password, newPassword: password, password, userId: u.id, provider: "google", providerId: "acme", callbackURL: "/", disableCookieCache: undefined, disableRefresh: undefined };
    // What an endpoint needs besides, to get as far as the session (and to leave the user there).
    const every = w === worlds["every plugin, N = 1"];
    const device = every ? await b.req(new Map(), "POST", "/device/code", { client_id: DEVICE_CLIENT }) : null;
    const client = every ? await b.req(u.jar, "POST", "/oauth2/create-client", { client_name: "Third party", redirect_uris: ["https://client.example/cb"], grant_types: ["authorization_code"], response_types: ["code"] }) : null;
    const own: Record<string, Data> = {
      oauth2Authorize: { response_type: "code", client_id: client?.json.client_id, redirect_uri: "https://client.example/cb", scope: "openid", state: "sampled", code_challenge: "a".repeat(43), code_challenge_method: "S256" },
      registerOAuthClient: { redirect_uris: ["https://client.example/cb"] },
      deviceVerify: { user_code: device?.json.user_code },
      deleteUser: { password: undefined, token: "sampled" },
      verifyEmail: { token: await createEmailVerificationToken(await b.secretOf(), u.email, `new-${rnd()}@example.test`, 3600, { requestType: "change-email-confirmation", userId: u.id }), callbackURL: undefined },
      userHasPermission: { permission: undefined, permissions: { user: ["list"] } },
    };
    const ghost = await b.another(u.id, org);
    await b.sql(u.id, `DELETE FROM "session" WHERE "id" = ?`, ghost.id);

    let seen = false;
    ember.seen = (_path, s) => void (seen ||= !!s);
    /** What a call says about its session: what Better Auth's hooks see of it, and the answer's status, code and where it leads. */
    type Said = { seen: boolean; status: unknown; code: unknown; to?: string | null };
    const [ghosts, unproven, takes]: [string[], string[], string[]] = [[], [], []];
    for (const [name, e] of endpoints) {
      const o = e.options ?? {};
      const methods = Array.isArray(o.method) ? o.method : [o.method ?? "GET"];
      const form = !!o.metadata?.allowedMediaTypes && !o.metadata.allowedMediaTypes.includes("application/json");
      const input = () => [
        o.body && own[name] ? { ...(sample(o.body, known) as Data), ...own[name] } : sample(o.body, known),
        !o.body && own[name] ? { ...(sample(o.query, known) as Data | undefined), ...own[name] } : (sample(o.query, known) as Data | undefined),
      ] as const;
      const http = (method: string) => async (jar: Map<string, string>): Promise<Said> => {
        const [body, query] = input();
        const qs = new URLSearchParams(Object.entries(query ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();
        const r = await b.req(new Map(jar), method, `${e.path!.replace(/:\w+|\*\*?/g, "sampled")}${qs ? `?${qs}` : ""}`, method === "GET" ? undefined : form ? new URLSearchParams((body ?? query ?? {}) as Record<string, string>) : (body ?? {}));
        return { seen, status: r.status, code: r.json?.code, to: r.headers.get("location")?.split("?")[0] ?? null };
      };
      const api = async (jar: Map<string, string>): Promise<Said> => {
        const [body, query] = input();
        const r = await w.auth.api(name, { headers: [["cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; ")], ["origin", ORIGIN]], ...(body === undefined ? {} : { body }), ...(query ? { query } : {}) }, env as never)
          .catch(() => ({ ok: false, error: { status: "threw", code: undefined } })) as { ok: boolean; error?: { status: unknown; code: unknown } };
        return { seen, status: r.ok ? 200 : r.error!.status, code: r.error?.code };
      };
      for (const [way, call] of [...(e.path && !o.metadata?.SERVER_ONLY ? methods.map((m) => [`HTTP ${m}`, http(m)] as const) : []), ["auth.api", api] as const]) {
        const say = (jar: Map<string, string>) => (seen = false, call(jar));
        const nobody = await say(new Map());
        // The ended session is answered as a browser without a cookie is.
        const ended = await say(ghost.jar);
        const same = (a: Said) => !a.seen && a.status === nobody.status && a.code === nobody.code && a.to === nobody.to;
        if (!same(ended)) ghosts.push(`${way} ${name}: ${JSON.stringify([nobody, ended])}`);
        // A live one is not, which shows that the sampled call gets as far as the session.
        const live = await say((await b.another(u.id, org)).jar);
        if (!same(live)) takes.push(`${way} ${name}`);
        else if (!NOT_PROVEN.has(name) && !NOT_PROVEN.has(`${way} ${name}`)) unproven.push(`${way} ${name}: ${JSON.stringify([nobody, live])}`);
      }
    }
    expect(ghosts).toEqual([]);
    expect(unproven).toEqual([]);
    expect(takes.length).toBeGreaterThan(100);
  }, 120_000);
});

describe.each([1, 4])("a session that ended elsewhere, with its cookies still in a browser (N = %i)", (N) => {
  const w = worlds[`organizations, N = ${N}`]!;
  const b = browserOf(w);
  const at = (jar: Map<string, string>) => w.auth.verifyRequestDetailed(new Request(`${ORIGIN}/x`, { headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } }));
  const t = tenantWorld(N);
  /** A user, the owner of an organization on another Auth shard than theirs at N = 4, and two more browsers of theirs. */
  async function world() {
    const u = await b.signUp();
    const k = N === 1 ? 0 : (b.home(u.id) + 1) % N;
    const org = t.idOn(k);
    t.applied(await t.to(k, MAIN, "organization", "create", [], { id: org, name: "Org", slug: `ended-${rnd()}`, createdAt: Date.now() }));
    await t.make("member", org, { ...t.rowsOf.member(org, u.id), role: "owner" });
    return { ...u, org, old: await b.another(u.id, org), other: await b.another(u.id, org) };
  }
  /** The session's cookies in a browser (at N = 4 there is also `auth_home`, which names a shard and no session). */
  const session = (jar: Map<string, string>) => [...jar.keys()].filter((k) => k.startsWith(`${w.prefix}.session_`));
  type Ended = Awaited<ReturnType<typeof world>>;
  const by = async (jar: Map<string, string>, path: string, body: unknown = {}) => {
    const r = await b.req(jar, "POST", path, body);
    expect(r.status, `${path}: ${r.text}`).toBe(200);
  };
  const admin = async () => {
    const a = await b.signUp();
    await b.sql(a.id, `UPDATE "user" SET "role" = 'admin' WHERE "id" = ?`, a.id);
    return (await b.another(a.id, null)).jar;
  };
  /** Each way a session ends, and whether the user's other browser stays signed in. */
  const ways: Record<string, { end(e: Ended): Promise<unknown>; others: boolean }> = {
    "a sign-out in another copy of the browser": { end: (e) => by(new Map(e.old.jar), "/sign-out"), others: true },
    "revoke-session": { end: (e) => by(e.other.jar, "/revoke-session", { token: e.old.token }), others: true },
    "revoke-other-sessions": { end: (e) => by(e.other.jar, "/revoke-other-sessions"), others: true },
    "a password change that revokes the others": { end: (e) => by(e.other.jar, "/change-password", { currentPassword: password, newPassword: `${password}-2`, revokeOtherSessions: true }), others: true },
    "a ban": { end: async (e) => by(await admin(), "/admin/ban-user", { userId: e.id }), others: false },
    "the user's deletion": { end: async (e) => by(await admin(), "/admin/remove-user", { userId: e.id }), others: false },
    "auth/revoke of the user": { end: (e) => w.auth.admin.revoke(env as never, { userId: e.id }), others: false },
    "auth/revoke of the session": { end: (e) => w.auth.admin.revoke(env as never, { userId: e.id, sessionId: e.old.id }), others: true },
    "a command that deletes the session": { end: async (e) => t.applied(await t.remove(MAIN, "session", e.old.id)), others: true },
  };
  /** What a browser may ask for, and what it answers a live session. */
  const asks = (org: string): [string, string, unknown?][] => [
    ["GET", "/list-sessions"],
    ["GET", "/list-accounts"],
    ["POST", "/update-user", { name: "Changed" }],
    ["GET", "/organization/list"],
    ["GET", `/organization/get-full-organization?organizationId=${org}`],
    ["POST", "/organization/create", { name: "New", slug: `new-${rnd()}` }],
    ["POST", "/organization/update", { organizationId: org, data: { name: "Changed" } }],
    ["POST", "/organization/invite-member", { organizationId: org, email: `new-${rnd()}@example.test`, role: "member" }],
  ];

  it.each(Object.entries(ways))("%s", async (_way, { end, others }) => {
    const e = await world();
    // The cache is written as before, for the Worker, which takes it without a call.
    expect(await at(e.old.jar)).toMatchObject({ via: "cookie-cache", identity: { subject: e.id } });
    await end(e);
    const state = async () => ({ user: await b.sql(e.id, `SELECT * FROM "user" WHERE "id" = ?`, e.id), org: await b.sql(e.org, `SELECT * FROM "organization" WHERE "id" = ?`, e.org), invitations: await b.sql(e.org, `SELECT * FROM "invitation" WHERE "organizationId" = ?`, e.org) });
    const before = await state();
    for (const [method, path, body] of asks(e.org)) {
      const jar = new Map(e.old.jar);
      const r = await b.req(jar, method, path, body);
      expect([path, r.status]).toEqual([path, 401]);
      // Better Auth expires the ended session's cookies by itself.
      expect([path, ...session(jar)]).toEqual([path]);
    }
    expect(await state()).toEqual(before);
    const got = await b.req(new Map(e.old.jar), "GET", "/get-session");
    expect([got.status, got.json]).toEqual([200, null]);
    if (!others) return expect((await b.req(e.other.jar, "GET", "/list-sessions")).status).toBe(401);
    for (const [method, path, body] of asks(e.org)) expect([path, (await b.req(e.other.jar, method, path, body)).status]).toEqual([path, 200]);
    // What it changed is in its cache, written again, and in the Worker's answer.
    expect(await at(e.other.jar)).toMatchObject({ via: "cookie-cache", identity: { subject: e.id, claims: { name: "Changed" } } });
  });

  it("a cache in several cookies is no session either, and a shorter one leaves none of them behind", async () => {
    const e = await world();
    const data = `${w.prefix}.session_data`;
    await by(e.old.jar, "/update-user", { image: `https://img.example/${"a".repeat(6000)}` });
    const chunks = [...e.old.jar.keys()].filter((k) => k.startsWith(data));
    expect(chunks.length).toBeGreaterThan(1);
    expect(await at(e.old.jar)).toMatchObject({ via: "cookie-cache" });
    const copy = new Map(e.old.jar);
    await by(e.old.jar, "/update-user", { image: "https://img.example/a" });
    expect([...e.old.jar.keys()].filter((k) => k.startsWith(data))).toEqual([data]);
    expect(await at(e.old.jar)).toMatchObject({ via: "cookie-cache" });
    await by(new Map(copy), "/sign-out");
    expect((await b.req(copy, "GET", "/list-sessions")).status).toBe(401);
    expect(session(copy)).toEqual([]);
  });
});

describe.each(Object.entries(worlds))("a hook of the app's own that calls an endpoint with the request's headers (%s)", (_name, w) => {
  const b = browserOf(w);
  it.each(["/token", "/get-session"])("on %s: nobody's, once the session ended", async (route) => {
    const u = await b.signUp();
    const org = (await b.req(u.jar, "POST", "/organization/create", { name: "Org", slug: `ended-${rnd()}` })).json.id as string;
    const said: string[] = [];
    // The app's `auth.api`, which its hook has at hand in the object.
    const api = await runInDurableObject(w.stub(b.home(u.id)), (i) => (i as unknown as { auth: { api: Record<string, (o: unknown) => Promise<unknown>> } }).auth.api);
    ember.before = async (ctx) => {
      if (ctx.path !== route) return;
      for (const [name, body] of [["listSessions"], ["updateUser", { name: "Changed" }]] as const) {
        said.push(await api[name]!({ headers: ctx.headers, ...(body ? { body } : {}) }).then(() => "ok", (e: { statusCode?: number }) => String(e.statusCode)));
      }
    };
    const old = await b.another(u.id, org);
    const name = async () => (await b.sql(u.id, `SELECT "name" FROM "user" WHERE "id" = ?`, u.id))[0]!.name;
    // (`another` read `/get-session` itself.)
    said.length = 0;
    const live = await b.req(new Map(old.jar), "GET", route);
    expect([live.status, said, await name()]).toEqual([200, ["ok", "ok"], "Changed"]);
    await b.sql(u.id, `UPDATE "user" SET "name" = 'Before' WHERE "id" = ?`, u.id);
    await b.sql(u.id, `DELETE FROM "session" WHERE "id" = ?`, old.id);
    said.length = 0;
    const r = await b.req(new Map(old.jar), "GET", route);
    expect([r.status, r.json?.session ?? null, said, await name()]).toEqual([route === "/token" ? 401 : 200, null, ["401", "401"], "Before"]);
  });
});

describe("a sign-in in a browser whose session ended elsewhere, with `anonymous()`, whose hook asks for that session", () => {
  const w = worlds["every plugin, N = 1"]!;
  const b = browserOf(w);
  const token = `${w.prefix}.session_token`;
  /** Of a user or a guest: a browser with the cookies of a session that is gone. */
  async function ended(guest: boolean) {
    const u = await b.signUp();
    const old = await b.another(u.id, null);
    if (guest) await b.sql(u.id, `UPDATE "user" SET "isAnonymous" = 1 WHERE "id" = ?`, u.id);
    await b.sql(u.id, `DELETE FROM "session" WHERE "id" = ?`, old.id);
    return old.jar;
  }
  const sessionsOf = (id: string) => b.sql(id, `SELECT "id" FROM "session" WHERE "userId" = ?`, id);

  it.each([
    ["a user's", false, {}],
    ["a guest's", true, {}],
    ["a user's, not to be remembered", false, { rememberMe: false }],
  ])("%s: the browser has the new session at once", async (_whose, guest, more) => {
    const [jar, u] = [await ended(guest), await b.signUp()];
    const r = await b.req(jar, "POST", "/sign-in/email", { email: u.email, password, ...more });
    expect(r.status, r.text).toBe(200);
    const set = r.headers.getSetCookie().filter((c) => /\.(session_token|session_data)=/.test(c));
    expect(set.map((c) => [c.slice(0, c.indexOf("=")), /max-age=0/i.test(c)])).toEqual(expect.arrayContaining([[token, false], [`${w.prefix}.session_data`, false]]));
    expect(set.filter((c) => c.startsWith(`${token}=`))).toHaveLength(1);
    expect(r.headers.get("set-auth-token")).toBeTruthy();
    expect(jar.has(`${w.prefix}.dont_remember`)).toBe("rememberMe" in more);
    expect((await b.req(jar, "GET", "/list-sessions")).status).toBe(200);
    expect((await b.req(jar, "GET", "/get-session")).json.user.id).toBe(u.id);
  });

  it.each(["signed", "unsigned, its row still there"])("with the ended session as a bearer (%s): the answer names the new one", async (how) => {
    const [a, u] = [await b.signUp(), await b.signUp()];
    const { jar, id, token: plain } = await b.another(a.id, null);
    if (how === "signed") await b.sql(a.id, `DELETE FROM "session" WHERE "id" = ?`, id);
    else await b.sql(a.id, `UPDATE "session" SET "expiresAt" = ? WHERE "id" = ?`, new Date(Date.now() - 1000).toISOString(), id);
    const old = how === "signed" ? decodeURIComponent(jar.get(token)!) : plain;
    const r = await b.req(new Map(), "POST", "/sign-in/email", { email: u.email, password }, { authorization: `Bearer ${old}` });
    const now = r.headers.get("set-auth-token");
    expect([r.status, !!now, now === old]).toEqual([200, true, false]);
    expect((await b.req(new Map(), "GET", "/list-sessions", undefined, { authorization: `Bearer ${now}` })).status).toBe(200);
  });

  it("from another site: still refused for its origin", async () => {
    const [jar, u] = [await ended(false), await b.signUp()];
    expect((await b.req(jar, "POST", "/sign-in/email", { email: u.email, password }, { origin: "https://elsewhere.example" })).status).toBe(403);
  });

  it("a guest whose session goes on is linked as ever", async () => {
    const guest = new Map<string, string>();
    const anon = (await b.req(guest, "POST", "/sign-in/anonymous", {})).json.user.id as string;
    const u = await b.signUp();
    expect((await b.req(guest, "POST", "/sign-in/email", { email: u.email, password })).status).toBe(200);
    expect(linkedAccounts).toContainEqual({ anonymousUserId: anon, newUserId: u.id });
    expect((await b.req(guest, "GET", "/list-sessions")).status).toBe(200);
  });

  it("a change to another account of the browser, the current one's session having ended", async () => {
    const [a, u] = [await b.signUp(), await b.signUp()];
    const mine = (await b.sql(a.id, `SELECT "token" FROM "session" WHERE "userId" = ?`, a.id))[0]!.token;
    expect((await b.req(a.jar, "POST", "/sign-in/email", { email: u.email, password })).status).toBe(200);
    await b.sql(u.id, `DELETE FROM "session" WHERE "userId" = ?`, u.id);
    ember.readAfter = true;
    const r = await b.req(a.jar, "POST", "/multi-session/set-active", { sessionToken: mine });
    expect(r.status, r.text).toBe(200);
    expect((await b.req(a.jar, "GET", "/get-session")).json.user.id).toBe(a.id);
  });

  it("by a code in an email", async () => {
    const [jar, u] = [await ended(false), await b.signUp()];
    expect((await b.req(jar, "POST", "/email-otp/send-verification-otp", { email: u.email, type: "sign-in" })).status).toBe(200);
    const r = await b.req(jar, "POST", "/sign-in/email-otp", { email: u.email, otp: otps.get(u.email) });
    expect(r.status, r.text).toBe(200);
    expect((await b.req(jar, "GET", "/list-sessions")).status).toBe(200);
  });

  it("with a second factor to come, the answer takes the session back: no cookie of it stays", async () => {
    const [jar, u] = [await ended(false), await b.signUp()];
    await b.sql(u.id, `UPDATE "user" SET "twoFactorEnabled" = 1 WHERE "id" = ?`, u.id);
    const before = await sessionsOf(u.id);
    const r = await b.req(jar, "POST", "/sign-in/email", { email: u.email, password });
    expect([r.status, r.json.twoFactorRedirect]).toEqual([200, true]);
    expect(r.headers.getSetCookie().filter((c) => c.startsWith(`${token}=`)).map((c) => /max-age=0/i.test(c))).toEqual([true]);
    expect([...jar.keys()].filter((k) => k === token || k.startsWith(`${w.prefix}.session_data`))).toEqual([]);
    expect(await sessionsOf(u.id)).toEqual(before);
    expect((await b.req(jar, "GET", "/list-sessions")).status).toBe(401);
  });
});

it.each(Object.entries(worlds))("a sign-in in a browser whose session ended elsewhere, with a hook of the app's own that asks for the session after it (%s)", async (_name, w) => {
  const b = browserOf(w);
  const [a, u] = [await b.signUp(), await b.signUp()];
  const old = await b.another(a.id, null);
  await b.sql(a.id, `DELETE FROM "session" WHERE "id" = ?`, old.id);
  ember.readAfter = true;
  expect((await b.req(old.jar, "POST", "/sign-in/email", { email: u.email, password })).status).toBe(200);
  expect((await b.req(old.jar, "GET", "/get-session")).json.user.id).toBe(u.id);
});

describe("a sign-in at N = 4 while the Auth shard of the browser's former session does not answer", () => {
  const w = worlds["organizations, N = 4"]!;
  const b = browserOf(w);
  const token = `${w.prefix}.session_token`;
  const signIn = async (jar: Map<string, string>, headers: Record<string, string>) => {
    const u = await b.signUp();
    return { u, go: () => b.req(jar, "POST", "/sign-in/email", { email: u.email, password }, headers) };
  };
  const link = async (jar: Map<string, string>, headers: Record<string, string>) => {
    const u = await b.signUp();
    expect((await b.req(new Map(), "POST", "/sign-in/magic-link", { email: u.email })).status).toBe(200);
    const one = magicLinks.findLast((m) => m.email === u.email)!;
    return { u, go: () => b.req(jar, "GET", `/magic-link/verify?token=${one.token}`, undefined, headers) };
  };

  it.each([
    ["its cookie", false, false, signIn],
    ["its bearer", true, false, signIn],
    ["its cookie, and the shard hangs", false, true, signIn],
    ["its cookie, by a link that is good for one use", false, false, link],
  ])("with %s: signed in, and nothing of the failure is in the answer", async (_what, bearer, hangs, way) => {
    let [asked, over] = [0, () => {}];
    const gate = new Promise<void>((r) => (over = r));
    const former = await b.signUp();
    const old = (await b.another(former.id, null)).jar;
    const [jar, headers]: [Map<string, string>, Record<string, string>] = bearer ? [new Map(), { authorization: `Bearer ${decodeURIComponent(old.get(token)!)}` }] : [old, {}];
    // The sign-in runs on its user's home: another one than the former session's.
    let next = await way(jar, headers);
    while (b.home(next.u.id) === b.home(former.id)) next = await way(jar, headers);
    tenantHooks.remote = async (_op, model) => {
      if (model !== "session") return;
      asked++;
      if (hangs) await gate;
      throw new Error("test: this Auth shard does not answer");
    };
    const r = await next.go();
    tenantHooks.remote = undefined;
    over();
    expect(r.status, r.text).toBe(200);
    expect((await b.req(jar, "GET", "/get-session")).json.user.id).toBe(next.u.id);
    expect(asked).toBe(1);
  });
});

it("a sign-in at N = 4 from a browser whose session ends while a hook runs before it: the hook finds it ended, whatever was read first", async () => {
  const b = browserOf(worlds["organizations, N = 4"]!);
  const former = await b.signUp();
  const old = await b.another(former.id, null);
  let u = await b.signUp();
  while (b.home(u.id) === b.home(former.id)) u = await b.signUp();
  const found: unknown[] = [];
  ember.before = async (ctx) => {
    if (ctx.path !== "/sign-in/email") return;
    await b.sql(former.id, `DELETE FROM "session" WHERE "id" = ?`, old.id);
    found.push(await getSessionFromCtx(ctx as never));
  };
  let asked = 0;
  tenantHooks.remote = async (_op, model) => void (asked += Number(model === "session"));
  await b.req(old.jar, "POST", "/sign-in/email", { email: u.email, password });
  expect([asked, found]).toEqual([2, [null]]);
});

it.each([["a key of the app's own", "Bearer app-service-key-123"], ["another scheme", "Basic YTpi"]])("an `authorization` that is no session's reaches the app on a sign-in: %s", async (what, authorization) => {
  const b = browserOf(worlds["organizations, N = 1"]!);
  const [a, u] = [await b.signUp(), await b.signUp()];
  const old = await b.another(a.id, null);
  await b.sql(a.id, `DELETE FROM "session" WHERE "id" = ?`, old.id);
  const seen: unknown[] = [];
  ember.before = async (ctx) => void seen.push(ctx.headers?.get("authorization"));
  // Without cookies, and beside those of a session that ended.
  for (const jar of [new Map<string, string>(), old.jar]) expect((await b.req(jar, "POST", "/sign-in/email", { email: u.email, password }, { authorization })).status, what).toBe(200);
  expect(seen).toEqual([authorization, authorization]);
});

describe.each([1, 4])("what an answer writes into the browser's cookie cache (N = %i)", (N) => {
  const w = worlds[`organizations, N = ${N}`]!;
  const b = browserOf(w);
  const data = `${w.prefix}.session_data`;
  /** The answer's cookies, by name. */
  const sets = async (jar: Map<string, string>, method: string, path: string, body?: unknown) => {
    const r = await b.req(new Map(jar), method, path, body);
    expect(r.status, r.text).toBe(200);
    return r.headers.getSetCookie().map((c) => c.slice(0, c.indexOf("=")));
  };

  it("an endpoint that only read the session sends back nothing that the browser has: a sign-out meanwhile is not undone", async () => {
    const u = await b.signUp();
    const { jar } = await b.another(u.id, null);
    for (const path of ["/list-sessions", "/list-accounts", "/organization/list"]) expect([path, ...(await sets(jar, "GET", path))]).not.toContain(data);
    // In several cookies as well.
    await b.req(jar, "POST", "/update-user", { image: `https://img.example/${"a".repeat(6000)}` });
    expect([...jar.keys()].filter((k) => k.startsWith(`${data}.`)).length).toBeGreaterThan(1);
    expect((await sets(jar, "GET", "/list-sessions")).filter((k) => k.startsWith(data))).toEqual([]);
  });

  it("what it has not is written: none sent, another content, and what a change or a renewal writes", async () => {
    const u = await b.signUp();
    const { jar } = await b.another(u.id, null);
    const none = new Map([...jar].filter(([k]) => k !== data));
    expect(await sets(none, "GET", "/list-sessions")).toContain(data);
    // Changed by another browser of the user.
    await b.sql(u.id, `UPDATE "user" SET "name" = 'Elsewhere' WHERE "id" = ?`, u.id);
    expect(await sets(jar, "GET", "/list-sessions")).toContain(data);
    await b.req(jar, "GET", "/get-session");
    for (const path of ["/get-session", "/token"]) expect([path, ...(await sets(jar, "GET", path))]).toContain(data);
    // The same values again: the session's cookie goes with them, so it is a change.
    expect(await sets(jar, "POST", "/update-user", { name: "Elsewhere" })).toEqual(expect.arrayContaining([data, `${w.prefix}.session_token`]));
    expect(await sets(jar, "POST", "/sign-out")).toEqual(expect.arrayContaining([data, `${w.prefix}.session_token`]));
  });
});
