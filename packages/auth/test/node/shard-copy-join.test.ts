/**
 * #403 (docs/design/auth-sharding.md §6.3, §6.9, D-98): a member read joined to its user is answered from O's
 * member-user copy when the user is homed off O, on two shards (O = 0 holds the organization and its owner W, H = 1 is
 * member M's home), real Better Auth on Ember's adapter and router (`directory-harness.ts`):
 *
 * - the caller's own join from the copy only when the request read one of the caller's sessions on its home (D-98); a
 *   cookie-cached caller is read on H, so a deleted user whose `userDeleted` has not reached O is refused as at N = 1;
 * - a target member's join from the copy, always;
 * - the fallbacks to H, each counted: a copy row missing a projected column, no copy row (a registration pending is not
 *   one), the user tombstoned on O (H answers it gone: `MEMBER_NOT_FOUND`, as at N = 1);
 * - the proof is a session row of the caller read on its home in this request: one read elsewhere, or in another
 *   request, proves nothing;
 * - the session's own join to its user is never answered from the copy (it needs every column);
 * - the same rules on the native-joins path (`advanced.database.joins`), `list-members` unchanged;
 * - renamed columns (the router and the copy hold physical columns; Better Auth's factory maps them to fields);
 * - the copy's lag after a profile change on H (§6.3), pinned as today's behaviour; #404 (D-100): the delete's flush
 *   closes the deleted user's window (its residual case, a failed flush, pinned) and the no-copy-row race answers N = 1's
 *   400 `MEMBER_NOT_FOUND` (a member joined to no user is no member, seeded `member-null-user` caught);
 * - the five seeds of `RouterHost.seeded`, each caught.
 */
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { joinedReads } from "../../src/adapter.ts";
import { shardOf } from "../../src/routing.ts";
import type { RouteTrace } from "../../src/shards/flag.ts";
import { COPY_FIELDS } from "../../src/shards/refs.ts";
import type { RouterHost } from "../../src/shards/router.ts";
import { cluster, ORIGIN, pluginsConfig } from "./directory-harness.ts";

const O = 0;
const H = 1;
const PASSWORD = "password-1234";
const COPY = "_ember_auth_member_users";

/** The organization plugin, users that may delete themselves, an app-defined user field; `renamed`: two columns renamed. */
const config = (joins = false, renamed = false) => {
  const base = pluginsConfig();
  return pluginsConfig({
    user: { deleteUser: { enabled: true }, additionalFields: { nickname: { type: "string", required: false } }, ...(renamed ? { fields: { name: "full_name" } } : {}) },
    ...(renamed ? { session: { fields: { userId: "user_id" } } } : {}),
    ...(joins ? { advanced: { database: { joins: true } } } : {}),
    plugins: [...(base.plugins ?? []).filter((p) => p.id !== "organization"), organization({ async sendInvitationEmail() {} })],
  });
};

/** A signed-in user: its session token alone (no cookie cache: Better Auth reads the session row), or every cookie. */
interface User {
  id: string;
  token: string;
  cached: string;
}
const cookies = (h: Headers) =>
  h
    .getSetCookie()
    .map((s) => s.split(";")[0]!)
    .filter(Boolean);

type Seed = RouterHost["seeded"];

/**
 * W homed on O owns the organization; M homed on H (N = 2) is its admin. At N = 1 (`plain`, a true N = 1) both on the
 * one shard. `trace`: every operation O's router routed in the last request (`run`).
 */
