/**
 * #217 c5b3 (docs/design/auth-sharding.md §6.9, §18 c5b row): every organization endpoint of Better Auth 1.7.28
 * answers the same body at N = 1 and N = 4, the app's fields included (organization, member, invitation, team), a
 * `returned: false` one never. In-process Auth shards (`directory-harness.ts`: real Better Auth on Ember's adapter and
 * router), the clock driven (`Date` only), each request sent where the Worker routes it (`ROUTE`: the organization's
 * shard O, the caller's home H, the slug's directory shard). Ids are compared as labels (in order of appearance).
 */
import { organization } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements } from "better-auth/plugins/organization/access";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shardOf } from "../../src/routing.ts";
import { REGISTRATION_MS } from "../../src/shards/refs.ts";
import { cluster, ORIGIN, pluginsConfig, type Cluster } from "./directory-harness.ts";

const PASSWORD = "password-1234";

const config = () => {
  const base = pluginsConfig();
  return pluginsConfig({
    // #403: an app-defined user field, and a hidden one: neither is in a member's user (Better Auth projects id, name,
    // email and image from the join), at N = 1 as at N = 4.
    user: { additionalFields: { nickname: { type: "string", required: false }, pin: { type: "string", required: false, returned: false } } },
    plugins: [
      ...(base.plugins ?? []).filter((p) => p.id !== "organization"),
      organization({
        async sendInvitationEmail() {},
        teams: { enabled: true },
        ac: createAccessControl(defaultStatements),
        dynamicAccessControl: { enabled: true },
        schema: {
          organization: { additionalFields: { plan: { type: "string", required: false }, secret: { type: "string", required: false, returned: false } } },
          member: { additionalFields: { title: { type: "string", required: false }, note: { type: "string", required: false, returned: false } } },
          invitation: { additionalFields: { seat: { type: "string", required: false }, hint: { type: "string", required: false, returned: false } } },
          team: { additionalFields: { color: { type: "string", required: false }, code: { type: "string", required: false, returned: false } } },
        },
      }),
    ],
  });
};

let clock = 0;
/** Each tick's distance from SQLite's clock (the real one, `SQL_NOW_MS`), as it set the fake one. */
let drifts: number[] = [];
/**
 * At least 100 ms a request, every row's time distinct, and never behind SQLite's clock (§6.2's 60 s registrations
 * compare the two): the fake clock follows the real one by construction, whatever the machine's speed (re-check B
 * nit-6 on #401), so a run's times are not another run's; the bodies compare them by their order (`norm`).
 */
const tick = (ms = 100) => {
  const real = vi.getRealSystemTime();
  vi.setSystemTime((clock = Math.max(clock + ms, real)));
  drifts.push(clock - real);
};
beforeEach(() => {
  clock = vi.getRealSystemTime();
  drifts = [];
  vi.useFakeTimers({ toFake: ["Date"], now: clock });
});
afterEach(() => vi.useRealTimers());

/** A signed-in user and their cookie jar (every answer's `Set-Cookie` kept: set-active refreshes the cookie cache). */
interface User {
  id: string;
  email: string;
  jar: Map<string, string>;
}
const keep = (u: User, h: Headers) => {
  for (const s of h.getSetCookie()) {
    const [pair] = s.split(";");
    const at = pair!.indexOf("=");
    u.jar.set(pair!.slice(0, at), pair!.slice(at + 1));
  }
};

/** Where the Worker sends a request (§3.2): O for an organization's rows, H for the caller's own, D for a slug. */
type To = "O" | "H" | { dir: string };

