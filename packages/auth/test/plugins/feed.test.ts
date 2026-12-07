/**
 * #217 slice b2: the plugins' rows of §3.1's completeness table (docs/design/auth-refresh.md), through their real
 * endpoints, with the feed on (the internal test flag, `worker.ts`): admin, multiSession, SCIM, Stripe's customer id
 * and lastLoginMethod. The base config's writers are in `../refresh-feed.test.ts`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { authTablesManifest } from "../../src/codegen.ts";
import { FEED_TABLE } from "../../src/refresh/feed.ts";
import config, { magicLinks } from "./auth.config.ts";
import { Client, password, rnd, signedIn, signedUp } from "./helpers.ts";

const stub = () => env.AUTH.get(env.AUTH.idFromName("auth"));
const sql = <T = Record<string, unknown>>(q: string, ...p: unknown[]) => runInDurableObject(stub(), (_i, state) => state.storage.sql.exec(q, ...p).toArray() as T[]);
const head = async () => Number((await sql<{ seq: number }>(`SELECT seq FROM sqlite_sequence WHERE name = ?`, FEED_TABLE))[0]?.seq ?? 0);
/** The feed keys a step adds. */
async function added(step: () => Promise<unknown>) {
  const h = await head();
  await step();
  return (await sql<{ k: string }>(`SELECT k FROM "${FEED_TABLE}" WHERE seq > ? ORDER BY seq`, h)).map((r) => r.k);
}
const sorted = (ks: string[]) => [...new Set(ks)].sort();
const tables = authTablesManifest(config, { project: "plug" });
const userTable = tables.find((t) => t.model === "user")!;
const sessionTable = tables.find((t) => t.model === "session")!.table;
const sessionsOf = async (userId: string) => (await sql<{ id: string; token: string }>(`SELECT "id", "token" FROM "${sessionTable}" WHERE "userId" = ?`, userId)).map((s) => s);

async function adminBrowser() {
  const { user, email } = await signedUp("feed-admin", "Admin");
  const role = userTable.fields.find((f) => f.name === "role")!.column;
  await sql(`UPDATE "${userTable.table}" SET "${role}" = 'admin' WHERE "id" = ?`, user.id);
  const { c, r } = await signedIn(email);
  expect(r.status, r.text).toBe(200);
  return c;
}
/** A user with two sessions. */
async function target() {
  const t = await signedUp("feed-target", "Target");
  expect((await signedIn(t.email)).r.status).toBe(200);
  const sessions = await sessionsOf(t.user.id);
  expect(sessions).toHaveLength(2);
  return { ...t, sessions, rows: (extra: string[] = []) => sorted([...extra, ...sessions.map((s) => `s:${s.id}`)]) };
}

