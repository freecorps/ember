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
import { APIError } from "better-auth/api";
import { organization } from "better-auth/plugins";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { joinedReads } from "../../src/adapter.ts";
import { shardOf, tag } from "../../src/routing.ts";
import type { Directory } from "../../src/shards/reservations.ts";
import { classify, type FieldNames } from "../../src/shards/router.ts";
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
          member: { additionalFields: { note: { type: "string", required: false, returned: false } } },
          team: { additionalFields: { color: { type: "string", required: false }, code: { type: "string", required: false, returned: false } } },
        },
      }),
    ],
  });
};

/** The same, its organization and team tables and some of their columns renamed (`modelName`, `fields`). */
/** The organization plugin's tables and columns renamed (`modelName`, `fields`), `userId` included. */
const RENAMED = {
  organization: { modelName: "orgs", fields: { name: "title" }, additionalFields: { plan: { type: "string", required: false } } },
  member: { modelName: "memberships", fields: { organizationId: "org_id", role: "member_role", userId: "member_user", createdAt: "joined_at" } },
  team: { modelName: "groups", fields: { name: "label" } },
  teamMember: { modelName: "group_members", fields: { teamId: "group_id", userId: "gm_user" } },
} as const;
const renamed = (o: { organizationLimit?: number } = {}) => {
  const base = pluginsConfig();
  return pluginsConfig({
    plugins: [...(base.plugins ?? []).filter((p) => p.id !== "organization"), organization({ async sendInvitationEmail() {}, teams: { enabled: true }, schema: RENAMED, ...o })],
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

  it("#217 c5b3: an org update and a role change still queued when the org is deleted go first, per home (FIFO), so none brings a row back", async () => {
    const c = await cluster(4, { router: {}, config: config(), noFlush: true });
    const { W, A, members } = await orgWith(c, [1, 3]);
    await c.alarms({ all: true });
    tick();
    await ok(post(c, 0, "/organization/update", { organizationId: A.id, data: { name: "A2", plan: "max" } }, W));
    tick();
    await ok(post(c, 0, "/organization/update-member-role", { memberId: String(c.shards[0]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, members[1]!.id)[0]!.id), role: "admin", organizationId: A.id }, W));
    tick();
    await ok(post(c, 0, "/organization/delete", { organizationId: A.id }, W));
    // Per home, in the queue's order: the earlier changes, then the delete.
    const q = queued(c, 0);
    expect(q.filter((m) => m.endsWith(">1"))).toEqual(["mOrg>1", "mDel>1"]);
    expect(q.filter((m) => m.endsWith(">3"))).toEqual(["mOrg>3", "mUp>3", "mDel>3"]);
    await c.alarms({ all: true, rounds: 2 });
    for (const s of c.shards) expect(s.store.peek(`SELECT 1 FROM "_ember_auth_memberships" WHERE "orgId" = ?`, A.id)).toEqual([]);
    for (const u of members) expect(mirror(c, shardOf(u.id, 4), u.id)).toEqual([]);
  });
});

