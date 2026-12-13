/**
 * #217 c5a1 (docs/design/auth-sharding.md §6.2–§6.3, D-85): the organization tier's references to users homed on
 * another Auth shard, on two shards (O = 0 holds the organization, H = 1 is the invitee's home), real Better Auth on
 * Ember's adapter and router (`directory-harness.ts`), the N > 1 DDL (no foreign key to the user table on the four
 * tables of `ORG_USER_REFS`):
 *
 * - accept-invitation, add-member and add-team-member for a user homed elsewhere are served: O registers with H
 *   (`refAdd`) in the organization hooks, outside any transaction, and the row's commit writes the member-user copy;
 *   a path that skips the hooks (SSO's provisioning, the adapter) meets the router's check (a need) and, behind it, the
 *   commit triggers (fail closed); seeds remove each layer in turn;
 * - a user delete racing each of them, at each interleaving: before the registration (`USER_NOT_FOUND`, nothing
 *   committed, the invitation still pending), between the registration and the commit (`userDeleted` delivered first:
 *   the tombstone refuses the commit), after the commit (the cascade deletes the rows and the copy);
 * - a registration that fails (the home down) answers `AUTH_BUSY` and leaves the invitation pending;
 * - the 60 s rule on O's clock, `refDel`/`refAdd` ordered by O's `v` (a `refDel` that overtakes a registration in flight:
 *   `stale`, registered again), the 10-minute tombstones, the cascade with O down (the queue retries);
 * - the copy serves `user where id IN` (get-full-organization, list-members); a profile change reaches it through H's
 *   queue (#217 c5a2, `shard-user-meta.test.ts` for the feed itself);
 * - seeded code bugs (the triggers' and the module's SQL rewritten), each caught.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { AuthMigrationError, migrate, planMigration, schemaDDL, type SqlLike } from "../../src/ddl.ts";
import { importPlaceKey, shardOf, taggedRandom } from "../../src/routing.ts";
import { routeRequest, type RouteHost } from "../../src/shards/route.ts";
import { SQL_NOW_MS } from "../../src/shards/queues.ts";
import { COPY_FIELDS, REGISTRATION_MS, REF_TOMBSTONE_MS, USER_TOMBSTONE_MS } from "../../src/shards/refs.ts";
import { cluster, KEY, ORIGIN, pluginsConfig, type Cluster } from "./directory-harness.ts";

const O = 0;
const H = 1;
const PASSWORD = "password-1234";

const cookieOf = (h: Headers) =>
  h
    .getSetCookie()
    .map((s) => s.split(";")[0])
    .join("; ");

type World = Awaited<ReturnType<typeof world>>;
type ClusterOptions = NonNullable<Parameters<typeof cluster>[1]>;

/** The organization plugin with teams, users that may delete themselves, and the app's own organization hooks. */
const config = (hooks: Record<string, unknown> = {}, user: { modelName?: string } = {}) => {
  const base = pluginsConfig();
  return pluginsConfig({
    user: { deleteUser: { enabled: true }, ...user },
    plugins: [...(base.plugins ?? []).filter((p) => p.id !== "organization"), organization({ async sendInvitationEmail() {}, teams: { enabled: true }, organizationHooks: hooks })],
  });
};

/** Owner and organization on O, the invitee homed on H, invited. */
async function world(o: Omit<ClusterOptions, "config"> & { hooks?: Record<string, unknown>; user?: { modelName?: string } } = {}) {
  const { hooks, user, ...rest } = o;
  const c = await cluster(2, { router: {}, config: config(hooks, user), ...rest });
  const sign = async (i: number, email: string) => {
    const r = await c.call(i, "signUpEmail", { body: { email, password: PASSWORD, name: email.split("@")[0] }, returnHeaders: true });
    return { id: (r.response.user as { id: string }).id, headers: new Headers({ cookie: cookieOf(r.headers) }) };
  };
  const owner = await sign(O, "owner@example.com");
  const invitee = await sign(H, "invitee@example.com");
  expect([shardOf(owner.id, 2), shardOf(invitee.id, 2)]).toEqual([O, H]);
  const org = (await c.call(O, "createOrganization", { body: { name: "o", slug: "org-o" }, headers: owner.headers })) as { id: string };
  expect(shardOf(org.id, 2)).toBe(O);
  await c.call(O, "setActiveOrganization", { body: { organizationId: org.id }, headers: owner.headers });
  const invitation = (await c.call(O, "createInvitation", { body: { email: "invitee@example.com", role: "member", organizationId: org.id }, headers: owner.headers })) as { id: string };
  return { c, sign, owner, invitee, org, invitation, userTable: user?.modelName ?? "user" };
}

const post = (path: string, body: unknown, headers?: Headers) =>
  new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(headers ? { cookie: headers.get("cookie")! } : {}) }, body: JSON.stringify(body) });
const accept = (w: World, at = O) => w.c.handle(at, post("/organization/accept-invitation", { invitationId: w.invitation.id }, w.invitee.headers));

/** The org tier's rows and §6.2's state on one shard. */
function state(c: Cluster, s: number, userId: string) {
  const p = c.shards[s]!.store.peek;
  return {
    member: p(`SELECT "organizationId" FROM "member" WHERE "userId" = ?`, userId),
    teamMember: p(`SELECT "teamId" FROM "teamMember" WHERE "userId" = ?`, userId),
    copy: p(`SELECT "home" FROM "_ember_auth_member_users" WHERE "id" = ?`, userId),
    pending: p(`SELECT "home" FROM "_ember_auth_ref_pending" WHERE "userId" = ?`, userId),
    tomb: p(`SELECT 1 AS t FROM "_ember_auth_ref_tombs" WHERE "userId" = ?`, userId),
    refs: p(`SELECT "shard", "live" FROM "_ember_auth_refs" WHERE "userId" = ? ORDER BY "shard"`, userId),
  };
}
const invitationStatus = (w: World) => w.c.shards[O]!.store.peek(`SELECT "status" FROM "invitation" WHERE "id" = ?`, w.invitation.id);
/** remove-member of the invitee's member row on O, by the owner. */
const removeMember = (w: World) => {
  const id = w.c.shards[O]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, w.invitee.id)[0]!.id;
  return post("/organization/remove-member", { memberIdOrEmail: id, organizationId: w.org.id }, w.owner.headers);
};
const refAdds = (c: Cluster, from = 0) => c.log.slice(from).filter((l) => l.op === "refAdd");

