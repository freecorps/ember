/**
 * #217 c1 in workerd (docs/design/auth-sharding.md §2, §18 c1 row): 4 real Auth shards of `AUTH_SHARDS` under the
 * internal `testShards` flag (test/worker.ts).
 *
 * - 33-character session tokens verify in `lookupSession`, routed to their shard by tag, with API keys on (a tagged
 *   token is a session token, never an API key);
 * - a misrouted request is refused (`AuthMisrouted`): another index named by the Worker, a session lookup for another
 *   shard's token, an object that is none of the shards;
 * - the flag off gives today's DDL, and N > 1 adds only c2's directory and c5a1's references (the four tables naming a
 *   user without that reference, their indexes `_s`; c1 changes none) with c5a2's user meta and registrations in flight. The flag at N = 1 is compared
 *   with the base config (`AUTH_NOSYNC`, the same config). N > 1 is compared with its own config with the flag off
 *   (`AUTH_SHARDS_OFF`): that config adds organization teams (review B-6 on #381), whose tables and session column the
 *   base config has not, so only the same config with sharding off isolates what the flag adds;
 * - every shard's RPCs are counted per operation under `auth`, with the location hint on every shard's stub;
 * - per-user admin RPCs and server-side `api()` route by the owner's tag, and a shard refuses another shard's user (what
 *   needs every shard runs on every shard since c6: test/shards-status.test.ts, shards-users.test.ts, shards-keys.test.ts);
 * - API keys carry their owner's shard suffix and verify on that shard (D-71).
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { bucketOfApiKey, bucketOfTag, place, importPlaceKey, keepHighBits, shardOf, taggedRandom, TAGGED_LENGTH } from "../src/routing.ts";
import { authStub, uncountedAuthStub } from "../src/stub.ts";
import { isSessionTokenShape, type AuthRpc } from "../src/worker.ts";
import { Client, ORIGIN, rnd, worker } from "./helpers.ts";
import { shardsAuth, shardsLazy, shardsN1Auth, SHARDS_PLACE_KEY } from "./worker.ts";

const N = 4;
const bindings = env as unknown as Record<string, unknown>;
const shardStub = (k: number) => authStub<AuthRpc>(bindings, "AUTH_SHARDS", "auth", { shard: k });

/** A sign-up run on shard `k` directly (c1 routes keyed requests to shard 0; c4 routes them by their key). */
/** How many sessions of `userId` shard `k` holds. */
const sessionsOn = async (k: number, userId: string) =>
  runInDurableObject(uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k }), (_i, state) => Number(state.storage.sql.exec(`SELECT COUNT(*) AS "n" FROM "session" WHERE "userId" = ?`, userId).one().n));

async function signUpOn(k: number, email = `${rnd()}@shards.test`) {
  const request = new Request(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "x-ember-auth-shard": String(k) },
    body: JSON.stringify({ email, password: "password-123456", name: "S" }),
  });
  const res = await shardStub(k).handle(request);
  expect(res.status).toBe(200);
  return { email, ...((await res.json()) as { token: string; user: { id: string } }) };
}

/** `lookupSession` on shard `k` from the test Worker (`/__test/shards-lookup`): a refusal as the Worker sees it. */
async function lookupVia(k: number, q: Parameters<AuthRpc["lookupSession"]>[0], instance?: string): Promise<unknown> {
  const res = await worker.fetch(`${ORIGIN}/__test/shards-lookup`, { method: "POST", body: JSON.stringify({ shard: k, q, ...(instance ? { instance } : {}) }) });
  return res.json();
}

/** An RPC on shard `k` from the test Worker (`/__test/shards-lookup`): its answer, or its refusal as the Worker sees it. */
async function rpcVia(k: number, op: "adminSessions" | "adminRevoke", q: unknown): Promise<unknown> {
  const res = await worker.fetch(`${ORIGIN}/__test/shards-lookup`, { method: "POST", body: JSON.stringify({ shard: k, op, q }) });
  return res.json();
}

const HOOK = Symbol.for("ember.singletonStub");
const g = globalThis as unknown as Record<symbol, unknown>;
afterEach(() => {
  delete g[HOOK];
});