describe("what the mirror holds and answers (Review A M1, m4; Mira r4900593870, r4900593875)", () => {
  it("no hidden field of any of the four rows reaches H: member (an app's), teamMember (membershipKey), organization, team", async () => {
    const c = await cluster(2, { router: {}, config: config() });
    const [W, U] = [await signUp(c, 0, "w"), await signUp(c, 1, "u")];
    const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a", secret: "s-a" }, W))) as { id: string };
    await c.call(0, "addMember", { body: { userId: U.id, organizationId: A.id, role: "member" } });
    const t = (await ok(post(c, 0, "/organization/create-team", { name: "t", organizationId: A.id, code: "k-t" }, W))) as { id: string };
    await ok(post(c, 0, "/organization/add-team-member", { teamId: t.id, userId: U.id, organizationId: A.id }, W));
    // The app's hidden member field, set on O (any write path: the triggers see the row).
    c.shards[0]!.store.sql.exec(`UPDATE "member" SET "note" = 'n-u' WHERE "userId" = ?`, U.id);
    await c.alarms({ all: true, rounds: 2 });
    const o = c.shards[0]!.store.peek(`SELECT m."note", tm."membershipKey" FROM "member" m JOIN "teamMember" tm ON tm."userId" = m."userId" WHERE m."userId" = ?`, U.id);
    expect(o).toEqual([{ note: "n-u", membershipKey: expect.any(String) }]);
    const held = c.shards[1]!.store.peek(`SELECT "member" AS j FROM "_ember_auth_memberships" UNION ALL SELECT "org" FROM "_ember_auth_memberships" UNION ALL SELECT "tm" FROM "_ember_auth_team_memberships" UNION ALL SELECT "team" FROM "_ember_auth_team_memberships"`);
    expect(held).toHaveLength(4);
    const keys = held.flatMap((r) => Object.keys(JSON.parse(String(r.j)) as object));
    expect(keys).toEqual(expect.arrayContaining(["role", "name", "teamId", "organizationId"]));
    for (const hidden of ["note", "membershipKey", "secret", "code", "memberCount"]) expect(keys, hidden).not.toContain(hidden);
  });

  it("a row stored before a schema change answers through today's output columns: a column added since reads null, one hidden since is left out", async () => {
    const c = await cluster(2, { router: {}, config: config() });
    const [W, U] = [await signUp(c, 0, "w"), await signUp(c, 1, "u")];
    const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a", plan: "pro" }, W))) as { id: string };
    await c.call(0, "addMember", { body: { userId: U.id, organizationId: A.id, role: "member" } });
    await c.alarms({ all: true, rounds: 2 });
    // As an older schema mirrored it: no `plan` yet; `legacy` on the org and `note` on the member, fields hidden since.
    c.shards[1]!.store.sql.exec(
      `UPDATE "_ember_auth_memberships" SET "org" = json_set(json_remove("org", '$.plan'), '$.legacy', 'old'), "member" = json_set("member", '$.note', 'old') WHERE "userId" = ?`,
      U.id,
    );
    const [onH] = (await ok(get(c, 1, "/organization/list", U))) as Array<Record<string, unknown>>;
    expect(onH!.plan).toBeNull();
    expect("plan" in onH!).toBe(true);
    expect(Object.keys(onH!)).not.toContain("legacy");
    const ctx = await c.shards[1]!.auth.$context;
    const rows = (await c.shards[1]!.router!.inRequest(() => ctx.adapter.findMany({ model: "member", where: [{ field: "userId", value: U.id }] }))) as { value: Array<Record<string, unknown>> };
    expect(rows.value.map((r) => r.note ?? null)).toEqual([null]);
  });

  it("a read naming userId and other clauses is answered from the mirror as at N = 1 (AND of eq, ne, in, not_in); another operator or a hidden column is refused", async () => {
    const c = await cluster(4, { router: {}, config: config() });
    const [W, U] = [await signUp(c, 0, "w"), await signUp(c, 1, "u")];
    const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a" }, W))) as { id: string };
    await c.call(0, "addMember", { body: { userId: U.id, organizationId: A.id, role: "member" } });
    const mid = String(c.shards[0]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, U.id)[0]!.id);
    const read = async (at: number, where: Array<Record<string, unknown>>) => {
      const ctx = await c.shards[at]!.auth.$context;
      const out = (await c.shards[at]!.router!.inRequest(() => ctx.adapter.findMany({ model: "member", where: [{ field: "userId", value: U.id }, ...where] as never }))) as { value?: Array<{ id: string }>; error?: unknown };
      return out.value ? out.value.map((r) => r.id) : String(out.error);
    };
    for (const at of [1, 2]) {
      // On H from its mirror, and from another shard through one read of H.
      expect(await read(at, [{ field: "role", value: "member" }])).toEqual([mid]);
      expect(await read(at, [{ field: "role", value: "admin" }])).toEqual([]);
      expect(await read(at, [{ field: "role", operator: "in", value: ["owner", "member"] }])).toEqual([mid]);
      expect(await read(at, [{ field: "role", operator: "ne", value: "member" }])).toEqual([]);
      expect(await read(at, [{ field: "role", operator: "not_in", value: ["owner"] }])).toEqual([mid]);
      expect(await read(at, [{ field: "role", operator: "contains", value: "mem" }])).toMatch(/AuthNotRoutable.*role contains.*AND of eq, ne, in, not_in/);
      expect(await read(at, [{ field: "note", value: "x" }])).toMatch(/AuthNotRoutable.*note: not a column the membership mirror holds/);
    }
  });

  it("NULLs as SQL has them (Re-check B m-B3): ne, in, not_in and eq with a NULL column or a null in the list answer the rows N = 1's SQL does", async () => {
    const titled = () => {
      const base = pluginsConfig();
      return pluginsConfig({ plugins: [...(base.plugins ?? []).filter((p) => p.id !== "organization"), organization({ async sendInvitationEmail() {}, schema: { member: { additionalFields: { title: { type: "string", required: false } } } } })] });
    };
    const clauses: Array<[string, unknown]> = [
      ["eq", null], ["ne", null], ["eq", "x"], ["ne", "x"], ["in", ["x"]], ["in", ["x", null]], ["in", [null]], ["in", []],
      ["not_in", ["x"]], ["not_in", ["x", null]], ["not_in", [null]], ["not_in", []],
    ];
    /** U in three organizations of W's, its member rows titled null, "x" and "y": each clause's answer, by title. */
    const run = async (n: number) => {
      const c = await cluster(n, n === 1 ? { config: titled(), noMirror: true } : { router: {}, config: titled() });
      const [W, U] = [await signUp(c, 0, "w"), await signUp(c, n - 1, "u")];
      for (const [i, title] of [null, "x", "y"].entries()) {
        const org = (await ok(post(c, 0, "/organization/create", { name: `O${i}`, slug: `o${i}` }, W))) as { id: string };
        await c.call(n - 1, "addMember", { body: { userId: U.id, organizationId: org.id, role: "member", ...(title ? { title } : {}) } });
      }
      const ctx = await c.shards[n - 1]!.auth.$context;
      const answers: Record<string, unknown> = {};
      for (const [operator, value] of clauses) {
        const read = () => ctx.adapter.findMany<{ title?: string | null }>({ model: "member", where: [{ field: "userId", value: U.id }, { field: "title", operator, value }] as never });
        const rows = n === 1 ? await read() : ((await c.shards[n - 1]!.router!.inRequest(read)) as { value: Array<{ title?: string | null }> }).value;
        answers[`${operator} ${JSON.stringify(value)}`] = rows.map((r) => r.title ?? null).sort();
      }
      return answers;
    };
    const one = await run(1);
    expect(one).toMatchObject({ "eq null": [null], "ne \"x\"": ["y"], "in [\"x\",null]": ["x"], "not_in [\"x\",null]": [], "in []": [], "not_in []": [null, "x", "y"] });
    expect(await run(2)).toEqual(one);
  });

  it("Better Auth's member and teamMember reads and deletes naming userId: each with an organization or team routes to O, userId alone reads the mirror", () => {
    const names: FieldNames = { logical: (_m, f) => f, physical: (_m, f) => f, has: () => true };
    const [u, org, team] = [tag(1) + "u".repeat(29), tag(2) + "o".repeat(29), tag(2) + "t".repeat(29)];
    const eq = (field: string, value: unknown) => ({ field, value, operator: "eq", connector: "AND" });
    // Every one Better Auth 1.7.28 issues on these tables with a userId clause (organization plugin's adapter.mjs,
    // routes/crud-access-control.mjs, api/middlewares/authorization.mjs); none with another clause but these.
    const shapes: Array<[string, string, string, unknown[]]> = [
      ["findOne", "member", "checkMembership, findMemberByOrgId, the role middleware", [eq("userId", u), eq("organizationId", org)]],
      ["findOne", "member", "findMember (by email), access control's role checks", [eq("organizationId", org), eq("userId", u)]],
      ["findMany", "member", "listOrganizations", [eq("userId", u)]],
      ["findOne", "teamMember", "findTeamMember, findTeamMemberByKeyOrPair", [eq("teamId", team), eq("userId", u)]],
      ["findMany", "teamMember", "listTeamsByUser", [eq("userId", u)]],
      ["deleteMany", "teamMember", "removeTeamMember", [eq("teamId", team), eq("userId", u)]],
      ["deleteMany", "teamMember", "deleteMember's teams", [eq("userId", u), eq("teamId", team)]],
    ];
    const got = shapes.map(([op, model, by, where]) => {
      const t = classify(4, op as never, { model, modelKey: model, where } as never, names, []);
      return `${by}: ${t.t === "shard" ? `${t.field}@${t.shard}` : t.t}`;
    });
    expect(got).toEqual([
      "checkMembership, findMemberByOrgId, the role middleware: organizationId@2",
      "findMember (by email), access control's role checks: organizationId@2",
      "listOrganizations: mirror:userId@1",
      "findTeamMember, findTeamMemberByKeyOrPair: teamId@2",
      "listTeamsByUser: mirror:userId@1",
      "removeTeamMember: teamId@2",
      "deleteMember's teams: teamId@2",
    ]);
  });

  it("renamed tables and columns (modelName, fields): the bodies at N = 1, N = 2 and N = 4 are equal, and the list on H reads nothing remote (its join from the mirror's rows)", async () => {
    const flow = async (c: Cluster, at: (k: number) => number) => {
      vi.setSystemTime((clock = start));
      const [W, U] = [await signUp(c, at(0), "w"), await signUp(c, at(1), "u")];
      tick();
      const A = (await ok(post(c, at(0), "/organization/create", { name: "A", slug: "a", plan: "pro" }, W))) as { id: string };
      tick();
      await c.call(at(0), "addMember", { body: { userId: U.id, organizationId: A.id, role: "admin" } });
      tick();
      const t = (await ok(post(c, at(0), "/organization/create-team", { name: "t", organizationId: A.id }, W))) as { id: string };
      tick();
      await ok(post(c, at(0), "/organization/add-team-member", { teamId: t.id, userId: U.id, organizationId: A.id }, W));
      await c.alarms({ all: true, rounds: 2 });
      const from = c.log.length;
      const list = ((await ok(get(c, at(1), "/organization/list", U))) as Array<{ name: string; plan: string }>).map((o) => `${o.name}:${o.plan}`);
      const remote = c.log.slice(from).filter((l) => l.op === "remote").length;
      const teams = ((await ok(get(c, at(1), "/organization/list-user-teams", U))) as Array<{ name: string }>).map((x) => x.name).sort();
      return { list, teams, remote };
    };
    const one = await flow(await cluster(1, { config: renamed(), noMirror: true }), () => 0);
    const c = await cluster(2, { router: {}, config: renamed() });
    const two = await flow(c, (k) => k);
    expect(one).toEqual({ list: ["A:pro"], teams: ["t"], remote: 0 });
    expect(two).toEqual(one);
    expect(c.shards[1]!.store.peek(`SELECT json_extract("member", '$.member_role') AS r, json_extract("org", '$.title') AS t FROM "_ember_auth_memberships"`)).toEqual([{ r: "admin", t: "A" }]);
    // At N = 4, W (O) on 2 and U (H) on 3: neither on shard 0.
    const c4 = await cluster(4, { router: {}, config: renamed() });
    expect(await flow(c4, (k) => [2, 3][k]!)).toEqual(one);
    expect(c4.shards[3]!.store.peek(`SELECT json_extract("member", '$.member_role') AS r, json_extract("org", '$.title') AS t FROM "_ember_auth_memberships"`)).toEqual([{ r: "admin", t: "A" }]);
  });

  it.each([2, 4])("renamed columns (Gitar r4900764770), N = %i: an AND clause, a sort and a limit on a renamed column are answered from the mirror, on H and through one read of H from every other shard", async (n) => {
    const c = await cluster(n, { router: {}, config: renamed() });
    // O and H: 0 and 1 at N = 2; 2 and 3 at N = 4.
    const [o, h] = n === 2 ? [0, 1] : [2, 3];
    const [W, U] = [await signUp(c, o, "w"), await signUp(c, h, "u")];
    const A = (await ok(post(c, o, "/organization/create", { name: "A", slug: "a" }, W))) as { id: string };
    tick();
    const C = (await ok(post(c, h, "/organization/create", { name: "C", slug: "c" }, U))) as { id: string };
    tick();
    await c.call(o, "addMember", { body: { userId: U.id, organizationId: A.id, role: "admin" } });
    await c.alarms({ all: true, rounds: 2 });
    const read = async (at: number, where: Array<Record<string, unknown>>, direction: "asc" | "desc", limit?: number) => {
      const ctx = await c.shards[at]!.auth.$context;
      const run = () => ctx.adapter.findMany<{ organizationId: string }>({ model: "member", where: [{ field: "userId", value: U.id }, ...where] as never, sortBy: { field: "role", direction }, ...(limit ? { limit } : {}) });
      const out = (await c.shards[at]!.router!.inRequest(run)) as { value?: Array<{ organizationId: string }>; error?: unknown };
      return out.value ? out.value.map((r) => (r.organizationId === A.id ? "A" : r.organizationId === C.id ? "C" : "?")) : String(out.error);
    };
    for (const at of [h, ...c.shards.keys()].filter((k, i, all) => all.indexOf(k) === i)) {
      expect(await read(at, [], "asc")).toEqual(["A", "C"]);
      expect(await read(at, [], "desc", 1)).toEqual(["C"]);
      expect(await read(at, [], "desc")).toEqual(["C", "A"]);
      expect(await read(at, [{ field: "role", value: "admin" }], "asc")).toEqual(["A"]);
      expect(await read(at, [{ field: "role", operator: "ne", value: "admin" }], "asc")).toEqual(["C"]);
      expect(await read(at, [{ field: "role", operator: "in", value: ["owner", "admin"] }], "desc")).toEqual(["C", "A"]);
    }
  });

  it("joinedReads passes every argument through to the adapter it wraps (a later Better Auth's options)", async () => {
    const seen: unknown[][] = [];
    const inner = { findMany: async (...a: unknown[]) => (seen.push(a), []), findOne: async (...a: unknown[]) => (seen.push(a), null) };
    const wrapped = joinedReads(inner as never, (fn) => fn()) as unknown as Record<"findMany" | "findOne", (...a: unknown[]) => Promise<unknown>>;
    await wrapped.findMany({ model: "member", join: { organization: true } }, { forceDirect: true });
    await wrapped.findOne({ model: "member", where: [] }, { transaction: 1 }, "third");
    expect(seen).toEqual([
      [{ model: "member", join: { organization: true } }, { forceDirect: true }],
      [{ model: "member", where: [] }, { transaction: 1 }, "third"],
    ]);
  });

  it("joinedReads skips joining when needsJoin says the model never uses it (#250)", async () => {
    const entered: string[] = [];
    const inner = { findMany: async () => [], findOne: async () => null };
    const wrapped = joinedReads(
      inner as never,
      (fn, of) => (entered.push(of?.model ?? ""), fn()),
      (m) => m === "member" || m === "teamMember" || m === "invitation",
    );
    await wrapped.findOne({ model: "session", where: [], join: { user: true } } as never);
    await wrapped.findMany({ model: "user", where: [], join: { account: true } } as never);
    await wrapped.findOne({ model: "member", where: [], join: { user: true } } as never);
    await wrapped.findMany({ model: "teamMember", where: [], join: { team: true } } as never);
    await wrapped.findMany({ model: "invitation", where: [], join: { organization: true } } as never);
    expect(entered).toEqual(["member", "teamMember", "invitation"]);
  });

  it("lazy queueSeq (#250): read-only requests never read sqlite_sequence; queueing writes still arm and flush", async () => {
    const seqReads: string[] = [];
    const c = await cluster(4, {
      router: {},
      config: config(),
      mutateSql: (q) => {
        if (q.includes("sqlite_sequence")) seqReads.push(q);
        return q;
      },
    });
    const [O, H] = [0, 1];
    const owner = await signUp(c, O, "lazy-owner");
    const u = await signUp(c, H, "lazy-u");
    const A = (await ok(post(c, O, "/organization/create", { name: "lazy-org", slug: "lazy-org" }, owner))) as { id: string };
    // Read-only request on H: zero sqlite_sequence reads.
    seqReads.length = 0;
    const gs = await get(c, H, "/get-session", u);
    expect(gs.status).toBe(200);
    expect(seqReads).toEqual([]);
    // Membership write on O for user on H: reads sqlite_sequence, arms, and flushes mirror to H before answering.
    seqReads.length = 0;
    await c.call(O, "addMember", { body: { userId: u.id, organizationId: A.id, role: "member" } });
    expect(seqReads.length).toBeGreaterThan(0);
    const list = (await ok(get(c, H, "/organization/list", u))) as Array<{ id: string }>;
    expect(list.map((x) => x.id)).toEqual([A.id]);
  });

  it("queueTriggers safety (#250 review finding 6): ON CONFLICT upsert and transitive trigger chains still read sqlite_sequence and arm", async () => {
    const seqReads: string[] = [];
    const c = await cluster(2, {
      router: {},
      config: config(),
      mutateSql: (q) => {
        if (q.includes("sqlite_sequence")) seqReads.push(q);
        return q;
      },
    });
    const [O, H] = [0, 1];
    const owner = await signUp(c, O, "qt-owner");
    const u = await signUp(c, H, "qt-u");
    const A = (await ok(post(c, O, "/organization/create", { name: "qt-org", slug: "qt-org" }, owner))) as { id: string };
    await c.call(O, "addMember", { body: { userId: u.id, organizationId: A.id, role: "member" } });
    await c.alarms({ all: true });

    // (a) `user` has an UPDATE trigger that enqueues `userRow`, but its INSERT trigger does not. An `INSERT ... ON CONFLICT DO UPDATE`
    // fires the UPDATE trigger, so `own()` must not take the plain-INSERT shortcut: it reads `sqlite_sequence` and arms H's alarm.
    c.shards[H]!.alarmAt = null;
    seqReads.length = 0;
    const upsertSql = `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'upserted', ?, 0, 0, 0) ON CONFLICT ("id") DO UPDATE SET "name" = excluded."name"`;
    await c.shards[H]!.dir.inRequest([], async () => {
      c.shards[H]!.dir.own(() => c.shards[H]!.store.sql.exec(upsertSql, u.id, "qt-u@example.com"), upsertSql);
    });
    expect(seqReads.length).toBeGreaterThan(0);
    expect(c.shards[H]!.alarmAt).not.toBeNull();

    // (b) Transitive trigger chains with varied quoting, comments, and case-insensitive table matching (round 2 item 3):
    // X1 -> [Y] via `INSERT/**/INTO`, X2 -> `Y` via backticks + mixed case, Y -> `_ember_auth_queue`.
    const c2 = await cluster(2, {
      router: {},
      config: config(),
      mutateSql: (q) => {
        if (q.includes("sqlite_sequence")) seqReads.push(q);
        return q;
      },
    });
    const sql0 = c2.shards[0]!.store.sql;
    sql0.exec(`CREATE TABLE "_Test_Chain_Y" ("id" TEXT PRIMARY KEY)`);
    sql0.exec(`CREATE TABLE "_test_chain_x1" ("id" TEXT PRIMARY KEY)`);
    sql0.exec(`CREATE TABLE "_test_chain_x2" ("id" TEXT PRIMARY KEY)`);
    sql0.exec(`CREATE TRIGGER "_test_chain_y_i" AFTER INSERT ON "_Test_Chain_Y" BEGIN INSERT INTO "_ember_auth_queue" ("target", "msg", "at") VALUES (1, '{"t":"userRow","u":"x","uver":1}', 0); END`);
    sql0.exec(`CREATE TRIGGER "_test_chain_x1_i" AFTER INSERT ON "_test_chain_x1" BEGIN INSERT/**/INTO [_test_chain_y] ("id") VALUES (NEW."id"); END`);
    sql0.exec("CREATE TRIGGER \"_test_chain_x2_i\" AFTER INSERT ON \"_test_chain_x2\" BEGIN INSERT INTO `_test_chain_y` (\"id\") VALUES (NEW.\"id\"); END");
    // X3 -> "Y" plainly double-quoted, the form Ember's own triggers use (round 1's chain case, kept).
    sql0.exec(`CREATE TABLE "_test_chain_x3" ("id" TEXT PRIMARY KEY)`);
    sql0.exec(`CREATE TRIGGER "_test_chain_x3_i" AFTER INSERT ON "_test_chain_x3" BEGIN INSERT INTO "_Test_Chain_Y" ("id") VALUES (NEW."id"); END`);
    for (const [tbl, id] of [
      ["_test_chain_x1", "r1"],
      ["_test_chain_x2", "r2"],
      ["_test_chain_x3", "r3"],
    ] as const) {
      c2.shards[0]!.alarmAt = null;
      seqReads.length = 0;
      const stmt = `INSERT INTO "${tbl}" ("id") VALUES (?)`;
      await c2.shards[0]!.dir.inRequest([], async () => {
        c2.shards[0]!.dir.own(() => sql0.exec(stmt, id), stmt);
      });
      expect(seqReads.length, tbl).toBeGreaterThan(0);
      expect(c2.shards[0]!.alarmAt, tbl).not.toBeNull();
    }

    // (c) Fail-safe on unparseable write keyword in trigger body (e.g. unexpected syntax): marks table as reaching queue.
    const c3 = await cluster(2, {
      router: {},
      config: config(),
      mutateSql: (q) => {
        if (q.includes("sqlite_sequence")) seqReads.push(q);
        return q;
      },
    });
    const sql3 = c3.shards[0]!.store.sql;
    sql3.exec(`CREATE TABLE "_test_failsafe" ("id" TEXT PRIMARY KEY)`);
    // A trigger whose body contains an unextractable `INSERT` syntax (mocked via `sqlite_master` query rewrite).
    const origExec = sql3.exec.bind(sql3);
    sql3.exec = (q, ...p) => {
      if (q.includes("sqlite_master") && q.includes("trigger")) {
        return { toArray: () => [{ tbl_name: "_Test_Failsafe", sql: `CREATE TRIGGER t AFTER INSERT ON "_Test_Failsafe" BEGIN INSERT INTO (weird); END` }] };
      }
      return origExec(q, ...p);
    };
    seqReads.length = 0;
    const stmtFs = `INSERT INTO "_test_failsafe" ("id") VALUES (?)`;
    await c3.shards[0]!.dir.inRequest([], async () => {
      c3.shards[0]!.dir.own(() => origExec(stmtFs, "fs1"), stmtFs);
    });
    expect(seqReads.length).toBeGreaterThan(0);
  });
});