/** Deletes the invitee through Better Auth on H (`/delete-user` with the password), then delivers H's queue. */
async function deleteInvitee(w: World, deliver = true) {
  const res = await w.c.handle(H, post("/delete-user", { password: PASSWORD }, w.invitee.headers));
  expect(res.status, await res.clone().text()).toBe(200);
  expect(w.c.shards[H]!.store.peek(`SELECT 1 FROM "${w.userTable}" WHERE "id" = ?`, w.invitee.id)).toEqual([]);
  if (deliver) await w.c.alarms({ all: true });
}

/** An SSO provider of the organization registered by the invitee, written through the adapter on O (SSO's own path). */
async function ssoProvider(w: World) {
  const ctx = await w.c.shards[O]!.auth.$context;
  return w.c.shards[O]!.router!.inRequest(() =>
    ctx.adapter.create({ model: "ssoProvider", data: { providerId: "refs-sso", issuer: "https://idp.example", domain: "refs-sso.test", organizationId: w.org.id, userId: w.invitee.id } }),
  );
}

/** The invitee (homed on H) accepts, is made an admin, invites a third user (an invitation naming them as inviter), and registers an SSO provider. */
async function inviterAndProvider(w: World) {
  expect((await accept(w)).status).toBe(200);
  const memberId = w.c.shards[O]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, w.invitee.id)[0]!.id;
  await w.c.call(O, "updateMemberRole", { body: { memberId, role: "admin", organizationId: w.org.id }, headers: w.owner.headers });
  const res = await w.c.handle(O, post("/organization/invite-member", { email: "third@example.com", role: "member", organizationId: w.org.id }, w.invitee.headers));
  expect(res.status, await res.clone().text()).toBe(200);
  expect((await ssoProvider(w)).failure).toBeNull();
  const p = w.c.shards[O]!.store.peek;
  return {
    invitations: () => p(`SELECT COUNT(*) AS n FROM "invitation" WHERE "inviterId" = ?`, w.invitee.id),
    providers: () => p(`SELECT COUNT(*) AS n FROM "ssoProvider" WHERE "userId" = ?`, w.invitee.id),
  };
}

/**
 * The invitee a member of O; every alarm run, so none is due; then the invitee's delete on H, its alarm left alone.
 * Unless `armed` is false, checks that H holds the `userDeleted` for O and that its alarm is due now.
 */
async function armedWorld(o: Omit<ClusterOptions, "config"> = {}, armed = true) {
  const w = await world(o);
  expect((await accept(w)).status).toBe(200);
  await w.c.alarms({ all: true });
  const Hs = w.c.shards[H]!;
  expect(Hs.alarmAt === null || Hs.alarmAt > w.c.now(H)).toBe(true);
  // A delete in a scope that does not flush (the import's and an operator's path, `inRequest`): the alarm alone delivers
  // its userDeleted. A request's own delete flushes it before it answers (#404, `shard-deleted-user.test.ts`).
  const ctx = await w.c.shards[H]!.auth.$context;
  await w.c.shards[H]!.router!.inRequest(() => ctx.internalAdapter.deleteUser(w.invitee.id));
  // (With a release of the invitee's directory keys, when one's directory shard is O.)
  expect(Hs.store.peek(`SELECT "msg" FROM "_ember_auth_queue" WHERE "target" = ? AND json_extract("msg", '$.t') = 'userDeleted'`, O).map((r) => JSON.parse(String(r.msg)))).toEqual([{ t: "userDeleted", u: w.invitee.id }]);
  if (armed) expect(Hs.alarmAt !== null && Hs.alarmAt <= w.c.now(H)).toBe(true);
  return w;
}

/**
 * Two registrations from O for one user: A draws its `v` and is held; B registers (a newer `v`), commits a member row,
 * which is then removed (O's `refDel`, newer still) and delivered to H before A arrives.
 */
async function overtaken(w: World) {
  const team = (await w.c.call(O, "createTeam", { body: { name: "t", organizationId: w.org.id }, headers: w.owner.headers })) as { id: string };
  let held = false;
  w.c.hold = (call) => {
    if (call.op !== "refAdd" || held) return undefined;
    held = true;
    return (async () => {
      await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } });
      const res = await w.c.handle(O, removeMember(w));
      expect(res.status, await res.clone().text()).toBe(200);
      await w.c.alarms({ all: true });
      expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 0 }]);
    })();
  };
  const at = w.c.log.length;
  const ctx = await w.c.shards[O]!.auth.$context;
  // A: a team member written through the adapter (no hook), so its registration is the router's.
  const out = await w.c.shards[O]!.router!.inRequest(() => ctx.adapter.create({ model: "teamMember", data: { teamId: team.id, userId: w.invitee.id, createdAt: new Date() } }));
  return { team, out, at };
}