async function world(o: { n?: 1 | 2; seeded?: Seed; joins?: boolean; renamed?: boolean; flush?: "flush-skip-deleted" } = {}) {
  const n = o.n ?? 2;
  const traces: string[] = [];
  const sessionUser = o.renamed ? "user_id" : "userId";
  const c = await cluster(n, n === 1 ? { config: config(o.joins, o.renamed), plain: true } : { config: config(o.joins, o.renamed), ...(o.flush ? { flushSeeded: o.flush } : {}), router: { ...(o.seeded ? { seeded: o.seeded } : {}), trace: (s: number, t: RouteTrace) => s === O && traces.push(`${t.model}.${t.op}>${Array.isArray(t.to) ? t.to.join(",") : t.to}`) } });
  const home = (k: number) => (n === 1 ? 0 : k);
  const sign = async (k: number, name: string): Promise<User> => {
    const r = await c.call(home(k), "signUpEmail", { body: { email: `${name}@example.com`, password: PASSWORD, name, image: `https://img.example/${name}.png`, nickname: `nick-${name}` }, returnHeaders: true });
    const all = cookies(r.headers);
    return { id: (r.response.user as { id: string }).id, token: all.find((x) => x.includes("session_token="))!, cached: all.join("; ") };
  };
  const W = await sign(O, "w");
  const M = await sign(H, "m");
  if (n === 2) expect([shardOf(W.id, 2), shardOf(M.id, 2)]).toEqual([O, H]);
  const org = (await c.call(home(O), "createOrganization", { body: { name: "o", slug: "org-o" }, headers: new Headers({ cookie: W.token }) })) as { id: string };
  await c.call(home(O), "addMember", { body: { userId: M.id, organizationId: org.id, role: "admin" } });
  // M's session with the organization active (`get-active-member` reads it): the cookie cache minted at sign-up predates it.
  c.shards[home(H)]!.store.sql.exec(`UPDATE "session" SET "activeOrganizationId" = ? WHERE "${sessionUser}" = ?`, org.id, M.id);
  /** One request to O (or `at`), its status, body and O's trace; `cached`: with the cookie cache. */
  const run = async (u: User, method: "GET" | "POST", path: string, body?: unknown, opt: { cached?: boolean; at?: number } = {}) => {
    traces.length = 0;
    const headers: Record<string, string> = { origin: ORIGIN, cookie: opt.cached ? u.cached : u.token };
    if (method === "POST") headers["content-type"] = "application/json";
    const res = await c.handle(home(opt.at ?? O), new Request(`${ORIGIN}/api/auth${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }));
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : null, trace: [...traces] };
  };
  const memberId = String(c.shards[home(O)]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, M.id)[0]!.id);
  /**
   * M deleted on its home through Better Auth: its flush delivers `userDeleted` to O before it answers (#404, D-100).
   * `held`: H's deliveries to O held and the flush's deadline fired by the test, so `userDeleted` has not reached O
   * when it answers (§6.2's residual window); the answer's `release` lets them through. The hooks it sets are restored
   * once the delete answered: the held delivery waits on its gate, the next ones (the alarm's) are not held.
   */
  const deleteM = async (held = false) => {
    let release = () => {};
    const [hold, deadline] = [c.hold, c.deadline];
    if (held) {
      const gate = new Promise<void>((r) => (release = r));
      c.hold = (call) => (call.op === "deliver" && call.from === home(H) && call.to === home(O) ? gate : hold(call));
      c.deadline = (of) => (of === "flush" ? Promise.resolve() : deadline?.(of));
    }
    try {
      const res = await c.handle(home(H), new Request(`${ORIGIN}/api/auth/delete-user`, { method: "POST", headers: { origin: ORIGIN, cookie: M.token, "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) }));
      expect(res.status, await res.clone().text()).toBe(200);
    } finally {
      c.hold = hold;
      if (deadline) c.deadline = deadline;
      else delete c.deadline;
    }
    return release;
  };
  const fallbacks = () => c.shards[home(O)]!.router?.stats().copyFallbacks ?? 0;
  const has = (u: User, cached = false) => run(u, "POST", "/organization/has-permission", { organizationId: org.id, permissions: { member: ["update"] } }, { cached });
  return { c, W, M, org, run, has, memberId, deleteM, fallbacks, sessionUser, copy: (sql: string) => c.shards[O]!.store.sql.exec(sql, M.id) };
}

const userOf = (body: Record<string, any> | null) => body?.user as Record<string, unknown> | undefined;

describe("#403: a member's join to its user from O's member-user copy", () => {
  it("the projection Better Auth takes from the join is in the copy", () => {
    for (const f of ["id", "name", "email", "image"]) expect(COPY_FIELDS).toContain(f);
  });

  it("the caller, verified by its session read on H, is answered from the copy: no read of the user on H after the member's (seeded join-home caught)", async () => {
    const w = await world();
    const got = await w.run(w.M, "GET", "/organization/get-active-member");
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    // The session and its user from H (the session's join), the member here, its user from the copy.
    expect(got.trace).toEqual([`session.findOne>${H}`, `user.findOne>${H}`, `member.findOne>${O}`, "user.findOne>copy"]);
    expect(userOf(got.body)).toEqual({ id: w.M.id, name: "m", email: "m@example.com", image: "https://img.example/m.png" });
    expect(w.fallbacks()).toBe(0);
    // A caller homed on O reads its own user row here.
    expect((await w.has(w.W)).trace.slice(-2)).toEqual([`member.findOne>${O}`, `user.findOne>${O}`]);

    const seeded = await world({ seeded: "join-home" });
    expect((await seeded.run(seeded.M, "GET", "/organization/get-active-member")).trace.at(-1)).toBe(`user.findOne>${H}`);
  });

  it("a target member homed off O is answered from the copy; the hook's user (`findUserById`) stays on H", async () => {
    const w = await world();
    const role = await w.run(w.W, "GET", `/organization/get-active-member-role?userId=${w.M.id}&organizationId=${w.org.id}`);
    expect([role.status, role.body]).toEqual([200, { role: "admin" }]);
    // W's session's user and W's own join here, then M's (the target) from the copy.
    expect(role.trace.filter((t) => t.startsWith("user."))).toEqual([`user.findOne>${O}`, `user.findOne>${O}`, "user.findOne>copy"]);
    const upd = await w.run(w.W, "POST", "/organization/update-member-role", { memberId: w.memberId, role: "member", organizationId: w.org.id });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    // W's join here, M's (the target) from the copy, then Better Auth's `findUserById` of M (every column) on H.
    expect(upd.trace.filter((t) => t.startsWith("user."))).toEqual([`user.findOne>${O}`, `user.findOne>${O}`, "user.findOne>copy", `user.findOne>${H}`]);
  });

  it("D-98: a cookie-cached caller (no session read on H) is read on H; deleted there, it is refused as at N = 1 (seeded copy-unverified caught)", async () => {
    const w = await world();
    const live = await w.has(w.M, true);
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    expect(live.trace).toEqual([`member.findOne>${O}`, `user.findOne>${H}`]);
    // Counted: the counter is the joins that went to H.
    expect(w.fallbacks()).toBe(1);

    // Before `userDeleted` reaches O (held): the refusal is the join's, not the delivery's.
    const outcome = async (o: { n?: 1 | 2; seeded?: Seed; joins?: boolean }) => {
      const x = await world(o);
      await x.deleteM(true);
      const r = await x.has(x.M, true);
      return { status: r.status, code: r.body?.code };
    };
    const one = await outcome({ n: 1 });
    expect(one.status).not.toBe(200);
    expect(await outcome({})).toEqual(one);
    expect(await outcome({ joins: true })).toEqual(one);
    // The copy answering the unverified caller passes a deleted user's permission check until `userDeleted` arrives.
    expect((await outcome({ seeded: "copy-unverified" })).status).toBe(200);
  });

  it("#404 (D-100): the delete's flush delivers userDeleted to O before it answers, so an unjoined member check (get-organization) refuses a cookie-cached deleted user at once, as at N = 1; the window in requests and alarm turns before (seeded flush-skip-deleted) and with H's delivery to O held", async () => {
    const getOrg = async (x: Awaited<ReturnType<typeof world>>) => {
      const r = await x.run(x.M, "GET", `/organization/get-organization?organizationId=${x.org.id}`, undefined, { cached: true });
      return { status: r.status, code: r.body?.code };
    };
    const one = await world({ n: 1 });
    await one.deleteM();
    const atOne = await getOrg(one);
    expect(atOne.status).not.toBe(200);
    // After: no alarm turn, the first request after the delete's answer is refused.
    const w = await world();
    await w.deleteM();
    expect(await getOrg(w)).toEqual(atOne);
    // Before (as #404 found it): every request passes until an alarm turn delivers.
    const before = await world({ flush: "flush-skip-deleted" });
    await before.deleteM();
    for (let i = 0; i < 3; i++) expect((await getOrg(before)).status).toBe(200);
    await before.c.alarms({ all: true });
    expect(await getOrg(before)).toEqual(atOne);
    // The residual window (§6.2): a flush that failed (O's delivery held past its deadline) leaves it open until the
    // alarm delivers; the delete answered 200 all the same.
    const held = await world();
    const release = await held.deleteM(true);
    for (let i = 0; i < 3; i++) expect((await getOrg(held)).status).toBe(200);
    release();
    await held.c.alarms({ all: true });
    expect(await getOrg(held)).toEqual(atOne);
  });

  it("the session's own join to its user keeps H's whole row, the app's field included (seeded copy-any-join caught)", async () => {
    const session = async (seeded?: Seed) => {
      const w = await world(seeded ? { seeded } : {});
      const r = await w.run(w.M, "GET", "/get-session");
      expect(r.status).toBe(200);
      return { user: userOf(r.body), trace: r.trace.filter((t) => !t.startsWith("jwks.")) };
    };
    const got = await session();
    expect(got.trace).toEqual([`session.findOne>${H}`, `user.findOne>${H}`]);
    expect(got.user).toMatchObject({ nickname: "nick-m", role: "user", banned: false });
    const seeded = await session("copy-any-join");
    expect(seeded.trace).toEqual([`session.findOne>${H}`, "user.findOne>copy"]);
    expect(seeded.user?.nickname).toBeUndefined();
  });

  it("a copy row missing a projected column is read on H, counted, on both paths (seeded copy-partial caught on both)", async () => {
    const read = async (o: { seeded?: Seed; joins?: boolean }) => {
      const w = await world(o);
      w.copy(`UPDATE "${COPY}" SET "row" = json_remove("row", '$.image') WHERE "id" = ?`);
      const r = await w.run(w.M, "GET", "/organization/get-active-member");
      return { user: userOf(r.body), last: r.trace.at(-1), fallbacks: w.fallbacks() };
    };
    const whole = { id: expect.any(String), name: "m", email: "m@example.com", image: "https://img.example/m.png" };
    expect(await read({})).toEqual({ user: whole, last: `user.findOne>${H}`, fallbacks: 1 });
    expect(await read({ joins: true })).toEqual({ user: whole, last: `user.findMany>${H}`, fallbacks: 1 });
    // The seed answers the partial row from the copy, and counts nothing: no read went to H.
    for (const [joins, last] of [[false, "user.findOne>copy"], [true, "user.findMany>copy"]] as const) {
      const seeded = await read({ seeded: "copy-partial", joins });
      expect([seeded.last, seeded.user?.image, seeded.fallbacks]).toEqual([last, undefined, 0]);
    }
  });

  it("the proof is a session row of the caller read on its home: one read on another shard proves nothing (seeded verify-any-shard caught)", async () => {
    const read = async (seeded?: Seed) => {
      const w = await world(seeded ? { seeded } : {});
      // W's session row (on O, its token tagged O) made M's: the request reads a session row of M, on O, not on H. M has
      // no user row on O for the foreign key to find, so it is off for this one write.
      const sql = w.c.shards[O]!.store.sql;
      sql.exec("PRAGMA foreign_keys = OFF");
      sql.exec(`UPDATE "session" SET "${w.sessionUser}" = ? WHERE "${w.sessionUser}" = ?`, w.M.id, w.W.id);
      sql.exec("PRAGMA foreign_keys = ON");
      const r = await w.has(w.W);
      return { status: r.status, trace: r.trace, fallbacks: w.fallbacks() };
    };
    expect(await read()).toEqual({ status: 200, trace: [`session.findOne>${O}`, `user.findOne>${H}`, `member.findOne>${O}`, `user.findOne>${H}`], fallbacks: 1 });
    expect((await read("verify-any-shard")).trace.at(-1)).toBe("user.findOne>copy");
  });

  it("the proof is per request: a verified request leaves none for the next one, nor for one running beside it", async () => {
    const w = await world();
    expect((await w.has(w.M)).trace.at(-1)).toBe("user.findOne>copy");
    expect((await w.has(w.M, true)).trace.at(-1)).toBe(`user.findOne>${H}`);
    expect(w.fallbacks()).toBe(1);
    // Side by side, in whatever interleaving: the cookie-cached one alone goes to H (one more fallback).
    const both = await Promise.all([w.has(w.M), w.has(w.M, true)]);
    expect([both.map((r) => r.status), w.fallbacks()]).toEqual([[200, 200], 2]);
    // A verified request, then M deleted on H: the next cookie-cached request is refused, as at N = 1.
    const x = await world();
    expect((await x.has(x.M)).status).toBe(200);
    await x.deleteM();
    expect((await x.has(x.M, true)).status).not.toBe(200);
  });

  it("no copy row (a registration pending is not one) is read on H, counted", async () => {
    const w = await world();
    w.copy(`INSERT INTO "_ember_auth_ref_pending" ("userId", "home", "row", "uver", "at") SELECT "id", "home", "row", "uver", 0 FROM "${COPY}" WHERE "id" = ?`);
    w.copy(`DELETE FROM "${COPY}" WHERE "id" = ?`);
    const r = await w.run(w.M, "GET", "/organization/get-active-member");
    expect([r.status, r.trace.at(-1), userOf(r.body)?.image, w.fallbacks()]).toEqual([200, `user.findOne>${H}`, "https://img.example/m.png", 1]);
  });

  it("a target tombstoned on O whose member row was read first is answered gone by H, as at N = 1; before the tombstone, a target's lag is the copy's (D-98)", async () => {
    const roleOf = async (x: Awaited<ReturnType<typeof world>>) => {
      const r = await x.run(x.W, "GET", `/organization/get-active-member-role?userId=${x.M.id}&organizationId=${x.org.id}`);
      return { status: r.status, code: r.body?.code, last: r.trace.at(-1) };
    };
    const one = await world({ n: 1 });
    await one.deleteM();
    const atOne = await roleOf(one);
    expect(atOne.status).not.toBe(200);

    const w = await world();
    await w.deleteM(true);
    // `userDeleted` not delivered (held): the target's member row and copy are still on O (§6.2's lag, a target's: D-98).
    expect(await roleOf(w)).toEqual({ status: 200, code: undefined, last: "user.findOne>copy" });
    // The delivery's state, but the member row still read (the race): no copy, a tombstone.
    w.copy(`DELETE FROM "${COPY}" WHERE "id" = ?`);
    w.copy(`INSERT INTO "_ember_auth_ref_tombs" ("userId", "at") VALUES (?, 0)`);
    expect(await roleOf(w)).toEqual({ ...atOne, last: `user.findOne>${H}` });
    expect(w.fallbacks()).toBe(1);
  });

  it("the native-joins path (advanced.database.joins): the same rules; list-members' user read unchanged", async () => {
    const w = await world({ joins: true });
    const own = await w.run(w.M, "GET", "/organization/get-active-member");
    expect([own.status, own.trace.at(-1), userOf(own.body)?.image]).toEqual([200, "user.findMany>copy", "https://img.example/m.png"]);
    expect((await w.has(w.M, true)).trace.at(-1)).toBe(`user.findMany>${H}`);
    const role = await w.run(w.W, "GET", `/organization/get-active-member-role?userId=${w.M.id}&organizationId=${w.org.id}`);
    expect([role.status, role.trace.at(-1)]).toEqual([200, "user.findMany>copy"]);
    // A cookie-cached caller's list: its own join on H, then the members' users as before #403 (W's here, M's from the copy).
    const list = await w.run(w.M, "GET", `/organization/list-members?organizationId=${w.org.id}`, undefined, { cached: true });
    expect([list.status, list.trace.filter((t) => t.startsWith("user."))]).toEqual([200, [`user.findMany>${H}`, `user.findMany>${O}`, "user.findMany>copy"]]);
    // Counted: the two cookie-cached callers' own joins, on H; list-members' read of the members' users is no join.
    expect(w.fallbacks()).toBe(2);
  });

  it("the no-copy-row race on a deleted target (#404, D-100): update-member-role and remove-member answer N = 1's 400 MEMBER_NOT_FOUND on both join paths (seeded member-null-user: 500)", async () => {
    type W = Awaited<ReturnType<typeof world>>;
    const act = async (x: W, route: string) => {
      const body = route === "update-member-role" ? { memberId: x.memberId, role: "member", organizationId: x.org.id } : { memberIdOrEmail: x.memberId, organizationId: x.org.id };
      const r = await x.run(x.W, "POST", `/organization/${route}`, body);
      return { status: r.status, code: r.body?.code, last: r.trace.filter((t) => t.startsWith("user.")).at(-1) };
    };
    /**
     * `userDeleted` held, then its state with the member row still read (the race): no copy row, a tombstone. The
     * delivery stays held for the world's life (never released): its rows are the state the race reads.
     */
    const race = async (o: { joins?: boolean; seeded?: Seed }) => {
      const w = await world(o);
      await w.deleteM(true);
      // Held: O still has M's member row and copy row, no tombstone; then the race's state by hand.
      expect(Number(w.c.shards[O]!.store.peek(`SELECT COUNT(*) AS n FROM "member" WHERE "userId" = ?`, w.M.id)[0]!.n)).toBe(1);
      expect(w.c.shards[O]!.store.peek(`SELECT COUNT(*) AS n FROM "${COPY}" WHERE "id" = ?`, w.M.id)).toEqual([{ n: 1 }]);
      expect(w.c.shards[O]!.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_ref_tombs" WHERE "userId" = ?`, w.M.id)).toEqual([{ n: 0 }]);
      w.copy(`DELETE FROM "${COPY}" WHERE "id" = ?`);
      w.copy(`INSERT INTO "_ember_auth_ref_tombs" ("userId", "at") VALUES (?, 0)`);
      return w;
    };
    for (const route of ["update-member-role", "remove-member"]) {
      const one = await world({ n: 1 });
      await one.deleteM();
      const atOne = await act(one, route);
      expect(atOne, route).toMatchObject({ status: 400, code: "MEMBER_NOT_FOUND" });
      // H answers no user for the member read first: the member is answered absent, as N = 1's cascade left none.
      for (const joins of [false, true]) {
        const w = await race({ joins });
        expect(await act(w, route), `${route}, joins: ${joins}`).toEqual({ status: 400, code: "MEMBER_NOT_FOUND", last: joins ? `user.findMany>${H}` : `user.findOne>${H}` });
        expect(w.fallbacks(), route).toBe(1);
      }
      // Seeded: the member joined to no user answered as is; Better Auth reads the missing user's id (a TypeError).
      expect((await act(await race({ seeded: "member-null-user" }), route)).status, route).toBe(500);
    }
  });

  it("the null-user rule (#404, D-100) drops only a member H answers without a user: a live target is answered on every path (copy hit, no copy row or a partial one → H, native joins, a user homed on O), and H unreachable answers §4.1's 500 AuthRemoteUnavailable (Better Auth's fallback join rethrows it), never no member (Mira 4903876285)", async () => {
    type W = Awaited<ReturnType<typeof world>>;
    const roleOf = async (x: W, of = x.M) => {
      const r = await x.run(x.W, "GET", `/organization/get-active-member-role?userId=${of.id}&organizationId=${x.org.id}`);
      return { status: r.status, body: r.body, last: r.trace.filter((t) => t.startsWith("user.")).at(-1) };
    };
    const ok = { status: 200, body: { role: "admin" } };
    for (const joins of [false, true]) {
      const find = joins ? "findMany" : "findOne";
      const w = await world({ joins });
      // The copy's row.
      expect(await roleOf(w), `copy, joins: ${joins}`).toEqual({ ...ok, last: `user.${find}>copy` });
      // A partial copy row, then none: H answers the user.
      w.copy(`UPDATE "${COPY}" SET "row" = json_remove("row", '$.image') WHERE "id" = ?`);
      expect(await roleOf(w), `partial, joins: ${joins}`).toEqual({ ...ok, last: `user.${find}>${H}` });
      w.copy(`DELETE FROM "${COPY}" WHERE "id" = ?`);
      expect(await roleOf(w), `no copy row, joins: ${joins}`).toEqual({ ...ok, last: `user.${find}>${H}` });
      // H unreachable: the join's read fails (its error rethrown by Better Auth's fallback join), so the request answers
      // §4.1's 500, never no member (no 400 MEMBER_NOT_FOUND).
      w.c.down.add(H);
      const down = await roleOf(w);
      expect([down.status, down.body?.code], `H down, joins: ${joins}`).toEqual([500, "AuthRemoteUnavailable"]);
      w.c.down.delete(H);
      // A target homed on O: its own row here.
      const own = await roleOf(w, w.W);
      expect([own.status, own.body, own.last], `homed on O, joins: ${joins}`).toEqual([200, { role: "owner" }, `user.${find}>${O}`]);
    }
  });

  it("renamed columns (user.name → full_name, session.userId → user_id): the copy and the router hold physical columns, the factory maps them; both paths answer the verified caller and a target from the copy with N = 1's bodies", async () => {
    const bodies = async (n: 1 | 2, joins: boolean) => {
      const w = await world({ n, joins, renamed: true });
      const own = await w.run(w.M, "GET", "/organization/get-active-member");
      const role = await w.run(w.W, "GET", `/organization/get-active-member-role?userId=${w.M.id}&organizationId=${w.org.id}`);
      if (n === 2) {
        const via = joins ? "user.findMany>copy" : "user.findOne>copy";
        expect([own.trace.at(-1), role.trace.at(-1), w.fallbacks()]).toEqual([via, via, 0]);
        // The copy's row is the physical row: `full_name`, no `name`.
        const row = JSON.parse(String(w.copy(`SELECT "row" FROM "${COPY}" WHERE "id" = ?`).toArray()[0]!.row)) as Record<string, unknown>;
        expect([row.full_name, "name" in row]).toEqual(["m", false]);
      }
      const ids = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (k === "createdAt" ? null : x)).replaceAll(w.M.id, "M").replaceAll(w.org.id, "ORG").replaceAll(w.memberId, "MEMBER"));
      return ids({ own: [own.status, own.body], role: [role.status, role.body] });
    };
    const one = await bodies(1, false);
    expect(one.own[1].user).toEqual({ id: "M", name: "m", email: "m@example.com", image: "https://img.example/m.png" });
    for (const joins of [false, true]) expect(await bodies(2, joins), `joins: ${joins}`).toEqual(one);
  });

  it("a join that is not an object of models names none: no member → user join, never a throw", async () => {
    const scopes: unknown[] = [];
    const read = async (args: unknown) => args;
    const adapter = joinedReads({ findOne: read, findMany: read } as unknown as Parameters<typeof joinedReads>[0], (fn, of) => (scopes.push(of), fn()));
    for (const join of [true, "user", 1]) await expect(adapter.findOne({ model: "member", where: [], join } as never)).resolves.toMatchObject({ join });
    await adapter.findMany({ model: "member", where: [], join: { user: true, team: false } } as never);
    expect(scopes).toEqual([...Array.from({ length: 3 }, () => ({ model: "member", joins: [] })), { model: "member", joins: ["user"] }]);
  });

  it("§6.3's lag: after a profile change on H, the member's joined read on O shows the old row until H's queue delivers it", async () => {
    const w = await world();
    const upd = await w.run(w.M, "POST", "/update-user", { name: "m2" }, { at: H });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(userOf((await w.run(w.M, "GET", "/organization/get-active-member")).body)?.name).toBe("m");
    await w.c.alarms({ all: true });
    expect(userOf((await w.run(w.M, "GET", "/organization/get-active-member")).body)?.name).toBe("m2");
  });
});

