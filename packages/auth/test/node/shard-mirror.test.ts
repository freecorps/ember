/**
 * #217 c5b1 (docs/design/auth-sharding.md §6.4, D-92, D-93): the membership mirror on each user's home, on in-process
 * Auth shards (`directory-harness.ts`: real Better Auth on Ember's adapter and router), the clock driven (`Date` only):
 *
 * - `/organization/list`, `list-user-teams` and `list-user-teams?userId=` answer the same bodies at N = 1 and N = 4,
 *   the app's organization and team fields included, a `returned: false` one never mirrored nor answered;
 * - what O queues, pinned per write: a member or team-member change, one message to the user's home; an output column
 *   of the organization or team, one per home of its rows; `memberCount`, a hidden field or a no-op, none; an org
 *   deletion, one `mDel` per member homed elsewhere, 32 per RPC (D-92 Q7);
 * - a deleted user's mirror goes with it and a late `mUp` does not bring it back;
 * - the flush: the acting user's next request on H sees an accept with no alarm run; a home that fails or hangs costs
 *   the request at most the deadline, and the alarm (armed by construction, whatever the entry point) sends it later;
 * - `(createdAt, id)`: equal times tie on the id (D-92 Q6);
 * - seeded code bugs (the triggers' and the receiver's SQL rewritten, the flush removed), each caught.
 */
import { organization } from "better-auth/plugins";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shardOf } from "../../src/routing.ts";
import { cluster, ORIGIN, pluginsConfig, type Cluster } from "./directory-harness.ts";

const PASSWORD = "password-1234";
type Options = NonNullable<Parameters<typeof cluster>[1]>;

/** The organization plugin with teams, and app fields on organizations and teams (one of each `returned: false`). */
const config = () => {
  const base = pluginsConfig();
  return pluginsConfig({
    user: { deleteUser: { enabled: true } },
    plugins: [
      ...(base.plugins ?? []).filter((p) => p.id !== "organization"),
      organization({
        async sendInvitationEmail() {},
        teams: { enabled: true },
        schema: {
          organization: { additionalFields: { plan: { type: "string", required: false }, secret: { type: "string", required: false, returned: false } } },
          team: { additionalFields: { color: { type: "string", required: false }, code: { type: "string", required: false, returned: false } } },
        },
      }),
    ],
  });
};

const cookieOf = (h: Headers) =>
  h
    .getSetCookie()
    .map((s) => s.split(";")[0])
    .join("; ");

let clock = 0;
/** Where each scenario's clock starts. */
let start = 0;
/** One second later on every shard's clock and Better Auth's (`Date` only: timers stay real). */
const tick = (ms = 1000) => vi.setSystemTime((clock += ms));
beforeEach(() => {
  // Near the real time: SQLite's own clock (`SQL_NOW_MS`) checks the 60 s registrations (§6.2).
  clock = start = Math.floor(Date.now() / 1000) * 1000;
  vi.useFakeTimers({ toFake: ["Date"], now: clock });
});
afterEach(() => vi.useRealTimers());

interface User {
  id: string;
  headers: Headers;
}
async function signUp(c: Cluster, i: number, name: string): Promise<User> {
  tick();
  const r = await c.call(i, "signUpEmail", { body: { email: `${name}@example.com`, password: PASSWORD, name }, returnHeaders: true });
  return { id: (r.response.user as { id: string }).id, headers: new Headers({ cookie: cookieOf(r.headers) }) };
}
const get = (c: Cluster, i: number, path: string, u: User) => c.handle(i, new Request(`${ORIGIN}/api/auth${path}`, { headers: { cookie: u.headers.get("cookie")!, origin: ORIGIN } }));
const post = (c: Cluster, i: number, path: string, body: unknown, u: User) =>
  c.handle(i, new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, cookie: u.headers.get("cookie")! }, body: JSON.stringify(body) }));