describe("c5a1: rows for a user homed elsewhere are served (§6.2)", () => {
  it("accept-invitation: O registers with H (one refAdd, outside any transaction), the member row commits on O with the user's copy", async () => {
    const w = await world();
    const at = w.c.log.length;
    const res = await accept(w);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [{ organizationId: w.org.id }], copy: [{ home: H }], tomb: [] });
    expect(state(w.c, H, w.invitee.id)).toMatchObject({ member: [], refs: [{ shard: O, live: 1 }] });
    expect(invitationStatus(w)).toEqual([{ status: "accepted" }]);
    expect(refAdds(w.c, at).map((l) => [l.from, l.to, l.outcome])).toEqual([[O, H, "ok"]]);
    expect(w.c.inTx).toEqual([]);
  });

  it("accept-invitation steered by a client's ?organizationId: the Worker routes by the invitation (O), where it is served; a form-encoded body is refused by Better Auth before the endpoint (415)", async () => {
    const w = await world();
    const url = `${ORIGIN}/api/auth/organization/accept-invitation?organizationId=${taggedRandom(1 + 2 * 9)}`;
    const request = (form = false) =>
      new Request(url, {
        method: "POST",
        headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", origin: ORIGIN, cookie: w.invitee.headers.get("cookie")! },
        body: form ? new URLSearchParams({ invitationId: w.invitation.id }).toString() : JSON.stringify({ invitationId: w.invitation.id }),
      });
    const host: RouteHost = { n: 2, project: "acme", apiKeyHeader: null, placeKey: () => importPlaceKey(KEY), secret: () => "s".repeat(40), stub: () => ({}) as never };
    expect((await routeRequest(host, request(), "/organization/accept-invitation", {})).shard).toBe(O);
    expect((await w.c.handle(O, request(true))).status).toBe(415);
    expect(invitationStatus(w)).toEqual([{ status: "pending" }]);
    const res = await w.c.handle(O, request());
    expect(res.status, await res.clone().text()).toBe(200);
    expect(state(w.c, O, w.invitee.id).member).toEqual([{ organizationId: w.org.id }]);
  });

  it("api addMember and add-team-member: served on O; the second row naming the user needs no registration (the copy)", async () => {
    const w = await world();
    const m = await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } });
    expect(m).toMatchObject({ userId: w.invitee.id, organizationId: w.org.id });
    const team = (await w.c.call(O, "createTeam", { body: { name: "t", organizationId: w.org.id }, headers: w.owner.headers })) as { id: string };
    const at = w.c.log.length;
    const tm = await w.c.call(O, "addTeamMember", { body: { teamId: team.id, userId: w.invitee.id, organizationId: w.org.id }, headers: w.owner.headers });
    expect(tm).toMatchObject({ teamId: team.id, userId: w.invitee.id });
    expect(refAdds(w.c, at)).toEqual([]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [{ organizationId: w.org.id }], teamMember: [{ teamId: team.id }], copy: [{ home: H }] });
    expect(w.c.inTx).toEqual([]);
  });

  it("a renamed user model: the copy, the triggers and the cascade name its table", async () => {
    const w = await world({ user: { modelName: "people" } });
    expect(w.c.shards[O]!.store.peek(`SELECT "sql" FROM "sqlite_master" WHERE "name" = 'member'`)[0]!.sql).not.toMatch(/REFERENCES "people"/);
    const onPeople = w.c.shards[O]!.store.peek(`SELECT "name" FROM "sqlite_master" WHERE "type" = 'trigger' AND "tbl_name" = 'people' ORDER BY "name"`).map((r) => r.name);
    expect(onPeople.filter((t) => String(t).includes("ember_user_cascade") || String(t).startsWith("_ember_auth_refs"))).toEqual([
      "_ember_auth_refs_user_d",
      "_ember_auth_refs_user_i",
      "_ember_auth_refs_user_id",
      "_ember_auth_refs_user_u",
      "invitation__ember_user_cascade",
      "member__ember_user_cascade",
      "ssoProvider__ember_user_cascade",
      "teamMember__ember_user_cascade",
    ]);
    const res = await accept(w);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [{ organizationId: w.org.id }], copy: [{ home: H }] });
    await deleteInvitee(w);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [], tomb: [{ t: 1 }] });
  });

  it("a member written through the adapter, the organization hooks skipped (SSO's provisioning path): the router registers before the create", async () => {
    const w = await world();
    const ctx = await w.c.shards[O]!.auth.$context;
    const at = w.c.log.length;
    const out = await w.c.shards[O]!.router!.inRequest(() => ctx.adapter.create({ model: "member", data: { organizationId: w.org.id, userId: w.invitee.id, role: "member", createdAt: new Date() } }));
    expect(out.failure).toBeNull();
    expect(refAdds(w.c, at)).toHaveLength(1);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [{ organizationId: w.org.id }], copy: [{ home: H }] });
  });

  it("inside a transaction the registration is a need: the run rolls back, registers, and the re-run commits (2 runs)", async () => {
    const w = await world({ router: { countRuns: true } });
    const ctx = await w.c.shards[O]!.auth.$context;
    const t0 = w.c.transactions.length;
    const out = await w.c.shards[O]!.router!.inRequest(() =>
      ctx.adapter.transaction((tx) => tx.create({ model: "member", data: { organizationId: w.org.id, userId: w.invitee.id, role: "member", createdAt: new Date() } })),
    );
    expect(out.failure).toBeNull();
    expect(w.c.transactions.slice(t0).map((t) => t.runs)).toEqual([2]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [{ organizationId: w.org.id }], copy: [{ home: H }] });
    expect(w.c.inTx).toEqual([]);
  });

  it("createOrganization's hook registers its creator with the creator's home (the organization is created here)", async () => {
    const w = await world();
    const hooks = (w.c.shards[O]!.auth.options.plugins ?? []).find((p) => p.id === "organization") as unknown as {
      options: { organizationHooks: { beforeCreateOrganization: (d: unknown) => Promise<unknown> } };
    };
    await w.c.shards[O]!.router!.inRequest(() => hooks.options.organizationHooks.beforeCreateOrganization({ organization: { name: "p", slug: "org-p" }, user: { id: w.invitee.id } }));
    expect(state(w.c, O, w.invitee.id).pending).toEqual([{ home: H }]);
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 1 }]);
  });

  /** The organization plugin's `beforeCreateInvitation` on O, as Better Auth calls it (`crud-invites.mjs`), in a request. */
  const inviteHook = (w: World, inviterId: string) => {
    const hooks = (w.c.shards[O]!.auth.options.plugins ?? []).find((p) => p.id === "organization") as unknown as {
      options: { organizationHooks: { beforeCreateInvitation?: (d: unknown) => Promise<unknown> } };
    };
    const d = { invitation: { email: "third@example.com", role: "member", organizationId: w.org.id, inviterId }, inviter: { id: inviterId }, organization: { id: w.org.id } };
    return w.c.shards[O]!.router!.inRequest(async () => hooks.options.organizationHooks.beforeCreateInvitation?.(d));
  };

  it("an invitation by an inviter homed elsewhere who is already a member: no refAdd (the member row's copy already registers O), the row commits naming the inviter", async () => {
    const w = await world();
    // The inviter (homed on H) is an admin of the organization: their member row's registration made the copy.
    await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "admin" } });
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 1 }]);
    const at = w.c.log.length;
    const res = await w.c.handle(O, post("/organization/invite-member", { email: "third@example.com", role: "member", organizationId: w.org.id }, w.invitee.headers));
    expect(res.status, await res.clone().text()).toBe(200);
    expect(w.c.shards[O]!.store.peek(`SELECT "inviterId" FROM "invitation" WHERE "email" = 'third@example.com'`)).toEqual([{ inviterId: w.invitee.id }]);
    expect(refAdds(w.c, at)).toEqual([]);
    expect(state(w.c, O, w.invitee.id).copy).toEqual([{ home: H }]);
  });

  it("the invitation hook registers an inviter O does not reference yet: exactly one refAdd from O to the inviter's home H, H lists O, the registration pending on O", async () => {
    const w = await world();
    const at = w.c.log.length;
    const out = await inviteHook(w, w.invitee.id);
    expect(out.failure).toBeNull();
    expect(refAdds(w.c, at).map((l) => [l.from, l.to, (l.arg as { userId: string; o: number }).userId, (l.arg as { o: number }).o, l.outcome])).toEqual([[O, H, w.invitee.id, O, "ok"]]);
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 1 }]);
    expect(state(w.c, O, w.invitee.id).pending).toEqual([{ home: H }]);
    // The owner, homed on O: registered here, no RPC.
    const at2 = w.c.log.length;
    expect((await inviteHook(w, w.owner.id)).failure).toBeNull();
    expect(refAdds(w.c, at2)).toEqual([]);
  });

  it("seeded (the organization hooks' registration skipped, `noRefHooks`): the invitation hook registers no inviter, caught", async () => {
    const w = await world({ noRefHooks: true });
    const at = w.c.log.length;
    await inviteHook(w, w.invitee.id);
    expect(refAdds(w.c, at)).toEqual([]);
    expect(state(w.c, O, w.invitee.id).pending).toEqual([]);
    expect(state(w.c, H, w.invitee.id).refs).toEqual([]);
  });
});