describe("33-character session tokens (§2.2, §15 row 1)", () => {
  it("the session-token shape accepts 32 and 33 alphanumerics, signed or not, and nothing else", () => {
    const t33 = "e00a" + "A1".repeat(14) + "z";
    expect(t33.length).toBe(33);
    for (const ok of ["a".repeat(32), t33, `${t33}.sig`, `${t33}%2Esig`]) expect(isSessionTokenShape(ok)).toBe(true);
    for (const no of ["a".repeat(31), "a".repeat(34), `ak_${"a".repeat(64)}`, `${"a".repeat(32)}-e001`]) expect(isSessionTokenShape(no)).toBe(false);
  });

  it("a sign-up on shard k: its user in the email's bucket on k, its token tagged with the user's bucket", async () => {
    const key = await importPlaceKey(SHARDS_PLACE_KEY);
    for (const k of [1, 2, 3]) {
      const s = await signUpOn(k);
      expect(bucketOfTag(s.user.id)).toBe(keepHighBits(await place(key, "email:" + s.email), k, N));
      expect(s.token.length).toBe(TAGGED_LENGTH);
      expect(bucketOfTag(s.token)).toBe(bucketOfTag(s.user.id));
    }
  });

  it("verifies through lookupSession on the token's shard, as a bearer even with API keys on", async () => {
    const s = await signUpOn(2);
    const r = await shardsAuth.verifyDetailed(s.token);
    expect(r?.identity.subject).toBe(s.user.id);
    expect(r?.via).toBe("session");
    // The lazy Worker routes the same way.
    expect((await shardsLazy.verifyDetailed(s.token))?.identity.subject).toBe(s.user.id);
    // The stub of its shard answers the lookup; the session id routes there too.
    const info = await shardStub(2).lookupSession({ token: s.token });
    expect(info?.userId).toBe(s.user.id);
    expect((await shardStub(2).lookupSession({ sessionId: info!.sessionId }))?.userId).toBe(s.user.id);
  });

  it("the Worker routes a request by its session cookie's tag to that shard", async () => {
    const s = await signUpOn(3);
    for (const which of ["shards", "shards-lazy"]) {
      const c = new Client();
      c.jar.set("acme.session_token", encodeURIComponent(`${s.token}.unchecked-signature`));
      // The signature is not checked to route; the shard that gets it answers Better Auth's normal "no session".
      const res = await c.req("/api/auth/get-session", { headers: { "x-auth": which } });
      expect(res.status).toBe(200);
      expect(res.json).toBeNull();
      const bearer = await new Client().req("/api/auth/get-session", { headers: { "x-auth": which, authorization: `Bearer ${s.token}` } });
      expect(bearer.status).toBe(200);
      expect(bearer.json?.user?.id).toBe(s.user.id);
      expect(shardOf(bearer.json?.session?.id, N)).toBe(3);
    }
  });
});