async function ok(res: Promise<Response>): Promise<unknown> {
  const r = await res;
  const text = await r.text();
  expect(r.status, text).toBe(200);
  return JSON.parse(text);
}
/** The mirror kinds queued on shard `s`, by target. */
const queued = (c: Cluster, s: number) =>
  c.shards[s]!.store.peek(`SELECT "target", json_extract("msg", '$.t') AS t FROM "_ember_auth_queue" WHERE json_extract("msg", '$.t') IN ('mUp', 'mDel', 'mOrg', 'tUp', 'tDel', 'tTeam') ORDER BY "seq"`).map((r) => `${String(r.t)}>${String(r.target)}`);
const mirror = (c: Cluster, s: number, userId: string) =>
  c.shards[s]!.store.peek(`SELECT "orgId", json_extract("member", '$.role') AS role, json_extract("org", '$.name') AS name FROM "_ember_auth_memberships" WHERE "userId" = ? ORDER BY "created", "mid"`, userId);

/** What shard `s` queues for the mirror while `fn` runs (with `noFlush`: every row stays until an alarm). */
async function sent(c: Cluster, s: number, fn: () => Promise<unknown>): Promise<string[]> {
  const before = Number(c.shards[s]!.store.peek(`SELECT COALESCE(MAX("seq"), 0) AS m FROM "_ember_auth_queue"`)[0]!.m);
  await fn();
  return c.shards[s]!.store
    .peek(`SELECT "target", json_extract("msg", '$.t') AS t FROM "_ember_auth_queue" WHERE "seq" > ? AND json_extract("msg", '$.t') IN ('mUp', 'mDel', 'mOrg', 'tUp', 'tDel', 'tTeam') ORDER BY "seq"`, before)
    .map((r) => `${String(r.t)}>${String(r.target)}`);
}

/** An org on 0 owned by W (homed there), with `homes.length` members homed as listed, each added through Better Auth. */
async function orgWith(c: Cluster, homes: number[]) {
  const W = await signUp(c, 0, "w");
  const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a", plan: "pro" }, W))) as { id: string };
  const members: User[] = [];
  for (const [i, h] of homes.entries()) {
    const u = await signUp(c, h, `m${i}`);
    tick();
    await c.call(0, "addMember", { body: { userId: u.id, organizationId: A.id, role: "member" } });
    members.push(u);
  }
  return { W, A, members };
}

/**
 * The scenario of the body comparison at N shards (`at(k)`: logical shard k's), every step one second apart: U homed on
 * 1, owner of C there; W on 0 owns A, X on 2 owns B; U a member of A and an admin of B; V (on 3) a member of A; a
 * team in A with U and V, one in C with U; then A and its team renamed with new app fields.
 */
