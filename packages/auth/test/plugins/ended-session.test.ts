/**
 * A session that ended is over for every endpoint of the Auth object, whatever its browser still holds: the session is the
 * row's, never the cookie cache's (`withoutCachedSession`). First a walk over every endpoint that the apps here have, by
 * both ways into Better Auth (HTTP and `auth.api`), so that a new plugin or a new Better Auth is in it by itself; then
 * each way in which a session ends, at one Auth object and at N = 4.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { freshSessionMiddleware, requestOnlySessionMiddleware, sensitiveSessionMiddleware, sessionMiddleware } from "better-auth/api";
import { afterEach, describe, expect, it } from "vitest";
import { randomAlnum, shardOf, taggedRandom } from "../../src/routing.ts";
import { ember } from "./auth.config.ts";
import { ORIGIN, password, rnd } from "./helpers.ts";
import { MAIN, tenantWorld } from "./tenant-world.ts";
import { auth as plug, cmdShardName, tenantFour, tenantHooks, tenantOne } from "./worker.ts";

/** What the sampler uses of a zod schema (Better Auth's own zod, which this package does not depend on). */
type Schema = { toJSONSchema(o: { io: "input"; unrepresentable: "any" }): unknown };
type Endpoint = { path?: string; options?: { method?: string | string[]; body?: Schema; query?: Schema; use?: unknown[]; metadata?: { SERVER_ONLY?: boolean } } };
type Data = Record<string, unknown>;
interface World { auth: typeof plug; n: number; prefix: string; stub(k: number): DurableObjectStub }
const worlds: Record<string, World> = {
  "every plugin, N = 1": { auth: plug, n: 1, prefix: "plug", stub: () => plug.stub() as unknown as DurableObjectStub },
  "organizations, N = 1": { auth: tenantOne as never, n: 1, prefix: "plug-tenant", stub: () => env.AUTH_TENANT_ONE.get(env.AUTH_TENANT_ONE.idFromName("auth")) },
  "organizations, N = 4": { auth: tenantFour as never, n: 4, prefix: "plug-tenant", stub: (k) => env.AUTH_TENANT_FOUR.get(env.AUTH_TENANT_FOUR.idFromName(cmdShardName(k))) },
};

afterEach(() => {
  ember.seen = undefined;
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
      headers: { origin: ORIGIN, "cf-connecting-ip": address(), ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
    secret ??= await runInDurableObject(w.stub(0), async (i) => ((await (i as unknown as { auth: { $context: Promise<{ secret: string }> } }).auth.$context).secret));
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
  return { home, sql, req, signUp, signIn, another };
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

const SESSION_MIDDLEWARES = new Set<unknown>([sessionMiddleware, freshSessionMiddleware, sensitiveSessionMiddleware, requestOnlySessionMiddleware]);
/** Whether an endpoint declares that it takes a session: one of Better Auth's middlewares for it, or one made over them. */
const declares = (use: unknown[] | undefined): boolean => !!use?.some((m) => SESSION_MIDDLEWARES.has(m) || declares((m as { options?: { use?: unknown[] } }).options?.use));

describe.each(Object.entries(worlds))("%s", (_name, w) => {
  const b = browserOf(w);

  it("no endpoint takes the session of a browser whose session ended, over HTTP or by a server-side call", async () => {
    const u = await b.signUp();
    const org = (await b.req(u.jar, "POST", "/organization/create", { name: "Org", slug: `ended-${rnd()}` })).json.id as string;
    const endpoints = await runInDurableObject(w.stub(0), (i) => Object.entries((i as unknown as { auth: { api: Record<string, Endpoint> } }).auth.api));
    const known: Data = { organizationId: org, organizationSlug: "ended", role: "member", newEmail: `new-${rnd()}@example.test`, slug: `s-${rnd()}`, permission: { member: ["create"] }, permissions: { member: ["create"] }, currentPassword: password, newPassword: password, password, userId: u.id, provider: "google", providerId: "acme", callbackURL: "/", disableCookieCache: undefined, disableRefresh: undefined };
    const ghost = await b.another(u.id, org);
    await b.sql(u.id, `DELETE FROM "session" WHERE "id" = ?`, ghost.id);

    let seen = false;
    ember.seen = (_path, s) => void (seen ||= !!s);
    /** What a call says about its session: what Better Auth's hooks see of it, and the answer's status and code. */
    type Said = { seen: boolean; status: unknown; code: unknown };
    const [ghosts, unproven, takes]: [string[], string[], string[]] = [[], [], []];
    for (const [name, e] of endpoints) {
      const o = e.options ?? {};
      const method = (Array.isArray(o.method) ? o.method[0] : o.method) ?? "GET";
      const input = () => [sample(o.body, known), sample(o.query, known) as Data | undefined] as const;
      const http = async (jar: Map<string, string>): Promise<Said> => {
        const [body, query] = input();
        const qs = new URLSearchParams(Object.entries(query ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();
        const r = await b.req(new Map(jar), method, `${e.path!.replace(/:\w+|\*\*?/g, "sampled")}${qs ? `?${qs}` : ""}`, method === "GET" ? undefined : (body ?? {}));
        return { seen, status: r.status, code: r.json?.code };
      };
      const api = async (jar: Map<string, string>): Promise<Said> => {
        const [body, query] = input();
        const r = await w.auth.api(name, { headers: [["cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; ")], ["origin", ORIGIN]], ...(body === undefined ? {} : { body }), ...(query ? { query } : {}) }, env as never)
          .catch(() => ({ ok: false, error: { status: "threw", code: undefined } })) as { ok: boolean; error?: { status: unknown; code: unknown } };
        return { seen, status: r.ok ? 200 : r.error!.status, code: r.error?.code };
      };
      for (const [way, call] of [...(e.path && !o.metadata?.SERVER_ONLY ? [["HTTP", http] as const] : []), ["auth.api", api] as const]) {
        const say = (jar: Map<string, string>) => (seen = false, call(jar));
        const nobody = await say(new Map());
        // The ended session is answered as a browser without a cookie is.
        const ended = await say(ghost.jar);
        if (ended.seen || ended.status !== nobody.status || ended.code !== nobody.code) ghosts.push(`${way} ${name}: ${JSON.stringify([nobody, ended])}`);
        // A live one is not, which shows that the sampled call gets as far as the session.
        const live = await say((await b.another(u.id, org)).jar);
        if (live.seen || live.status !== nobody.status || live.code !== nobody.code) takes.push(`${way} ${name}`);
        else if (declares(o.use)) unproven.push(`${way} ${name}: ${JSON.stringify([nobody, live])}`);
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
