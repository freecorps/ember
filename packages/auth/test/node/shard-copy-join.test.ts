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
 * - the session's own join to its user is never answered from the copy (it needs every column);
 * - the same rules on the native-joins path (`advanced.database.joins`), `list-members` unchanged;
 * - the copy's lag after a profile change on H (§6.3), and #404's known window, pinned as today's behaviour;
 * - the four seeds of `RouterHost.seeded`, each caught.
 */
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { shardOf } from "../../src/routing.ts";
import type { RouteTrace } from "../../src/shards/flag.ts";
import { COPY_FIELDS } from "../../src/shards/refs.ts";
import type { RouterHost } from "../../src/shards/router.ts";
import { cluster, ORIGIN, pluginsConfig } from "./directory-harness.ts";

const O = 0;
const H = 1;
const PASSWORD = "password-1234";
const COPY = "_ember_auth_member_users";

/** The organization plugin, users that may delete themselves, an app-defined user field. */
const config = (joins = false) => {
  const base = pluginsConfig();
  return pluginsConfig({
    user: { deleteUser: { enabled: true }, additionalFields: { nickname: { type: "string", required: false } } },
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
async function world(o: { n?: 1 | 2; seeded?: Seed; joins?: boolean } = {}) {
  const n = o.n ?? 2;
  const traces: string[] = [];
  const c = await cluster(n, n === 1 ? { config: config(o.joins), plain: true } : { config: config(o.joins), router: { ...(o.seeded ? { seeded: o.seeded } : {}), trace: (s: number, t: RouteTrace) => s === O && traces.push(`${t.model}.${t.op}>${Array.isArray(t.to) ? t.to.join(",") : t.to}`) } });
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
  c.shards[home(H)]!.store.sql.exec(`UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?`, org.id, M.id);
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
  /** M deleted on its home through Better Auth; `userDeleted` not delivered unless asked. */
  const deleteM = async (deliver = false) => {
    const res = await c.handle(home(H), new Request(`${ORIGIN}/api/auth/delete-user`, { method: "POST", headers: { origin: ORIGIN, cookie: M.token, "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) }));
    expect(res.status, await res.clone().text()).toBe(200);
    if (deliver) await c.alarms({ all: true });
  };
  const fallbacks = () => c.shards[home(O)]!.router?.stats().copyFallbacks ?? 0;
  const has = (u: User, cached = false) => run(u, "POST", "/organization/has-permission", { organizationId: org.id, permissions: { member: ["update"] } }, { cached });
  return { c, W, M, org, run, has, memberId, deleteM, fallbacks, copy: (sql: string) => c.shards[O]!.store.sql.exec(sql, M.id) };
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

    const outcome = async (o: { n?: 1 | 2; seeded?: Seed; joins?: boolean }) => {
      const x = await world(o);
      await x.deleteM();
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

  it("#404's known window, pinned as today's behaviour: an unjoined member check (get-organization) passes a cookie-cached deleted user until userDeleted reaches O", async () => {
    const outcome = async (n: 1 | 2) => {
      const x = await world({ n });
      await x.deleteM();
      return (await x.run(x.M, "GET", `/organization/get-organization?organizationId=${x.org.id}`, undefined, { cached: true })).status;
    };
    expect(await outcome(1)).not.toBe(200);
    expect(await outcome(2)).toBe(200);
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

  it("a copy row missing a projected column is read on H, counted (seeded copy-partial caught)", async () => {
    const read = async (seeded?: Seed) => {
      const w = await world(seeded ? { seeded } : {});
      w.copy(`UPDATE "${COPY}" SET "row" = json_remove("row", '$.image') WHERE "id" = ?`);
      const r = await w.run(w.M, "GET", "/organization/get-active-member");
      return { user: userOf(r.body), last: r.trace.at(-1), fallbacks: w.fallbacks() };
    };
    expect(await read()).toEqual({ user: { id: expect.any(String), name: "m", email: "m@example.com", image: "https://img.example/m.png" }, last: `user.findOne>${H}`, fallbacks: 1 });
    const seeded = await read("copy-partial");
    expect([seeded.last, seeded.user?.image]).toEqual(["user.findOne>copy", undefined]);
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
    await w.deleteM();
    // `userDeleted` not delivered: the target's member row and copy are still on O (§6.2's lag, a target's: D-98).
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
    expect(w.fallbacks()).toBe(0);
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