describe("the flush is a request's own, drains its rows, and a write naming no home is refused (Mira r4900593836, r4900593850, r4900593857; Review A m1, m2)", () => {
  it("a member or team-member write naming a user this shard has no home for is refused, on the queued and the local path and for a delete, never left out of the mirror", async () => {
    const w = await member();
    await accept(w);
    const ctx = await w.c.shards[0]!.auth.$context;
    const run = (fn: () => Promise<unknown>) => w.c.shards[0]!.router!.inRequest(fn) as Promise<{ value?: unknown; error?: unknown }>;
    const role = (u: User, r: string) => run(() => ctx.adapter.update({ model: "member", where: [{ field: "userId", value: u.id }, { field: "organizationId", value: w.A.id }], update: { role: r } }));
    const roles = () => w.c.shards[0]!.store.peek(`SELECT "userId", "role" FROM "member" ORDER BY "role"`).map((r) => `${r.userId === w.U.id ? "U" : "W"}:${String(r.role)}`);
    // §6.2's invariant broken by hand: neither a copy nor a registration of U (homed on 1) or W (homed here).
    for (const u of [w.U, w.W]) w.c.shards[0]!.store.sql.exec(`DELETE FROM "_ember_auth_member_users" WHERE "id" = ?`, u.id);
    expect(String((await role(w.U, "admin")).error)).toContain("AuthMirror: a membership naming a user with no home here");
    expect(String((await role(w.W, "admin")).error)).toContain("AuthMirror: a membership naming a user with no home here");
    const mid = String(w.c.shards[0]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, w.U.id)[0]!.id);
    expect(String((await run(() => ctx.adapter.delete({ model: "member", where: [{ field: "id", value: mid }] }))).error)).toContain("AuthMirror");
    // Nothing changed on O, nothing queued, and H still lists U's membership as it was.
    expect(roles()).toEqual(["U:member", "W:owner"]);
    expect(queued(w.c, 0)).toEqual([]);
    expect(mirror(w.c, 1, w.U.id)).toEqual([{ orgId: w.A.id, role: "member", name: "A" }]);
  });

  it("a request's own scope flushes all its pairs; a write served for another shard, the pair to that shard only; a delivery, none", async () => {
    const c = await cluster(4, { router: {}, config: config() });
    const { A } = await orgWith(c, [1]);
    const [X, Y, V] = [await signUp(c, 2, "x"), await signUp(c, 2, "y"), await signUp(c, 3, "late")];
    for (const s of c.shards) s.flushes = 0;
    const flushes = () => c.shards.map((s) => s.flushes);
    // An API call, on the shard `apiShard` picks (X's home, 2): served on O, which flushes the pair to 2 before it answers.
    await c.call(2, "addMember", { body: { userId: X.id, organizationId: A.id, role: "member" } });
    expect(flushes()).toEqual([1, 0, 0, 0]);
    expect(mirror(c, 2, X.id)).toHaveLength(1);
    // A write served on O for shard 3's request, naming Y (homed on 2): O flushes only the pair to 3, so Y's row waits.
    const ctx3 = await c.shards[3]!.auth.$context;
    await c.shards[3]!.router!.inRequest(() => ctx3.adapter.create({ model: "member", data: { organizationId: A.id, userId: Y.id, role: "member", createdAt: new Date() } }));
    expect(flushes()).toEqual([2, 0, 0, 0]);
    expect(queued(c, 0)).toEqual(["mUp>2"]);
    // The same for V, homed on 3: the pair to 3 is sent, and the one to 2 still waits.
    await c.shards[3]!.router!.inRequest(() => ctx3.adapter.create({ model: "member", data: { organizationId: A.id, userId: V.id, role: "member", createdAt: new Date() } }));
    expect(mirror(c, 3, V.id)).toHaveLength(1);
    expect(queued(c, 0)).toEqual(["mUp>2"]);
    // The deliveries (the alarm's): none flushes.
    const before = flushes();
    await c.alarms({ all: true, rounds: 2 });
    expect(flushes()).toEqual(before);
    expect(mirror(c, 2, Y.id)).toHaveLength(1);
  });

  // Re-check B m-B2: a membership write a request makes on O through its own shard is flushed to that shard.
  it.each([false, true])("server-side addMember (on the user's home) and remove-member by email with the active organization (on the actor's): seen there at once (seeded, no served flush: %s)", async (seeded) => {
    // Without teams: a removal's team-member delete inside its transaction is still refused across shards (§4.2).
    const c = await cluster(4, { router: {}, config: pluginsConfig(), noServedFlush: seeded });
    const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a" }, await signUp(c, 0, "w")))) as { id: string };
    const [U, X] = [await signUp(c, 1, "u"), await signUp(c, 2, "x")];
    const listed = async (u: User, home: number) => ((await ok(get(c, home, "/organization/list", u))) as Array<{ id: string }>).map((o) => o.id);
    await c.call(1, "addMember", { body: { userId: U.id, organizationId: A.id, role: "member" } });
    expect(await listed(U, 1)).toEqual(seeded ? [] : [A.id]);
    await c.call(2, "addMember", { body: { userId: X.id, organizationId: A.id, role: "admin" } });
    await c.alarms({ all: true, rounds: 2 });
    // The session cookie (its cache) as set-active answers it, then the removal by email of X itself.
    const active = await post(c, 2, "/organization/set-active", { organizationId: A.id }, X);
    expect(active.status).toBe(200);
    const jar = new Map([X.headers.get("cookie")!, cookieOf(active.headers)].join("; ").split("; ").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv] as const));
    X.headers = new Headers({ cookie: [...jar.values()].join("; ") });
    await ok(post(c, 2, "/organization/remove-member", { memberIdOrEmail: "x@example.com" }, X));
    expect(await listed(X, 2)).toEqual(seeded ? [A.id] : []);
  });

  it("a backlog ahead of the request's own row, on a pair backing off: the flush sends it batch after batch until its row is acknowledged", async () => {
    const c = await cluster(2, { router: {}, config: config() });
    const W = await signUp(c, 0, "w");
    const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a" }, W))) as { id: string };
    const B = (await ok(post(c, 0, "/organization/create", { name: "B", slug: "b" }, W))) as { id: string };
    for (let i = 0; i < 40; i++) await c.call(0, "addMember", { body: { userId: (await signUp(c, 1, `m${i}`)).id, organizationId: A.id, role: "member" } });
    const U = await signUp(c, 1, "u");
    const pair = () => Number(c.shards[0]!.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_queue" WHERE "target" = 1`)[0]!.n);
    expect(pair()).toBe(0);
    // A's deletion while home 1 is unreachable: its flush fails, 80 rows (40 mDel, 40 refDel) wait and the pair backs off.
    c.fault = (call) => (call.op === "deliver" && call.to === 1 ? "loss" : undefined);
    await ok(post(c, 0, "/organization/delete", { organizationId: A.id }, W));
    expect(pair()).toBe(80);
    expect(c.shards[0]!.store.peek(`SELECT "attempts" FROM "_ember_auth_queue" WHERE "target" = 1 ORDER BY "seq" LIMIT 1`)).toEqual([{ attempts: 1 }]);
    c.fault = () => undefined;
    // Home 1 answers again, before the pair's backoff is over and with no alarm run: U's accept of B is listed on H.
    const inv = (await c.call(0, "createInvitation", { body: { email: "u@example.com", role: "member", organizationId: B.id }, headers: W.headers })) as { id: string };
    const from = c.log.length;
    await ok(post(c, 0, "/organization/accept-invitation", { invitationId: inv.id }, U));
    // The 80 rows ahead of U's mUp, then it: 81 in three batches, the last one ending at U's row.
    expect(c.log.slice(from).filter((l) => l.op === "deliver" && l.to === 1).map((l) => (l.arg.batch as unknown[]).length)).toEqual([32, 32, 17]);
    expect(((await ok(get(c, 1, "/organization/list", U))) as Array<{ id: string }>).map((o) => o.id)).toEqual([B.id]);
    expect(pair()).toBe(0);
  });

  it("a request flushes the pairs its own writes queued to, not another request's: a hanging home it did not write to costs it nothing", async () => {
    const c = await cluster(4, { router: {}, config: config() });
    const W = await signUp(c, 0, "w");
    const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a" }, W))) as { id: string };
    const M2 = await signUp(c, 2, "m2");
    await c.call(0, "addMember", { body: { userId: M2.id, organizationId: A.id, role: "member" } });
    const V = await signUp(c, 3, "v");
    const mid = String(c.shards[0]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, M2.id)[0]!.id);
    const ctx = await c.shards[0]!.auth.$context;
    // Home 3 holds every delivery until released, and counts each as it starts.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const to3: unknown[] = [];
    c.hold = (call) => (call.op === "deliver" && call.to === 3 ? (to3.push(call), held) : undefined);
    // R1's scope opens on O; R2 (another request) adds V, homed on 3, commits and starts its flush there; then R1
    // changes M2's role (homed on 2) and ends.
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const r1 = c.shards[0]!.dir.inRequest(
      [],
      async () => {
        await gate;
        await c.shards[0]!.router!.inRequest(() => ctx.adapter.update({ model: "member", where: [{ field: "id", value: mid }], update: { role: "admin" } }));
      },
      true,
    );
    const r2 = c.call(0, "addMember", { body: { userId: V.id, organizationId: A.id, role: "member" } });
    while (!to3.length) await new Promise((r) => setImmediate(r));
    go();
    await r1;
    // R1 sent its own pair (M2's role is on 2) and never touched 3: one delivery to 3 started, R2's.
    expect(mirror(c, 2, M2.id)).toEqual([{ orgId: A.id, role: "admin", name: "A" }]);
    expect(to3).toHaveLength(1);
    release();
    await r2;
  });

});