describe("completeness (§3.1): plugins", () => {
  it("admin: ban-user and update-user with banned (u: and every s:), set-role (u:), set-user-password (none)", async () => {
    const admin = await adminBrowser();
    let t = await target();
    expect(sorted(await added(() => admin.req("/api/auth/admin/ban-user", { body: { userId: t.user.id, banReason: "spam" } })))).toEqual(t.rows([`u:${t.user.id}`]));
    t = await target();
    const banned = await added(async () => expect((await admin.req("/api/auth/admin/update-user", { body: { userId: t.user.id, data: { banned: true } } })).status).toBe(200));
    expect(sorted(banned)).toEqual(t.rows([`u:${t.user.id}`]));
    t = await target();
    expect(await added(() => admin.req("/api/auth/admin/set-role", { body: { userId: t.user.id, role: "admin" } }))).toEqual([`u:${t.user.id}`]);
    expect(await added(async () => expect((await admin.req("/api/auth/admin/set-user-password", { body: { userId: t.user.id, newPassword: "another long passphrase" } })).status).toBe(200))).toEqual([]);
  });

  it("admin: revoke-user-session(s) (s:), remove-user (u: and every s:), impersonate (none) and stop (s:)", async () => {
    const admin = await adminBrowser();
    let t = await target();
    expect(await added(() => admin.req("/api/auth/admin/revoke-user-session", { body: { sessionToken: t.sessions[0]!.token } }))).toEqual([`s:${t.sessions[0]!.id}`]);
    t = await target();
    expect(sorted(await added(() => admin.req("/api/auth/admin/revoke-user-sessions", { body: { userId: t.user.id } })))).toEqual(t.rows());
    t = await target();
    expect(sorted(await added(() => admin.req("/api/auth/admin/remove-user", { body: { userId: t.user.id } })))).toEqual(t.rows([`u:${t.user.id}`]));
    t = await target();
    const imp = await admin.req("/api/auth/admin/impersonate-user", { body: { userId: t.user.id } });
    expect(imp.status, imp.text).toBe(200);
    expect((await sql(`SELECT k FROM "${FEED_TABLE}" WHERE k = ?`, `s:${imp.json.session.id}`))).toEqual([]);
    const stop = await added(async () => expect((await admin.req("/api/auth/admin/stop-impersonating", { body: {} })).status).toBe(200));
    expect(stop).toEqual([`s:${imp.json.session.id}`]);
  });

  it("multiSession: revoke (s:)", async () => {
    const browser = new Client();
    const email = `feed-multi-${rnd()}@example.test`;
    const r = await browser.req("/api/auth/sign-up/email", { body: { email, password, name: "Multi" } });
    expect(r.status, r.text).toBe(200);
    const [s] = await sessionsOf(r.json.user.id);
    expect(await added(() => browser.req("/api/auth/multi-session/revoke", { body: { sessionToken: s!.token } }))).toEqual([`s:${s!.id}`]);
  });

  it("sign-ins that write the user: Stripe's customer id and lastLoginMethod (u:); the same method again writes none", async () => {
    let id = "";
    const signUp = await added(async () => (id = (await signedUp("feed-stripe")).user.id));
    expect(signUp.length).toBeGreaterThan(0);
    expect(new Set(signUp)).toEqual(new Set([`u:${id}`]));
    const { email } = (await sql<{ email: string }>(`SELECT "email" FROM "${userTable.table}" WHERE "id" = ?`, id))[0]!;
    // The same method: lastLoginMethod's UPDATE changes no column but `updatedAt`.
    expect(await added(async () => expect((await signedIn(email)).r.status).toBe(200))).toEqual([]);
    // Another method: lastLoginMethod writes `u:`; magic-link's verify also marks the email verified, and Better Auth then
    // ends the sessions opened before it (`s:` each).
    const before = await sessionsOf(id);
    const magic = await added(async () => {
      const c = new Client();
      expect((await c.req("/api/auth/sign-in/magic-link", { body: { email, callbackURL: "/" } })).status).toBe(200);
      const link = magicLinks.findLast((m) => m.email === email)!;
      expect((await c.req(`/api/auth/magic-link/verify?token=${link.token}&callbackURL=/`)).status).toBeLessThan(400);
    });
    expect(sorted(magic)).toEqual(sorted([`u:${id}`, ...before.map((x) => `s:${x.id}`)]));
  });

  it("SCIM: user update (u:), deactivation (s: per session), delete (s: per session; the user stays)", async () => {
    const TOKEN = "scim-test-token-0123456789";
    const scim = (path: string, init: { method?: string; body?: unknown } = {}) =>
      new Client().req(`/api/auth/scim/v2${path}`, { ...init, headers: { authorization: `Bearer ${TOKEN}` } });
    const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
    const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
    const email = `feed-scim-${rnd()}@directory.test`;
    const created = await scim("/Users", { body: { schemas: [USER], userName: email, externalId: `ext-${rnd()}`, name: { givenName: "Jane", familyName: "Doe" }, emails: [{ value: email, primary: true }], active: true } });
    expect(created.status, created.text).toBe(201);
    const scimId = created.json.id as string;
    const { id } = (await sql<{ id: string }>(`SELECT "id" FROM "${userTable.table}" WHERE "email" = ?`, email))[0]!;
    const update = await added(async () => {
      const r = await scim(`/Users/${scimId}`, { method: "PATCH", body: { schemas: [PATCH], Operations: [{ op: "replace", path: "displayName", value: "Janet Doe" }] } });
      expect(r.status, r.text).toBeLessThan(300);
    });
    expect(update).toEqual([`u:${id}`]);
    // Two sessions (magic links), then deactivation.
    for (let i = 0; i < 2; i++) {
      const c = new Client();
      expect((await c.req("/api/auth/sign-in/magic-link", { body: { email, callbackURL: "/" } })).status).toBe(200);
      expect((await c.req(`/api/auth/magic-link/verify?token=${magicLinks.findLast((m) => m.email === email)!.token}&callbackURL=/`)).status).toBeLessThan(400);
    }
    const sessions = await sessionsOf(id);
    expect(sessions).toHaveLength(2);
    const off = await added(async () => expect((await scim(`/Users/${scimId}`, { method: "PATCH", body: { schemas: [PATCH], Operations: [{ op: "replace", path: "active", value: false }] } })).status).toBeLessThan(300));
    expect(sorted(off.filter((k) => k.startsWith("s:")))).toEqual(sorted(sessions.map((s) => `s:${s.id}`)));
    expect(off.every((k) => k === `u:${id}` || k.startsWith("s:"))).toBe(true);
    // Delete in the directory: the SCIM resource goes; an active user's sessions end with it.
    const other = `feed-scim2-${rnd()}@directory.test`;
    const second = await scim("/Users", { body: { schemas: [USER], userName: other, externalId: `ext-${rnd()}`, name: { givenName: "Jo", familyName: "Doe" }, emails: [{ value: other, primary: true }], active: true } });
    expect(second.status, second.text).toBe(201);
    const c = new Client();
    expect((await c.req("/api/auth/sign-in/magic-link", { body: { email: other, callbackURL: "/" } })).status).toBe(200);
    expect((await c.req(`/api/auth/magic-link/verify?token=${magicLinks.findLast((m) => m.email === other)!.token}&callbackURL=/`)).status).toBeLessThan(400);
    const { id: otherId } = (await sql<{ id: string }>(`SELECT "id" FROM "${userTable.table}" WHERE "email" = ?`, other))[0]!;
    const otherSessions = await sessionsOf(otherId);
    const del = await added(async () => expect((await scim(`/Users/${second.json.id}`, { method: "DELETE" })).status).toBe(204));
    // @better-auth/scim keeps the Better Auth user (unchanged): no `u:`.
    expect(sorted(del)).toEqual(sorted(otherSessions.map((x) => `s:${x.id}`)));
    expect(await sql(`SELECT 1 FROM "${userTable.table}" WHERE "id" = ?`, otherId)).toHaveLength(1);
  });
});