async function scenario(c: Cluster, at: (k: number) => number) {
  vi.setSystemTime((clock = start));
  const [W, U, X, V] = [await signUp(c, at(0), "w"), await signUp(c, at(1), "u"), await signUp(c, at(2), "x"), await signUp(c, at(3), "v")];
  const create = async (k: number, owner: User, slug: string) => {
    tick();
    return (await ok(post(c, at(k), "/organization/create", { name: slug.toUpperCase(), slug, plan: "pro", secret: `s-${slug}` }, owner))) as { id: string };
  };
  const C = await create(1, U, "c");
  const A = await create(0, W, "a");
  const B = await create(2, X, "b");
  const add = async (k: number, org: { id: string }, u: User, role: string) => {
    tick();
    await c.call(at(k), "addMember", { body: { userId: u.id, organizationId: org.id, role } });
  };
  await add(0, A, U, "member");
  await add(2, B, U, "admin");
  await add(0, A, V, "member");
  const team = async (k: number, org: { id: string }, owner: User, name: string, members: User[]) => {
    tick();
    const t = (await ok(post(c, at(k), "/organization/create-team", { name, organizationId: org.id, color: "red", code: `k-${name}` }, owner))) as { id: string };
    for (const m of members) {
      tick();
      await ok(post(c, at(k), "/organization/add-team-member", { teamId: t.id, userId: m.id, organizationId: org.id }, owner));
    }
    return t;
  };
  const tA = await team(0, A, W, "ta", [U, V]);
  const tC = await team(1, C, U, "tc", [U]);
  tick();
  await ok(post(c, at(0), "/organization/update", { organizationId: A.id, data: { name: "A2", plan: "max", secret: "s-a2" } }, W));
  tick();
  await ok(post(c, at(0), "/organization/update-team", { teamId: tA.id, data: { name: "ta2", color: "blue", code: "k-ta2", organizationId: A.id } }, W));
  // Every pair delivered (an org or team update is not flushed: §6.4's staleness, seconds).
  await c.alarms({ all: true, rounds: 2 });
  const labels = new Map<string, string>([
    [W.id, "W"], [U.id, "U"], [X.id, "X"], [V.id, "V"], [A.id, "A"], [B.id, "B"], [C.id, "C"], [tA.id, "tA"], [tC.id, "tC"],
  ]);
  // Ids by label; the others (the default teams Better Auth creates with each org) by order of appearance.
  const id = (x: string) => labels.get(x) ?? (labels.set(x, `#${labels.size}`), labels.get(x)!);
  const norm = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x: unknown) => (typeof x === "string" && (labels.has(x) || /^(id|\w+Id)$/.test(k)) ? id(x) : x))) as unknown;
  return {
    users: { W, U, X, V },
    orgs: { A, B, C },
    teams: { tA, tC },
    bodies: {
      list: norm(await ok(get(c, at(1), "/organization/list", U))),
      teams: norm(await ok(get(c, at(1), "/organization/list-user-teams", U))),
      other: norm(await ok(get(c, at(0), `/organization/list-user-teams?userId=${V.id}&organizationId=${A.id}`, W))),
    },
  };
}

describe("the membership mirror (§6.4, #217 c5b1)", () => {
  it("list, list-user-teams and list-user-teams?userId= answer the same bodies at N = 1 and N = 4, app fields included, a returned: false one never", async () => {
    const one = await scenario(await cluster(1, { config: config(), noMirror: true }), () => 0);
    const c = await cluster(4, { router: {}, config: config() });
    const four = await scenario(c, (k) => k);
    expect(four.bodies).toEqual(one.bodies);
    // What they hold (so the comparison is not of two empty answers).
    expect((one.bodies.list as Array<{ name: string; plan: string }>).map((o) => `${o.name}:${o.plan}`)).toEqual(["C:pro", "A2:max", "B:pro"]);
    expect((one.bodies.teams as Array<{ name: string; color: string }>).map((t) => `${t.name}:${t.color}`)).toEqual(["C:null", "ta2:blue", "tc:red"]);
    expect((one.bodies.other as Array<{ name: string }>).map((t) => t.name)).toEqual(["ta2"]);
    expect(JSON.stringify([one.bodies, four.bodies])).not.toMatch(/secret|"code"|s-a|k-t/);
    // The homes are the scenario's, and the hidden fields never reach H's mirror.
    const { U, V } = four.users;
    expect([shardOf(U.id, 4), shardOf(V.id, 4), shardOf(four.orgs.A.id, 4), shardOf(four.orgs.B.id, 4)]).toEqual([1, 3, 0, 2]);
    const held = c.shards[1]!.store.peek(`SELECT "org" FROM "_ember_auth_memberships" UNION ALL SELECT "team" FROM "_ember_auth_team_memberships"`);
    expect(held).toHaveLength(6);
    expect(JSON.stringify(held)).not.toMatch(/secret|"code"|memberCount/);
  });

  it("list-user-teams?userId= reads the other user's home once (outside any transaction), and list on H reads nothing remote", async () => {
    const c = await cluster(4, { router: {}, config: config() });
    const { users, orgs } = await scenario(c, (k) => k);
    let from = c.log.length;
    await ok(get(c, 1, "/organization/list", users.U));
    expect(c.log.slice(from).filter((l) => l.op === "remote")).toEqual([]);
    from = c.log.length;
    await ok(get(c, 0, `/organization/list-user-teams?userId=${users.V.id}&organizationId=${orgs.A.id}`, users.W));
    const reads = c.log.slice(from).filter((l) => l.op === "remote" && (l.arg.args as { modelKey?: string }).modelKey === "teamMember");
    expect(reads.map((l) => `${l.from}>${l.to} ${String(l.arg.op)}`)).toEqual(["0>3 findMany"]);
    expect(c.inTx).toEqual([]);
  });

  it("(createdAt, id): two memberships created in the same millisecond list in id order (D-92)", async () => {
    const c = await cluster(4, { router: {}, config: config() });
    const [U, W, X] = [await signUp(c, 1, "u"), await signUp(c, 0, "w"), await signUp(c, 2, "x")];
    const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a" }, W))) as { id: string };
    const B = (await ok(post(c, 2, "/organization/create", { name: "B", slug: "b" }, X))) as { id: string };
    tick();
    // The same instant for both member rows: the list's order is the member ids'.
    await c.call(2, "addMember", { body: { userId: U.id, organizationId: B.id, role: "member" } });
    await c.call(0, "addMember", { body: { userId: U.id, organizationId: A.id, role: "member" } });
    const mids = c.shards[1]!.store.peek(`SELECT "orgId", "mid" FROM "_ember_auth_memberships" WHERE "userId" = ?`, U.id);
    expect(mids).toHaveLength(2);
    const byId = [...mids].sort((a, b) => (String(a.mid) < String(b.mid) ? -1 : 1)).map((r) => r.orgId);
    const listed = ((await ok(get(c, 1, "/organization/list", U))) as Array<{ id: string }>).map((o) => o.id);
    expect(listed).toEqual(byId);
  });
});