describe("the shard self-check (§2.1)", () => {
  it("refuses a request the Worker routed to another index, with AuthMisrouted (both options and old-Worker headers)", async () => {
    // New Worker path: routing shard passed via `AuthHandleOptions`.
    const viaOpts = await shardStub(1).handle(new Request(`${ORIGIN}/api/auth/ok`), undefined, { shard: 2 });
    expect(viaOpts.status).toBe(500);
    expect(await viaOpts.json()).toMatchObject({ code: "AuthMisrouted" });
    expect((await shardStub(1).handle(new Request(`${ORIGIN}/api/auth/ok`), undefined, { shard: 1 })).status).toBe(200);
    for (const bad of [-1, 1.5, Number.NaN]) {
      const r = await shardStub(1).handle(new Request(`${ORIGIN}/api/auth/ok`), undefined, { shard: bad });
      expect(r.status).toBe(500);
      expect(await r.json()).toMatchObject({ code: "AuthMisrouted" });
    }
    // Disagreement between `opts.shard` and an old-Worker header is refused as misrouted.
    const disagree = await shardStub(1).handle(new Request(`${ORIGIN}/api/auth/ok`, { headers: { "x-ember-auth-shard": "2" } }), undefined, { shard: 1 });
    expect(disagree.status).toBe(500);
    expect(await disagree.json()).toMatchObject({ code: "AuthMisrouted" });
    // Old-Worker-new-DO compatibility: headers alone are still honored and checked.
    const res = await shardStub(1).handle(new Request(`${ORIGIN}/api/auth/ok`, { headers: { "x-ember-auth-shard": "2" } }));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "AuthMisrouted" });
    // Its own index, or no header/option (an internal call), is served.
    expect((await shardStub(1).handle(new Request(`${ORIGIN}/api/auth/ok`, { headers: { "x-ember-auth-shard": "1" } }))).status).toBe(200);
    expect((await shardStub(1).handle(new Request(`${ORIGIN}/api/auth/ok`))).status).toBe(200);
    // A malformed index is another index.
    expect((await shardStub(1).handle(new Request(`${ORIGIN}/api/auth/ok`, { headers: { "x-ember-auth-shard": "x" } }))).status).toBe(500);
  });

  it("refuses a session lookup for another shard's token or session id", async () => {
    const s = await signUpOn(2);
    const refused = { ok: false, name: "AuthMisrouted" };
    expect(await lookupVia(1, { token: s.token })).toMatchObject({ ...refused, message: "AuthMisrouted: routed to Auth shard 2, reached 1" });
    const sid = (await shardStub(2).lookupSession({ token: s.token }))!.sessionId;
    expect(await lookupVia(0, { sessionId: sid })).toMatchObject({ ...refused, message: "AuthMisrouted: routed to Auth shard 2, reached 0" });
    expect(await lookupVia(3, { headers: [["authorization", `Bearer ${s.token}`]] })).toMatchObject(refused);
    // A legacy (untagged) value is shard 0's.
    expect(await lookupVia(0, { token: "a".repeat(32) })).toEqual({ ok: true, value: null });
    expect(await lookupVia(1, { token: "a".repeat(32) })).toMatchObject(refused);
  });

  it("an object that is none of the N shards refuses everything", async () => {
    const stranger = authStub<AuthRpc>(bindings, "AUTH_SHARDS", "not-an-auth-shard");
    const res = await stranger.handle(new Request(`${ORIGIN}/api/auth/ok`));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "AuthMisrouted" });
    expect(await lookupVia(0, { token: "a".repeat(32) }, "not-an-auth-shard")).toMatchObject({ ok: false, name: "AuthMisrouted" });
  });
});

