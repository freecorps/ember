/**
 * Whose rows an Auth command may write (#235 slice 3, docs/design/auth-commands.md §7), at one Auth DO and at N = 4 with
 * the organizations X and Y and their users on different shards. Every operation of §7.3's table has a case that is
 * applied and one that is refused; what is refused is refused without a trace of the other tenant: the same answer as for
 * a row that does not exist. Then the whole path, from a mutation on the organization's own shard. Synthetic data only.
 */
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getOrgAdapter } from "better-auth/plugins/organization";
import { membershipKey } from "../../src/command-teams.ts";
import { COMMAND_MODELS, type AuthCommandIn, type AuthCommandOut } from "../../src/commands.ts";
import { randomAlnum, shardOf, taggedRandom } from "../../src/routing.ts";
import type { AuthRpc } from "../../src/worker.ts";
import { ORIGIN } from "./auth.config.ts";
import { rnd, sendCommandsTo } from "./helpers.ts";
import { by, type Data, MAIN, now, type Row, type Tenant, tenantWorld } from "./tenant-world.ts";
import { CMD_SHARDS, cmdShardName, tenantCommands, tenantFour, tenantHooks, tenantOne, type CommandsHost } from "./worker.ts";

/** One field an organization may set, per model of its tier. */
const SETS: Record<string, Data> = { organization: { name: "Renamed" }, member: { role: "admin" }, invitation: { status: "canceled" }, team: { name: "Renamed" }, teamMember: { createdAt: 1_000 }, organizationRole: { role: "Renamed" }, subscription: { seats: 7 } };

afterEach(() => {
  tenantHooks.on = undefined;
  tenantHooks.down = undefined;
  for (const k of Object.keys(tenantCommands)) delete tenantCommands[k as keyof typeof tenantCommands];
  vi.restoreAllMocks();
});