describe("what O queues for the mirror, pinned per write (§6.4, A4-7, D-92 Q7)", () => {
  const homes = [1, 1, 2, 3, 3, 3];

  it("a member's add or role change: one mUp to its home; an output column of the org: one mOrg per home; a hidden field, a no-op: none", async () => {
    const c = await cluster(4, { router: {}, config: config(), noFlush: true });
    const { W, A, members } = await orgWith(c, homes);
    const mid = (u: User) => String(c.shards[0]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, u.id)[0]!.id);
    expect(await sent(c, 0, () => c.call(0, "addMember", { body: { userId: W.id, organizationId: A.id, role: "admin" } }).catch(() => undefined))).toEqual([]);
    expect(await sent(c, 0, () => ok(post(c, 0, "/organization/update-member-role", { memberId: mid(members[3]!), role: "admin", organizationId: A.id }, W)))).toEqual(["mUp>3"]);
    expect(await sent(c, 0, () => ok(post(c, 0, "/organization/update", { organizationId: A.id, data: { plan: "max" } }, W)))).toEqual(["mOrg>1", "mOrg>2", "mOrg>3"]);
    expect(await sent(c, 0, () => ok(post(c, 0, "/organization/update", { organizationId: A.id, data: { secret: "s2" } }, W)))).toEqual([]);
    expect(await sent(c, 0, async () => c.shards[0]!.store.sql.exec(`UPDATE "organization" SET "name" = "name", "plan" = "plan" WHERE "id" = ?`, A.id))).toEqual([]);
    // Delivered, H's rows are O's: the role and the org's new field.
    await c.alarms({ all: true });
    expect(mirror(c, 3, members[3]!.id)).toEqual([{ orgId: A.id, role: "admin", name: "A" }]);
    expect(c.shards[1]!.store.peek(`SELECT json_extract("org", '$.plan') AS plan FROM "_ember_auth_memberships" WHERE "orgId" = ?`, A.id)).toEqual([{ plan: "max" }, { plan: "max" }]);
  });

  it("a team of m members: m tUp and no tTeam (memberCount moves on every add, and Better Auth strips it); a team's output column: one tTeam per home", async () => {
    const c = await cluster(4, { router: {}, config: config(), noFlush: true });
    const { W, A, members } = await orgWith(c, homes);
    const t = (await ok(post(c, 0, "/organization/create-team", { name: "t", organizationId: A.id }, W))) as { id: string };
    const adds = await sent(c, 0, async () => {
      for (const u of members) await ok(post(c, 0, "/organization/add-team-member", { teamId: t.id, userId: u.id, organizationId: A.id }, W));
    });
    expect(adds).toEqual(homes.map((h) => `tUp>${h}`));
    expect(c.shards[0]!.store.peek(`SELECT "memberCount" FROM "team" WHERE "id" = ?`, t.id)).toEqual([{ memberCount: homes.length }]);
    expect(await sent(c, 0, () => ok(post(c, 0, "/organization/update-team", { teamId: t.id, data: { color: "green", organizationId: A.id } }, W)))).toEqual(["tTeam>1", "tTeam>2", "tTeam>3"]);
    expect(await sent(c, 0, () => ok(post(c, 0, "/organization/update-team", { teamId: t.id, data: { code: "k2", organizationId: A.id } }, W)))).toEqual([]);
  });

  it("leave and remove-member: one mDel (and a tDel per team) to the user's home; the org's deletion: one mDel per member homed elsewhere, 32 per RPC", async () => {
    const c = await cluster(4, { router: {}, config: config(), noFlush: true });
    const { W, A, members } = await orgWith(c, homes);
    const t = (await ok(post(c, 0, "/organization/create-team", { name: "t", organizationId: A.id }, W))) as { id: string };
    await ok(post(c, 0, "/organization/add-team-member", { teamId: t.id, userId: members[0]!.id, organizationId: A.id }, W));
    expect(await sent(c, 0, () => ok(post(c, 0, "/organization/leave", { organizationId: A.id }, members[0]!)))).toEqual(["mDel>1", "tDel>1"]);
    expect(await sent(c, 0, () => ok(post(c, 0, "/organization/remove-member", { memberIdOrEmail: "m3@example.com", organizationId: A.id }, W)))).toEqual(["mDel>3"]);
    await c.alarms({ all: true });
    const from = c.log.length;
    expect((await sent(c, 0, () => ok(post(c, 0, "/organization/delete", { organizationId: A.id }, W)))).sort()).toEqual(["mDel>1", "mDel>2", "mDel>3", "mDel>3"]);
    await c.alarms({ all: true });
    // One delivery RPC per home (≤ 32 messages each), and no mirror row of A left anywhere.
    expect(c.log.slice(from).filter((l) => l.op === "deliver" && l.from === 0).map((l) => l.to).sort()).toEqual([1, 2, 3]);
    for (const s of c.shards) expect(s.store.peek(`SELECT 1 FROM "_ember_auth_memberships" WHERE "orgId" = ?`, A.id)).toEqual([]);
  });
});