describe("per-user admin and server-side api() at N = 4 (§9, review A F1)", () => {
  const e = bindings as never;

  it("admin.sessions and admin.revoke go to the user's shard, which revokes; another shard refuses the user", async () => {
    for (const auth of [shardsAuth, shardsLazy]) {
      const s = await signUpOn(2);
      const sids = (await auth.admin.sessions(e, s.user.id)).map((x) => x.id);
      expect(sids).toHaveLength(1);
      // A shard asked about another shard's user refuses it (AuthMisrouted), never answers [] or { revoked: 0 }.
      expect(await rpcVia(0, "adminSessions", s.user.id)).toMatchObject({ ok: false, name: "AuthMisrouted" });
      expect(await rpcVia(0, "adminRevoke", { userId: s.user.id })).toMatchObject({ ok: false, name: "AuthMisrouted" });
      // The claims the user's shard knows (#218 7a′2; `plan` from the test config's `ember.claims`); `org` stays unknown
      // at N > 1 (memberships live on the orgs' shards).
      expect(await auth.admin.revoke(e, { userId: s.user.id })).toEqual({ revoked: 1, claims: { email: [s.email], name: ["S"], emailVerified: [], sid: sids, plan: ["free"] } });
      expect(await shardStub(2).lookupSession({ token: s.token })).toBeNull();
    }
  });

  it("api() routes by its credential, then the owner ids it names (#217 c3a lifts the two-shard refusal), and a shard checks it again", async () => {
    const s = await signUpOn(2);
    const other = await signUpOn(1);
    const headers: [string, string][] = [["authorization", `Bearer ${s.token}`]];
    for (const auth of [shardsAuth, shardsLazy]) {
      expect(await auth.api("getSession", { headers })).toMatchObject({ ok: true, value: { user: { id: s.user.id } } });
      // The credential names shard 2 and the body another shard's user: the credential's shard serves it (c3a-1).
      const listed = await auth.api("listSessions", { headers, body: { userId: other.user.id } });
      expect(listed).toMatchObject({ ok: true });
      expect((listed as { value: Array<{ userId: string }> }).value.map((x) => x.userId)).toEqual([s.user.id]);
      // A write naming another shard's row (gotcha 23: never answered from the serving shard's own rows): shard 2 serves
      // it, the router reads the other user's session on shard 1, and Better Auth's owner check leaves it there.
      const revoked = await auth.api("revokeSession", { headers, body: { token: other.token } });
      expect(revoked).toEqual({ ok: true, value: { status: true } });
      expect(await sessionsOn(1, other.user.id)).toBe(1);
      expect(await sessionsOn(2, other.user.id)).toBe(0);
      expect(await sessionsOn(2, s.user.id)).toBe(1);
    }
    // The same call with the token of the caller's own second session, signed in on shard 2: deleted there.
    const second = await shardsAuth.api("signInEmail", { body: { email: s.email, password: "password-123456" } });
    const token2 = (second as { value: { token: string } }).value.token;
    expect(await sessionsOn(2, s.user.id)).toBe(2);
    expect(await shardsAuth.api("revokeSession", { headers, body: { token: token2 } })).toEqual({ ok: true, value: { status: true } });
    expect(await sessionsOn(2, s.user.id)).toBe(1);
    expect(await shardStub(0).api("getSession", { headers })).toMatchObject({ ok: false, error: { status: 500, code: "AuthMisrouted" } });
  });
});

