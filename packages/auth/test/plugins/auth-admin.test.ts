/**
 * `ctx.authAdmin` against the real Auth DO (#235 slice 4, docs/design/auth-commands.md §11), at one and at N = 4 with the
 * two tenants on different shards: what an action's shard may read and write, that no secret leaves whatever it asks, and
 * that a job run again after a crash writes once. Synthetic data only.
 */
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { ActionRunner } from "@freecorps/ember-runtime";
import { AUTH_READ_LIMIT_MAX, type AuthAdmin, type AuthAdminModel, type AuthCommandWhere } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READ_LIMIT_MAX } from "../../src/commands.ts";
import * as app from "./app.ts";
import { ORIGIN } from "./auth.config.ts";
import { rnd, sendCommandsTo } from "./helpers.ts";
import { by as where, type Data, MAIN, now, type Row, type Tenant, tenantWorld } from "./tenant-world.ts";
import { CMD_SHARDS, tenantCommands, tenantFour, tenantHooks, tenantOne, tenantSerial } from "./worker.ts";

/** The fixtures' clause, as the typed api takes it. */
const by = where as (field: string, value: unknown) => AuthCommandWhere[];
type Models = Record<string, AuthAdminModel>;
const CREDENTIALS = ["session", "account", "verification", "twoFactor", "jwks", "passkey", "apikey"];
const ORG_TIER = ["organization", "member", "invitation", "team", "organizationRole", "subscription"] as const;

afterEach(() => {
  tenantHooks.on = undefined;
  tenantHooks.down = undefined;
  tenantHooks.apply = undefined;
  for (const k of Object.keys(tenantCommands)) delete tenantCommands[k as keyof typeof tenantCommands];
  vi.restoreAllMocks();
});

/** What a call throws, or a failure when it answers. */
const thrown = async (p: Promise<unknown>): Promise<{ code: string; message: string; data?: unknown }> => {
  try {
    return { code: "answered", message: JSON.stringify(await p) };
  } catch (e) {
    const { code, message, data } = e as { code: string; message: string; data?: unknown };
    return { code, message, data };
  }
};