/** O's rows as each user's home should mirror them once delivered: (home, user, org or team) → row and parent. */
function projection(c: Cluster) {
  const out: Record<string, unknown> = {};
  const strip = (r: Record<string, unknown> | undefined, hidden: string[]) => (r ? Object.fromEntries(Object.entries(r).filter(([k]) => !hidden.includes(k))) : null);
  for (const s of c.shards) {
    for (const m of s.store.peek(`SELECT * FROM "member"`)) {
      out[`${shardOf(m.userId, c.n)} m ${String(m.userId)} ${String(m.organizationId)}`] = { row: m, parent: strip(s.store.peek(`SELECT * FROM "organization" WHERE "id" = ?`, m.organizationId as string)[0], ["secret"]) };
    }
    for (const t of s.store.peek(`SELECT * FROM "teamMember"`)) {
      out[`${shardOf(t.userId, c.n)} t ${String(t.userId)} ${String(t.teamId)}`] = { row: t, parent: strip(s.store.peek(`SELECT * FROM "team" WHERE "id" = ?`, t.teamId as string)[0], ["memberCount", "code"]) };
    }
  }
  return out;
}
function mirrors(c: Cluster) {
  const out: Record<string, unknown> = {};
  const parse = (v: unknown) => (v === null ? null : (JSON.parse(String(v)) as unknown));
  for (const s of c.shards) {
    for (const r of s.store.peek(`SELECT * FROM "_ember_auth_memberships"`)) out[`${s.self} m ${String(r.userId)} ${String(r.orgId)}`] = { row: parse(r.member), parent: parse(r.org) };
    for (const r of s.store.peek(`SELECT * FROM "_ember_auth_team_memberships"`)) out[`${s.self} t ${String(r.userId)} ${String(r.teamId)}`] = { row: parse(r.tm), parent: parse(r.team) };
  }
  return out;
}