describe("API keys at N = 4 (D-71)", () => {
  it("a key minted for a user on shard 2 ends with that user's suffix and verifies there, by bearer and by header", async () => {
    const s = await signUpOn(2);
    // `api()` passes headers, so Better Auth reads it as a client request: the key is the session's user's.
    const created = await shardsAuth.api("createApiKey", { headers: [["authorization", `Bearer ${s.token}`]], body: {} });
    expect(created.ok).toBe(true);
    const key = (created as { value: { key: string } }).value.key;
    expect(bucketOfApiKey(key)).toBe(bucketOfTag(s.user.id));
    expect((await shardsAuth.verifyDetailed(key))?.identity.subject).toBe(s.user.id);
    expect((await shardsLazy.verifyDetailed(key))?.identity.subject).toBe(s.user.id);
    for (const which of ["shards", "shards-lazy"]) {
      const res = await worker.fetch(`${ORIGIN}/api/auth/get-session`, { headers: { "x-auth": which, origin: ORIGIN, "x-api-key": key } });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { user: { id: string } }).user.id).toBe(s.user.id);
    }
    // `verifyApiKey` (server-only, `api()`'s alone): routed by the body's key to its suffix's shard (review A-1 on #374).
    for (const a of [shardsAuth, shardsLazy]) {
      expect(await a.api("verifyApiKey", { body: { key } })).toMatchObject({ ok: true, value: { valid: true, key: { referenceId: s.user.id } } });
    }
    // Shard 0 holds no row of it: a call or a request that reaches it is refused, never answered "not found".
    expect(await shardStub(0).api("verifyApiKey", { body: { key } })).toMatchObject({ ok: false, error: { status: 500, code: "AuthMisrouted" } });
    const onZero = await shardStub(0).handle(new Request(`${ORIGIN}/api/auth/get-session`, { headers: { origin: ORIGIN, "x-api-key": key, "x-ember-auth-shard": "0" } }));
    expect(onZero.status).toBe(500);
    expect(await onZero.json()).toMatchObject({ code: "AuthNotRoutable", message: expect.stringContaining("not routed here by that API key") });
  });

  it("addMember with a key of another shard than the organization's (#604): it runs where the key is; into a team it is refused, with nothing written", async () => {
    const [owner, keyed, plain] = [await signUpOn(1), await signUpOn(3), await signUpOn(3)];
    const bearer = (token: string): [string, string][] => [["authorization", `Bearer ${token}`]];
    const made = async (endpoint: string, body: object, token: string) => {
      const r = await shardsAuth.api(endpoint, { headers: bearer(token), body: body as Record<string, unknown> });
      expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
      return (r as { value: Record<string, string> }).value;
    };
    const org = await made("createOrganization", { name: "S", slug: `s-${rnd()}` }, owner.token);
    expect(shardOf(org.id!, N)).toBe(1);
    const team = await made("createTeam", { name: "T", organizationId: org.id }, owner.token);
    const { key } = await made("createApiKey", {}, keyed.token);
    const add = (body: object) => shardsAuth.api("addMember", { headers: [["x-api-key", key!]], body: { role: "member", organizationId: org.id, ...body } });
    const members = (userId: string) =>
      runInDurableObject(uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: 1 }), (_i, s) => Number(s.storage.sql.exec(`SELECT COUNT(*) AS "n" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`, userId, org.id!).one().n));
    expect(await add({ userId: plain.user.id, teamId: team.id })).toMatchObject({ ok: false, error: { status: 500, code: "AuthNotRoutable", message: expect.stringContaining("without the key") } });
    expect(await members(plain.user.id)).toBe(0);
    expect(await add({ userId: plain.user.id })).toMatchObject({ ok: true, value: { userId: plain.user.id, organizationId: org.id } });
    expect(await members(plain.user.id)).toBe(1);
  });

  it("a bearer whose tag and shape disagree, or that no header can carry, is invalid (null), never a router refusal or a throw (#424)", async () => {
    // A bearer whose part before its first `.` is 33 characters starting with a tag (bucket 1: shard 1) but that is not
    // session-shaped (the 33rd is `-`): the Auth DO reads it as an API key, whose missing suffix names shard 0. Only a
    // key of at least 64 characters reaches the router (the API-key plugin refuses a shorter one first): the lookup
    // must reach the shard the router expects, so the answer is no session, never `AuthNotRoutable` (a 503).
    const mixed = "e001" + "a".repeat(28) + "-";
    expect(mixed.length).toBe(TAGGED_LENGTH);
    expect(isSessionTokenShape(mixed)).toBe(false);
    const long = `${mixed}.${"b".repeat(64)}`;
    const routed = [long, `%65${long.slice(1)}`, `e002${"a".repeat(28)}-.${"b".repeat(64)}-e001xxxx`];
    for (const t of routed) expect(t.length).toBeGreaterThanOrEqual(64);
    for (const t of [...routed, mixed, `%65${mixed.slice(1)}`, "a\nb", "a\u0000b"]) {
      for (const a of [shardsAuth, shardsLazy]) expect(await a.verifyDetailed(t)).toBeNull();
    }
    // The Auth DO itself, past the verifier's guard: a token no header can carry is no session, on any shard.
    for (const k of [0, 1]) for (const t of ["a\nb", "a\u0000b"]) expect(await shardStub(k).lookupSession({ token: t })).toBeNull();
  });

  it("at N = 1 an apiKey from @better-auth/api-key is accepted, and keys and tokens keep today's shape (review A F9)", async () => {
    const r = (await shardsN1Auth.api("signUpEmail", { body: { email: `${rnd()}@n1.test`, password: "password-123456", name: "N" } })) as { ok: true; value: { token: string; user: { id: string } } };
    expect(r.ok).toBe(true);
    for (const v of [r.value.token, r.value.user.id]) {
      expect(v).toMatch(/^[A-Za-z0-9]{32}$/);
      expect(bucketOfTag(v)).toBeUndefined();
    }
    const created = (await shardsN1Auth.api("createApiKey", { headers: [["authorization", `Bearer ${r.value.token}`]], body: {} })) as { ok: true; value: { key: string } };
    expect(created.value.key).toMatch(/^[A-Za-z]{64}$/);
    expect(bucketOfApiKey(created.value.key)).toBeUndefined();
  });
});