describe.each([1, CMD_SHARDS])("N = %i", (N) => {
  const { at, on, idOn, rowOf, rowsOf, session, userOn, tenant } = tenantWorld(N);
  const hook = N === 1 ? tenantOne : tenantFour;
  const runner = () => new ActionRunner({ schema: app.schema, functions: { app }, auth: hook } as never, env as never, () => { throw new Error("no shard call"); });
  /** `ctx.authAdmin` of an action on the shard `source`. */
  const admin = (source: string) => runner().ctx(source, null).authAdmin as AuthAdmin & Models;
  const ids = (rows: Array<Record<string, unknown>>) => rows.map((r) => r.id).sort();
  const rowId = (t: Tenant, model: string) => (model === "organization" ? t.id : t[model as "member"]);
  let X: Tenant;
  let Y: Tenant;
  beforeEach(async () => void ([X, Y] = await Promise.all([tenant(1, 2), tenant(3, 0)])));
  const account = async (t: Tenant) => {
    const id = idOn(at(t.user));
    await on(at(t.user), `INSERT INTO "account" ("id", "accountId", "providerId", "userId", "accessToken", "refreshToken", "idToken", "password", "createdAt", "updatedAt") VALUES (?, ?, 'credential', ?, 'secret-access', 'secret-refresh', 'secret-id', 'secret-hash', ?, ?)`, id, id, t.user, new Date().toISOString(), new Date().toISOString());
    return id;
  };

  describe("reads", () => {
    it("global:main: any tenant's rows of any model, by id, owner, key and list", async () => {
      const a = admin(MAIN);
      for (const t of [X, Y]) {
        for (const m of [...ORG_TIER, "teamMember", "user", "session"]) expect(await a[m]!.findOne(by("id", m === "user" ? t.user : rowId(t, m))), m).toMatchObject({ id: m === "user" ? t.user : rowId(t, m) });
        const acc = await account(t);
        expect(await a.account.findMany(by("userId", t.user))).toMatchObject([{ id: acc, providerId: "credential", userId: t.user }]);
        expect(ids(await a.session.findMany(by("userId", t.user)))).toEqual([t.session]);
        const [{ email }, { slug }] = [await rowOf("user", t.user), await rowOf("organization", t.id)] as [Row, Row];
        expect([await a.user.findOne(by("email", String(email).toUpperCase())), await a.organization.findOne(by("slug", slug))]).toMatchObject([{ id: t.user }, { id: t.id }]);
        // A membership by its user, from the user's home, and an invitation by its address, from every shard.
        expect([await a.member.findMany(by("userId", t.user)), await a.teamMember.count(by("userId", t.user))]).toMatchObject([[{ id: t.member, organizationId: t.id }], 1]);
        expect(ids(await a.invitation.findMany(by("email", (await rowOf("invitation", t.invitation))!.email)))).toEqual([t.invitation]);
      }
      const [u] = await a.user.findMany([{ field: "id", operator: "in", value: [X.user] }]);
      expect(u).toMatchObject({ name: "Synthetic", tier: null });
      expect(typeof u!.createdAt).toBe("number");
      expect([await a.user.findOne(by("id", idOn(1))), await a.member.findMany(by("organizationId", idOn(1))), await a.member.count(by("organizationId", idOn(1)))]).toEqual([null, [], 0]);
      tenantCommands.system = ["billing"];
      expect(await admin("billing:x").member.count(by("organizationId", Y.id))).toBe(1);
    });

    it("findMany: limit, offset, sortBy and select; findOne's select", async () => {
      const a = admin(MAIN);
      for (const name of ["b", "a", "d", "c"]) await a.team.create({ ...rowsOf.team(X.id), name });
      const names = async (o: Data) => (await a.team.findMany([...by("organizationId", X.id), { field: "id", operator: "ne", value: X.team }], o as never)).map((r) => r.name);
      expect(await names({ sortBy: { field: "name" } })).toEqual(["a", "b", "c", "d"]);
      expect(await names({ sortBy: { field: "name", direction: "desc" }, limit: 2, offset: 1 })).toEqual(["c", "b"]);
      expect(await a.team.count(by("organizationId", X.id))).toBe(5);
      expect(await a.team.findOne(by("id", X.team), { select: ["name"] })).toEqual({ name: "Synthetic team" });
      expect(await a.member.findMany(by("userId", X.user), { select: ["organizationId", "role"] })).toEqual([{ organizationId: X.id, role: "member" }]);
      // Never cut in silence.
      for (const o of [{ limit: AUTH_READ_LIMIT_MAX + 1 }, { limit: 0 }, { limit: 1.5 }, { offset: -1 }, { sortBy: { field: "name", direction: "up" } }, { select: [] }, { join: { user: true } }]) expect([o, (await thrown(names(o))).code]).toEqual([o, "ValidationError"]);
      expect((await thrown(names({ sortBy: { field: "nope" } }))).code).toBe("ValidationError");
      expect(READ_LIMIT_MAX).toBe(AUTH_READ_LIMIT_MAX);
    });

    it.each(ORG_TIER)("an organization's shard, %s: its own rows; another's exactly as missing ones", async (model) => {
      const [own, theirs, main] = [admin(X.from)[model]!, rowId(Y, model), admin(MAIN)[model]!];
      expect(await own.findOne(by("id", rowId(X, model)))).toEqual(await main.findOne(by("id", rowId(X, model))));
      const owner = { organization: "id", subscription: "referenceId" }[model as string] ?? "organizationId";
      for (const where of [[], by(owner, X.id), [{ field: "id", operator: "ne" as const, value: "x" }]]) expect([ids(await own.findMany(where)), await own.count(where)], JSON.stringify(where)).toEqual([[rowId(X, model)], 1]);
      for (const id of [theirs, idOn(3)]) expect([await own.findOne(by("id", id)), await own.findMany(by("id", id)), await own.count(by("id", id))]).toEqual([null, [], 0]);
      expect([await own.findMany(by(owner, Y.id)), await own.count(by(owner, Y.id))]).toEqual([[], 0]);
      // Not hidden by another tenant's row that matches too, nor told of it.
      const either = [{ field: "id", operator: "in" as const, value: [theirs, rowId(X, model)] }];
      expect([ids(await own.findMany(either)), (await own.findOne(either))!.id, await own.count(either)]).toEqual([[rowId(X, model)], rowId(X, model), 1]);
    });

    it("an organization's shard: a teamMember by its id or its team only, and only of its own teams", async () => {
      const a = admin(X.from).teamMember;
      expect([await a.findOne(by("id", X.teamMember)), ids(await a.findMany(by("teamId", X.team), { select: ["id"] })), await a.count(by("teamId", X.team))]).toMatchObject([{ id: X.teamMember, userId: X.user }, [X.teamMember], 1]);
      for (const w of [by("id", Y.teamMember), by("teamId", Y.team), by("teamId", idOn(3)), [...by("id", Y.teamMember), ...by("userId", Y.user)]]) expect([await a.findOne(w), await a.findMany(w), await a.count(w)], JSON.stringify(w)).toEqual([null, [], 0]);
      expect(await thrown(a.findMany(by("userId", X.user)))).toMatchObject({ code: "CommandNotRoutable", message: expect.stringContaining("id or teamId") });
    });

    it("an organization's shard: its members' user rows only with orgMemberUsers, and only what it sees of them", async () => {
      const a = admin(X.from).user;
      expect(await thrown(a.findOne(by("id", X.user)))).toMatchObject({ code: "CommandRefused", message: expect.stringContaining("orgMemberUsers") });
      tenantCommands.orgMemberUsers = true;
      const email = async (t: Tenant) => String((await rowOf("user", t.user))!.email);
      for (const w of [by("id", X.user), by("email", await email(X))]) {
        const row = await a.findOne(w);
        expect(Object.keys(row!).sort()).toEqual(["createdAt", "email", "emailVerified", "id", "image", "name", "updatedAt"]);
        expect([await a.findMany(w), await a.count(w)]).toEqual([[row], 1]);
      }
      for (const w of [by("id", Y.user), by("id", idOn(0)), by("email", await email(Y)), by("email", "nobody@example.test")]) expect([await a.findOne(w), await a.findMany(w), await a.count(w)]).toEqual([null, [], 0]);
      for (const f of ["role", "phoneNumber", "banned"]) {
        expect((await thrown(a.findOne([...by("id", X.user), ...by(f, null)]))).code).toBe("CommandRefused");
        expect((await thrown(a.findOne(by("id", X.user), { select: [f] }))).code).toBe("CommandRefused");
      }
      expect((await thrown(a.findMany([]))).code).toBe("CommandNotRoutable");
      // Removed: no longer its user, whatever another shard's copy says.
      await admin(X.from).member.delete(by("id", X.member));
      expect(await a.findOne(by("id", X.user))).toBeNull();
    });

    it("a user's shard: its own user row", async () => {
      tenantCommands.userShard = "user";
      const a = admin(`user:${X.user}`);
      expect([await a.user.findOne(by("id", X.user)), await a.user.count([]), await a.user.findOne(by("id", Y.user)), await a.user.findMany(by("email", (await rowOf("user", Y.user))!.email))]).toMatchObject([{ id: X.user }, 1, null, []]);
      expect((await thrown(a.member!.findMany(by("userId", X.user)))).code).toBe("CommandRefused");
    });

    it("sessions and credentials: a system shard only, and the refusal says where to run the action", async () => {
      tenantCommands.userShard = "user";
      tenantCommands.orgMemberUsers = true;
      for (const source of [X.from, `user:${X.user}`, "room:1"]) {
        for (const m of CREDENTIALS) for (const op of ["findOne", "findMany", "count"] as const) {
          expect(await thrown(admin(source)[m]![op](by("userId", X.user))), `${source} ${m}`).toMatchObject({ code: "CommandRefused", message: expect.stringMatching(/run the action on global:main.*ember\.commands\.system/) });
        }
      }
      expect((await thrown(admin("room:1").organization.findOne(by("id", X.id)))).code).toBe("CommandRefused");
    });

    it("no secret leaves: every field the filter takes off a row is refused in where, sortBy and select, for global:main too", async () => {
      await account(X);
      const a = admin(MAIN);
      await on(at(X.user), `UPDATE "user" SET "vault" = 'secret-vault' WHERE "id" = ?`, X.user);
      const verification = idOn(at(X.user));
      await on(at(X.user), `INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") VALUES (?, 'reset-password:secret-token', 'secret-value', ?, ?, ?)`, verification, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
      const where: Record<string, Array<{ field: string; value: string }>> = { user: by("id", X.user), session: by("id", X.session), account: by("userId", X.user), verification: by("id", verification), team: by("id", X.team), teamMember: by("id", X.teamMember) } as never;
      const taken: string[] = [];
      for (const [model, w] of Object.entries(where)) {
        const rows = await a[model]!.findMany(w);
        expect(rows, model).toHaveLength(1);
        expect(JSON.stringify(rows)).not.toContain("secret-");
        const [stored] = await on(at(model.startsWith("team") ? X.id : X.user), `SELECT * FROM "${model}" WHERE "id" = ?`, String(rows[0]!.id));
        for (const f of Object.keys(stored!).filter((k) => !(k in rows[0]!))) {
          taken.push(`${model}.${f}`);
          const calls = [
            ...(["findOne", "findMany", "count"] as const).flatMap((op) => (["eq", "starts_with", "ne"] as const).map((operator) => a[model]![op]([...w, { field: f, operator, value: String(stored![f] ?? "x") }]))),
            a[model]!.findOne(w, { select: ["id", f] }), a[model]!.findMany(w, { select: [f] }), a[model]!.findMany(w, { sortBy: { field: f } }),
          ];
          for (const c of calls) expect(await thrown(c), `${model}.${f}`).toMatchObject({ code: "CommandRefused" });
        }
      }
      expect(taken.sort()).toEqual([
        ...["accessToken", "accessTokenExpiresAt", "idToken", "password", "refreshToken", "refreshTokenExpiresAt"].map((f) => `account.${f}`),
        "session.token", "team.memberCount", "teamMember.membershipKey", "user.vault", "verification.identifier", "verification.value",
      ]);
    });

    it("invitations by email: one page of one order over every shard, by sortBy or createdAt, with select", async () => {
      const email = `list-${rnd()}@example.test`;
      const made: Array<{ id: string; role: string; createdAt: number }> = [];
      for (let i = 0; i < 6; i++) {
        const org = [X, Y][i % 2]!;
        const createdAt = now() - 1_000 * ((i * 5) % 7);
        const { id } = await admin(MAIN).invitation.create({ organizationId: org.id, email, role: `r${(i * 3) % 7}`, status: "canceled", expiresAt: now() + 60_000, inviterId: org.user, createdAt });
        made.push({ id: String(id), role: `r${(i * 3) % 7}`, createdAt });
      }
      const find = async (o: Data) => (await admin(MAIN).invitation.findMany(by("email", email), o as never)) as Array<Record<string, unknown>>;
      const sorted = (f: "role" | "createdAt") => [...made].sort((a, b) => (a[f] < b[f] ? -1 : 1)).map((r) => r.id);
      for (const [limit, offset] of [[1, 0], [3, 2], [100, 1], [2, 5], [5, 6]] as const) {
        const page = (xs: string[]) => xs.slice(offset, offset + limit);
        const got = async (o: Data) => (await find({ limit, offset, ...o })).map((r) => r.id);
        expect(await got({ sortBy: { field: "role" } })).toEqual(page(sorted("role")));
        expect(await got({ sortBy: { field: "role", direction: "desc" } })).toEqual(page(sorted("role").reverse()));
        // With no sortBy one Auth DO answers in its table's order.
        expect(await got({})).toEqual(page(N === 1 ? made.map((r) => r.id) : sorted("createdAt")));
      }
      expect(await find({ sortBy: { field: "role" }, select: ["status"], limit: 1 })).toEqual([{ status: "canceled" }]);
      const at0 = new Map(made.map((r) => [r.id, r.createdAt]));
      expect(await find({ sortBy: { field: "role" }, select: ["createdAt"] })).toEqual(sorted("role").map((id) => ({ createdAt: at0.get(id) })));
    });

    it("invitations by an address with capitals: the rows stored so and those in lower case, by the address alone too (#585)", async () => {
      const email = `List-${rnd()}@Example.Test`;
      const make = async (t: Tenant) => String((await admin(MAIN).invitation.create({ organizationId: t.id, email, role: "member", status: "pending", expiresAt: now() + 60_000, inviterId: t.user, createdAt: now() })).id);
      const [x, y] = [await make(X), await make(Y)];
      await on(at(X.id), `UPDATE "invitation" SET "email" = ? WHERE "id" = ?`, email, x);
      const a = admin(MAIN).invitation;
      expect(ids(await a.findMany(by("email", email))).sort()).toEqual([x, y].sort());
      expect(ids(await a.findMany(by("email", email.toLowerCase())))).toEqual([y]);
      for (const [t, id] of [[X, x], [Y, y]] as const) {
        const of = (operator: string, value: unknown) => [...by("organizationId", t.id), { field: "email", operator, value }] as never;
        const mine = admin(t.from).invitation;
        expect([(await mine.findOne(of("eq", email)))?.id, await mine.count(of("in", [email, "nobody@example.test"]))]).toEqual([id, 1]);
      }
      const mine = admin(Y.from).invitation;
      // One row by an address: the open one, though a closed one was there first.
      await on(at(Y.id), `UPDATE "invitation" SET "status" = 'canceled' WHERE "id" = ?`, y);
      expect((await mine.findOne([...by("organizationId", Y.id), ...by("email", email)]))?.id).toBe(y);
      const reopened = await make(Y);
      expect(await mine.findOne([...by("organizationId", Y.id), ...by("email", email)], { select: ["id"] })).toEqual({ id: reopened });
    });

    it("what fails on every try is a ValidationError, not Unavailable: a statement SQLite refuses, an answer past 8 MiB", async () => {
      // A lone surrogate is bound on its own (`inList`), and a statement takes 100.
      const value = Array.from({ length: 101 }, (_, i) => `\ud800${i}`);
      expect(await thrown(admin(MAIN).member.findMany([...by("organizationId", X.id), { field: "role", operator: "in", value }]))).toMatchObject({ code: "ValidationError", message: expect.stringContaining("too many SQL variables") });
      const a = admin(X.from).team;
      const big = async (t: string) => on(at(X.id), `UPDATE "team" SET "name" = hex(zeroblob(900000)) WHERE "id" = ?`, t);
      await big(X.team);
      for (let i = 0; i < 4; i++) await big(String((await a.create(rowsOf.team(X.id))).id));
      expect(await thrown(a.findMany([]))).toMatchObject({ code: "ValidationError", message: expect.stringMatching(/8 MiB: select fewer fields, or page with a lower limit/) });
      expect([(await a.findMany([], { limit: 4 })).length, await a.findMany([], { select: ["organizationId"] })]).toEqual([4, Array(5).fill({ organizationId: X.id })]);
    });

    it("any other SQLite error is Unavailable: SQLITE_ERROR alone does not say that the next try fails too", async () => {
      const a = admin(X.from).organizationRole;
      const rename = (from: string, to: string) => on(at(X.id), `ALTER TABLE "${from}" RENAME TO "${to}"`);
      await rename("organizationRole", "organizationRole_away");
      try {
        expect(await thrown(a.findMany([]))).toMatchObject({ code: "Unavailable", data: { reason: "auth" }, message: expect.stringMatching(/no such table.*SQLITE_ERROR/) });
      } finally {
        await rename("organizationRole_away", "organizationRole");
      }
      expect(await a.findMany([])).toHaveLength(1);
    });

    it.runIf(N > 1)("rows past what an RPC between Auth shards carries: refused as too large; only the selected columns are read", async () => {
      const email = `big-${rnd()}@example.test`;
      const far = [X, Y].find((t) => at(t.id) !== 0)!;
      for (let i = 0; i < 19; i++) {
        const { id } = await admin(MAIN).invitation.create({ organizationId: far.id, email, role: "member", status: "canceled", expiresAt: now() + 60_000, inviterId: far.user, createdAt: now() });
        await on(at(far.id), `UPDATE "invitation" SET "role" = hex(zeroblob(900000)) WHERE "id" = ?`, String(id));
      }
      const a = admin(MAIN).invitation;
      expect(await thrown(a.findMany(by("email", email)))).toMatchObject({ code: "ValidationError", message: expect.stringContaining("8 MiB") });
      expect(await a.findMany(by("email", email), { select: ["status"] })).toHaveLength(19);
    });

    it.runIf(N > 1)("a membership by its user with a clause the copy does not answer: the message names what would", async () => {
      const { code, message } = await thrown(admin(MAIN).member.findMany([...by("userId", X.user), { field: "role", operator: "contains", value: "mem" }]));
      expect([code, message]).toEqual(["CommandNotRoutable", expect.stringMatching(/by userId takes only eq, ne, in and not_in.*add organizationId or id/)]);
      expect(message).not.toContain("name it by");
    });

    it.runIf(N > 1)("a where that names no shard is CommandNotRoutable, with the fields that would", async () => {
      const a = admin(MAIN);
      const cases = [
        [a.user.findMany([]), ["id", "email", "username", "phoneNumber"]],
        [a.member.findMany(by("role", "member")), ["organizationId", "id", "userId"]],
        [a.session.count([{ field: "expiresAt", operator: "lt", value: now() }]), ["userId", "id"]],
        [a.account.findOne(by("accountId", "x")), ["userId", "id", "providerId + accountId"]],
        [a.verification.findMany([]), ["id"]],
        [a.jwks.findMany([]), ["id"]],
      ] as const;
      for (const [call, fields] of cases) {
        const e = await thrown(call);
        expect(e.code, e.message).toBe("CommandNotRoutable");
        for (const f of fields) expect(e.message).toContain(f);
        expect(e.message).not.toContain("token");
      }
      // The user's home does not hold it, so no answer rather than "none".
      expect((await thrown(a.verification.findOne([{ field: "id", operator: "ne", value: "x" }]))).code).toBe("CommandNotRoutable");
      const acc = await account(X);
      expect(await a.account.findOne([...by("providerId", "credential"), ...by("userId", X.user)])).toMatchObject({ id: acc });
    });

    it.runIf(N === 1)("one Auth DO: any where", async () => {
      expect(await admin(MAIN).user.count([])).toBe(Number((await on(0, `SELECT COUNT(*) AS n FROM "user"`))[0]!.n));
      expect((await admin(MAIN).member.findMany(by("role", "member"))).length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("writes", () => {
    it("each answers its result, by the class of the action's shard: applied, or refused without a trace", async () => {
      const a = admin(X.from);
      const user = await userOn(0);
      const member = await a.member.create(rowsOf.member(X.id, user));
      expect(member).toMatchObject({ organizationId: X.id, userId: user, role: "member" });
      expect(await rowOf("member", String(member.id))).toMatchObject({ userId: user });
      expect(await a.member.update(by("id", String(member.id)), { role: "admin" })).toEqual({ ...member, role: "admin" });
      expect(await a.member.delete(by("id", String(member.id)))).toBeUndefined();
      expect(await a.invitation.deleteMany(by("organizationId", X.id))).toEqual({ count: 1 });
      // What a mutation's command gets, with its message.
      const [theirs, missing] = [await thrown(a.member.update(by("id", Y.member), { role: "admin" })), await thrown(a.member.update(by("id", idOn(3)), { role: "admin" }))];
      expect(theirs).toEqual(missing);
      expect(theirs.code).toBe("NotFound");
      expect((await thrown(a.member.create(rowsOf.member(Y.id, user)))).code).toBe("CommandRefused");
      expect((await thrown(a.organization.update(by("id", X.id), { slug: "taken" }))).code).toBe("CommandRefused");
      expect((await thrown((admin(MAIN).account as unknown as AuthAdminModel).create({ userId: X.user, accountId: "x", providerId: "x" } as never))).code).toBe("CommandRefused");
      expect(await rowOf("member", Y.member)).toMatchObject({ role: "member" });
    });

    it("no lookup by a hidden field, for global:main too: NotFound or the row would tell its value one call at a time", async () => {
      const a = admin(MAIN);
      const guess = (field: string) => ({ field, operator: "gte" as const, value: "0" });
      expect(await thrown(a.session.update([...by("id", X.session), guess("token")], { activeTeamId: null }))).toMatchObject({ code: "CommandRefused", message: expect.stringContaining("by token") });
      expect((await thrown(a.session.delete([...by("id", X.session), guess("token")]))).code).toBe("CommandRefused");
      expect((await thrown(a.user.update([...by("id", X.user), guess("vault")], { name: "x" }))).code).toBe("CommandRefused");
      expect(await rowOf("session", X.session)).toMatchObject({ activeTeamId: X.team });
    });

    it("by a directory key; a user, then what names it, one after the other", async () => {
      const a = admin(MAIN);
      const { slug } = (await rowOf("organization", X.id)) as { slug: string };
      expect(await a.organization.update(by("slug", slug), { name: "By slug" })).toMatchObject({ id: X.id, name: "By slug" });
      expect((await thrown(a.organization.update(by("slug", `none-${rnd()}`), { name: "x" }))).code).toBe("NotFound");
      const u = await a.user.create({ name: "Synthetic", email: `admin-${rnd()}@example.test`, emailVerified: false, createdAt: now(), updatedAt: now() });
      const m = await a.member.create(rowsOf.member(X.id, String(u.id)));
      expect(await a.member.findOne(by("id", String(m.id)))).toEqual(m);
      expect((await thrown(a.user.create({ name: "Synthetic", email: String(u.email), emailVerified: false, createdAt: now(), updatedAt: now() }))).code).toBe("USER_ALREADY_EXISTS");
    });

    it("opts.key: once, for a mutation's command under it too; no onComplete", async () => {
      const a = admin(X.from);
      const first = await a.team.create(rowsOf.team(X.id), { key: "team-1" });
      expect(await a.team.create({ ...rowsOf.team(X.id), createdAt: now() + 5_000 }, { key: "team-1" })).toEqual(first);
      // Another write under it is refused, never taken for the first (§6.3).
      expect(await thrown(a.team.create({ ...rowsOf.team(X.id), name: "Another" }, { key: "team-1" }))).toMatchObject({ code: "CommandKeyReused", message: expect.stringMatching(/a key of its own/) });
      expect((await thrown(a.team.delete(by("id", X.team), { key: "team-1" }))).code).toBe("CommandKeyReused");
      expect([await rowOf("team", X.team), await a.team.create(rowsOf.team(X.id), { key: "team-1" })]).toEqual([expect.anything(), first]);
      expect(await a.team.create(rowsOf.team(X.id))).not.toMatchObject({ id: first.id });
      expect(await thrown(a.team.create(rowsOf.team(X.id), { onComplete: "x" } as never))).toMatchObject({ code: "ValidationError", message: expect.stringContaining("onComplete") });
      // The other shard's key of the same name is its own.
      expect(await admin(Y.from).team.create(rowsOf.team(Y.id), { key: "team-1" })).toMatchObject({ organizationId: Y.id });
    });

    it.runIf(N > 1)("a where that names no single row's shard, with the fields that would", async () => {
      for (const p of [admin(MAIN).user.update(by("name", "Synthetic"), { name: "x" }), admin(MAIN).member.delete(by("role", "member"))]) expect(await thrown(p)).toMatchObject({ code: "CommandNotRoutable", message: expect.stringMatching(/^authAdmin.*name it by id/) });
    });
  });

  describe("an Auth shard that does not answer", () => {
    it("Unavailable at 2 s, for a read and a write, once; a hung call's late answer is dropped", async () => {
      let calls = 0;
      tenantHooks.apply = () => (calls++, new Promise(() => {}));
      const t0 = Date.now();
      expect(await thrown(admin(X.from).member.update(by("id", X.member), { role: "admin" }))).toMatchObject({ code: "Unavailable", data: { reason: "auth" } });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1_900);
      expect(Date.now() - t0).toBeLessThan(3_500);
      expect(calls).toBe(1);
      const dead = new ActionRunner({ schema: app.schema, functions: { app }, auth: { commands: { ...hook.commands, read: () => Promise.reject(new Error("synthetic outage")) } } } as never, env as never, () => { throw new Error("no shard call"); });
      expect(await thrown((dead.ctx(MAIN, null).authAdmin as AuthAdmin).user.count([]))).toMatchObject({ code: "Unavailable", message: expect.stringContaining("synthetic outage") });
    });

    it("a command that answers retry goes again within the 2 s, with the same id; then Unavailable, nothing applied", async () => {
      const at0: number[] = [];
      const seen = new Set<string>();
      let until = 3;
      const spy: typeof hook.commands = { ...hook.commands, apply: async (e, k, s, batch) => (at0.push(Date.now()), seen.add(batch[0]!.id), at0.length < until ? [{ id: batch[0]!.id, retry: "synthetic" }] : hook.commands.apply(e, k, s, batch)) };
      const a = (new ActionRunner({ schema: app.schema, functions: { app }, auth: { commands: spy } } as never, env as never, () => { throw new Error("no shard call"); }).ctx(X.from, null) as { authAdmin: AuthAdmin }).authAdmin;
      expect(await a.member.update(by("id", X.member), { role: "admin" })).toMatchObject({ role: "admin" });
      expect([at0.length, seen.size]).toEqual([3, 1]);
      expect([at0[1]! - at0[0]! >= 95, at0[2]! - at0[1]! >= 195]).toEqual([true, true]);
      until = Infinity;
      at0.length = 0;
      expect(await thrown(a.member.update(by("id", X.member), { role: "owner" }))).toMatchObject({ code: "Unavailable", message: expect.stringContaining("synthetic") });
      expect(at0.length).toBeGreaterThanOrEqual(4);
      expect(await rowOf("member", X.member)).toMatchObject({ role: "admin" });
    });

    it.runIf(N > 1)("the member read at an organization's shard that is down: Unavailable, never decided from a copy", async () => {
      tenantCommands.orgMemberUsers = true;
      tenantHooks.down = at(X.id);
      expect((await thrown(admin(X.from).user.update(by("id", X.user), { name: "x" }))).code).toBe("Unavailable");
      expect(await rowOf("user", X.user)).toMatchObject({ name: "Synthetic" });
      expect((await thrown(admin(MAIN).invitation.findMany(by("email", "nobody@example.test")))).code).toBe("Unavailable");
    });
  });

  describe("exactly once across a job's runs", () => {
    const calls = (t: Tenant, user: string, other: string) => [
      { model: "member", op: "create", data: rowsOf.member(t.id, user) },
      { model: "member", op: "create", data: rowsOf.member(t.id, other) },
      { model: "team", op: "create", data: rowsOf.team(t.id) },
      { model: "invitation", op: "deleteMany", where: by("organizationId", t.id) },
    ];
    const counts = async (t: Tenant) => (await on(at(t.id), `SELECT (SELECT COUNT(*) FROM "member" WHERE "organizationId" = ?1) AS members, (SELECT COUNT(*) FROM "team" WHERE "organizationId" = ?1) AS teams`, t.id))[0];

    it("the Auth shard crashes after the write, before its answer: the job's next run gets the first one's results", async () => {
      const source = env.SHARD.get(env.SHARD.idFromName(X.from));
      const [user, other] = [await userOn(0), await userOn(2)];
      let n = 0;
      // The second write commits, and the object is gone before it answers.
      tenantHooks.apply = async (call) => {
        const answers = await call.run();
        if (++n === 2) call.abort();
        return answers;
      };
      await sendCommandsTo(X.from, hook);
      try {
        const mark = `mark-${rnd()}`;
        const res = await SELF.fetch(`${ORIGIN}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:scheduleAdminWrites", args: { calls: calls(X, user, other), mark }, shard: X.from }) });
        expect(await res.json()).toMatchObject({ ok: true });
        const results = () => runInDurableObject(source, (_i, s) => s.storage.sql.exec(`SELECT * FROM "commandResults"`).toArray().map((r) => JSON.stringify(r)));
        await vi.waitFor(async () => expect(await results()).toHaveLength(1), { timeout: 15_000, interval: 50 });
        const [job] = await runInDurableObject(source, (_i, s) => s.storage.sql.exec(`SELECT "state", "attempts" FROM "_jobs" WHERE "fn" = 'app:adminWrites'`).toArray());
        // It failed once, on the lost answer, and ran again: two calls, then the four.
        expect([job, n]).toEqual([{ state: "success", attempts: 2 }, 6]);
        expect(await counts(X)).toEqual({ members: 3, teams: 2 });
        const [text] = await results();
        for (const id of [user, other]) expect(text).toContain(id);
        // The delete found the invitation on the run that made it.
        expect(text).toContain("count");
        expect((await on(at(X.id), `SELECT COUNT(*) AS n FROM "_ember_auth_cmd_seen" WHERE "source" = ?`, X.from))[0]!.n).toBe(4);
      } finally {
        await sendCommandsTo(X.from);
      }
    }, 30_000);

    it("the action's run dies after its writes: the job's next run writes nothing new; another job does", async () => {
      const [user, other] = [await userOn(0), await userOn(2)];
      const run = (job: string | undefined, list: unknown[]) => runner().run("app:adminWrites", { calls: list, mark: "x" }, X.from, null, { internal: true, system: true, ...(job ? { job } : {}) });
      const list = calls(X, user, other);
      // (`app:recorded` has no shard to reach here: every run ends as a failure, after its writes.)
      // A run that is not answered the first one's results ends otherwise: its create meets the row that one made, and throws.
      const rows = () => on(at(X.id), `SELECT "id" FROM "member" WHERE "organizationId" = ?1 UNION SELECT "id" FROM "team" WHERE "organizationId" = ?1 ORDER BY 1`, X.id);
      const first = await run("job_1", list);
      expect(first).toMatchObject({ ok: false, error: { message: expect.stringContaining("no shard call") } });
      expect(await counts(X)).toEqual({ members: 3, teams: 2 });
      const made = await rows();
      expect(await run("job_1", list)).toEqual(first);
      expect(await rows()).toEqual(made);
      // The kinds of write are counted apart: the order they start in may change.
      expect(await run("job_1", [list[3]!, list[2]!, list[0]!, list[1]!])).toEqual(first);
      expect(await rows()).toEqual(made);
      await run("job_2", [list[2]!]);
      await run(undefined, [list[2]!]);
      await run(undefined, [list[2]!]);
      expect(await counts(X)).toEqual({ members: 3, teams: 5 });
    });
  });

  describe("a job's next run that skips what the last one did", () => {
    /** Runs `app:adminWrites` with one list of calls per run of one job; answers each run's error, if a write threw. */
    const runs = async (...lists: unknown[][]) => {
      const job = `job-${rnd()}`;
      const out: string[] = [];
      for (const calls of lists) {
        const r = (await runner().run("app:adminWrites", { calls, mark: "x" }, X.from, null, { internal: true, system: true, job })) as { ok: boolean; error?: { code: string; message: string } };
        out.push(r.error!.code === "CommandKeyReused" ? r.error!.message : r.error!.code);
      }
      return out;
    };

    it("another row's delete, update or deleteMany is its own write, never the first one's success", async () => {
      const [m1, m2] = [X.member, String((await admin(X.from).member.create(rowsOf.member(X.id, await userOn(0)))).id)];
      const drop = (id: string) => ({ model: "member", op: "delete", where: by("id", id) });
      const role = (id: string) => ({ model: "member", op: "update", where: by("id", id), data: { role: "admin" } });
      await runs([role(m1)], [role(m2)]);
      expect([(await rowOf("member", m1))!.role, (await rowOf("member", m2))!.role]).toEqual(["admin", "admin"]);
      await runs([drop(m1)], [drop(m2)]);
      expect([await rowOf("member", m1), await rowOf("member", m2)]).toEqual([undefined, undefined]);
      const teams = [X.team, String((await admin(X.from).team.create(rowsOf.team(X.id))).id)];
      await admin(X.from).teamMember.create({ teamId: teams[1]!, userId: X.user, createdAt: now() });
      await runs(...teams.map((t) => [{ model: "teamMember", op: "deleteMany", where: by("teamId", t) }]));
      expect(await admin(X.from).teamMember.count(by("teamId", teams[1]!))).toBe(0);
    });

    it("another create, or another update of the row, is refused and says to pass a key; the same with new dates is the first", async () => {
      const [u1, u2] = [await userOn(0), await userOn(2)];
      const add = (u: string, more: Data = {}) => ({ model: "member", op: "create", data: { ...rowsOf.member(X.id, u), ...more } });
      const members = () => admin(X.from).member.count(by("organizationId", X.id));
      const failed = (await runs([add(u1)], [add(u1, { createdAt: now() + 5_000 })]))[1];
      expect(await members()).toBe(2);
      const [, reused] = await runs([add(u2)], [add(u1)]);
      expect(reused).toMatch(/a job's retry made a different write.*Pass each write a key/);
      expect(failed).not.toMatch(/different write/);
      expect(await members()).toBe(3);
      const role = (r: string) => ({ model: "member", op: "update", where: by("id", X.member), data: { role: r } });
      expect((await runs([role("admin"), role("owner")], [role("owner")]))[1]).toMatch(/Pass each write a key/);
      expect((await rowOf("member", X.member))!.role).toBe("owner");
    });
  });

  it("the source is the action's own shard, whatever the action's arguments name", async () => {
    expect(await session(X.user, Y.id)).toBeTruthy();
    const r = await runner().run("app:adminWrites", { calls: [{ model: "member", op: "update", where: by("id", Y.member), data: { role: "owner" } }], mark: "x" }, X.from, null, { internal: true });
    expect(r).toMatchObject({ ok: false, error: { code: "NotFound" } });
    expect(await rowOf("member", Y.member)).toMatchObject({ role: "member" });
  });
});

describe("integer ids (generateId \"serial\")", () => {
  it("a subscription's referenceId may be a user's or an organization's: only a system shard reads or writes one", async () => {
    const sql = (q: string, ...args: SqlStorageValue[]) => runInDurableObject(env.AUTH_TENANT_SERIAL.get(env.AUTH_TENANT_SERIAL.idFromName("auth")), (_i, s) => s.storage.sql.exec(q, ...args).toArray());
    const runner = new ActionRunner({ schema: app.schema, functions: { app }, auth: tenantSerial } as never, env as never, () => { throw new Error("no shard call"); });
    const subs = (source: string) => (runner.ctx(source, null).authAdmin as AuthAdmin).subscription;
    tenantCommands.userShard = "user";
    await subs(MAIN).count([]);
    const d = new Date().toISOString();
    await sql(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (50, 'Synthetic', 'serial-50@example.test', 0, ?, ?)`, d, d);
    await sql(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (50, 'Synthetic', 'serial-50', ?)`, d);
    for (const [id, owner] of [[51, "the user"], [52, "the organization"]]) await sql(`INSERT INTO "subscription" ("id", "plan", "referenceId", "status") VALUES (?, ?, '50', 'active')`, id!, owner!);
    for (const source of ["org:50", "user:50"]) {
      const a = subs(source);
      for (const call of [a.findMany([]), a.findOne(by("id", "51")), a.count(by("referenceId", "50")), a.update(by("id", "51"), { seats: 9 })]) {
        expect(await thrown(call), source).toMatchObject({ code: "CommandRefused", message: expect.stringMatching(source === "org:50" ? /a user's id or an organization's.*global:main/ : /a user's shard does not/) });
      }
    }
    expect((await subs(MAIN).findMany(by("referenceId", "50"))).map((r) => r.seats)).toEqual([null, null]);
    // The rest of its own rows, as before.
    expect(await (runner.ctx("org:50", null).authAdmin as AuthAdmin).organization.findOne(by("id", "50"))).toMatchObject({ id: "50" });
  });
});