describe("organizationLimit is decided from the rows, not the mirror (Review A m3)", () => {
  const limited = () => {
    const base = pluginsConfig();
    return pluginsConfig({ plugins: [...(base.plugins ?? []).filter((p) => p.id !== "organization"), organization({ async sendInvitationEmail() {}, organizationLimit: 1 })] });
  };
  /** U (homed on 1) joins A (on 0) while its home misses the flush; then U creates a second organization on 1. */
  const second = async (n: number, at: (k: number) => number, down?: number, config = limited) => {
    const c = await cluster(n, n === 1 ? { config: config(), noMirror: true } : { router: {}, config: config() });
    const [W, U] = [await signUp(c, at(0), "w"), await signUp(c, at(1), "u")];
    const A = (await ok(post(c, at(0), "/organization/create", { name: "A", slug: "a" }, W))) as { id: string };
    const inv = (await c.call(at(0), "createInvitation", { body: { email: "u@example.com", role: "member", organizationId: A.id }, headers: W.headers })) as { id: string };
    c.fault = (call) => (call.op === "deliver" && call.to === 1 ? "loss" : undefined);
    await ok(post(c, at(0), "/organization/accept-invitation", { invitationId: inv.id }, U));
    c.fault = (call) => (down !== undefined && call.to === down ? "loss" : undefined);
    tick();
    const from = c.log.length;
    const r = await post(c, at(1), "/organization/create", { name: "C", slug: "c" }, U);
    const reads = c.log.slice(from).filter((l) => l.op === "remote" && (l.arg.args as { modelKey?: string }).modelKey === "member").map((l) => `${l.from}>${l.to} ${l.outcome}`);
    // The list stays the mirror's (stale here: H missed the accept).
    const listed = n > 1 ? ((await ok(get(c, 1, "/organization/list", U))) as unknown[]).length : null;
    return { status: r.status, body: (await r.text()).slice(0, 60), reads, listed, retry: r.headers.get("retry-after") };
  };

  it("U already in one organization (on O, H's mirror not told yet): the second create is refused at N = 2 as at N = 1, from O's rows", async () => {
    const one = await second(1, () => 0);
    expect(one.status).toBe(403);
    const two = await second(2, (k) => k);
    expect(two).toEqual({ status: 403, body: one.body, reads: ["1>0 ok"], listed: 0, retry: null });
  });

  it("with the tables and columns renamed, userId among them (Gitar r4900764770): refused at N = 2 as at N = 1", async () => {
    const config = () => renamed({ organizationLimit: 1 });
    const one = await second(1, () => 0, undefined, config);
    expect(one.status).toBe(403);
    expect(await second(2, (k) => k, undefined, config)).toEqual({ status: 403, body: one.body, reads: ["1>0 ok"], listed: 0, retry: null });
  });

  it("a shard holding U's rows that does not answer fails the create closed, AUTH_BUSY (503, Retry-After), never counted as none", async () => {
    const two = await second(2, (k) => k, 0);
    expect(two).toMatchObject({ status: 503, reads: ["1>0 lost"], retry: "1" });
    expect(two.body).toContain('"code":"AUTH_BUSY"');
  });

  it("no organizationLimit (m-B1): nothing counted, no shard read, so a down shard holding U's rows changes nothing (200, as at N = 1)", async () => {
    const plain = () => pluginsConfig();
    expect((await second(1, () => 0, undefined, plain)).status).toBe(200);
    expect(await second(2, (k) => k, 0, plain)).toMatchObject({ status: 200, reads: [] });
  });

  it("a create counted anywhere but on U's home is refused, AuthNotRoutable (D-96: the lock is the home's): a server-side call sent to O", async () => {
    const c = await cluster(2, { router: {}, config: limited() });
    const U = await signUp(c, 1, "u");
    await expect(c.call(0, "createOrganization", { body: { name: "C", slug: "c", userId: U.id } })).rejects.toThrow(/AuthNotRoutable: .*not the user's home 1: organizationLimit is counted on the home, under the user's lock \(D-96\)/);
    // On the home, counted (a new slug: the refused one's reservation is cancelled through the queue).
    expect(await c.call(1, "createOrganization", { body: { name: "D", slug: "d", userId: U.id } })).toMatchObject({ slug: "d" });
  });
});