describe("an import of existing rows (Gitar on #361)", () => {
  const at = "2026-01-02T03:04:05.000Z";
  const rows = (id = `usr_${rnd()}`) => ({
    users: [{ id, email: `imported-${rnd()}@shards.test`, name: "I", emailVerified: 1, image: null, createdAt: at, updatedAt: at }],
    accounts: [{ id: `acc_${rnd()}`, accountId: id, providerId: "github", userId: id, createdAt: at, updatedAt: at }],
  });
  const idsIn = (stub: unknown, table: string, id: string) =>
    runInDurableObject(stub as DurableObjectStub, (_i, state) => state.storage.sql.exec(`SELECT id FROM "${table}" WHERE id = ?`, id).toArray().map((r) => r.id));

  it("keeps legacy ids at N = 1 and on shard 0 at N = 4; another shard, or a tagged id of another bucket, is refused", async () => {
    for (const stub of [uncountedAuthStub<AuthRpc>(bindings, "AUTH_SHARDS_N1", "auth"), uncountedAuthStub<AuthRpc>(bindings, "AUTH_SHARDS", "auth", { shard: 0 })]) {
      const r = rows();
      expect(await stub.importUsers(r)).toEqual({ ok: true, users: 1, accounts: 1, skipped: 0 });
      expect(await idsIn(stub, "user", r.users[0]!.id)).toEqual([r.users[0]!.id]);
      expect(await idsIn(stub, "account", r.accounts[0]!.id)).toEqual([r.accounts[0]!.id]);
    }
    // Legacy ids route to shard 0: another shard does not take them, and a tagged id must be in its row's bucket.
    expect(await uncountedAuthStub<AuthRpc>(bindings, "AUTH_SHARDS", "auth", { shard: 2 }).importUsers(rows())).toMatchObject({ ok: false });
    const tagged = rows(taggedRandom(1));
    expect(await uncountedAuthStub<AuthRpc>(bindings, "AUTH_SHARDS", "auth", { shard: 0 }).importUsers(tagged)).toMatchObject({ ok: false });
    expect(await idsIn(uncountedAuthStub(bindings, "AUTH_SHARDS", "auth", { shard: 0 }), "user", tagged.users[0]!.id)).toEqual([]);
  });
});