describe("c5a1: a registration that fails", () => {
  it("accept-invitation with H down: AUTH_BUSY, the invitation still pending, nothing written on O (D-85 answer 1)", async () => {
    const w = await world();
    w.c.crash(H);
    const res = await accept(w);
    w.c.restart(H);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "AUTH_BUSY" });
    expect(invitationStatus(w)).toEqual([{ status: "pending" }]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [], pending: [] });
  });

  it("the home's answer lost: AUTH_BUSY, the invitation still pending; a retry is served", async () => {
    const w = await world();
    w.c.fault = (call) => (call.op === "refAdd" ? "lose-answer" : undefined);
    const res = await accept(w);
    expect(res.status).toBe(503);
    expect(invitationStatus(w)).toEqual([{ status: "pending" }]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [] });
    // H registered O all the same: a superset, harmless (at worst a `userDeleted` that changes nothing).
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 1 }]);
    w.c.fault = () => undefined;
    expect((await accept(w)).status).toBe(200);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [{ organizationId: w.org.id }], copy: [{ home: H }] });
  });
});

describe("c5a1: a user delete racing a row naming the user (each interleaving)", () => {
  it("delete before the registration: USER_NOT_FOUND for accept-invitation, add-member and add-team-member; nothing committed, the invitation pending", async () => {
    const w = await world();
    const team = (await w.c.call(O, "createTeam", { body: { name: "t", organizationId: w.org.id }, headers: w.owner.headers })) as { id: string };
    // The session survives on O's side of the race: accept-invitation authenticated before H's delete, registered after.
    let deleted = false;
    w.c.hold = (call) => (call.op === "refAdd" && !deleted ? ((deleted = true), deleteInvitee(w, false)) : undefined);
    const res = await accept(w);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "USER_NOT_FOUND" });
    expect(invitationStatus(w)).toEqual([{ status: "pending" }]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [], pending: [], tomb: [{ t: 1 }] });
    // The other two: the tombstone answers at once (no RPC).
    const at = w.c.log.length;
    const add = await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } }).then(() => null, (e: unknown) => e);
    expect(add).toMatchObject({ body: { code: "USER_NOT_FOUND" } });
    const ctx = await w.c.shards[O]!.auth.$context;
    const tm = await w.c.shards[O]!.router!.inRequest(() => ctx.adapter.create({ model: "teamMember", data: { teamId: team.id, userId: w.invitee.id, createdAt: new Date() } }));
    expect("error" in tm && tm.error).toMatchObject({ body: { code: "USER_NOT_FOUND" } });
    expect(refAdds(w.c, at)).toEqual([]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], teamMember: [], copy: [] });
  });

  it("delete between the registration and the commit, userDeleted delivered first: the tombstone refuses the commit (USER_NOT_FOUND), the invitation pending", async () => {
    let race: (() => Promise<void>) | undefined;
    // The app's beforeAcceptInvitation runs after Ember's registration and before Better Auth's transaction.
    const w = await world({ hooks: { beforeAcceptInvitation: async () => race?.() } });
    race = () => deleteInvitee(w);
    const res = await accept(w);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "USER_NOT_FOUND" });
    expect(invitationStatus(w)).toEqual([{ status: "pending" }]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [], pending: [], tomb: [{ t: 1 }] });
  });

  it("the same race for add-member and add-team-member (their own hooks)", async () => {
    let race: (() => Promise<void>) | undefined;
    const w = await world({ hooks: { beforeAddMember: async () => race?.(), beforeAddTeamMember: async () => race?.() } });
    race = () => deleteInvitee(w);
    const add = await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } }).then(() => null, (e: unknown) => e);
    expect(add).toMatchObject({ body: { code: "USER_NOT_FOUND" } });
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [], tomb: [{ t: 1 }] });
  });

  it("add-team-member racing the delete: the team member refused by the tombstone (its member row already gone with the cascade)", async () => {
    let race: (() => Promise<void>) | undefined;
    const w = await world({ hooks: { beforeAddTeamMember: async () => race?.() } });
    await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } });
    const team = (await w.c.call(O, "createTeam", { body: { name: "t", organizationId: w.org.id }, headers: w.owner.headers })) as { id: string };
    race = () => deleteInvitee(w);
    const tm = await w.c.call(O, "addTeamMember", { body: { teamId: team.id, userId: w.invitee.id, organizationId: w.org.id }, headers: w.owner.headers }).then(() => null, (e: unknown) => e);
    expect(tm).toMatchObject({ body: { code: "USER_NOT_FOUND" } });
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], teamMember: [], copy: [], tomb: [{ t: 1 }] });
  });

  it("delete after the commit: H's userDeleted cascades on O (member, team member, the copy), O keeps a tombstone", async () => {
    const w = await world();
    expect((await accept(w)).status).toBe(200);
    const team = (await w.c.call(O, "createTeam", { body: { name: "t", organizationId: w.org.id }, headers: w.owner.headers })) as { id: string };
    await w.c.call(O, "addTeamMember", { body: { teamId: team.id, userId: w.invitee.id, organizationId: w.org.id }, headers: w.owner.headers });
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [{ organizationId: w.org.id }], teamMember: [{ teamId: team.id }], copy: [{ home: H }] });
    await deleteInvitee(w);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], teamMember: [], copy: [], pending: [], tomb: [{ t: 1 }] });
    expect(state(w.c, H, w.invitee.id)).toMatchObject({ refs: [], tomb: [{ t: 1 }] });
    // Better Auth's reads of the organization find no member whose user is missing ("User not found for member").
    const full = await w.c.call(O, "getFullOrganization", { query: { organizationId: w.org.id }, headers: w.owner.headers });
    expect((full as { members: Array<{ userId: string }> }).members.map((m) => m.userId)).toEqual([w.owner.id]);
  });

  it("delete after the commit: H's userDeleted cascades on O to an invitation by the user (its inviterId) and to an SSO provider the user registered there", async () => {
    const w = await world();
    const { invitations, providers } = await inviterAndProvider(w);
    expect([invitations(), providers()]).toEqual([[{ n: 1 }], [{ n: 1 }]]);
    await deleteInvitee(w);
    expect([invitations(), providers()]).toEqual([[{ n: 0 }], [{ n: 0 }]]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [], tomb: [{ t: 1 }] });
  });

  it("an SSO provider is the only row naming a user homed elsewhere: its create registers (one refAdd), and the user's delete removes it", async () => {
    const w = await world();
    const at = w.c.log.length;
    expect((await ssoProvider(w)).failure).toBeNull();
    expect(refAdds(w.c, at).map((l) => [l.from, l.to])).toEqual([[O, H]]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [{ home: H }] });
    await deleteInvitee(w);
    expect(w.c.shards[O]!.store.peek(`SELECT COUNT(*) AS n FROM "ssoProvider" WHERE "userId" = ?`, w.invitee.id)).toEqual([{ n: 0 }]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ copy: [], tomb: [{ t: 1 }] });
  });

  it("seeded (userDeleted's apply skips `invitation`, review A F2): the invitation by the deleted user stays on O", async () => {
    const w = await world({ mutateSql: (q) => (q === `DELETE FROM "invitation" WHERE "inviterId" = ?` ? `DELETE FROM "invitation" WHERE 0 AND "inviterId" = ?` : q) });
    const { invitations, providers } = await inviterAndProvider(w);
    await deleteInvitee(w);
    expect([invitations(), providers()]).toEqual([[{ n: 1 }], [{ n: 0 }]]);
  });

  it("the delete arms H's alarm due now for the userDeleted it queued (review B m3, pinned here where the alarm is the test's); that alarm alone delivers it", async () => {
    const w = await armedWorld();
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [{ organizationId: w.org.id }], copy: [{ home: H }] });
    // The due alarm, only: the cascade reaches O.
    await w.c.alarms();
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [], tomb: [{ t: 1 }] });
  });

  it("seeded (the delete's scope end sees nothing queued, so it arms no alarm): the userDeleted waits for a later alarm, caught", async () => {
    const w = await armedWorld({ mutateSql: (q) => (q === `SELECT "seq" FROM sqlite_sequence WHERE "name" = ?` ? `SELECT 0 AS "seq" WHERE ? IS NOT NULL` : q) }, false);
    expect(w.c.shards[H]!.alarmAt === null || w.c.shards[H]!.alarmAt! > w.c.now(H)).toBe(true);
  });

  it("the cascade with O down: the queue keeps userDeleted and retries; nothing parks; delivered once O is back", async () => {
    const w = await world();
    expect((await accept(w)).status).toBe(200);
    w.c.crash(O);
    await deleteInvitee(w);
    expect(w.c.shards[H]!.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_queue" WHERE "target" = ? AND json_extract("msg", '$.t') = 'userDeleted'`, O)).toEqual([{ n: 1 }]);
    await w.c.restart(O);
    // The failed delivery's backoff passed on H's clock.
    w.c.clock.skew[H] = 60_000;
    await w.c.alarms({ all: true });
    expect(w.c.shards[H]!.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_queue"`)).toEqual([{ n: 0 }]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [], tomb: [{ t: 1 }] });
  });
});

