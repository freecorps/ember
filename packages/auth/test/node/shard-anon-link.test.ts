/**
 * #412 (docs/design/auth-sharding.md §6.2, §8): the anonymous plugin's delete-on-link when the link's sign-up runs off
 * the anonymous user's home. Better Auth's `internalAdapter.deleteUser` is routed by the user's home (`router.ts`
 * `deleteUser`): one served `deleteUser` at the home, after the sign-up committed, outside any transaction; the home runs
 * Better Auth's own delete in a reservation scope whose end flushes `userDeleted` to the organizations' shards (#404).
 * Real Better Auth on Ember's adapter and router (`directory-harness.ts`), a true N = 1 (`plain`) against N = 4: the
 * anonymous user homed on A = 1, a member of an organization on O = 0, links by signing up on B = 2.
 *
 * - the link answers 200 with its cookies, bodies as at N = 1; the anonymous user, its sessions and its member row are
 *   gone when it answers (no alarm run), and the member check of its kept cookie cache answers N = 1's;
 * - A down: 503 AUTH_BUSY and no cookie; the sign-up's user and session committed on B, nothing of A's changed; the
 *   next sign-in with the same browser, A up again, links and deletes as at N = 1;
 * - the wrapper exists only at N > 1 (an accessor on the context, wrapping once) and is what a delete of a user homed
 *   elsewhere goes through (one served `deleteUser`); at N = 1 the context's `internalAdapter` is Better Auth's own;
 * - the seed `delete-user-unscoped` (the served delete outside a reservation scope, its `userDeleted` left to the alarm),
 *   caught; a delete inside a transaction is refused before any call (the router's no-RPC-in-transaction rule);
 * - the home's answer lost after it deleted (review A's P1): 503 AUTH_BUSY with the anonymous user already gone; the
 *   retry sign-in links, its extra delete a no-op;
 * - a crafted served `deleteUser` refused unless it names by id one user homed here (review A's P3), and a served
 *   delete sent off the home with the home check gone (seeds `delete-user-any-home`, `delete-user-loop`) ends in one
 *   refusal, never a forward: the home runs Better Auth's own delete, unwrapped, and a served op forwards none.
 */
import { describe, expect, it } from "vitest";
import { ownDeleteUser } from "../../src/options.ts";
import { shardOf } from "../../src/routing.ts";
import type { RouterHost } from "../../src/shards/router.ts";
import { cluster, ORIGIN, pluginsConfig } from "./directory-harness.ts";

const PASSWORD = "password-1234";
const [O, A, B] = [0, 1, 2];