describe("DDL (§2.1, §18 c1 row)", () => {
  type Row = { type: string; name: string; tbl_name: string; sql: string | null };
  const schemaOf = async (binding: string, instance: string, shard = 0): Promise<Row[]> => {
    const stub = uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, binding, instance, { shard });
    await stub.stats();
    return runInDurableObject(stub as unknown as DurableObjectStub, (_i, state) =>
      state.storage.sql.exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE '_cf_%' ORDER BY type, name").toArray() as unknown as Row[],
    );
  };

  it("the flag off gives today's DDL, the flag at N = 1 the same, and N > 1 adds exactly c2's directory, c5a1's and c5a2's references, c5c's profile-sync record and c5b1's membership mirror", async () => {
    // AUTH_NOSYNC: the same config with no profile sync, as the shards' (no user journal triggers).
    const today = await schemaOf("AUTH_NOSYNC", `ddl-${rnd()}`);
    expect(today.some((r) => r.name === "user" && r.type === "table")).toBe(true);
    expect(await schemaOf("AUTH_SHARDS_N1", `ddl-${rnd()}`)).toEqual(today);
    // N > 1 is compared with its own config with the flag off (AUTH_SHARDS_OFF): that config adds organization teams
    // (review B-6 on #381), whose tables and session column the base config has not.
    const off = await schemaOf("AUTH_SHARDS_OFF", `ddl-${rnd()}`);
    expect(off.some((r) => r.name === "team" && r.type === "table")).toBe(true);
    // c2 (§5.1): the directory's tables, the queue, and the commit triggers, on every Auth shard; nothing else (c1
    // changed none). `sqlite_sequence` comes with the queue's AUTOINCREMENT.
    const directory = (r: Row) => /^_ember_auth_(dir|req_grants|bindings|queue)/.test(r.name) || r.name === "sqlite_sequence";
    // c5a1 (§6.2): the organization tier's tables naming a user lose exactly their reference to the user table, and
    // their indexes take the `_s` suffix; the references' tables and triggers are added. c5a2 (§6.3, D-c18): the user
    // meta row with its index and the user table's triggers, and the registrations in flight. c5c (§5.2): the record of
    // each user's last profile row per app shard (`_ember_auth_user_sev`) and its index.
    const refs = (r: Row) => /^_ember_auth_(refs|member_users|ref_|user_meta|user_sev)/.test(r.name) || r.name.endsWith("__ember_user_cascade");
    // c5b1 (§6.4): the membership mirror's two tables and their indexes, and its triggers (insert, update, delete per
    // row table, one per parent table, and the user's delete).
    const mirror = (r: Row) => /^_ember_auth_(memberships|team_memberships|mirror_)/.test(r.name);
    // #402 (#407 m-1): the SSO domain index's table and its index, with the directory's on every shard, sso or not (this
    // config has none: no trigger of its own).
    const ssoIndex = (r: Row) => r.name.startsWith("_ember_auth_sso_");
    // The end of a membership clears the active organization (`active-org.ts`): on `member`, or at N > 1 on the mirror's rows.
    const activeOrg = (r: Row) => r.name === "_ember_active_org";
    expect(off.filter(activeOrg).map((r) => `${r.type} ${r.tbl_name}`)).toEqual(["trigger member"]);
    const orgUser = ["member", "teamMember", "invitation", "ssoProvider"];
    const byName = (a: Row, b: Row) => `${a.type}\0${a.name}`.localeCompare(`${b.type}\0${b.name}`);
    const expected = off
      .filter((r) => !activeOrg(r))
      .map((r) => {
        if (!orgUser.includes(r.tbl_name)) return r;
        if (r.type === "table" && r.sql) return { ...r, sql: r.sql.replace(/ REFERENCES "user"\("id"\) ON DELETE CASCADE/g, "") };
        // An index the DDL names (SQLite's own autoindexes, with no SQL, keep their names).
        if (r.type === "index" && r.sql) return { ...r, name: `${r.name}_s`, sql: r.sql.replace(`"${r.name}"`, `"${r.name}_s"`) };
        return r;
      })
      .sort(byName);
    expect(expected.filter((r) => orgUser.includes(r.tbl_name) && r.type === "table").length).toBeGreaterThan(0);
    for (const k of [0, 3]) {
      const shard = await schemaOf("AUTH_SHARDS", "auth", k);
      expect(shard.filter((r) => !directory(r) && !refs(r) && !mirror(r) && !ssoIndex(r) && !activeOrg(r)).sort(byName)).toEqual(expected);
      expect(shard.filter(activeOrg).map((r) => `${r.type} ${r.tbl_name}`)).toEqual(["trigger _ember_auth_memberships"]);
      expect(shard.filter(ssoIndex).map((r) => `${r.type} ${r.name}`).sort()).toEqual(["index _ember_auth_sso_domains_pid", "table _ember_auth_sso_domains"]);
      expect(shard.filter(mirror).map((r) => `${r.type} ${r.name}`).sort()).toEqual(
        [
          "index _ember_auth_memberships_org",
          "index _ember_auth_team_memberships_team",
          "table _ember_auth_memberships",
          "table _ember_auth_team_memberships",
          "trigger _ember_auth_mirror_user_d",
          ...["member", "teamMember"].flatMap((t) => ["d", "i", "p", "u"].map((x) => `trigger _ember_auth_mirror_${t}_${x}`)),
        ].sort(),
      );
      // Each trigger that queues names this shard (a user homed here is written in place, never queued).
      for (const t of ["member", "teamMember"]) expect(shard.find((r) => r.name === `_ember_auth_mirror_${t}_p`)!.sql, t).toContain(`cp."home" <> ${k} GROUP BY`);
      expect(shard.filter((r) => r.type === "table" && refs(r)).map((r) => r.name).sort()).toEqual(
        ["_ember_auth_member_users", "_ember_auth_ref_inflight", "_ember_auth_ref_pending", "_ember_auth_ref_tombs", "_ember_auth_ref_v", "_ember_auth_refs", "_ember_auth_user_meta", "_ember_auth_user_sev"],
      );
      // c5a1's triggers and indexes, by name, per table of §6.2 this config has (review A F4), each naming this shard.
      const present = orgUser.filter((t) => off.some((r) => r.type === "table" && r.name === t));
      expect(present.length).toBeGreaterThan(2);
      expect(shard.filter((r) => r.type === "index" && refs(r)).map((r) => r.name).sort()).toEqual(["_ember_auth_refs_dead", "_ember_auth_refs_queued_rows", "_ember_auth_user_meta_deleted", "_ember_auth_user_sev_pseq", ...present.map((t) => `_ember_auth_refs_${t}_user`)].sort());
      expect(shard.filter((r) => r.type === "trigger" && refs(r)).map((r) => r.name).sort()).toEqual(
        ["_ember_auth_refs_user_d", "_ember_auth_refs_user_i", "_ember_auth_refs_user_id", "_ember_auth_refs_user_u", ...present.flatMap((t) => [...["c", "d", "i", "u"].map((x) => `_ember_auth_refs_${t}_${x}`), `${t}__ember_user_cascade`])].sort(),
      );
      for (const t of present) expect(shard.find((r) => r.name === `_ember_auth_refs_${t}_d`)!.sql, t).toContain(`'o', ${k}, 'v'`);
      expect(shard.find((r) => r.name === "_ember_auth_refs_user_d")!.sql).toContain(`"shard" <> ${k};`);
      expect(shard.find((r) => r.name === "_ember_auth_refs_user_u")!.sql).toContain(`"shard" <> ${k};`);
      const triggers = shard.filter((r) => r.type === "trigger" && directory(r));
      // Four triggers per directory key of this config (insert, key change, delete, release on change), naming this shard.
      expect(triggers.length % 4).toBe(0);
      expect(triggers.map((t) => t.name)).toEqual(expect.arrayContaining(["_ember_auth_dir_email_user_i", "_ember_auth_dir_email_user_u", "_ember_auth_dir_email_user_d", "_ember_auth_dir_email_user_r"]));
      expect(triggers.find((t) => t.name === "_ember_auth_dir_email_user_i")!.sql).toContain(`d."home" = ${k} AND`);
      expect(shard.filter((r) => r.type === "table" && directory(r)).map((r) => r.name).sort()).toEqual(
        ["_ember_auth_bindings", "_ember_auth_dir", "_ember_auth_dir_seen", "_ember_auth_queue", "_ember_auth_queue_in", "_ember_auth_req_grants", "sqlite_sequence"],
      );
    }
  });
});