describe("c5a1: the 60 s rule, refDel and the tombstones", () => {
  it("a registration is kept 60 s on O's clock: within it no RPC, past it O registers again", async () => {
    const w = await world();
    const router = w.c.shards[O]!.router!;
    await router.inRequest(() => router.refAdd(w.invitee.id));
    const at = w.c.log.length;
    w.c.clock.skew[O] = REGISTRATION_MS - 1000;
    await router.inRequest(() => router.refAdd(w.invitee.id));
    expect(refAdds(w.c, at)).toEqual([]);
    w.c.clock.skew[O] = REGISTRATION_MS + 1000;
    await router.inRequest(() => router.refAdd(w.invitee.id));
    expect(refAdds(w.c, at)).toHaveLength(1);
  });

  it("the last row naming the user leaves O: refDel(v) to H, the copy gone; a re-add registers again with a newer v", async () => {
    const w = await world();
    expect((await accept(w)).status).toBe(200);
    const vAdd = Number(w.c.shards[H]!.store.peek(`SELECT "v" FROM "_ember_auth_refs" WHERE "userId" = ?`, w.invitee.id)[0]!.v);
    const res = await w.c.handle(O, removeMember(w));
    expect(res.status, await res.clone().text()).toBe(200);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [], copy: [] });
    await w.c.alarms({ all: true });
    const dead = w.c.shards[H]!.store.peek(`SELECT "v", "live" FROM "_ember_auth_refs" WHERE "userId" = ?`, w.invitee.id)[0]!;
    expect(dead.live).toBe(0);
    expect(Number(dead.v)).toBeGreaterThan(vAdd);
    // A user delete now sends O nothing.
    await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } });
    const again = w.c.shards[H]!.store.peek(`SELECT "v", "live" FROM "_ember_auth_refs" WHERE "userId" = ?`, w.invitee.id)[0]!;
    expect(again.live).toBe(1);
    expect(Number(again.v)).toBeGreaterThan(Number(dead.v));
  });

  it("a user homed on O (H = O): the last row's removal marks O's own entry dead; the user's delete leaves no entry behind (review B n2)", async () => {
    const w = await world();
    const local = await w.sign(O, "local@example.com");
    await w.c.call(O, "addMember", { body: { userId: local.id, organizationId: w.org.id, role: "member" } });
    expect(state(w.c, O, local.id)).toMatchObject({ refs: [{ shard: O, live: 1 }], copy: [{ home: O }] });
    const id = w.c.shards[O]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, local.id)[0]!.id;
    expect((await w.c.handle(O, post("/organization/remove-member", { memberIdOrEmail: id, organizationId: w.org.id }, w.owner.headers))).status).toBe(200);
    expect(state(w.c, O, local.id)).toMatchObject({ refs: [{ shard: O, live: 0 }], copy: [] });
    await w.c.call(O, "addMember", { body: { userId: local.id, organizationId: w.org.id, role: "member" } });
    expect((await w.c.handle(O, post("/delete-user", { password: PASSWORD }, local.headers))).status).toBe(200);
    expect(state(w.c, O, local.id)).toMatchObject({ member: [], copy: [], refs: [], tomb: [{ t: 1 }] });
  });

  it("a late refDel (older v) never undoes a newer registration", async () => {
    const w = await world();
    const H_ = w.c.shards[H]!;
    await w.c.shards[O]!.router!.inRequest(() => w.c.shards[O]!.router!.refAdd(w.invitee.id));
    const v = Number(H_.store.peek(`SELECT "v" FROM "_ember_auth_refs" WHERE "userId" = ?`, w.invitee.id)[0]!.v);
    await H_.store.tx(() => H_.refs.apply({ t: "refDel", u: w.invitee.id, o: O, v: v - 1 }));
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 1 }]);
  });

  it("a refDel that overtakes a registration in flight: H answers stale, O registers again with a fresh v (c5a1-2); the user's delete then reaches O", async () => {
    const w = await world();
    const { team, out, at } = await overtaken(w);
    expect(out.failure).toBeNull();
    // A's first attempt (stale), B's, A's second.
    expect(refAdds(w.c, at)).toHaveLength(3);
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 1 }]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ teamMember: [{ teamId: team.id }], copy: [{ home: H }], pending: [] });
    await deleteInvitee(w);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ teamMember: [], copy: [] });
  });

  it("a registration still pending when the last row leaves is dropped with the refDel (c5a1-3): the next row registers again", async () => {
    const w = await world();
    const router = w.c.shards[O]!.router!;
    // Registered (pending, H lists O), never used; a member added and removed meanwhile: refDel, H drops O.
    await router.inRequest(() => router.refAdd(w.invitee.id));
    await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } });
    await router.inRequest(() => router.refAdd(w.invitee.id));
    expect(state(w.c, O, w.invitee.id).pending).toEqual([]);
    const res = await w.c.handle(O, removeMember(w));
    expect(res.status).toBe(200);
    await w.c.alarms({ all: true });
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 0 }]);
    const at = w.c.log.length;
    await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } });
    expect(refAdds(w.c, at)).toHaveLength(1);
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 1 }]);
  });

  it("the tombstones last 10 minutes: O's userDeleted tombstone and H's refDel entry are pruned by the alarm after them", async () => {
    const w = await world();
    expect((await accept(w)).status).toBe(200);
    const res = await w.c.handle(O, removeMember(w));
    expect(res.status).toBe(200);
    await w.c.alarms({ all: true });
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 0 }]);
    w.c.clock.skew[H] = REF_TOMBSTONE_MS - 60_000;
    await w.c.alarms({ all: true });
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 0 }]);
    w.c.clock.skew[H] = REF_TOMBSTONE_MS + 60_000;
    await w.c.alarms({ all: true });
    expect(state(w.c, H, w.invitee.id).refs).toEqual([]);
    // O's tombstone: a user delete after a re-add.
    w.c.clock.skew[H] = 0;
    await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } });
    await deleteInvitee(w);
    expect(state(w.c, O, w.invitee.id).tomb).toEqual([{ t: 1 }]);
    w.c.clock.skew[O] = USER_TOMBSTONE_MS - 60_000;
    await w.c.alarms({ all: true });
    expect(state(w.c, O, w.invitee.id).tomb).toEqual([{ t: 1 }]);
    w.c.clock.skew[O] = USER_TOMBSTONE_MS + 60_000;
    await w.c.alarms({ all: true });
    expect(state(w.c, O, w.invitee.id).tomb).toEqual([]);
  });
});