async function scenario(c: Cluster, at: (k: number) => number) {
  vi.setSystemTime((clock = vi.getRealSystemTime()));
  drifts = [];
  const n = c.n;
  const home = new Map<string, number>();
  const orgShard = new Map<string, number>();
  const signUp = async (k: number, name: string, email = `${name}@example.com`): Promise<User> => {
    tick();
    const r = await c.call(at(k), "signUpEmail", { body: { email, password: PASSWORD, name, image: `https://img.example/${name}.png`, nickname: `nick-${name}`, pin: `p-${name}` }, returnHeaders: true });
    const u: User = { id: (r.response.user as { id: string }).id, email: email.toLowerCase(), jar: new Map() };
    keep(u, r.headers);
    home.set(u.id, at(k));
    // Better Auth lists a user's invitations only for a verified email.
    c.shards[at(k)]!.store.sql.exec(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, u.id);
    // The cookie cache signed at sign-up holds it unverified: the next answer signs it again from the row.
    for (const name of [...u.jar.keys()]) if (name.endsWith("session_data")) u.jar.delete(name);
    return u;
  };
  /** One request as `u`, sent where `to` names; its answer's status and body. */
  const send = async (u: User, method: "GET" | "POST", path: string, to: To, org: string | null, body?: unknown) => {
    tick();
    const shard = to === "H" ? home.get(u.id)! : to === "O" ? orgShard.get(org!)! : await c.dirOf("slug", to.dir);
    const headers: Record<string, string> = { origin: ORIGIN, cookie: [...u.jar].map(([k, v]) => `${k}=${v}`).join("; ") };
    if (method === "POST") headers["content-type"] = "application/json";
    const res = await c.handle(shard, new Request(`${ORIGIN}/api/auth${path}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}) }));
    keep(u, res.headers);
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null };
  };
  const bodies: Record<string, unknown> = {};
  /** `send`, its answer recorded under `name`; a 2xx expected unless `status` says otherwise. */
  const step = async (name: string, u: User, method: "GET" | "POST", path: string, to: To, org: string | null, body?: unknown, status = 200) => {
    const r = await send(u, method, path, to, org, body);
    expect(r.status, `${name}: ${JSON.stringify(r.body)}`).toBe(status);
    bodies[name] = r.body;
    return r.body as Record<string, unknown>;
  };
  /** The shards' queues delivered (a true N = 1 has none: one shard, nothing to send). */
  const settle = async () => (c.n === 1 ? undefined : c.alarms({ all: true, rounds: 2 }));
  const orgOf = (o: { id: string }, owner: User) => (orgShard.set(o.id, home.get(owner.id)!), o.id);
  /** `u` without its cookie cache (#403, D-98): Better Auth reads its session row, on its home. */
  const uncached = (u: User): User => ({ ...u, jar: new Map([...u.jar].filter(([k]) => !k.endsWith("session_data"))) });
  /** The rows the scenario makes without an answer naming them (members, a team member, a role, a default team). */
  const named: Array<readonly [string, string]> = [];
  const name = (label: string, org: string, q: string, ...p: unknown[]) => {
    const rows = c.shards[orgShard.get(org)!]!.store.peek(q, ...p);
    expect(rows.length, label).toBe(1);
    named.push([String(rows[0]!.id), label]);
  };

  // W homed on 0 owns A; X homed on 2 owns B; U homed on 1 is A's member; I homed on 3 is invited to both, by an
  // email written in mixed case.
  const W = await signUp(0, "w");
  const U = await signUp(1, "u");
  const X = await signUp(2, "x");
  const I = await signUp(3, "i", "I.Mixed@Example.com");
  const A = orgOf((await step("create", W, "POST", "/organization/create", "H", null, { name: "A", slug: "a", plan: "pro", secret: "s-a" })) as { id: string }, W);
  const B = orgOf((await step("create B", X, "POST", "/organization/create", "H", null, { name: "B", slug: "b", plan: "free", secret: "s-b" })) as { id: string }, X);
  name("mW", A, `SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, A, W.id);
  name("mX", B, `SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, B, X.id);
  name("teamA", A, `SELECT "id" FROM "team" WHERE "organizationId" = ?`, A);
  await step("check-slug", W, "POST", "/organization/check-slug", { dir: "fresh" }, null, { slug: "fresh" });
  await step("check-slug taken", W, "POST", "/organization/check-slug", { dir: "a" }, null, { slug: "a" }, 400);
  tick();
  await c.call(orgShard.get(A)!, "addMember", { body: { userId: U.id, organizationId: A, role: "member", title: "eng", note: "n-u" } });
  name("mU", A, `SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, A, U.id);
  await step("update", W, "POST", "/organization/update", "O", A, { organizationId: A, data: { name: "A2", plan: "max", secret: "s-a2" } });
  const tA = (await step("create-team", W, "POST", "/organization/create-team", "O", A, { name: "ta", organizationId: A, color: "red", code: "k-ta" })) as { id: string };
  await step("add-team-member", W, "POST", "/organization/add-team-member", "O", A, { teamId: tA.id, userId: U.id, organizationId: A });
  name("tmU", A, `SELECT "id" FROM "teamMember" WHERE "teamId" = ? AND "userId" = ?`, tA.id, U.id);
  await step("update-team", W, "POST", "/organization/update-team", "O", A, { teamId: tA.id, data: { name: "ta2", color: "blue", code: "k-ta2", organizationId: A } });
  // B's invitation (on 2) before A's (on 0): the scatter's shard order is not the list's (review A m-1).
  const toB = (await step("invite-member B", X, "POST", "/organization/invite-member", "O", B, { email: I.email, role: "admin", organizationId: B, seat: "s2", hint: "h-2" })) as { id: string };
  const toA = (await step("invite-member", W, "POST", "/organization/invite-member", "O", A, { email: "I.Mixed@Example.com", role: "member", organizationId: A, seat: "s1", hint: "h-1" })) as { id: string };
  const spare = (await step("invite-member spare", W, "POST", "/organization/invite-member", "O", A, { email: "spare@example.com", role: "member", organizationId: A })) as { id: string };
  await step("cancel-invitation", W, "POST", "/organization/cancel-invitation", "O", A, { invitationId: spare.id });
  await step("create-role", W, "POST", "/organization/create-role", "O", A, { organizationId: A, role: "auditor", permission: { member: ["update"] } });
  name("auditor", A, `SELECT "id" FROM "organizationRole" WHERE "organizationId" = ? AND "role" = 'auditor'`, A);
  // The mirror's org and team updates (§6.4: not flushed, seconds), delivered.
  await settle();

  // The reads, each where it runs (§6.9).
  await step("get-full-organization", W, "GET", `/organization/get-full-organization?organizationId=${A}`, "O", A);
  await step("get-full-organization by slug", U, "GET", `/organization/get-full-organization?organizationSlug=a`, "O", A);
  await step("get-organization", W, "GET", `/organization/get-organization?organizationId=${A}`, "O", A);
  await step("list", U, "GET", "/organization/list", "H", null);
  // The active organization's reads after set-active (Better Auth refreshes the cookie cache there, not on create).
  await step("set-active", U, "POST", "/organization/set-active", "H", null, { organizationId: A });
  await step("get-full-organization active", U, "GET", `/organization/get-full-organization`, "O", A);
  // The active form's routing (the auth_org cookie, the shard's check): `org-endpoints.test.ts`, through the Worker.
  await step("get-organization active", U, "GET", "/organization/get-organization", "O", A);
  await step("get-active-member", U, "GET", "/organization/get-active-member", "O", A);
  await step("get-active-member-role", U, "GET", "/organization/get-active-member-role", "O", A);
  await step("has-permission", U, "POST", "/organization/has-permission", "O", A, { permissions: { member: ["update"] } });
  // #403: U (homed off A's shard at N = 4) read with its session row, so its own join is answered from A's copy; and as
  // a target of W's.
  await step("get-active-member verified", uncached(U), "GET", "/organization/get-active-member", "O", A);
  await step("has-permission verified", uncached(U), "POST", "/organization/has-permission", "O", A, { permissions: { member: ["update"] } });
  await step("get-active-member-role ?userId=", W, "GET", `/organization/get-active-member-role?userId=${U.id}&organizationId=${A}`, "O", A);
  await step("list-members", W, "GET", `/organization/list-members?organizationId=${A}`, "O", A);
  await step("list-invitations", W, "GET", `/organization/list-invitations?organizationId=${A}`, "O", A);
  await step("list-user-invitations", I, "GET", "/organization/list-user-invitations", "H", null);
  await step("get-invitation", I, "GET", `/organization/get-invitation?id=${toA.id}`, "O", A);
  await step("list-teams", W, "GET", `/organization/list-teams?organizationId=${A}`, "O", A);
  await step("list-team-members", U, "GET", `/organization/list-team-members?teamId=${tA.id}`, "O", A);
  await step("list-user-teams", U, "GET", "/organization/list-user-teams", "H", null);
  await step("list-user-teams ?userId=", W, "GET", `/organization/list-user-teams?userId=${U.id}&organizationId=${A}`, "O", A);
  await step("set-active-team", U, "POST", "/organization/set-active-team", "H", null, { teamId: tA.id });
  await step("list-roles", W, "GET", `/organization/list-roles?organizationId=${A}`, "O", A);
  await step("get-role", W, "GET", `/organization/get-role?organizationId=${A}&roleName=auditor`, "O", A);
  await step("update-role", W, "POST", "/organization/update-role", "O", A, { organizationId: A, roleName: "auditor", data: { permission: { member: ["update", "delete"] } } });

  // The writes after them: accept, reject, roles changed, a team member and a member removed, a leave, a deletion.
  await step("accept-invitation", I, "POST", "/organization/accept-invitation", "O", A, { invitationId: toA.id });
  name("mI", A, `SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, A, I.id);
  await step("reject-invitation", I, "POST", "/organization/reject-invitation", "O", B, { invitationId: toB.id });
  await step("list invitee", I, "GET", "/organization/list", "H", null);
  await step("set-active invitee", I, "POST", "/organization/set-active", "H", null, { organizationId: A });
  await step("get-full-organization invitee", I, "GET", "/organization/get-full-organization", "O", A);
  await step("update-member-role", W, "POST", "/organization/update-member-role", "O", A, { memberId: (await memberOf(c, orgShard.get(A)!, A, U.id)), role: "admin", organizationId: A });
  await step("remove-team-member", W, "POST", "/organization/remove-team-member", "O", A, { teamId: tA.id, userId: U.id, organizationId: A });
  await step("delete-role", W, "POST", "/organization/delete-role", "O", A, { organizationId: A, roleName: "auditor" });
  await step("remove-member", W, "POST", "/organization/remove-member", "O", A, { memberIdOrEmail: I.email, organizationId: A });
  await step("leave", U, "POST", "/organization/leave", "O", A, { organizationId: A });
  await step("remove-team", W, "POST", "/organization/remove-team", "O", A, { teamId: tA.id, organizationId: A });
  await settle();
  await step("list after", U, "GET", "/organization/list", "H", null);
  await step("create-role B", X, "POST", "/organization/create-role", "O", B, { organizationId: B, role: "viewer", permission: { member: ["update"] } });
  name("viewer", B, `SELECT "id" FROM "organizationRole" WHERE "organizationId" = ? AND "role" = 'viewer'`, B);
  await step("delete", X, "POST", "/organization/delete", "O", B, { organizationId: B });
  await settle();
  // Nothing of B left on any shard, its role included (nit-3 on #401).
  for (const sh of c.shards) for (const [t, col] of [["organization", "id"], ["member", "organizationId"], ["invitation", "organizationId"], ["organizationRole", "organizationId"], ["team", "organizationId"]] as const) expect(sh.store.peek(`SELECT COUNT(*) AS n FROM "${t}" WHERE "${col}" = ?`, B), `${t} on ${sh.self}`).toEqual([{ n: 0 }]);
  await step("list after delete", X, "GET", "/organization/list", "H", null);
  await step("list-user-invitations after", I, "GET", "/organization/list-user-invitations", "H", null);

  // Re-check B nit-6 on #401: at each tick the fake clock was never behind SQLite's, and at most the ticks' 100 ms each
  // ahead of it: well inside §6.2's 60 s registration window, whatever the machine's speed.
  expect(Math.min(...drifts)).toBeGreaterThanOrEqual(0);
  expect(Math.max(...drifts)).toBeLessThanOrEqual(drifts.length * 100);
  expect(drifts.length * 100).toBeLessThan(REGISTRATION_MS / 6);
  const labels = new Map<string, string>();
  // Every id a body holds is one the scenario made and named (Mira r4902676946): an id left unnamed fails, so two runs
  // answering different rows never compare equal by their order of appearance.
  const unnamed = new Set<string>();
  const id = (x: string) => labels.get(x) ?? (unnamed.add(x), x);
  for (const [x, l] of [[W.id, "W"], [U.id, "U"], [X.id, "X"], [I.id, "I"], [A, "A"], [B, "B"], [tA.id, "tA"], [toA.id, "toA"], [toB.id, "toB"], [spare.id, "spare"], ...named] as const) labels.set(x, l);
  // A time as its rank among the scenario's times (ISO strings sort as times): two runs' clocks start apart, and the
  // fake clock jumps to the real one when it falls behind, so the bodies compare the times' order, not their values.
  const times = [...new Set(JSON.stringify(bodies).match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g) ?? [])].sort();
  const rank = new Map(times.map((t, i) => [t, `<t${i}>`]));
  const norm = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x: unknown) => (typeof x !== "string" ? x : rank.get(x) ?? (labels.has(x) || /^(id|\w+Id)$/.test(k) ? id(x) : x)))) as unknown;
  const normalized = norm(bodies) as Record<string, unknown>;
  expect([...unnamed], "ids no step named").toEqual([]);
  return { users: { W, U, X, I }, orgs: { A, B }, shards: { A: orgShard.get(A)!, B: orgShard.get(B)! }, homes: [W, U, X, I].map((u) => home.get(u.id)!), bodies: normalized, n };
}

const memberOf = async (c: Cluster, k: number, org: string, user: string) =>
  String(c.shards[k]!.store.peek(`SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, org, user)[0]!.id);

describe("§6.9's endpoints answer the same bodies at N = 1 and N = 4 (#217 c5b3)", () => {
  it("every organization endpoint, app fields included and a returned: false one never", async () => {
    const one = await scenario(await cluster(1, { config: config(), plain: true }), () => 0);
    // #403: which rows A's shard answered from its member-user copy, so the comparison covers that path.
    const copied: string[] = [];
    const four = await scenario(await cluster(4, { router: { trace: (s, t) => s === 0 && t.model === "user" && t.to === "copy" && copied.push(t.op) }, config: config() }), (k) => k);
    // Every read A's shard answered from the copy, in the scenario's order: member → user joins (`findOne`), `user where id IN` (`findMany`).
    expect(copied).toEqual(["findOne", "findMany", "findMany", "findMany", "findOne", "findOne", "findOne", "findMany", "findOne", "findMany", "findOne", "findOne"]);
    // The homes and organizations are the scenario's: A on 0, B on 2, the four users on 0 to 3.
    expect([four.homes, shardOf(four.orgs.A, 4), shardOf(four.orgs.B, 4)]).toEqual([[0, 1, 2, 3], 0, 2]);
    expect(Object.keys(four.bodies)).toEqual(Object.keys(one.bodies));
    for (const k of Object.keys(one.bodies)) expect(four.bodies[k], k).toEqual(one.bodies[k]);
    // What they hold (so the comparison is not of empty answers).
    const b = one.bodies as Record<string, any>;
    expect(`${b["get-full-organization"].name}:${b["get-full-organization"].plan}`).toBe("A2:max");
    expect(b["get-full-organization"].members.map((m: { user: { name: string }; title: string | null }) => `${m.user.name}:${m.title}`)).toEqual(["w:null", "u:eng"]);
    expect(b["get-full-organization"].teams.map((t: { name: string; color: string | null }) => `${t.name}:${t.color}`)).toEqual(["A:null", "ta2:blue"]);
    expect(b["list-user-invitations"].map((i: { organizationName: string; seat: string; email: string }) => `${i.organizationName}:${i.seat}:${i.email}`)).toEqual(["B:s2:i.mixed@example.com", "A2:s1:i.mixed@example.com"]);
    expect(b["list"].map((o: { name: string; plan: string }) => `${o.name}:${o.plan}`)).toEqual(["A2:max"]);
    expect(b["list-user-teams"].map((t: { name: string; color: string }) => `${t.name}:${t.color}`)).toEqual(["ta2:blue"]);
    expect(b["list after"]).toEqual([]);
    expect(b["list after delete"]).toEqual([]);
    expect(b["list-user-invitations after"]).toEqual([]);
    expect(b["get-full-organization active"]).toEqual(b["get-full-organization by slug"]);
    expect(`${b["get-organization"].name}:${b["get-organization"].plan}:${"secret" in b["get-organization"]}`).toBe("A2:max:false");
    expect(b["get-organization active"]).toEqual(b["get-organization"]);
    expect(b["get-full-organization invitee"].members.map((m: { user: { name: string } }) => m.user.name)).toEqual(["w", "u", "i"]);
    // #403: a member's user is the four projected fields, the app's own (and the hidden one) at neither N.
    expect(b["get-active-member verified"].user).toEqual({ id: "U", name: "u", email: "u@example.com", image: "https://img.example/u.png" });
    expect(b["get-active-member"].user).toEqual(b["get-active-member verified"].user);
    expect(b["get-active-member-role ?userId="]).toEqual({ role: "member" });
    expect(JSON.stringify(one.bodies)).not.toMatch(/nick-|"p-[wuxi]"/);
    // A hidden field is never answered from H's mirror (§6.4). Better Auth's own answers on O echo some (`hint`, `note`)
    // at N = 1, and the same at N = 4: compared above, not checked here.
    const mirrored = ["list", "list invitee", "list-user-teams", "list-user-teams ?userId=", "get-full-organization"].map((k) => [one.bodies[k], four.bodies[k]]);
    expect(JSON.stringify(mirrored)).not.toMatch(/"s-[ab]2?"|"k-ta2?"|"n-u"|"h-\d"|"secret"|"code"|"note"|"hint"/);
  });

  it("N > 1's list-user-invitations order is (createdAt, id): a createdAt tie is decided by the id, not by a shard's row order", async () => {
    const c = await cluster(4, { router: {}, config: config() });
    vi.setSystemTime((clock = vi.getRealSystemTime()));
    // Q, on 3 (its owner's home), has two invitations of I's email at one instant (written by the adapter: Better
    // Auth's invite refuses a second), the larger id inserted first.
    const owner = await c.call(3, "signUpEmail", { body: { email: "q@example.com", password: PASSWORD, name: "q" } });
    tick();
    const q = ((await c.call(3, "createOrganization", { body: { name: "q", slug: "q", userId: owner.user.id } })) as { id: string }).id;
    const at = new Date(clock + 60_000);
    // Q's tag (its bucket, on 3) for both: the suffix alone orders them.
    const ids = ["z", "0"].map((x) => q.slice(0, 4) + x.repeat(29));
    for (const id of ids) expect(shardOf(id, 4)).toBe(3);
    for (const id of ids) {
      await c.inRequest(3, [], async (sh) => {
        const ctx = (await sh.auth.$context) as unknown as { adapter: { create(a: unknown): Promise<unknown> } };
        await ctx.adapter.create({ model: "invitation", forceAllowId: true, data: { id, organizationId: q, email: "i@example.com", role: "member", status: "pending", inviterId: owner.user.id, expiresAt: new Date(clock + 86_400_000), createdAt: at } });
      });
    }
    expect(c.shards[3]!.store.peek(`SELECT "id" FROM "invitation" ORDER BY rowid`).map((r) => r.id)).toEqual(ids);
    // Server-side, by the email (Better Auth's own form): the same scatter as I's session would start, from I's home.
    const got = (await c.call(2, "listUserInvitations", { query: { email: "i@example.com" } })) as Array<{ id: string }>;
    // Seeded (the id tie-break dropped): shard 3's row order, [z, 0], caught here.
    expect(got.map((g) => g.id)).toEqual([...ids].reverse());
  });
});