/**
 * Every kind of change once, then every pair delivered: each home's mirror is exactly O's rows of its users (own org
 * on H included, written in place), the hidden fields left out.
 */
async function converges(c: Cluster): Promise<void> {
  const [W, U, V] = [await signUp(c, 0, "w"), await signUp(c, 1, "u"), await signUp(c, 2, "v")];
  const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a", plan: "pro", secret: "s" }, W))) as { id: string };
  await ok(post(c, 1, "/organization/create", { name: "C", slug: "c" }, U));
  for (const u of [U, V]) await c.call(0, "addMember", { body: { userId: u.id, organizationId: A.id, role: "member" } });
  const t = (await ok(post(c, 0, "/organization/create-team", { name: "t", organizationId: A.id, color: "red", code: "k" }, W))) as { id: string };
  for (const u of [U, V]) await ok(post(c, 0, "/organization/add-team-member", { teamId: t.id, userId: u.id, organizationId: A.id }, W));
  const mid = String(c.shards[0]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, U.id)[0]!.id);
  await ok(post(c, 0, "/organization/update-member-role", { memberId: mid, role: "admin", organizationId: A.id }, W));
  await ok(post(c, 0, "/organization/update", { organizationId: A.id, data: { name: "A2", plan: "max", secret: "s2" } }, W));
  await ok(post(c, 0, "/organization/update-team", { teamId: t.id, data: { color: "blue", organizationId: A.id } }, W));
  await ok(post(c, 0, "/organization/leave", { organizationId: A.id }, V));
  await c.alarms({ all: true, rounds: 2 });
  // W in A and A's default team; U in A, C, C's default team and t (V left A and t).
  expect(Object.keys(projection(c))).toHaveLength(6);
  expect(mirrors(c)).toEqual(projection(c));
}
/** A team of three members homed off O: three tUp, no tTeam. */
async function teamCounts(c: Cluster): Promise<void> {
  const { W, A, members } = await orgWith(c, [1, 2, 3]);
  const t = (await ok(post(c, 0, "/organization/create-team", { name: "t", organizationId: A.id }, W))) as { id: string };
  const adds = await sent(c, 0, async () => {
    for (const u of members) await ok(post(c, 0, "/organization/add-team-member", { teamId: t.id, userId: u.id, organizationId: A.id }, W));
  });
  expect(adds).toEqual(["tUp>1", "tUp>2", "tUp>3"]);
}

/** U (on 1) a member of A (on 0, owned by W); its row delivered to H. */
async function member(o: Options = {}) {
  const c = await cluster(2, { router: {}, config: config(), ...o });
  const [W, U] = [await signUp(c, 0, "w"), await signUp(c, 1, "u")];
  const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a" }, W))) as { id: string };
  const inv = (await c.call(0, "createInvitation", { body: { email: "u@example.com", role: "member", organizationId: A.id }, headers: W.headers })) as { id: string };
  return { c, W, U, A, inv };
}
const accept = (w: Awaited<ReturnType<typeof member>>) => ok(post(w.c, 0, "/organization/accept-invitation", { invitationId: w.inv.id }, w.U));
const listed = async (w: Awaited<ReturnType<typeof member>>) => ((await ok(get(w.c, 1, "/organization/list", w.U))) as Array<{ id: string }>).map((o) => o.id);