type Jar = Map<string, string>;
const keep = (jar: Jar, h: Headers) => {
  for (const s of h.getSetCookie()) {
    const [pair] = s.split(";");
    const at = pair!.indexOf("=");
    const [k, v] = [pair!.slice(0, at), pair!.slice(at + 1)];
    if (v) jar.set(k, v);
    else jar.delete(k);
  }
};
const cookie = (jar: Jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

async function world(n: 1 | 4, seeded?: RouterHost["seeded"]) {
  const c = await cluster(n, n === 1 ? { config: pluginsConfig(), plain: true } : { config: pluginsConfig(), router: seeded ? { seeded } : {} });
  const at = (k: number) => (n === 1 ? 0 : k);
  const send = async (k: number, jar: Jar, method: "GET" | "POST", path: string, body?: unknown) => {
    const headers: Record<string, string> = { origin: ORIGIN, cookie: cookie(jar) };
    if (method === "POST") headers["content-type"] = "application/json";
    const res = await c.handle(at(k), new Request(`${ORIGIN}/api/auth${path}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}) }));
    const cookies = res.headers.getSetCookie();
    keep(jar, res.headers);
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Record<string, any>) : null;
    return { status: res.status, code: (json?.code as string | undefined) ?? null, body: json, cookies };
  };
  // W, homed on O, owns an organization there; the anonymous user, homed on A, is its member.
  const w: Jar = new Map();
  expect((await send(O, w, "POST", "/sign-up/email", { email: "w@example.com", password: PASSWORD, name: "w" })).status).toBe(200);
  const org = String((await send(O, w, "POST", "/organization/create", { name: "o", slug: "org-o" })).body!.id);
  const anon: Jar = new Map();
  const signedIn = await send(A, anon, "POST", "/sign-in/anonymous", {});
  expect(signedIn.status).toBe(200);
  const anonId = String(signedIn.body!.user.id);
  if (n === 4) expect(shardOf(anonId, 4)).toBe(A);
  await c.call(at(O), "addMember", { body: { userId: anonId, organizationId: org, role: "member" } });
  if (n === 4) await c.alarms({ all: true, rounds: 2 });
  const count = (sql: string, ...p: unknown[]) => c.shards.reduce((s, sh) => s + Number(sh.store.peek(sql, ...p)[0]!.n), 0);
  const rows = (email = "real@example.com") => ({
    anonUser: count(`SELECT COUNT(*) AS n FROM "user" WHERE "id" = ?`, anonId),
    anonSessions: count(`SELECT COUNT(*) AS n FROM "session" WHERE "userId" = ?`, anonId),
    anonMembers: count(`SELECT COUNT(*) AS n FROM "member" WHERE "userId" = ?`, anonId),
    realUsers: count(`SELECT COUNT(*) AS n FROM "user" WHERE "email" = ?`, email),
    realSessions: count(`SELECT COUNT(*) AS n FROM "session" WHERE "userId" IN (SELECT "id" FROM "user" WHERE "email" = ?)`, email),
  });
  /** The organization's member check (no user row read) as the anonymous user, with a cookie cache it kept. */
  const check = async (kept: Jar) => {
    const r = await send(O, new Map(kept), "GET", `/organization/get-organization?organizationId=${org}`);
    return { status: r.status, code: r.code };
  };
  /** The served `deleteUser` calls since log entry `from`, as `from>to:outcome`. */
  const served = (from: number) => c.log.slice(from).filter((l) => l.op === "remote" && l.arg.deleteUser === true).map((l) => `${l.from}>${l.to}:${l.outcome}`);
  return { c, at, send, anon, anonId, org, rows, check, served };
}

/** A response's body with its ids and tokens as labels. */
const shape = (b: Record<string, any> | null) => b && { ...b, token: typeof b.token, user: b.user && { ...b.user, id: typeof b.user.id, createdAt: typeof b.user.createdAt, updatedAt: typeof b.user.updatedAt } };

describe("#412: the anonymous plugin's delete-on-link off the anonymous user's home", () => {
  it("a sign-up on B links: 200 with its cookies, bodies as at N = 1; the anonymous user, its sessions and its member row gone when it answers, its kept cookie cache refused as at N = 1 (seeded delete-user-unscoped caught)", async () => {
    const run = async (n: 1 | 4, seeded?: RouterHost["seeded"]) => {
      const w = await world(n, seeded);
      const kept = new Map(w.anon);
      expect((await w.check(kept)).status).toBe(200);
      const from = w.c.log.length;
      const up = await w.send(B, w.anon, "POST", "/sign-up/email", { email: "real@example.com", password: PASSWORD, name: "real" });
      const remote = w.served(from);
      // No alarm runs: what the link's answer left.
      return { status: up.status, body: shape(up.body), cookies: up.cookies.length > 0, rows: w.rows(), check: await w.check(kept), remote };
    };
    const one = await run(1);
    expect(one).toMatchObject({ status: 200, cookies: true, rows: { anonUser: 0, anonSessions: 0, anonMembers: 0, realUsers: 1, realSessions: 1 }, remote: [] });
    expect(one.check.status).not.toBe(200);
    const four = await run(4);
    expect(four).toEqual({ ...one, remote: [`${B}>${A}:ok`] });
    // Seeded: the served delete outside a reservation scope: the member row on O waits for the alarm.
    const seeded = await run(4, "delete-user-unscoped");
    expect([seeded.status, seeded.rows.anonUser, seeded.rows.anonMembers, seeded.check.status]).toEqual([200, 0, 1, 200]);
  });

  it("A down: 503 AUTH_BUSY and no cookie, the sign-up's user and session committed on B, nothing of A's changed; A up again, the next sign-in from the same browser links as at N = 1", async () => {
    const w = await world(4);
    // An email whose directory shard is not A: A down fails only the delete, not the sign-up's reservation.
    let email = "";
    for (let i = 0; !email; i++) if ((await w.c.dirOf("email", `real-${i}@example.com`)) !== A) email = `real-${i}@example.com`;
    w.c.down.add(A);
    const from = w.c.log.length;
    const up = await w.send(B, w.anon, "POST", "/sign-up/email", { email, password: PASSWORD, name: "real" });
    expect([up.status, up.code, up.cookies]).toEqual([503, "AUTH_BUSY", []]);
    // The 503 is the delete's: its one call to A, which did not answer.
    expect(w.c.log.slice(from).filter((l) => l.op === "remote" && l.to === A).map((l) => [l.arg.deleteUser, l.outcome])).toEqual([[true, "down"]]);
    w.c.down.delete(A);
    expect(w.rows(email)).toEqual({ anonUser: 1, anonSessions: 1, anonMembers: 1, realUsers: 1, realSessions: 1 });
    // The browser still holds the anonymous session: its next sign-in links, and the delete runs.
    const again = await w.send(B, w.anon, "POST", "/sign-in/email", { email, password: PASSWORD });
    expect([again.status, again.cookies.length > 0]).toEqual([200, true]);
    expect(w.rows(email)).toEqual({ anonUser: 0, anonSessions: 0, anonMembers: 0, realUsers: 1, realSessions: 2 });
    w.c.invariants();
  });

  it("the wrapper is installed only at N > 1, once, and routes a delete of a user homed elsewhere: one served deleteUser outside a transaction, refused before any call inside one", async () => {
    const accessor = async (n: 1 | 4) => {
      const w = await world(n);
      const ctx = await w.c.shards[w.at(B)]!.auth.$context;
      return { ctx, w, get: typeof Object.getOwnPropertyDescriptor(ctx, "internalAdapter")?.get, own: typeof ownDeleteUser(ctx.internalAdapter) };
    };
    expect([(await accessor(1)).get, (await accessor(1)).own]).toEqual(["undefined", "undefined"]);
    const { ctx, w, get, own } = await accessor(4);
    expect([get, own]).toEqual(["function", "function"]);
    // Set again (as a later plugin's `context` would): wrapped once, the same routed delete.
    const wrapped = ctx.internalAdapter.deleteUser;
    ctx.internalAdapter = ctx.internalAdapter;
    expect(ctx.internalAdapter.deleteUser).toBe(wrapped);
    let from = w.c.log.length;
    const out = await w.c.shards[B]!.router!.inRequest(() => ctx.adapter.transaction(() => ctx.internalAdapter.deleteUser(w.anonId)));
    expect(out).toMatchObject({ error: { name: "AuthNotRoutable" } });
    expect(w.c.log.slice(from).filter((l) => l.op === "remote")).toEqual([]);
    expect(w.rows().anonUser).toBe(1);
    // Outside a transaction: the wrapped delete is what runs, one served `deleteUser` at A.
    from = w.c.log.length;
    expect(await w.c.shards[B]!.router!.inRequest(() => ctx.internalAdapter.deleteUser(w.anonId))).toMatchObject({ value: undefined, failure: null });
    expect(w.served(from)).toEqual([`${B}>${A}:ok`]);
    expect(w.rows()).toMatchObject({ anonUser: 0, anonSessions: 0, anonMembers: 0 });
  });

  it("the home's answer lost after it deleted: 503 AUTH_BUSY and no cookie, the anonymous user already gone; the retry sign-in links, its extra delete a no-op (review A's P1)", async () => {
    const w = await world(4);
    w.c.fault = (call) => (call.op === "remote" && (call.arg as { deleteUser?: boolean }).deleteUser ? "lose-answer" : undefined);
    let from = w.c.log.length;
    const up = await w.send(B, w.anon, "POST", "/sign-up/email", { email: "real@example.com", password: PASSWORD, name: "real" });
    expect([up.status, up.code, up.cookies]).toEqual([503, "AUTH_BUSY", []]);
    expect(w.served(from)).toEqual([`${B}>${A}:answer-lost`]);
    expect(w.rows()).toEqual({ anonUser: 0, anonSessions: 0, anonMembers: 0, realUsers: 1, realSessions: 1 });
    w.c.fault = () => undefined;
    from = w.c.log.length;
    // The browser's cookie cache still names the anonymous user (the Auth DO empties it, `withoutCachedSession`; the requests
    // here go to Better Auth as they come): one more served delete, which finds nothing.
    const again = await w.send(B, w.anon, "POST", "/sign-in/email", { email: "real@example.com", password: PASSWORD });
    expect([again.status, again.cookies.length > 0]).toEqual([200, true]);
    expect(w.served(from)).toEqual([`${B}>${A}:ok`]);
    expect(w.rows()).toEqual({ anonUser: 0, anonSessions: 0, anonMembers: 0, realUsers: 1, realSessions: 2 });
    w.c.invariants();
  });

  it("a crafted served deleteUser is refused unless it names by id one user homed here (review A's P3); sent off the home with the home check gone, it ends in one refusal, never a forward (seeds delete-user-any-home, delete-user-loop)", async () => {
    const w = await world(4);
    const eq = (field: string, value: string, operator = "eq") => ({ field, value, operator, connector: "AND" });
    const del = (where: unknown[]) => ({ op: "delete", args: { model: "user", where }, deleteUser: true, from: O }) as never;
    const refused = await Promise.all([
      w.c.shards[B]!.router!.serve(del([eq("id", w.anonId)])),
      w.c.shards[A]!.router!.serve(del([eq("id", w.anonId), eq("name", "x")])),
      w.c.shards[A]!.router!.serve(del([eq("id", w.anonId, "ne")])),
      w.c.shards[A]!.router!.serve(del([eq("email", "w@example.com")])),
    ]);
    expect(refused.map((r) => (r.ok ? "ok" : r.error.kind === "ember" ? r.error.code : r.error.kind))).toEqual(Array(4).fill("AuthNotRoutable"));
    expect(w.rows()).toMatchObject({ anonUser: 1, anonSessions: 1, anonMembers: 1 });
    // Shard 3 serves the delete of A's user: Better Auth's own delete there (refused in its transaction), or, seeded
    // with the wrapped one, the served op's forward (refused): one call, the anonymous user kept.
    for (const seeded of ["delete-user-any-home", "delete-user-loop"] as const) {
      const s = await world(4, seeded);
      const from = s.c.log.length;
      const up = await s.send(B, s.anon, "POST", "/sign-up/email", { email: "real@example.com", password: PASSWORD, name: "real" });
      expect([seeded, up.status, up.code, up.cookies]).toEqual([seeded, 500, "AuthNotRoutable", []]);
      expect(s.served(from)).toEqual([`${B}>3:ok`]);
      expect(s.rows()).toMatchObject({ anonUser: 1, anonSessions: 1, anonMembers: 1 });
    }
  });
});