describe("c5a1: the member-user copy (§6.3)", () => {
  it("get-full-organization and list-members on O: the member homed on H from the copy (no remote read), the owner from the table", async () => {
    const w = await world();
    expect((await accept(w)).status).toBe(200);
    const at = w.c.log.length;
    const full = (await w.c.call(O, "getFullOrganization", { query: { organizationId: w.org.id }, headers: w.owner.headers })) as { members: Array<{ userId: string; user: { email: string; name: string } }> };
    expect(full.members.map((m) => [m.userId, m.user.email]).sort()).toEqual([[w.owner.id, "owner@example.com"], [w.invitee.id, "invitee@example.com"]].sort());
    const list = (await w.c.call(O, "listMembers", { query: { organizationId: w.org.id }, headers: w.owner.headers })) as { members: Array<{ userId: string; user: { name: string } }> };
    expect(list.members.find((m) => m.userId === w.invitee.id)!.user.name).toBe("invitee");
    expect(w.c.log.slice(at).filter((l) => l.op === "remote" && l.to === H)).toEqual([]);
  });

  it("the copy holds §6.3's fields only (review A F5): no role, ban or plugin field leaves H; a read naming another field goes to H", async () => {
    const w = await world();
    expect((await accept(w)).status).toBe(200);
    const row = JSON.parse(String(w.c.shards[O]!.store.peek(`SELECT "row" FROM "_ember_auth_member_users" WHERE "id" = ?`, w.invitee.id)[0]!.row)) as Record<string, unknown>;
    expect(Object.keys(row).sort()).toEqual([...COPY_FIELDS].sort());
    expect(w.c.shards[H]!.store.peek(`SELECT "role" FROM "user" WHERE "id" = ?`, w.invitee.id)).toEqual([{ role: "user" }]);
    const ctx = await w.c.shards[O]!.auth.$context;
    const read = async (select: string[]) => {
      const at = w.c.log.length;
      const out = await w.c.shards[O]!.router!.inRequest(() => ctx.adapter.findMany({ model: "user", where: [{ field: "id", operator: "in", value: [w.invitee.id] }], select }));
      return { rows: "value" in out ? out.value : out.error, remote: w.c.log.slice(at).filter((l) => l.op === "remote" && l.to === H).length };
    };
    expect(await read(["name", "email"])).toEqual({ rows: [{ name: "invitee", email: "invitee@example.com" }], remote: 0 });
    expect(await read(["name", "role"])).toEqual({ rows: [{ name: "invitee", role: "user" }], remote: 1 });
  });

  it("#217 c5a2: a profile change on H reaches O's copy through H's queue (§6.3), armed by the update; O then serves it with no remote read", async () => {
    const w = await world();
    expect((await accept(w)).status).toBe(200);
    await w.c.alarms({ all: true });
    const res = await w.c.handle(H, post("/update-user", { name: "Renamed" }, w.invitee.headers));
    expect(res.status).toBe(200);
    const name = async () => {
      const at = w.c.log.length;
      const full = (await w.c.call(O, "getFullOrganization", { query: { organizationId: w.org.id }, headers: w.owner.headers })) as { members: Array<{ userId: string; user: { name: string } }> };
      expect(w.c.log.slice(at).filter((l) => l.op === "remote" && l.to === H)).toEqual([]);
      return full.members.find((m) => m.userId === w.invitee.id)!.user.name;
    };
    // Until H's queue delivers it, only the display fields are stale: the member row and its role are O's own.
    expect(await name()).toBe("invitee");
    expect(w.c.shards[H]!.alarmAt! <= w.c.now(H)).toBe(true);
    await w.c.alarms();
    expect(await name()).toBe("Renamed");
  });
});