describe.each([1, CMD_SHARDS])("N = %i", (N) => {
  const { stub, at, on, idOn, to, update, remove, rowOf, answer, code, applied, make, rowsOf, session, userOn, tenant } = tenantWorld(N);
  let X: Tenant;
  let Y: Tenant;
  // X on shard 1 with its user on 2, Y on shard 3 with its user on 0: the member read crosses shards.
  beforeEach(async () => void ([X, Y] = await Promise.all([tenant(1, 2), tenant(3, 0)])));

  describe("an organization's shard", () => {
    const SET = SETS;
    const rowId = (t: Tenant, model: string) => (model === "organization" ? t.id : t[model as "member"]);

    it.each(Object.keys(SET))("%s update: its own row; another organization's is NotFound, exactly as a missing one, and unchanged", async (model) => {
      applied(await update(X.from, model, rowId(X, model), SET[model]!), SET[model]!);
      const before = await rowOf(model, rowId(Y, model));
      const other = await update(X.from, model, rowId(Y, model), SET[model]!);
      expect(code(other)).toBe("NotFound");
      expect(answer(other)).toEqual(answer(await update(X.from, model, idOn(3), SET[model]!)));
      expect(await rowOf(model, rowId(Y, model))).toEqual(before);
    });

    it.each(["organization", "member", "invitation", "team", "teamMember", "organizationRole"])("%s delete: the same", async (model) => {
      const other = await remove(X.from, model, rowId(Y, model));
      expect(code(other)).toBe("NotFound");
      expect(answer(other)).toEqual(answer(await remove(X.from, model, idOn(3))));
      expect(await rowOf(model, rowId(Y, model))).toBeDefined();
      applied(await remove(X.from, model, rowId(X, model)));
      expect(await rowOf(model, rowId(X, model))).toBeUndefined();
    });

    it.each(["member", "invitation", "team", "teamMember", "organizationRole"])("%s create: in its own organization; in another's CommandRefused", async (model) => {
      const user = await userOn(2);
      const data = (t: Tenant): Data => ({
        member: rowsOf.member(t.id, user), team: rowsOf.team(t.id), teamMember: { teamId: t.team, userId: user, createdAt: now() },
        invitation: { organizationId: t.id, email: `tenant-${rnd()}@example.test`, role: "member", status: "pending", expiresAt: now() + 60_000, inviterId: user, createdAt: now() },
        organizationRole: { organizationId: t.id, role: "viewer", permission: "{}", createdAt: now() },
      })[model]!;
      const create = (t: Tenant, d = data(t)) => { const id = idOn(at(t.id)); return to(at(t.id), X.from, model, "create", [], { id, ...d }).then((a) => ({ id, a })); };
      const [own, other] = [await create(X), await create(Y)];
      applied(own.a, { id: own.id });
      expect(code(other.a)).toBe("CommandRefused");
      expect(await rowOf(model, other.id)).toBeUndefined();
      if (model !== "teamMember") return;
      // A team of another organization and one that does not exist: the same answer.
      const missing = await create(Y, { ...data(Y), teamId: idOn(3) });
      expect(answer(missing.a)).toEqual(answer(other.a));
    });

    it.each([["member", "organizationId"], ["invitation", "organizationId"], ["team", "organizationId"], ["organizationRole", "organizationId"], ["teamMember", "teamId"], ["subscription", "referenceId"]])("%s: never moved to another organization (%s)", async (model, field) => {
      const before = await rowOf(model, rowId(X, model));
      for (const to of [model === "teamMember" ? Y.team : Y.id, null]) expect(code(await update(X.from, model, rowId(X, model), { [field]: to }))).toBe("CommandRefused");
      expect(await rowOf(model, rowId(X, model))).toEqual(before);
    });

    it("a member's user never changes, by the command or by a hook of the app", async () => {
      const other = await userOn(1);
      const before = [await rowOf("member", X.member), await rowOf("teamMember", X.teamMember)];
      expect(code(await update(X.from, "member", X.member, { userId: other }))).toBe("CommandRefused");
      expect(code(await update(X.from, "member", X.member, { role: "admin", userId: other }))).toBe("CommandRefused");
      tenantHooks.on = (model) => (["member", "teamMember"].includes(model) ? { data: { userId: other } } : undefined);
      // At N = 4 the user's own shard has no reference for it: refused a step before, by the router.
      expect(code(await update(X.from, "member", X.member, { role: "admin" }))).toBe(N === 1 ? "CommandRefused" : "CommandNotRoutable");
      expect(code(await to(at(X.id), X.from, "member", "create", [], { id: idOn(1), ...rowsOf.member(X.id, await userOn(1)) }))).toBe("CommandRefused");
      // A team membership: whoever sends it.
      for (const source of [X.from, MAIN]) expect(code(await update(source, "teamMember", X.teamMember, { createdAt: 5 }))).toBe(N === 1 ? "CommandRefused" : "CommandNotRoutable");
      expect([await rowOf("member", X.member), await rowOf("teamMember", X.teamMember)]).toEqual(before);
    });

    it.each([["member", "organizationId"], ["invitation", "organizationId"], ["team", "organizationId"], ["organizationRole", "organizationId"], ["teamMember", "teamId"]])("%s deleteMany by %s: its own rows; another's count 0, as none", async (model, field) => {
      const owner = (t: Tenant) => (model === "teamMember" ? t.team : t.id);
      const many = (id: string) => to(at(id), X.from, model, "deleteMany", by(field, id));
      expect(answer(await many(owner(Y)))).toEqual({ ok: true, result: { count: 0 } });
      expect(answer(await many(idOn(3)))).toEqual({ ok: true, result: { count: 0 } });
      expect(await rowOf(model, rowId(Y, model))).toBeDefined();
      applied(await many(owner(X)), { count: 1 });
    });

    it("no slug, no Stripe id, no field the schema keeps from input", async () => {
      const refused = [
        ["organization", X.id, { slug: "taken" }], ["organization", X.id, { stripeCustomerId: "cus_other" }], ["member", X.member, { seat: 3 }], ["team", X.team, { memberCount: 9 }], ["teamMember", X.teamMember, { membershipKey: "k" }],
        ["subscription", X.subscription, { stripeCustomerId: "cus_other" }], ["subscription", X.subscription, { stripeSubscriptionId: "sub_other" }], ["subscription", X.subscription, { stripeScheduleId: "sched" }], ["subscription", X.subscription, { status: "active" }],
      ] as const;
      for (const [model, id, data] of refused) {
        const before = await rowOf(model, id);
        // With an allowed field beside it, nothing is written either.
        expect([model, data, code(await update(X.from, model, id, { ...SET[model], ...data }))]).toEqual([model, data, "CommandRefused"]);
        expect(await rowOf(model, id)).toEqual(before);
      }
      applied(await update(MAIN, "organization", X.id, { stripeCustomerId: `cus_${rnd()}`, slug: `tenant-${rnd()}` }));
      applied(await update(MAIN, "subscription", X.subscription, { stripeCustomerId: `cus_${rnd()}`, status: "canceled" }));
    });

    it("what it never does, on its own rows or not: create users, organizations, sessions, subscriptions; delete a user or a subscription", async () => {
      const k = at(X.id);
      const out = [
        await to(k, X.from, "user", "create", [], { id: idOn(1), name: "x", email: `tenant-${rnd()}@example.test`, emailVerified: false }),
        await to(k, X.from, "organization", "create", [], { id: idOn(1), name: "x", slug: `tenant-${rnd()}`, createdAt: now() }),
        await to(at(X.user), X.from, "session", "create", [], { id: idOn(2), userId: X.user, token: "t", expiresAt: now() + 1000 }),
        await to(k, X.from, "subscription", "create", [], { id: idOn(1), plan: "pro", referenceId: X.id }),
        await remove(X.from, "subscription", X.subscription),
        await to(k, X.from, "subscription", "deleteMany", by("referenceId", X.id)),
        await remove(X.from, "user", X.user),
        await update(X.from, "account", idOn(1), { password: "x" }),
      ];
      expect(out.map(code)).toEqual(out.map(() => "CommandRefused"));
    });

    it("sessions: deletes and clears the ones active in it, never sets one, never sees the token or the device", async () => {
      const set = (id: string, data: Data) => update(X.from, "session", id, data);
      for (const data of [{ activeOrganizationId: Y.id }, { activeOrganizationId: X.id }, { activeTeamId: X.team }, { expiresAt: now() + 1e9 }, { token: "t" }, { userId: Y.user }]) expect([data, code(await set(X.session, data))]).toEqual([data, "CommandRefused"]);
      // Another organization's session, one with none active, and none at all.
      const idle = await session(X.user, null);
      const others = [Y.session, idle, idOn(0)];
      const answers: unknown[] = [];
      for (const id of others) answers.push(answer(await set(id, { activeOrganizationId: null })), answer(await remove(X.from, "session", id)));
      expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
      expect(answers[0]).toMatchObject({ code: "NotFound" });
      expect(await rowOf("session", Y.session)).toMatchObject({ activeOrganizationId: Y.id, activeTeamId: Y.team });

      // Clearing the organization clears its team; the result says nothing of the user's network or device.
      const cleared = await set(X.session, { activeOrganizationId: null });
      applied(cleared, { id: X.session, activeOrganizationId: null, activeTeamId: null });
      expect(Object.keys((cleared as { result: object }).result).sort()).toEqual(["activeOrganizationId", "activeTeamId", "createdAt", "expiresAt", "id", "updatedAt", "userId"]);

      // `deleteMany` of a user's sessions: only those active in X.
      const [a, b] = [await session(X.user, X.id), await session(X.user, Y.id)];
      const many = (user: string) => to(at(user), X.from, "session", "deleteMany", by("userId", user));
      applied(await many(X.user), { count: 1 });
      expect([await rowOf("session", a), !!(await rowOf("session", b)), !!(await rowOf("session", idle))]).toEqual([undefined, true, true]);
      expect(answer(await many(Y.user))).toEqual({ ok: true, result: { count: 0 } });
      // A session active in it may go too.
      const c = await session(X.user, X.id);
      applied(await remove(X.from, "session", c));
    });

    it("no lookup by a field no result shows: a where would tell it, one command at a time", async () => {
      const probe = [{ field: "id", value: X.session }, { field: "token", operator: "starts_with", value: "e" }];
      expect(code(await to(at(X.user), X.from, "session", "delete", probe))).toBe("CommandRefused");
      expect(code(await to(at(X.user), X.from, "session", "delete", [{ field: "id", value: X.session }, { field: "ipAddress", value: "192.0.2.7" }]))).toBe("CommandRefused");
      // Nor a user's shard by a field hidden from everyone, on its own rows.
      tenantCommands.userShard = "user";
      expect(code(await to(at(X.user), `user:${X.user}`, "session", "delete", probe))).toBe("CommandRefused");
      expect(code(await to(at(X.user), `user:${X.user}`, "user", "update", [{ field: "id", value: X.user }, { field: "vault", operator: "starts_with", value: "a" }], { name: "x" }))).toBe("CommandRefused");
      // Nor a system source (contracts.md): the answer would tell the value of a field it never gets.
      for (const op of ["update", "delete"]) expect(code(await to(at(X.user), MAIN, "session", op, probe, op === "update" ? { activeTeamId: null } : {}))).toBe("CommandRefused");
      expect(await rowOf("session", X.session)).toBeDefined();
    });

    it("its members' user rows only with orgMemberUsers: not a stranger's, nor a removed member's", async () => {
      const rename = (id: string) => update(X.from, "user", id, { name: "By its organization" });
      expect(code(await rename(X.user))).toBe("CommandRefused");
      // Without the option a user that exists and one that does not get one answer.
      expect(answer(await rename(X.user))).toEqual(answer(await rename(idOn(2))));

      tenantCommands.orgMemberUsers = true;
      // Neither changed, nor probed for one that is taken.
      expect(code(await update(X.from, "user", X.user, { username: "someone_else" }))).toBe("CommandRefused");
      const done = await rename(X.user);
      applied(done, { id: X.user, name: "By its organization" });
      // What Better Auth shows an organization of its members, not the rest of their account.
      expect(Object.keys((done as { result: object }).result).filter((k) => !["id", "name", "email", "image", "emailVerified", "createdAt", "updatedAt"].includes(k))).toEqual([]);
      const stranger = await rename(Y.user);
      expect(code(stranger)).toBe("NotFound");
      expect(answer(stranger)).toEqual(answer(await rename(idOn(0))));
      expect(await rowOf("user", Y.user)).toMatchObject({ name: "Synthetic" });
      expect(code(await to(at(X.user), X.from, "user", "update", [{ field: "id", value: X.user }, { field: "stripeCustomerId", value: "cus" }], { name: "x" }))).toBe("CommandRefused");
      expect(code(await remove(X.from, "user", X.user))).toBe("CommandRefused");

      applied(await remove(X.from, "member", X.member));
      expect(answer(await rename(X.user))).toEqual(answer(stranger));
      // The option's documented consequence (§7.1): it can make anyone a member, then write their row.
      applied(await to(at(X.id), X.from, "member", "create", [], { id: idOn(1), ...rowsOf.member(X.id, Y.user) }));
      applied(await rename(Y.user));
    });
  });

  describe("an organization's people, once each (#585)", () => {
    const create = (model: string, data: Data, source = X.from) => { const id = idOn(at(X.id)); return to(at(X.id), source, model, "create", [], { id, ...data }).then((a) => ({ id, a })); };
    const invite = (email: string, more: Data = {}): Data => ({ organizationId: X.id, email, role: "member", status: "pending", expiresAt: now() + 60_000, inviterId: X.user, createdAt: now(), ...more });
    const count = async (model: string, field: string, value: string) => (await on(at(X.id), `SELECT "id" FROM "${model}" WHERE "organizationId" = ? AND "${field}" = ?`, X.id, value)).length;

    it("a user's second member row is a Conflict, whoever asks and however close; removed, they are added again", async () => {
      const user = await userOn(2);
      const answers = await Promise.all([X.from, MAIN, X.from].map((source) => create("member", rowsOf.member(X.id, user), source)));
      const refused = (a: AuthCommandOut) => "error" in a;
      expect(answers.filter(({ a }) => refused(a)).map(({ a }) => code(a))).toEqual(["Conflict", "Conflict"]);
      expect(await count("member", "userId", user)).toBe(1);
      const first = answers.find(({ a }) => !refused(a))!;
      applied(await remove(X.from, "member", first.id));
      applied((await create("member", rowsOf.member(X.id, user))).a);
      expect(await count("member", "userId", user)).toBe(1);
      // The same user in another organization is another member.
      applied(await to(at(Y.id), Y.from, "member", "create", [], { id: idOn(at(Y.id)), ...rowsOf.member(Y.id, user) }));
    });

    it("nor is a row moved onto another member's, by a system source; rows doubled before this keep their other updates", async () => {
      const user = await userOn(at(X.user));
      const other = await create("member", rowsOf.member(X.id, user));
      applied(other.a);
      expect(code(await update(MAIN, "member", other.id, { userId: X.user }))).toBe("Conflict");
      expect((await rowOf("member", other.id))!.userId).toBe(user);
      const twin = idOn(at(X.id));
      await on(at(X.id), `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") SELECT ?, "organizationId", "userId", "role", "createdAt" FROM "member" WHERE "id" = ?`, twin, X.member);
      applied(await update(X.from, "member", twin, { role: "admin" }));
      applied(await update(MAIN, "member", twin, { userId: X.user, role: "member" }));
    });

    it("an address has one open invitation to an organization, in lower case as Better Auth looks it up; a closed or expired one does not count", async () => {
      const email = `Tenant-${rnd()}@Example.test`;
      const lower = email.toLowerCase();
      const first = await create("invitation", invite(email));
      applied(first.a);
      expect((await rowOf("invitation", first.id))!.email).toBe(lower);
      for (const [source, address] of [[X.from, lower], [MAIN, email.toUpperCase()]] as const) expect(code((await create("invitation", invite(address), source)).a)).toBe("Conflict");
      // Closed ones, beside it and in its place.
      const closed = await create("invitation", invite(email, { status: "canceled" }));
      applied(closed.a);
      expect(code(await update(X.from, "invitation", closed.id, { status: "pending" }))).toBe("Conflict");
      applied(await update(X.from, "invitation", first.id, { status: "canceled" }));
      applied(await update(X.from, "invitation", closed.id, { status: "pending" }));
      await on(at(X.id), `UPDATE "invitation" SET "expiresAt" = ? WHERE "id" = ?`, new Date(now() - 1_000).toISOString(), closed.id);
      applied((await create("invitation", invite(email))).a);
      expect(await count("invitation", "email", lower)).toBe(3);
      applied(await to(at(Y.id), Y.from, "invitation", "create", [], { id: idOn(at(Y.id)), ...invite(email, { organizationId: Y.id, inviterId: Y.user }) }));
      // One that leaves its status out has the plugin's: pending.
      const { status: _status, ...bare } = invite(`tenant-${rnd()}@example.test`);
      applied((await create("invitation", bare)).a);
      expect(code((await create("invitation", bare)).a)).toBe("Conflict");
    });

    /** An open invitation stored with capitals, as an app's hook or an import may leave it. */
    const capitals = async (email = `Tenant-${rnd()}@Example.Test`) => {
      const { id, a } = await create("invitation", invite(email));
      applied(a);
      await on(at(X.id), `UPDATE "invitation" SET "email" = ? WHERE "id" = ?`, email, id);
      return { id, email };
    };
    const auth = N === 1 ? tenantOne : tenantFour;
    const post = (path: string, body: Data, cookie = "", ip = "192.0.2.1") => auth.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": ip, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }), env as never) as Promise<Response>;

    /** Each from an address of its own: sign-ups are limited per address. */
    let ips = 1;
    const signedUp = async (email: string) => {
      const up = await post("/sign-up/email", { email, password: "password-1234", name: "Synthetic" }, "", `198.51.100.${++ips}`);
      expect(up.status, await up.clone().text()).toBe(200);
      return { user: ((await up.json()) as { user: { id: string } }).user, cookie: up.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
    };

    it("an update or a delete by an address with closed and expired invitations takes the open one, which is then not accepted", async () => {
      const email = `Tenant-${rnd()}@Example.Test`;
      const lower = email.toLowerCase();
      const { user, cookie } = await signedUp(email);
      const accept = async (id: string) => (await post("/organization/accept-invitation", { invitationId: id }, cookie)).status;
      const expire = (id: string) => on(at(X.id), `UPDATE "invitation" SET "expiresAt" = ? WHERE "id" = ?`, new Date(now() - 1_000).toISOString(), id);
      const add = async (more?: Data) => { const { id, a } = await create("invitation", invite(lower, more)); applied(a); return id; };
      // The older row, the open one's address as stored, and what the command names besides the address.
      const histories: Array<[string, () => Promise<string>, () => Promise<{ id: string }>, Data]> = [
        ["canceled, then open", () => add({ status: "canceled" }), async () => ({ id: await add() }), {}],
        ["expired, then open", async () => { const id = await add(); await expire(id); return id; }, async () => ({ id: await add() }), {}],
        ["expired, then open, named by its status", async () => { const id = await add(); await expire(id); return id; }, async () => ({ id: await add() }), { status: "pending" }],
        ["canceled in lower case, then open with capitals", () => add({ status: "canceled" }), () => capitals(email), {}],
      ];
      for (const [name, older, newer, more] of histories) {
        for (const op of ["update", "delete"] as const) {
          const [old, { id }] = [await older(), await newer()];
          const where = [...by("organizationId", X.id), ...by("email", email), ...Object.entries(more).flatMap(([f, x]) => by(f, x))];
          applied(await to(at(X.id), X.from, "invitation", op, where, op === "update" ? { status: "canceled" } : {}));
          expect([op === "update" ? (await rowOf("invitation", id))!.status : await rowOf("invitation", id), await accept(id)], `${op}: ${name}`).toEqual([op === "update" ? "canceled" : undefined, 400]);
          expect(await rowOf("invitation", old), `${op}: ${name}`).toBeDefined();
          applied(await to(at(X.id), X.from, "invitation", "deleteMany", [...by("organizationId", X.id), { field: "email", operator: "in", value: [email] }]));
        }
      }
      // Two open ones from before: one command cancels one. Alone, a closed one is still found.
      const [one, two] = [await capitals(email), await capitals(`Tenant-${rnd()}@Example.Test`)];
      await on(at(X.id), `UPDATE "invitation" SET "email" = ? WHERE "id" = ?`, email, two.id);
      const byAddress = [...by("organizationId", X.id), ...by("email", email)];
      for (const id of [one.id, two.id, one.id]) applied(await to(at(X.id), X.from, "invitation", "update", byAddress, { status: "canceled" }), { id });
      expect(await count("member", "userId", user.id)).toBe(0);
    });

    it("a deleteMany by a part of an address compares what it is given; one by what it is not spares both spellings", async () => {
      const [kept, tag] = [await create("invitation", invite(`tenant-${rnd()}@example.test`)), `Part${rnd()}`];
      const low = await create("invitation", invite(`${tag}@example.test`));
      for (const { a } of [kept, low]) applied(a);
      const many = (operator: string, value: unknown, id: string) => to(at(X.id), X.from, "invitation", "deleteMany", [...by("organizationId", X.id), ...by("id", id), { field: "email", operator, value }]);
      for (const [operator, value] of [["starts_with", tag], ["contains", tag], ["ends_with", `${tag}@example.test`]] as const) applied(await many(operator, value, low.id), { count: 0 });
      applied(await many("starts_with", tag.toLowerCase(), low.id), { count: 1 });
      // Everyone but an address, written with capitals: the row a command wrote, in lower case, and one stored so.
      const { id: big, email } = await capitals();
      const [spared, other] = [String((await rowOf("invitation", kept.id))!.email).toUpperCase(), await create("invitation", invite(`tenant-${rnd()}@example.test`))];
      applied(other.a);
      for (const [operator, value] of [["ne", spared], ["not_in", [spared]]] as const) applied(await many(operator, value, kept.id), { count: 0 });
      for (const [operator, value] of [["ne", email], ["not_in", [spared, email]]] as const) applied(await many(operator, value, big), { count: 0 });
      applied(await many("not_in", [spared, email], other.id), { count: 1 });
    });

    it("somebody added and invited by command, in either order, is one member: the accept is refused (#596)", async () => {
      for (const order of ["invited first", "added first"]) {
        let who = await signedUp(`tenant-${rnd()}@example.test`);
        while (N > 1 && at(who.user.id) === at(X.id)) who = await signedUp(`tenant-${rnd()}@example.test`); // homed elsewhere
        const email = String((await rowOf("user", who.user.id))!.email);
        const accept = async (id: string) => {
          const r = await post("/organization/accept-invitation", { invitationId: id }, who.cookie);
          return [r.status, ((await r.json()) as { code?: string }).code, await count("member", "userId", who.user.id)];
        };
        const add = async () => { const { id, a } = await create("member", rowsOf.member(X.id, who.user.id)); applied(a); return id; };
        const added = order === "added first" ? await add() : null;
        const { id, a } = await create("invitation", invite(email));
        applied(a);
        const member = added ?? (await add());
        expect(await accept(id), order).toEqual([400, "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION", 1]);
        expect((await rowOf("invitation", id))!.status, order).toBe("pending");
        // Removed, and invited again: a member once more.
        applied(await to(at(X.id), X.from, "member", "delete", by("id", member)));
        applied(await update(X.from, "invitation", id, { status: "canceled" }));
        const next = await create("invitation", invite(email));
        applied(next.a);
        expect(await accept(next.id), order).toEqual([200, undefined, 1]);
      }
    });

    it("an invitation stored with capitals is canceled by that address, and then not accepted", async () => {
      const byAddress = (email: string) => [...by("organizationId", X.id), ...by("email", email)];
      const cancels: Array<(email: string) => Promise<AuthCommandOut>> = [
        (email) => to(at(X.id), X.from, "invitation", "deleteMany", byAddress(email)),
        (email) => to(at(X.id), X.from, "invitation", "update", byAddress(email), { status: "canceled" }),
        (email) => to(at(X.id), MAIN, "invitation", "delete", byAddress(email)),
      ];
      const { email } = await capitals();
      applied(await cancels[0]!(email), { count: 1 });
      const { user, cookie } = await signedUp(email);
      // Better Auth's own accept, after each of them; then of an invitation that nobody canceled.
      for (const cancel of [...cancels, undefined]) {
        const { id } = await capitals(email);
        if (cancel) applied(await cancel(email));
        const accepted = await post("/organization/accept-invitation", { invitationId: id }, cookie);
        expect([accepted.status, await count("member", "userId", user.id)], await accepted.text()).toEqual(cancel ? [400, 0] : [200, 1]);
      }
    });

    it("an invitation stored with capitals is the same address: a second one is a Conflict, and its own updates go through", async () => {
      const { id, email } = await capitals();
      for (const address of [email, email.toLowerCase(), email.toUpperCase()]) expect(code((await create("invitation", invite(address))).a)).toBe("Conflict");
      const other = await create("invitation", invite(`tenant-${rnd()}@example.test`));
      applied(other.a);
      expect(code(await update(MAIN, "invitation", other.id, { email }))).toBe("Conflict");
      applied(await update(MAIN, "invitation", id, { email, role: "admin" }));
      expect(await rowOf("invitation", id)).toMatchObject({ email: email.toLowerCase(), role: "admin" });
      // Two of them doubled before this: each keeps its other updates.
      for (const twin of [id, other.id]) await on(at(X.id), `UPDATE "invitation" SET "email" = ? WHERE "id" = ?`, email, twin);
      applied(await update(X.from, "invitation", id, { role: "member" }));
      applied(await update(X.from, "invitation", other.id, { role: "admin", email }));
    });

    it("what a hook makes of the row is what counts: its user, its address, in lower case", async () => {
      const [user, email] = [await userOn(at(X.user)), `Tenant-${rnd()}@Example.Test`];
      const other = await create("member", rowsOf.member(X.id, user));
      const [open, second] = [await create("invitation", invite(email)), await create("invitation", invite(`tenant-${rnd()}@example.test`))];
      for (const { a } of [other, open, second]) applied(a);
      tenantHooks.on = (model, op) => (op === "delete" ? undefined : model === "member" ? { data: { userId: X.user } } : model === "invitation" ? { data: { email } } : undefined);
      expect(code((await create("member", rowsOf.member(X.id, await userOn(at(X.user))))).a)).toBe("Conflict");
      expect(code((await create("invitation", invite(`tenant-${rnd()}@example.test`))).a)).toBe("Conflict");
      expect(code(await update(MAIN, "member", other.id, { role: "admin" }))).toBe("Conflict");
      expect(code(await update(X.from, "invitation", second.id, { role: "admin" }))).toBe("Conflict");
      applied(await remove(X.from, "invitation", open.id));
      applied(await update(X.from, "invitation", second.id, { role: "admin" }));
      expect((await rowOf("invitation", second.id))!.email).toBe(email.toLowerCase());
    });
  });

  describe("a team's memberships keep what Better Auth keeps beside them", () => {
    const seats = async (t: string) => Number((await rowOf("team", t))!.memberCount);
    const add = (t: string, user: string, source = X.from) => to(at(t), source, "teamMember", "create", [], { id: idOn(at(t)), teamId: t, userId: user, createdAt: now() });

    it("never moved, by any source; created once per user and team; the team's count follows every write", async () => {
      const [team, user] = [await make("team", X.id, rowsOf.team(X.id)), await userOn(2)];
      for (const source of [X.from, MAIN]) for (const data of [{ teamId: team }, { userId: user }]) expect([source, code(await update(source, "teamMember", X.teamMember, data))]).toEqual([source, "CommandRefused"]);
      expect(await seats(X.team)).toBe(1);
      const first = await add(team, user);
      applied(first);
      for (const source of [X.from, MAIN]) expect(code(await add(team, user, source))).toBe("Conflict");
      // A row of before, with no key: still the pair's only one.
      await on(at(team), `UPDATE "teamMember" SET "membershipKey" = NULL WHERE "teamId" = ?`, team);
      expect(code(await add(team, user))).toBe("Conflict");
      applied(await add(team, X.user));
      expect(await seats(team)).toBe(2);
      applied(await remove(X.from, "teamMember", (first as { result: { id: string } }).result.id));
      expect(await seats(team)).toBe(1);
      applied(await to(at(team), X.from, "teamMember", "deleteMany", by("teamId", team)), { count: 1 });
      expect([await seats(team), await seats(X.team)]).toEqual([0, 1]);
    });

    if (N === 1) {
      it("so the plugin's own calls hold: its key, its limit after a delete, and a member added back", async () => {
        const team = await make("team", X.id, rowsOf.team(X.id));
        const [a, b, c] = [await userOn(0), await userOn(0), await userOn(0)];
        /** Better Auth's add under a limit of 2 members per team. */
        const plugin = (userId: string) =>
          runInDurableObject(stub(0), async (i) => (await getOrgAdapter((await (i as unknown as { auth: { $context: Promise<never> } }).auth.$context) as never, { teams: { enabled: true } } as never).addTeamMemberWithLimit({ teamId: team, userId, maximumMembersPerTeam: 2 })).status);
        const key = async (userId: string) => (await on(0, `SELECT "membershipKey" FROM "teamMember" WHERE "teamId" = ? AND "userId" = ?`, team, userId))[0]?.membershipKey;
        expect(await plugin(a)).toBe("added");
        expect(await key(a)).toBe(await membershipKey(team, a));
        applied(await add(team, b));
        expect(await key(b)).toBe(await membershipKey(team, b));
        expect(await plugin(c)).toBe("limitReached");
        applied(await to(0, X.from, "teamMember", "deleteMany", [...by("teamId", team), ...by("userId", a)]), { count: 1 });
        expect(await plugin(c)).toBe("added");
        // Every team of a user, by a system source.
        applied(await to(0, MAIN, "teamMember", "deleteMany", by("userId", c)), { count: 1 });
        expect(await plugin(a)).toBe("added");
        expect(await on(0, `SELECT "userId" FROM "teamMember" WHERE "teamId" = ? ORDER BY "userId"`, team)).toEqual([a, b].sort().map((userId) => ({ userId })));
      });
    }
  });

  describe("a user's shard", () => {
    const me = () => `user:${X.user}`;
    beforeEach(() => void (tenantCommands.userShard = "user"));

    it("its own profile, but not what identifies, restricts or bills it; no other user's row", async () => {
      applied(await update(me(), "user", X.user, { name: "Mine", locale: "pt-BR" }), { name: "Mine", locale: "pt-BR" });
      const before = await rowOf("user", X.user);
      const never: Data[] = [{ email: "a@example.test" }, { emailVerified: true }, { phoneNumber: "+15550100" }, { phoneNumberVerified: true }, { role: "admin" }, { banned: false }, { banReason: "x" }, { banExpires: null }, { stripeCustomerId: "cus" }, { username: "someone_else" }, { tier: "gold" }];
      for (const data of never) expect([data, code(await update(me(), "user", X.user, { name: "x", ...data }))]).toEqual([data, "CommandRefused"]);
      expect(await rowOf("user", X.user)).toEqual(before);
      const other = await update(me(), "user", Y.user, { name: "Theirs" });
      expect(code(other)).toBe("NotFound");
      expect(answer(other)).toEqual(answer(await update(me(), "user", idOn(0), { name: "Theirs" })));
      expect(await rowOf("user", Y.user)).toMatchObject({ name: "Synthetic" });
      expect(code(await remove(me(), "user", X.user))).toBe("CommandRefused");
      const name = `tenant_${rnd()}`.toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 30);
      applied(await update(MAIN, "user", X.user, { role: "admin", tier: "gold", phoneNumber: `+1555${Date.now()}`, username: name }));
      // The username's plugin never derives it from the display name of an update.
      applied(await update(me(), "user", X.user, { displayUsername: "Someone Else" }), { displayUsername: "Someone Else" });
      expect(await rowOf("user", X.user)).toMatchObject({ username: name });
    });

    it("its own sessions; no other user's, and nothing of an organization", async () => {
      const other = await remove(me(), "session", Y.session);
      expect(answer(other)).toEqual(answer(await remove(me(), "session", idOn(0))));
      expect(code(other)).toBe("NotFound");
      expect(answer(await to(at(Y.user), me(), "session", "deleteMany", by("userId", Y.user)))).toEqual({ ok: true, result: { count: 0 } });
      expect(await rowOf("session", Y.session)).toBeDefined();
      expect(code(await update(me(), "session", X.session, { expiresAt: now() + 1e9 }))).toBe("CommandRefused");
      const second = await session(X.user, null);
      applied(await remove(me(), "session", second));
      applied(await to(at(X.user), me(), "session", "deleteMany", by("userId", X.user)), { count: 1 });
      for (const model of ["organization", "member", "invitation", "team", "teamMember", "organizationRole", "subscription"]) {
        const id = model === "organization" ? X.id : X[model as "member"];
        expect([model, code(await update(me(), model, id, { name: "x" })), code(await remove(me(), model, id))]).toEqual([model, "CommandRefused", "CommandRefused"]);
      }
    });
  });

  describe("a session's active organization and team pass set-active's checks", () => {
    const sources = () => [MAIN, `user:${X.user}`];
    beforeEach(() => void (tenantCommands.userShard = "user"));

    it("only where the user is a member, and only a team of that organization with the user in it", async () => {
      const [open, foreign] = [await make("team", X.id, rowsOf.team(X.id)), Y.team];
      // In Y's team too: with X active, it is still not a team of X.
      await make("teamMember", Y.team, { teamId: Y.team, userId: X.user, createdAt: now() });
      for (const source of sources()) {
        const id = await session(X.user, null);
        const set = (data: Data) => update(source, "session", id, data);
        const no = [{ activeOrganizationId: Y.id }, { activeOrganizationId: idOn(1) }, { activeOrganizationId: "" }, { activeTeamId: X.team }, { activeOrganizationId: X.id, activeTeamId: foreign }, { activeOrganizationId: X.id, activeTeamId: open }, { activeOrganizationId: X.id, activeTeamId: idOn(1) }, { activeOrganizationId: null, activeTeamId: X.team }];
        const answers: unknown[] = [];
        for (const data of no) answers.push(answer(await set(data)));
        // One answer: neither an organization's nor a team's existence shows.
        expect(answers).toEqual(no.map(() => answers[0]));
        expect(answers[0]).toMatchObject({ code: "CommandRefused" });
        expect(await rowOf("session", id)).toMatchObject({ activeOrganizationId: null, activeTeamId: null });
        applied(await set({ activeOrganizationId: X.id }), { activeOrganizationId: X.id });
        applied(await set({ activeTeamId: X.team }), { activeOrganizationId: X.id, activeTeamId: X.team });
      }
    });

    it("a member removed, an organization changed: refused, and no team of the old one stays", async () => {
      for (const source of sources()) {
        const Z = idOn(3);
        applied(await to(at(Z), MAIN, "organization", "create", [], { id: Z, name: "Second", slug: `tenant-${rnd()}`, createdAt: now() }));
        const member = await make("member", Z, rowsOf.member(Z, X.user));
        const id = await session(X.user, X.id, X.team);
        applied(await update(source, "session", id, { activeOrganizationId: Z }), { activeOrganizationId: Z, activeTeamId: null });
        applied(await update(source, "session", id, { activeOrganizationId: X.id, activeTeamId: X.team }), { activeTeamId: X.team });
        applied(await remove(MAIN, "member", member));
        expect(code(await update(source, "session", id, { activeOrganizationId: Z }))).toBe("CommandRefused");
        expect(await rowOf("session", id)).toMatchObject({ activeOrganizationId: X.id, activeTeamId: X.team });
      }
    });

    it("clearing: a user's shard clears the team with the organization; global:main only what it names, as before", async () => {
      const [a, b] = [await session(X.user, X.id, X.team), await session(X.user, X.id, X.team)];
      applied(await update(`user:${X.user}`, "session", a, { activeOrganizationId: null }), { activeOrganizationId: null, activeTeamId: null });
      applied(await update(MAIN, "session", b, { activeOrganizationId: null }), { activeOrganizationId: null, activeTeamId: X.team });
    });
  });

  describe("sources", () => {
    it("global:main and the kinds of ember.commands.system write any tenant's rows; a kind of no class writes none", async () => {
      tenantCommands.system = ["ops"];
      for (const source of [MAIN, "ops:nightly"]) for (const t of [X, Y]) applied(await update(source, "member", t.member, { role: source }), { role: source });
      const before = await rowOf("member", X.member);
      // `user` is no kind of the config here; the rest are names, not shards of a class.
      for (const source of [`user:${X.user}`, `room:${X.id}`, "org:", "org", X.id, `ORG:${X.id}`, "global:other", "global", "ops", ` org:${X.id}`]) {
        expect([source, code(await update(source, "member", X.member, { role: "x" }))]).toEqual([source, "CommandRefused"]);
      }
      expect(await rowOf("member", X.member)).toEqual(before);
      // Text ids: nothing on the way to SQLite makes another spelling of an id the same id.
      const [flipped] = [X.id.replace(/[a-z]/i, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()))];
      for (const id of [flipped, `${X.id} `, ` ${X.id}`, `${X.id}\0`, `${X.id}\n`, `${X.id}\uD800`, `${X.id}:`]) {
        expect([id, code(await update(`org:${id}`, "member", X.member, { role: "x" }))]).toEqual([id, "NotFound"]);
      }
      // Nothing in the command says who it is from.
      const forged = await to(at(Y.id), X.from, "member", "update", by("id", Y.member), { role: "x" }, { source: MAIN, org: Y.id, as: "system" } as Partial<AuthCommandIn>);
      expect(code(forged)).toBe("NotFound");
    });

    it("no class creates a session or writes a credential table", async () => {
      Object.assign(tenantCommands, { system: ["ops"], userShard: "user", orgMemberUsers: true });
      for (const source of [MAIN, "ops:x", X.from, `user:${X.user}`]) {
        expect(code(await to(at(X.user), source, "session", "create", [], { id: idOn(2), userId: X.user, token: "t", expiresAt: now() + 1000 }))).toBe("CommandRefused");
        for (const data of [{ token: "t" }, { userId: X.user }]) expect(code(await update(source, "session", X.session, data))).toBe("CommandRefused");
        for (const model of ["account", "verification", "jwks", "passkey", "ssoProvider", "nope"]) expect([model, code(await remove(source, model, idOn(2)))]).toEqual([model, "CommandRefused"]);
      }
    });
  });

  describe("the app's database hooks", () => {
    it("never run for another tenant's row, nor see it", async () => {
      Object.assign(tenantCommands, { userShard: "user", orgMemberUsers: true });
      const ran: string[] = [];
      tenantHooks.on = (model, op) => void ran.push(`${model}.${op}`);
      await update(X.from, "member", Y.member, { role: "x" });
      await remove(X.from, "member", Y.member);
      await to(at(Y.id), X.from, "member", "deleteMany", by("organizationId", Y.id));
      await update(X.from, "user", Y.user, { name: "x" });
      await update(X.from, "session", Y.session, { activeOrganizationId: null });
      await update(`user:${X.user}`, "session", X.session, { activeOrganizationId: Y.id });
      await update(`user:${X.user}`, "user", Y.user, { name: "x" });
      expect(ran).toEqual([]);
      applied(await update(X.from, "member", X.member, { role: "x" }));
      expect(ran).toEqual(["member.update"]);
    });

    it("may change the row's other fields, but not whose row it is", async () => {
      tenantCommands.userShard = "user";
      tenantHooks.on = (model) => (model === "member" ? { data: { seat: 4 } } : undefined);
      applied(await update(X.from, "member", X.member, { role: "x" }), { role: "x", seat: 4 });

      // At N = 4 the router refuses an owner on another shard first: an organization of X's own shard shows this check.
      const Z = idOn(1);
      applied(await to(at(Z), MAIN, "organization", "create", [], { id: Z, name: "Neighbor", slug: `tenant-${rnd()}`, createdAt: now() }));
      const team = await make("team", Z, rowsOf.team(Z));
      const user = await userOn(1);
      const before = [await rowOf("member", X.member), await rowOf("teamMember", X.teamMember), await rowOf("session", X.session)];
      tenantHooks.on = (model) => ({ data: model === "member" ? { organizationId: Z } : model === "teamMember" ? { teamId: team } : { activeOrganizationId: Y.id } });
      const out = [
        await update(X.from, "member", X.member, { role: "y" }),
        await to(at(X.id), X.from, "member", "create", [], { id: idOn(1), ...rowsOf.member(X.id, user) }),
        await update(X.from, "teamMember", X.teamMember, { createdAt: 5 }),
        await update(X.from, "session", X.session, { activeTeamId: null }),
        await update(`user:${X.user}`, "session", X.session, { activeOrganizationId: null }),
        await update(MAIN, "session", X.session, { activeTeamId: X.team }),
      ];
      expect(out.map(code)).toEqual(out.map(() => "CommandRefused"));
      expect([await rowOf("member", X.member), await rowOf("teamMember", X.teamMember), await rowOf("session", X.session)]).toEqual(before);
      expect(await on(at(Z), `SELECT * FROM "member" WHERE "organizationId" = ?`, Z)).toEqual([]);
      // A system source's row may go where its hook sends it, as before these checks.
      applied(await update(MAIN, "member", X.member, { role: "y" }), { organizationId: Z });
    });
  });

  if (N === 1) {
    it("a user no row has is USER_NOT_FOUND, as at N > 1; another missing row stays a ValidationError", async () => {
      const create = (org: string, user: string) => to(0, MAIN, "member", "create", [], { id: idOn(0), ...rowsOf.member(org, user) });
      expect(answer(await create(X.id, "no-such-user"))).toEqual({ code: "USER_NOT_FOUND", message: "User not found" });
      expect(code(await to(0, X.from, "teamMember", "create", [], { id: idOn(0), teamId: X.team, userId: "no-such-user", createdAt: now() }))).toBe("USER_NOT_FOUND");
      expect(code(await update(MAIN, "member", X.member, { userId: "no-such-user" }))).toBe("USER_NOT_FOUND");
      expect(code(await create("no-such-org", X.user))).toBe("ValidationError");
    });

    it("a where that matches several rows is searched in the source's own: another tenant's neither hides one nor shows itself", async () => {
      // Y's rows come first in every table here: X's search must not stop at them.
      const Z = await tenant(1, 2);
      tenantCommands.userShard = "user";
      const email = `tenant-${rnd()}@example.test`;
      for (const t of [Y, Z]) applied(await update(MAIN, "invitation", t.invitation, { email }));
      applied(await to(0, Z.from, "invitation", "update", by("email", email), { status: "canceled" }), { id: Z.invitation });
      const either = (model: "member" | "team" | "organizationRole" | "invitation" | "session") => [{ field: "id", value: Y[model], connector: "OR" }, { field: "id", value: Z[model], connector: "OR" }];
      for (const model of ["member", "team", "organizationRole", "invitation"] as const) applied(await to(0, Z.from, model, "update", either(model), SETS[model]!), { id: Z[model] });
      applied(await to(0, Z.from, "organization", "update", [{ field: "id", value: Y.id, connector: "OR" }, { field: "id", value: Z.id, connector: "OR" }], { name: "Mine" }), { id: Z.id });
      applied(await to(0, `user:${Z.user}`, "session", "update", either("session"), { activeTeamId: null }), { id: Z.session });
      applied(await to(0, Z.from, "session", "delete", either("session")));
      applied(await to(0, `user:${Z.user}`, "user", "update", by("name", "Synthetic"), { name: "Mine" }), { id: Z.user });
      // The tenant's clause is a value of its own: no other clause's value takes its place, whatever their order.
      const crafted = [{ field: "role", value: Y.id, connector: "OR" }, { field: "id", value: "member", connector: "OR" }];
      expect(answer(await to(0, Z.from, "member", "deleteMany", crafted))).toEqual({ ok: true, result: { count: 0 } });
      expect(await rowOf("member", Y.member)).toMatchObject({ role: "member" });
      expect(await rowOf("invitation", Y.invitation)).toMatchObject({ status: "pending" });
      expect(await rowOf("user", Y.user)).toMatchObject({ name: "Synthetic" });
      expect(await rowOf("session", Y.session)).toMatchObject({ activeTeamId: Y.team });

      // Where no column names the organization, the command names one row or one team.
      tenantCommands.orgMemberUsers = true;
      const several = [
        await to(0, Z.from, "teamMember", "update", by("userId", Y.user), { createdAt: 5 }),
        await to(0, Z.from, "teamMember", "delete", [{ field: "id", value: Y.teamMember, connector: "OR" }, { field: "id", value: Z.teamMember, connector: "OR" }]),
        await to(0, Z.from, "teamMember", "deleteMany", by("userId", Z.user)),
        await to(0, Z.from, "user", "update", by("name", "Synthetic"), { name: "x" }),
      ];
      expect(several.map(code)).toEqual(several.map(() => "CommandNotRoutable"));
      applied(await to(0, Z.from, "teamMember", "update", by("teamId", Z.team), { createdAt: 5 }), { id: Z.teamMember });
      expect(code(await to(0, Z.from, "teamMember", "delete", by("teamId", Y.team)))).toBe("NotFound");
      const { email: address } = (await rowOf("user", Z.user)) as { email: string };
      applied(await to(0, Z.from, "user", "update", by("email", address), { name: "By email" }), { id: Z.user });
    });
  }

  if (N > 1) {
    it("the member row is read on the organization's own shard: down, the command waits; it is never decided from a copy", async () => {
      Object.assign(tenantCommands, { userShard: "user", orgMemberUsers: true });
      const c = (model: string, id: string, data: Data): AuthCommandIn => ({ id: crypto.randomUUID().replaceAll("-", ""), model, op: "update", where: by("id", id), data, createdAt: now() });
      const once = async (source: string, x: AuthCommandIn) => ((await (stub(at(X.user)) as unknown as AuthRpc).applyCommands(source, [x])) as AuthCommandOut[])[0]!;
      const [rename, point] = [c("user", X.user, { name: "Waited" }), c("session", await session(X.user, null), { activeOrganizationId: X.id })];
      tenantHooks.down = at(X.id);
      expect(await once(X.from, rename)).toHaveProperty("retry");
      expect(await once(`user:${X.user}`, point)).toHaveProperty("retry");
      expect(await rowOf("user", X.user)).toMatchObject({ name: "Synthetic" });
      tenantHooks.down = undefined;
      applied(await once(X.from, rename), { name: "Waited" });
      // Removed at the organization's shard while the user's home still has the membership in its mirror.
      await on(at(X.id), `DELETE FROM "member" WHERE "id" = ?`, X.member);
      expect(await on(at(X.user), `SELECT "orgId" FROM "_ember_auth_memberships" WHERE "userId" = ?`, X.user)).toEqual([{ orgId: X.id }]);
      expect(code(await once(`user:${X.user}`, point))).toBe("CommandRefused");
      expect(code(await once(X.from, c("user", X.user, { name: "x" })))).toBe("NotFound");
    });

    it("by a directory key: an organization reaches its own row only, and the key's shard says no more than NotFound", async () => {
      const { slug: own } = (await rowOf("organization", X.id)) as { slug: string };
      const { slug: other } = (await rowOf("organization", Y.id)) as { slug: string };
      const bySlug = async (slug: string) => {
        const d = await tenantFour.commands.resolve!(env as never, "slug", slug);
        const c: Partial<AuthCommandIn> = { id: crypto.randomUUID().replaceAll("-", ""), key: { kind: "slug", key: slug } };
        const a = await to(d, X.from, "organization", "update", by("slug", slug), { name: "By slug" }, c);
        return "redirect" in a ? to(a.redirect.holder, X.from, "organization", "update", by("slug", slug), { name: "By slug" }, { ...c, bid: a.redirect.bid }) : a;
      };
      applied(await bySlug(own), { id: X.id, name: "By slug" });
      const [theirs, nobody] = [await bySlug(other), await bySlug(`tenant-${rnd()}`)];
      expect(code(theirs)).toBe("NotFound");
      expect(answer(theirs)).toEqual(answer(nobody));
      expect(await rowOf("organization", Y.id)).toMatchObject({ name: "Synthetic org" });
      // What its class may not do is refused before the key is looked up, whether or not anyone has it.
      const email = async (e: string) => answer(await to(await tenantFour.commands.resolve!(env as never, "email", e), X.from, "user", "update", by("email", e), { name: "x" }, { key: { kind: "email", key: e } }));
      const { email: known } = (await rowOf("user", Y.user)) as { email: string };
      expect(await email(known)).toEqual(await email(`tenant-${rnd()}@example.test`));
    });
  }

  it("removing a member: their teamMember rows of the organization's teams, then the member row, and nothing of theirs stays; other organizations' rows do", async () => {
    // The user is in two teams of X, with another of its members, and in a team of Y.
    const second = await make("team", X.id, rowsOf.team(X.id));
    const other = await userOn(0);
    await make("member", X.id, rowsOf.member(X.id, other));
    for (const u of [X.user, other]) await make("teamMember", second, { teamId: second, userId: u, createdAt: now() });
    await make("member", Y.id, rowsOf.member(Y.id, X.user));
    const inY = await make("teamMember", Y.team, { teamId: Y.team, userId: X.user, createdAt: now() });
    const rows = (t: Tenant, user: string) => on(at(t.id), `SELECT tm."teamId" FROM "teamMember" tm JOIN "team" t ON t."id" = tm."teamId" WHERE t."organizationId" = ? AND tm."userId" = ? ORDER BY tm."teamId"`, t.id, user);
    // The member row alone leaves them there: the user would be back in both teams if added again.
    expect(await rows(X, X.user)).toHaveLength(2);
    for (const teamId of [X.team, second]) applied(await to(at(teamId), X.from, "teamMember", "deleteMany", [...by("teamId", teamId), ...by("userId", X.user)]), { count: 1 });
    applied(await to(at(X.id), X.from, "member", "delete", [...by("id", X.member)]));
    expect([await rows(X, X.user), await rowOf("member", X.member)]).toEqual([[], undefined]);
    expect(await rows(X, other)).toEqual([{ teamId: second }]);
    expect([await rows(Y, X.user), await rowOf("teamMember", inY)]).toMatchObject([[{ teamId: Y.team }], { userId: X.user }]);
    // The teams of another organization are not the source's to empty.
    expect(answer(await to(at(Y.team), X.from, "teamMember", "deleteMany", [...by("teamId", Y.team), ...by("userId", X.user)]))).toEqual({ ok: true, result: { count: 0 } });
    expect(await rows(Y, X.user)).toHaveLength(1);
  });

  it("from a mutation on the organization's own shard, end to end", async () => {
    const source = env.SHARD.get(env.SHARD.idFromName(X.from));
    await sendCommandsTo(X.from, N === 1 ? tenantOne : tenantFour);
    try {
      const commands = [
        { model: "member", op: "update", where: by("id", X.member), data: { role: "admin" } },
        { model: "member", op: "update", where: by("id", Y.member), data: { role: "admin" } },
        { model: "invitation", op: "deleteMany", where: by("organizationId", X.id) },
        { model: "organization", op: "update", where: by("id", X.id), data: { stripeCustomerId: "cus_other" } },
      ];
      const res = await SELF.fetch(`${ORIGIN}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:issue", args: { commands }, shard: X.from }) });
      const { value } = (await res.json()) as { value: { id: string }[] };
      const results = () => runInDurableObject(source, (_i, s) => s.storage.sql.exec(`SELECT * FROM "commandResults"`).toArray().map((r) => JSON.stringify(r)));
      await vi.waitFor(async () => expect(await results()).toHaveLength(4), { timeout: 15_000, interval: 25 });
      const got = await results();
      const of = (i: number) => got.find((r) => r.includes(value[i]!.id))!;
      expect([of(0).includes("admin"), of(1).includes("NotFound"), of(2).includes("count"), of(3).includes("CommandRefused")]).toEqual([true, true, true, true]);
      expect([await rowOf("member", X.member), await rowOf("member", Y.member)]).toMatchObject([{ role: "admin" }, { role: "member" }]);
    } finally {
      await sendCommandsTo(X.from);
    }
  });
});

describe("integer ids (generateId \"serial\"): only the canonical text of one names a tenant", () => {
  const serial = () => env.AUTH_TENANT_SERIAL.get(env.AUTH_TENANT_SERIAL.idFromName("auth"));
  const sql = (q: string, ...args: SqlStorageValue[]) => runInDurableObject(serial(), (_i, s) => s.storage.sql.exec(q, ...args).toArray() as Row[]);
  const send = async (source: string, model: string, id: unknown, data: Data) => {
    const c: AuthCommandIn = { id: crypto.randomUUID().replaceAll("-", ""), model, op: "update", where: by("id", id), data, createdAt: now() };
    const [a] = (await (serial() as unknown as AuthRpc).applyCommands(source, [c])) as AuthCommandOut[];
    return "error" in a! ? a.error.code : a && "ok" in a;
  };
  beforeAll(async () => {
    const d = new Date().toISOString();
    await send(MAIN, "user", "1", { name: "x" });
    for (const u of [7, 8]) await sql(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'Synthetic', ?, 0, ?, ?)`, u, `serial-${u}@example.test`, d, d);
    await sql(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (5, 'Synthetic', 'serial-5', ?)`, d);
    await sql(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (3, 5, 7, 'member', ?)`, d);
    await sql(`INSERT INTO "team" ("id", "name", "organizationId", "memberCount", "createdAt") VALUES (4, 'Synthetic', 5, 1, ?)`, d);
    await sql(`INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt") VALUES (6, 4, 7, ?)`, d);
    await sql(`INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt") VALUES (9, 7, 'serial-token', ?, ?, ?)`, new Date(now() + 3_600_000).toISOString(), d, d);
  });

  it("org:5 and user:7 write their rows; org:05, org:5.0, org: 5, org:0x5 and user:07 are nobody's", async () => {
    tenantCommands.userShard = "user";
    for (const key of ["05", "5.0", " 5", "5 ", "0x5", "5e0", "+5", "0b101"]) {
      expect([key, await send(`org:${key}`, "organization", "5", { name: "Taken" }), await send(`org:${key}`, "member", "3", { role: "owner" })]).toEqual([key, "CommandRefused", "CommandRefused"]);
    }
    expect(await send("user:07", "user", "7", { name: "Taken" })).toBe("CommandRefused");
    expect(await sql(`SELECT "name" FROM "organization" UNION SELECT "name" FROM "user"`)).toEqual([{ name: "Synthetic" }]);
    expect([await send("org:5", "organization", "5", { name: "Mine" }), await send("org:5", "member", "3", { role: "admin" }), await send("user:7", "user", "7", { name: "Mine" })]).toEqual([true, true, true]);
    expect(await send("org:5", "organization", "6", { name: "x" })).toBe("NotFound");
  });

  it("org:5 does not write user 5's subscription, nor user:5 organization 5's: referenceId says neither whose it is", async () => {
    tenantCommands.userShard = "user";
    await sql(`INSERT INTO "subscription" ("id", "plan", "referenceId", "status") VALUES (2, 'pro', '5', 'active')`);
    for (const source of ["org:5", "user:5"]) expect([source, await send(source, "subscription", "2", { seats: 9 })]).toEqual([source, "CommandRefused"]);
    expect(await sql(`SELECT "seats" FROM "subscription" WHERE "id" = 2`)).toEqual([{ seats: null }]);
    expect(await send(MAIN, "subscription", "2", { seats: 9 })).toBe(true);
  });

  it("a session's active organization and team are stored only as the ids of the rows they name", async () => {
    tenantCommands.userShard = "user";
    for (const source of ["user:7", MAIN]) {
      await sql(`UPDATE "session" SET "activeOrganizationId" = NULL, "activeTeamId" = NULL`);
      for (const data of [{ activeOrganizationId: "05" }, { activeOrganizationId: "5.0" }, { activeOrganizationId: " 5" }, { activeOrganizationId: "5", activeTeamId: "04" }]) expect([data, await send(source, "session", "9", data)]).toEqual([data, "CommandRefused"]);
      expect(await send(source, "session", "9", { activeOrganizationId: "5", activeTeamId: "4" })).toBe(true);
      expect(await sql(`SELECT "activeOrganizationId" AS o, "activeTeamId" AS t FROM "session"`)).toEqual([{ o: "5", t: "4" }]);
    }
  });
});