describe("a user's delete, the flush, the arming", () => {
  it("a deleted user's mirror goes with it, and a late mUp (O changed the row before it heard of the delete) does not bring it back; O's cascade queues nothing", async () => {
    const check = async (o: Options) => {
      const w = await member(o);
      await accept(w);
      expect(mirror(w.c, 1, w.U.id)).toHaveLength(1);
      // H's userDeleted held back: O still has U's member row when it changes it.
      w.c.fault = (call) => (call.op === "deliver" && call.from === 1 ? "loss" : undefined);
      await ok(post(w.c, 1, "/delete-user", { password: PASSWORD }, w.U));
      expect(mirror(w.c, 1, w.U.id)).toEqual([]);
      const mid = String(w.c.shards[0]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, w.U.id)[0]!.id);
      // Through the adapter (as SSO's provisioning writes): Better Auth's update-member-role reads the member's user, which
      // its home no longer has (c5a's window until O applies the userDeleted; its join of a missing user throws).
      const ctx = await w.c.shards[0]!.auth.$context;
      const update = () => w.c.shards[0]!.router!.inRequest(() => ctx.adapter.update({ model: "member", where: [{ field: "id", value: mid }], update: { role: "admin" } }));
      expect(await sent(w.c, 0, update)).toEqual(["mUp>1"]);
      expect(mirror(w.c, 1, w.U.id)).toEqual([]);
      w.c.fault = () => undefined;
      tick(10_000);
      const before = Number(w.c.shards[0]!.store.peek(`SELECT COALESCE(MAX("seq"), 0) AS m FROM "_ember_auth_queue"`)[0]!.m);
      await w.c.alarms({ all: true, rounds: 2 });
      expect(w.c.shards[0]!.store.peek(`SELECT 1 FROM "member" WHERE "userId" = ?`, w.U.id)).toEqual([]);
      expect(w.c.shards[0]!.store.peek(`SELECT 1 FROM "_ember_auth_queue" WHERE "seq" > ?`, before)).toEqual([]);
      expect(mirror(w.c, 1, w.U.id)).toEqual([]);
    };
    await check({});
    // Seeded: the receiver takes a row for a user it no longer holds.
    await expect(check({ mutateSql: (q) => q.replace(`SELECT 1 AS "x" FROM "user" WHERE "id" = ?`, `SELECT 1 AS "x" WHERE ? IS NOT NULL`) })).rejects.toThrow();
  });

  it("the flush: once accept-invitation answers, U's list on H has the org, with no alarm run (a seed without the flush is caught)", async () => {
    const w = await member();
    await accept(w);
    expect(await listed(w)).toEqual([w.A.id]);
    const s = await member({ noFlush: true });
    await accept(s);
    expect(await listed(s)).toEqual([]);
    await s.c.alarms();
    expect(await listed(s)).toEqual([s.A.id]);
  });

  it("the flush to a home that fails: the request still answers, the pair backs off and stays armed, and the alarm delivers it", async () => {
    const w = await member();
    w.c.fault = (call) => (call.op === "deliver" && call.to === 1 ? "loss" : undefined);
    await accept(w);
    expect(queued(w.c, 0)).toEqual(["mUp>1"]);
    expect(w.c.shards[0]!.store.peek(`SELECT "attempts", "error" FROM "_ember_auth_queue" WHERE "target" = 1`)).toEqual([{ attempts: 1, error: "lost in the network" }]);
    expect(w.c.shards[0]!.alarmAt).not.toBeNull();
    w.c.fault = () => undefined;
    tick(2000);
    await w.c.alarms();
    expect(await listed(w)).toEqual([w.A.id]);
  });

  it("the flush to a home that hangs: the request answers once the 2 s deadline fails the pair (C-3)", async () => {
    const w = await member();
    w.c.hold = (call) => (call.op === "deliver" && call.to === 1 ? new Promise<void>(() => undefined) : undefined);
    await accept(w);
    expect(w.c.shards[0]!.store.peek(`SELECT "attempts", "error" FROM "_ember_auth_queue" WHERE "target" = 1`)).toEqual([{ attempts: 1, error: "no answer within 2000 ms" }]);
    expect(w.c.shards[0]!.alarmAt).not.toBeNull();
  });

  it("armed whatever the entry point: a request, an adapter write outside any request (a seed without its scope is caught), a write served for another shard", async () => {
    const armedAfter = async (c: Cluster, fn: () => Promise<unknown>) => {
      await c.alarms({ all: true, rounds: 2 });
      c.shards[0]!.alarmAt = null;
      expect(queued(c, 0)).toEqual([]);
      await fn();
      expect(queued(c, 0).length).toBeGreaterThan(0);
      return c.shards[0]!.alarmAt !== null && c.shards[0]!.alarmAt <= c.now(0);
    };
    const run = async (o: Options) => {
      const c = await cluster(4, { router: {}, config: config(), noFlush: true, ...o });
      const { A, members } = await orgWith(c, [1, 2]);
      const mid = String(c.shards[0]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, members[0]!.id)[0]!.id);
      const ctx = await c.shards[0]!.auth.$context;
      const outside = () => c.shards[0]!.router!.inRequest(() => ctx.adapter.update({ model: "member", where: [{ field: "id", value: mid }], update: { role: "admin" } }));
      const [X, V] = [await signUp(c, 2, "x"), await signUp(c, 3, "late")];
      const ctx3 = await c.shards[3]!.auth.$context;
      const served = () => c.shards[3]!.router!.inRequest(() => ctx3.adapter.create({ model: "member", data: { organizationId: A.id, userId: V.id, role: "member", createdAt: new Date() } }));
      return {
        request: await armedAfter(c, () => c.call(0, "addMember", { body: { userId: X.id, organizationId: A.id, role: "member" } })),
        outside: await armedAfter(c, outside),
        served: await armedAfter(c, served),
      };
    };
    expect(await run({})).toEqual({ request: true, outside: true, served: true });
    expect((await run({ router: { seeded: "unscoped-write" } })).outside).toBe(false);
  });
});