describe("c5a1: the layers behind the hooks (D-85 answer 1)", () => {
  it("seeded (an organization hook removed, `noRefHooks`): accept-invitation still registers through the router's check (a need: one more run)", async () => {
    const w = await world({ noRefHooks: true, router: { countRuns: true } });
    const t0 = w.c.transactions.length;
    const at = w.c.log.length;
    const res = await accept(w);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(refAdds(w.c, at)).toHaveLength(1);
    expect(w.c.transactions.slice(t0).map((t) => t.runs)).toEqual([2]);
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ member: [{ organizationId: w.org.id }], copy: [{ home: H }] });
  });

  it("seeded (no hook and no router check): the commit trigger refuses every unregistered row (AUTH_BUSY) and fails its transaction", async () => {
    // Both layers gone fail closed even for a user homed here.
    const c = await cluster(2, { router: { seeded: "no-ref-check" }, noRefHooks: true, config: config() });
    const r = await c.call(O, "signUpEmail", { body: { email: "owner@example.com", password: PASSWORD, name: "owner" }, returnHeaders: true });
    const invitee = (await c.call(H, "signUpEmail", { body: { email: "invitee@example.com", password: PASSWORD, name: "invitee" } })).user.id as string;
    // create-organization: Better Auth 1.7.28 writes the organization row first, outside a transaction (as before any
    // later failure of the request); the owner's member row is refused.
    const res = await c.handle(O, post("/organization/create", { name: "o", slug: "org-o" }, new Headers({ cookie: cookieOf(r.headers) })));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "AUTH_BUSY" });
    for (const t of ["member", "_ember_auth_member_users"]) expect(c.shards[O]!.store.peek(`SELECT COUNT(*) AS n FROM "${t}"`), t).toEqual([{ n: 0 }]);
    // Inside a transaction: the refusal fails the whole transaction (no re-run, nothing committed).
    const org = c.shards[O]!.store.peek(`SELECT "id" FROM "organization"`)[0]!.id as string;
    const ctx = await c.shards[O]!.auth.$context;
    const out = await c.shards[O]!.router!.inRequest(() =>
      ctx.adapter.transaction(async (tx) => {
        await tx.create({ model: "verification", data: { identifier: "refused", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
        await tx.create({ model: "member", data: { organizationId: org, userId: invitee, role: "member", createdAt: new Date() } });
      }),
    );
    expect("error" in out && out.error).toMatchObject({ body: { code: "AUTH_BUSY" } });
    expect(c.shards[O]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'refused'`)).toEqual([]);
    expect(c.shards[O]!.store.peek(`SELECT COUNT(*) AS n FROM "member"`)).toEqual([{ n: 0 }]);
  });

  it("the commit trigger holds the 60 s window itself, on the database's clock (review A F3): a registration older than it lets no row in", async () => {
    for (const [seeded, at, refused] of [
      [false, -REGISTRATION_MS - 1000, true],
      [false, -1000, false],
      [true, -REGISTRATION_MS - 1000, false],
    ] as const) {
      // Seeded: the trigger's window removed, so only the router (skipped here: raw SQL) would check it.
      const w = await world(seeded ? { mutateTrigger: (s) => s.replaceAll(` AND "at" >= ${SQL_NOW_MS} - ${REGISTRATION_MS}`, "") } : {});
      const s = w.c.shards[O]!.store;
      await s.tx(() => s.sql.exec(`INSERT INTO "_ember_auth_ref_pending" ("userId", "home", "row", "uver", "at") VALUES (?, ?, '{}', 0, ?)`, w.invitee.id, H, Date.now() + at));
      const insert = s.tx(() => s.sql.exec(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES ('m-raw', ?, ?, 'member', 0)`, w.org.id, w.invitee.id));
      if (refused) await expect(insert, String(at)).rejects.toThrow(/AuthRefs: unregistered/);
      else await insert;
      expect(state(w.c, O, w.invitee.id).member, `${seeded} ${at}`).toEqual(refused ? [] : [{ organizationId: w.org.id }]);
    }
  });

  it("a user reference changed in place is refused (the reference never moves)", async () => {
    const w = await world();
    expect((await accept(w)).status).toBe(200);
    const ctx = await w.c.shards[O]!.auth.$context;
    const out = await w.c.shards[O]!.router!.inRequest(() => ctx.adapter.update({ model: "member", where: [{ field: "userId", value: w.invitee.id }], update: { userId: w.owner.id } }));
    expect(out.failure).toMatchObject({ name: "AuthNotRoutable" });
    expect(state(w.c, O, w.invitee.id).member).toEqual([{ organizationId: w.org.id }]);
  });
});