it("an organization's command that meets an Auth DO of the version before waits for the new one, and is not refused for good", async () => {
  const before = { AUTH_TENANT_ONE: env.AUTH_BEFORE_TENANTS };
  let old = true;
  const calls: string[] = [];
  const org = `org:skew-${rnd()}`;
  await sendCommandsTo(org, { commands: { apply: async (e: never, target: number, source: string, batch: AuthCommandIn[]) => (calls.push(old ? "before" : "after"), tenantOne.commands.apply(old ? (before as never) : e, target, source, batch)) } } as unknown as CommandsHost);
  const source = env.SHARD.get(env.SHARD.idFromName(org));
  try {
    const res = await SELF.fetch(`${ORIGIN}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:issue", args: { commands: [{ model: "invitation", op: "deleteMany", where: by("organizationId", org.slice(4)) }] }, shard: org }) });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(2), { timeout: 5000 });
    const count = (t: string) => runInDurableObject(source, (_i, s) => Number(s.storage.sql.exec(`SELECT COUNT(*) AS n FROM "${t}"`).one().n));
    expect([await count("_ember_auth_commands"), await count("commandResults")]).toEqual([1, 0]);
    old = false;
    await vi.waitFor(async () => expect(await count("commandResults")).toBe(1), { timeout: 5000 });
    expect(await runInDurableObject(source, (_i, s) => JSON.stringify(s.storage.sql.exec(`SELECT * FROM "commandResults"`).toArray()))).toContain("count");
    // `global:main`'s go on as before, whichever version answers.
    const [main] = await tenantOne.commands.apply(before as never, 0, MAIN, [{ id: "skew", model: "user", op: "delete", where: by("id", "x"), data: {}, createdAt: now() }]);
    expect(main).toMatchObject({ ok: true });
  } finally {
    await sendCommandsTo(org);
  }
});

it("the cases above cover every model a command may name", () => {
  expect([...COMMAND_MODELS].sort()).toEqual(["invitation", "member", "organization", "organizationRole", "session", "subscription", "team", "teamMember", "user"]);
});