describe("seeded code bugs", () => {
  const member = (name: string) => `CREATE TRIGGER "_ember_auth_mirror_member_${name}"`;
  const seeds: Record<string, (q: string) => string> = {
    "no mOrg": (q) => (q.startsWith(member("p")) ? q.replace(/ WHEN .*? BEGIN /, " WHEN 0 BEGIN ") : q),
    "no mUp on an update": (q) => (q.startsWith(member("u")) ? q.replace(" WHEN ", " WHEN 0 AND ") : q),
    "no mDel": (q) => (q.startsWith(member("d")) ? q.replace(" WHEN ", " WHEN 0 AND ") : q),
    "the home's own rows skipped": (q) => (q.startsWith(member("i")) ? q.replace(/= \d+ ON CONFLICT/, "= -1 ON CONFLICT") : q),
    "a hidden field mirrored": (q) => (q.startsWith(`CREATE TRIGGER "_ember_auth_mirror_member_`) ? q.replaceAll(`json_object('id', p."id", `, `json_object('secret', p."secret", 'id', p."id", `) : q),
  };

  it("convergence: every home's mirror is O's rows of its users after every kind of change; each trigger seed is caught", async () => {
    await converges(await cluster(4, { router: {}, config: config() }));
    for (const [name, mutateTrigger] of Object.entries(seeds)) {
      await expect(converges(await cluster(4, { router: {}, config: config(), mutateTrigger })), name).rejects.toThrow(/to deeply equal/);
    }
  });

  it("the team count: a seeded re-send on memberCount is caught", async () => {
    await teamCounts(await cluster(4, { router: {}, config: config(), noFlush: true }));
    const resend = (q: string) => (q.startsWith(`CREATE TRIGGER "_ember_auth_mirror_teamMember_p"`) ? q.replace(" WHEN ", ` WHEN NEW."memberCount" IS NOT OLD."memberCount" OR `) : q);
    await expect(teamCounts(await cluster(4, { router: {}, config: config(), noFlush: true, mutateTrigger: resend }))).rejects.toThrow();
  });

  it("without the mirror (as before c5b1), the N = 4 bodies differ from N = 1's", async () => {
    const one = await scenario(await cluster(1, { config: config(), noMirror: true }), () => 0);
    const four = await scenario(await cluster(4, { router: {}, config: config(), noMirror: true }), (k) => k).catch((e: unknown) => e);
    expect(four instanceof Error || JSON.stringify((four as { bodies: unknown }).bodies) !== JSON.stringify(one.bodies)).toBe(true);
  });
});