describe("D-96: one create-organization of a user at a time on its home, while the limit is a number (Re-check B M-B1)", () => {
  const withLimit = (limit: number, hooks?: Parameters<typeof organization>[0]) => {
    const base = pluginsConfig();
    return pluginsConfig({ plugins: [...(base.plugins ?? []).filter((p) => p.id !== "organization"), organization({ async sendInvitationEmail() {}, organizationLimit: limit, ...hooks })] });
  };
  /** U (homed on 1) a member of A (on 0), its home told; each read of U's rows on 0 is reported, and held while `held` is set. */
  const setup = async (config: ReturnType<typeof pluginsConfig>) => {
    const c = await cluster(2, { router: {}, config });
    const W = await signUp(c, 0, "w");
    const U = await signUp(c, 1, "u");
    const A = (await ok(post(c, 0, "/organization/create", { name: "A", slug: "a" }, W))) as { id: string };
    await c.call(1, "addMember", { body: { userId: U.id, organizationId: A.id, role: "member" } });
    const t = { c, U, reads: 0, waits: 0, held: undefined as Promise<void> | undefined, read: () => {}, waited: () => {} };
    c.hold = (call) => (call.op === "remote" && call.to === 0 && "__emberOwn" in (call.arg.args as object) ? (t.reads++, t.read(), t.held) : undefined);
    return t;
  };
  const create = (t: { c: Cluster; U: User }, slug: string) => (tick(), post(t.c, 1, "/organization/create", { name: slug, slug }, t.U));
  const next = (t: { read: () => void; waited: () => void }, what: "read" | "waited") => new Promise<string>((r) => (t[what] = () => r(what)));

  it("a second create waits for the first's count and insert; at its deadline it answers AUTH_BUSY (503, Retry-After), and a third still waits for the first", async () => {
    const t = await setup(withLimit(2));
    let release!: () => void;
    t.held = new Promise<void>((r) => (release = r));
    // The test's deadline for each wait (no clock): the second's has passed already; the third's never comes.
    t.c.deadline = (of) => (of === "lock" ? (t.waits++, t.waited(), t.waits === 1 ? Promise.resolve() : new Promise<never>(() => {})) : undefined);
    let reached = next(t, "read");
    const first = create(t, "c1");
    expect(await reached).toBe("read");
    const second = await create(t, "c2");
    expect([second.status, second.headers.get("retry-after"), ((await second.json()) as { code: string }).code]).toEqual([503, "1", "AUTH_BUSY"]);
    // The second gave its own turn up, not the first's: the third waits (it reads nothing meanwhile).
    reached = Promise.race([next(t, "read"), next(t, "waited")]);
    const third = create(t, "c3");
    expect(await reached).toBe("waited");
    expect([t.reads, t.waits]).toEqual([1, 2]);
    release();
    // Counted in turn: the first finds A (1 < 2), the third A and the first's (2).
    expect([(await first).status, (await third).status]).toEqual([200, 403]);
  });

  it.each(["a hook throws", "the count fails"])("the lock is released when the request ends, whatever its outcome: %s, then the next create does not wait", async (how) => {
    let boom = false;
    const hooks = { organizationHooks: { beforeCreateOrganization: async () => void (boom && how === "a hook throws" && (() => { throw new APIError("BAD_REQUEST", { message: "no" }); })()) } };
    const t = await setup(withLimit(3, hooks));
    t.c.deadline = (of) => (of === "lock" ? (t.waits++, Promise.resolve()) : undefined);
    boom = true;
    if (how === "the count fails") t.c.fault = (call) => (call.op === "remote" && call.to === 0 ? "loss" : undefined);
    expect((await create(t, "c1")).status).toBe(how === "a hook throws" ? 400 : 503);
    [boom, t.c.fault] = [false, () => undefined];
    expect((await create(t, "c2")).status).toBe(200);
    expect(t.waits).toBe(0);
  });

  it("behind a holder whose request throws, a waiter that times out and one whose wait throws, a third waiter gets the lock, then a fourth create waits for none (Mira r4901214541)", async () => {
    const hooks = { organizationHooks: { beforeCreateOrganization: async (d: { organization: { slug?: string } }) => void (d.organization.slug === "c1" && (() => { throw new APIError("BAD_REQUEST", { message: "no" }); })()) } };
    const t = await setup(withLimit(3, hooks));
    let release!: () => void;
    t.held = new Promise<void>((r) => (release = r));
    // Each wait's deadline, in order (no clock): passed already; thrown; never.
    const ends = [() => Promise.resolve(), () => Promise.reject(new Error("the wait threw")), () => new Promise<never>(() => {})];
    t.c.deadline = (of) => (of === "lock" ? (t.waited(), ends[t.waits++]!()) : undefined);
    let reached = next(t, "read");
    const holder = create(t, "c1");
    expect(await reached).toBe("read");
    for (const slug of ["c2", "c3"]) expect((await create(t, slug)).status).toBe(503);
    reached = Promise.race([next(t, "read"), next(t, "waited")]);
    const third = create(t, "c4");
    expect(await reached).toBe("waited");
    expect(t.reads).toBe(1);
    release();
    // The holder's hook throws after its count; the third counts A (1 < 3) and creates.
    expect([(await holder).status, (await third).status]).toEqual([400, 200]);
    expect(t.reads).toBe(2);
    expect((await create(t, "c5")).status).toBe(200);
    expect([t.reads, t.waits]).toEqual([3, 3]);
  });
});