describe("stubs (§2.1, §12)", () => {
  it("every shard's RPCs are counted per operation under auth, with the location hint", async () => {
    const seen: unknown[][] = [];
    Object.defineProperty(g, HOOK, { value: (...a: unknown[]) => void seen.push(a), configurable: true, writable: true });
    for (const k of [0, 1, 2, 3]) {
      const stub = authStub<AuthRpc>(bindings, "AUTH_SHARDS", "auth", { shard: k, locationHint: "weur" });
      expect(Array.isArray((await stub.getJwks()).keys)).toBe(true);
    }
    expect(seen).toEqual([0, 1, 2, 3].map(() => ["auth", "getJwks"]));
  });

  it("shard 0 is the object named instance, shard k the one named instance:k", () => {
    const ns = env.AUTH_SHARDS;
    const id = (s: unknown) => (s as DurableObjectStub).id;
    expect(id(uncountedAuthStub(bindings, "AUTH_SHARDS", "auth")).equals(ns.idFromName("auth"))).toBe(true);
    expect(id(uncountedAuthStub(bindings, "AUTH_SHARDS", "auth", { shard: 0 })).equals(ns.idFromName("auth"))).toBe(true);
    expect(id(uncountedAuthStub(bindings, "AUTH_SHARDS", "auth", { shard: 3 })).equals(ns.idFromName("auth:3"))).toBe(true);
  });
});