describe("c5a1: seeded code bugs, each caught", () => {
  it("seeded (the commit trigger without its tombstone check): the race between registration and commit commits a member for a deleted user", async () => {
    let race: (() => Promise<void>) | undefined;
    const w = await world({ hooks: { beforeAcceptInvitation: async () => race?.() }, mutateTrigger: (s) => s.replace(/SELECT RAISE\(ABORT, 'AuthRefs: deleted'\) WHERE EXISTS \([^)]*\); /, "") });
    race = async () => {
      await deleteInvitee(w);
      // The tombstone is the only guard left once the registration is re-made (the need path re-registers).
      await w.c.shards[O]!.store.tx(() => w.c.shards[O]!.store.sql.exec(`INSERT INTO "_ember_auth_ref_pending" ("userId", "home", "row", "uver", "at") VALUES (?, ?, '{}', 0, ?)`, w.invitee.id, H, w.c.now(O)));
    };
    const res = await accept(w);
    expect(res.status).toBe(200);
    expect(state(w.c, O, w.invitee.id).member).toEqual([{ organizationId: w.org.id }]);
  });

  it("seeded (the local cascade without teamMember's trigger): a user homed on O deletes, its team member stays", async () => {
    const w = await world({ mutateTrigger: (s) => (s.startsWith(`CREATE TRIGGER "teamMember__ember_user_cascade"`) ? "SELECT 1" : s) });
    const local = await w.sign(O, "local@example.com");
    await w.c.call(O, "addMember", { body: { userId: local.id, organizationId: w.org.id, role: "member" } });
    const team = (await w.c.call(O, "createTeam", { body: { name: "t", organizationId: w.org.id }, headers: w.owner.headers })) as { id: string };
    await w.c.call(O, "addTeamMember", { body: { teamId: team.id, userId: local.id, organizationId: w.org.id }, headers: w.owner.headers });
    expect((await w.c.handle(O, post("/delete-user", { password: PASSWORD }, local.headers))).status).toBe(200);
    expect(state(w.c, O, local.id)).toMatchObject({ member: [], teamMember: [{ teamId: team.id }] });
  });

  it("seeded (refDel applied without the v check): a late refDel undoes a newer registration", async () => {
    const w = await world({ mutateSql: (q) => q.replace(`DO UPDATE SET "v" = excluded."v", "live" = 0, "at" = excluded."at" WHERE excluded."v" > "_ember_auth_refs"."v"`, `DO UPDATE SET "v" = excluded."v", "live" = 0, "at" = excluded."at"`) });
    const H_ = w.c.shards[H]!;
    await w.c.shards[O]!.router!.inRequest(() => w.c.shards[O]!.router!.refAdd(w.invitee.id));
    const v = Number(H_.store.peek(`SELECT "v" FROM "_ember_auth_refs" WHERE "userId" = ?`, w.invitee.id)[0]!.v);
    await H_.store.tx(() => H_.refs.apply({ t: "refDel", u: w.invitee.id, o: O, v: v - 1 }));
    expect(state(w.c, H, w.invitee.id).refs).toEqual([{ shard: O, live: 0 }]);
  });

  it("seeded (the registration before c5a1-2: any answer taken, no `stale` from H and no check of O's last refDel): the overtaken registration leaves O's row out of the cascade", async () => {
    // Either check alone catches it (test/node/shard-refs-orders.test.ts): both removed here.
    const w = await world({ mutateSql: (q) => q.replace(`SELECT "live" FROM "_ember_auth_refs"`, `SELECT 1 AS "live" FROM "_ember_auth_refs"`).replace(`AND "live" = 0 AND "v" > ?`, `AND "live" = 0 AND "v" > ? AND 0`) });
    const { team, out } = await overtaken(w);
    expect(out.failure).toBeNull();
    await deleteInvitee(w);
    // The bug: H never listed O again, so O keeps a team member (and its copy) for a deleted user.
    expect(state(w.c, O, w.invitee.id)).toMatchObject({ teamMember: [{ teamId: team.id }], copy: [{ home: H }] });
  });

  it("seeded (the pending registration kept past the refDel, c5a1-3): the next row commits unregistered and misses the cascade", async () => {
    const w = await world({ mutateTrigger: (s) => s.replace(/DELETE FROM "_ember_auth_ref_pending" WHERE "userId" = OLD\."userId"; /, "").replace(/DELETE FROM "_ember_auth_ref_pending" WHERE "userId" = NEW\."userId"; /, "") });
    await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } });
    const res = await w.c.handle(O, removeMember(w));
    expect(res.status).toBe(200);
    await w.c.alarms({ all: true });
    const at = w.c.log.length;
    await w.c.call(O, "addMember", { body: { userId: w.invitee.id, organizationId: w.org.id, role: "member" } });
    expect(refAdds(w.c, at)).toEqual([]);
    await deleteInvitee(w);
    expect(state(w.c, O, w.invitee.id).member).toEqual([{ organizationId: w.org.id }]);
  });
});

describe("c5a1: the N > 1 DDL (§6.2) and N = 1's, unchanged", () => {
  const db = (): SqlLike & { db: DatabaseSync } => {
    const d = new DatabaseSync(":memory:");
    return {
      db: d,
      exec(q: string, ...params: unknown[]) {
        const st = d.prepare(q);
        const rows = st.columns().length ? (st.all(...(params as SQLInputValue[])) as Record<string, unknown>[]) : (st.run(...(params as SQLInputValue[])), []);
        return { toArray: () => rows };
      },
    };
  };
  const optionsOf = async () => (await world()).c.shards[O]!.auth.options;
  const ddlOf = (sql: SqlLike) => (sql.exec(`SELECT "name", "sql" FROM "sqlite_master" WHERE "sql" IS NOT NULL ORDER BY "name"`).toArray() as Array<{ name: string; sql: string }>);

  it("N = 1 (no `shards`): the DDL is the same statements as before c5a1, its references to the user table kept, no `_s` index and no §6.2 table", async () => {
    const options = await optionsOf();
    const plain = schemaDDL(options);
    expect(schemaDDL(options, {})).toEqual(plain);
    expect(schemaDDL(options, { shards: false })).toEqual(plain);
    const all = plain.join("\n");
    for (const t of ["member", "teamMember", "invitation", "ssoProvider"]) expect(plain.find((x) => x.startsWith(`CREATE TABLE IF NOT EXISTS "${t}"`)), t).toMatch(/REFERENCES "user"/);
    expect(all).not.toMatch(/_s" ON|_ember_auth_refs|_ember_auth_member_users/);
  });

  it("N > 1: the four tables without their user reference (their other references kept), their indexes `_s`; every other table's DDL identical", async () => {
    const options = await optionsOf();
    const plain = schemaDDL(options);
    const sharded = schemaDDL(options, { shards: true });
    const of = (list: string[], t: string) => list.filter((x) => x.includes(`ON "${t}"`) || x.startsWith(`CREATE TABLE IF NOT EXISTS "${t}"`));
    for (const t of ["member", "teamMember", "invitation", "ssoProvider"]) {
      const table = of(sharded, t).find((x) => x.startsWith("CREATE TABLE"))!;
      expect(table, t).not.toMatch(/REFERENCES "user"/);
      const indexes = of(sharded, t).filter((x) => x.startsWith("CREATE"));
      if (t === "member" || t === "invitation") expect(indexes.filter((x) => x.includes("INDEX")).length, t).toBeGreaterThan(0);
      for (const i of indexes.filter((x) => x.includes("INDEX"))) expect(i, t).toMatch(/_s" ON/);
    }
    expect(of(sharded, "member").find((x) => x.startsWith("CREATE TABLE"))).toMatch(/REFERENCES "organization"/);
    const others = (list: string[]) => list.filter((x) => !["member", "teamMember", "invitation", "ssoProvider"].some((t) => x.includes(`ON "${t}"`) || x.startsWith(`CREATE TABLE IF NOT EXISTS "${t}"`)));
    expect(others(sharded)).toEqual(others(plain));
  });

  it("an N = 1 database booted as an Auth shard fails closed: AuthMigrationError naming c7 and #332, nothing changed (D-85 answer 5)", async () => {
    const options = await optionsOf();
    const sql = db();
    migrate(sql, options);
    const before = ddlOf(sql);
    const e = (() => {
      try {
        migrate(sql, options, { shards: true });
        return null;
      } catch (x) {
        return x;
      }
    })();
    expect(e).toBeInstanceOf(AuthMigrationError);
    expect((e as AuthMigrationError).message).toMatch(/member: foreign keys changed .*`ember auth shards enable` \(#217 c7, #332\)/);
    expect((e as AuthMigrationError).problems.filter((p) => p.includes("#332")).map((p) => p.split(":")[0]).sort()).toEqual(["invitation", "member", "ssoProvider", "teamMember"]);
    expect(ddlOf(sql)).toEqual(before);
  });

  it("an Auth shard's database migrates again without a problem", async () => {
    const options = await optionsOf();
    const sql = db();
    migrate(sql, options, { shards: true });
    expect(planMigration(sql, options, { shards: true }).problems).toEqual([]);
  });
});