/** O's rows as each user's home should mirror them once delivered: (home, user, org or team) → row and parent. */
function projection(c: Cluster) {
  const out: Record<string, unknown> = {};
  const strip = (r: Record<string, unknown> | undefined, hidden: string[]) => (r ? Object.fromEntries(Object.entries(r).filter(([k]) => !hidden.includes(k))) : null);
  for (const s of c.shards) {
    for (const m of s.store.peek(`SELECT * FROM "member"`)) {
      out[`${shardOf(m.userId, c.n)} m ${String(m.userId)} ${String(m.organizationId)}`] = { row: strip(m, ["note"]), parent: strip(s.store.peek(`SELECT * FROM "organization" WHERE "id" = ?`, m.organizationId as string)[0], ["secret"]) };
    }
    for (const t of s.store.peek(`SELECT * FROM "teamMember"`)) {
      out[`${shardOf(t.userId, c.n)} t ${String(t.userId)} ${String(t.teamId)}`] = { row: strip(t, ["membershipKey"]), parent: strip(s.store.peek(`SELECT * FROM "team" WHERE "id" = ?`, t.teamId as string)[0], ["memberCount", "code"]) };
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
      // And a late mOrg: H has no row of U's left for it to change (an update creates none).
      expect(await sent(w.c, 0, () => ok(post(w.c, 0, "/organization/update", { organizationId: w.A.id, data: { name: "A2" } }, w.W)))).toEqual(["mOrg>1"]);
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
    // Seeded: the receiver takes a row for a user it no longer holds (its check holds for any id, still bound): the late
    // mUp brings U's row back (a mirror row, three fields, where none should be), which the last assertion catches.
    await expect(check({ mutateSql: (q) => q.replace(`SELECT 1 AS "x" FROM "user" WHERE "id" = ?`, `SELECT 1 AS "x" WHERE ? IS NOT NULL`) })).rejects.toThrow(
      "expected [ { …(3) } ] to deeply equal []",
    );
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

  it("accept-invitation's member insert runs in Better Auth's transaction (runWithTransaction), re-run once: its pair is flushed before the answer, no alarm run (Gitar r4901298742)", async () => {
    const w = await member({ router: { forceRerun: true } });
    const [from, txs] = [w.c.log.length, w.c.transactions.length];
    await accept(w);
    // The accept's transaction on O ran twice (the first run rolled back), and its own flush sent the pair.
    expect(w.c.transactions.slice(txs).filter((t) => t.shard === 0 && t.runs === 2).length).toBeGreaterThan(0);
    expect(w.c.log.slice(from).filter((l) => l.op === "deliver").map((l) => `${l.from}>${l.to} ${l.outcome}`)).toEqual(["0>1 ok"]);
    expect(queued(w.c, 0)).toEqual([]);
    expect(await listed(w)).toEqual([w.A.id]);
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

  it("a delivery that arrives again after a later one changes nothing: a removed member stays out of H's mirror", async () => {
    const c = await cluster(4, { config: config(), router: {} });
    const { W, A, members } = await orgWith(c, [1]);
    const [U] = members as [User];
    await c.alarms({ rounds: 3, all: true });
    expect(mirror(c, 1, U.id)).toHaveLength(1);
    const late = c.log.filter((x) => x.op === "deliver" && x.from === 0 && x.to === 1 && JSON.stringify(x.arg).includes('"mUp"'));
    expect(late).not.toEqual([]);
    await ok(post(c, 0, "/organization/remove-member", { memberIdOrEmail: "m0@example.com", organizationId: A.id }, W));
    await c.alarms({ rounds: 3, all: true });
    expect(mirror(c, 1, U.id)).toEqual([]);
    // As from a sender that timed out and sent it again.
    for (const x of late) await c.shards[1]!.dir.deliver(x.arg as unknown as Parameters<Directory["deliver"]>[0]);
    expect(mirror(c, 1, U.id)).toEqual([]);
    expect(await ok(get(c, 1, "/organization/list", U))).toEqual([]);
  });

  it("armed whatever the entry point: a request, an adapter write or transaction outside any request, a write served for another shard; each path's seed without its scope is caught", async () => {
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
      const transaction = () =>
        c.shards[0]!.router!.inRequest(() => ctx.adapter.transaction((tx) => tx.update({ model: "member", where: [{ field: "id", value: mid }], update: { role: "member" } })));
      const [X, V] = [await signUp(c, 2, "x"), await signUp(c, 3, "late")];
      const ctx3 = await c.shards[3]!.auth.$context;
      const served = () => c.shards[3]!.router!.inRequest(() => ctx3.adapter.create({ model: "member", data: { organizationId: A.id, userId: V.id, role: "member", createdAt: new Date() } }));
      return {
        request: await armedAfter(c, () => c.call(0, "addMember", { body: { userId: X.id, organizationId: A.id, role: "member" } })),
        outside: await armedAfter(c, outside),
        transaction: await armedAfter(c, transaction),
        served: await armedAfter(c, served),
      };
    };
    expect(await run({})).toEqual({ request: true, outside: true, transaction: true, served: true });
    // One seed per scope a path ends in: a write outside a request skipping `here`'s (`unscoped-write`); a transaction
    // outside one, `scoped`; the reservation scope `here` opens through `reserve` (the directory's `withKeys`), which a
    // served write and a write outside a request share. A delivery's cascade queues nothing for the mirror (the
    // user-delete test).
    expect(await run({ router: { seeded: "unscoped-write" } })).toEqual({ request: true, outside: false, transaction: true, served: true });
    expect(await run({ router: { unscopedTx: true } })).toEqual({ request: true, outside: true, transaction: false, served: true });
    expect(await run({ router: { reserve: () => (_w, fn) => fn() } })).toEqual({ request: true, outside: false, transaction: true, served: false });
  });
});

describe("seeded code bugs", () => {
  const member = (name: string) => `CREATE TRIGGER "_ember_auth_mirror_member_${name}"`;
  const seeds: Record<string, (q: string) => string> = {
    "no mOrg": (q) => (q.startsWith(member("p")) ? q.replace(/ WHEN .*? BEGIN /, " WHEN 0 BEGIN ") : q),
    "no mUp on an update": (q) => (q.startsWith(member("u")) ? q.replace(" WHEN ", " WHEN 0 AND ") : q),
    "no mDel": (q) => (q.startsWith(member("d")) ? q.replace(" WHEN ", " WHEN 0 AND ") : q),
    "the home's own rows skipped": (q) => (q.startsWith(member("i")) ? q.replace(/= \d+ ON CONFLICT/, "= -1 ON CONFLICT") : q),
    "a hidden field of the row mirrored (membershipKey)": (q) =>
      /^CREATE TRIGGER "_ember_auth_mirror_teamMember_[iu]"/.test(q) ? q.replaceAll(`json_object('id', NEW."id", `, `json_object('membershipKey', NEW."membershipKey", 'id', NEW."id", `) : q,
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
