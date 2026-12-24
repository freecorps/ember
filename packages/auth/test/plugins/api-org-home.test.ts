// #589, #604: `auth.api(…)` for an organization on another Auth shard than the caller's session. Better Auth's
// `removeMember`, `leaveOrganization`, `removeTeam`, `deleteOrganization`, `addMember`, `addTeamMember` and
// `acceptInvitation` write rows in a transaction and need the answer, so they run on the organization's home. The issues'
// tables, with teams on, at one Auth DO and at N = 4.
import { env } from "cloudflare:test";
import { APIError } from "better-auth/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthApiInput, AuthRpc } from "../../src/worker.ts";
import { ORIGIN, until } from "./helpers.ts";
import { now, tenantWorld, type Data } from "./tenant-world.ts";
import { tenantFour, tenantHooks, tenantOne } from "./worker.ts";

afterEach(() => {
  vi.restoreAllMocks();
  tenantHooks.removing = undefined;
});

describe.each([1, 4])("a server-side call for an organization of another Auth shard, N = %i", (N) => {
  const w = tenantWorld(N);
  const auth = N === 1 ? tenantOne : tenantFour;
  const api = (endpoint: string, token: string, body: Data, more: [string, string][] = []) =>
    auth.api(endpoint, { body, headers: [["authorization", `Bearer ${token}`], ...more] }, env as never);

  /** An organization on shard 1 with two teams; its owner's session is homed on `home`, a member on shard 2, in both teams. */
  async function world(home: number, active = false) {
    const t = await w.tenant(1, 2);
    const owner = await w.userOn(home);
    const ownerMember = await w.make("member", t.id, { ...w.rowsOf.member(t.id, owner), role: "owner" });
    const team2 = await w.make("team", t.id, w.rowsOf.team(t.id));
    const inTeam2 = await w.make("teamMember", team2, { teamId: team2, userId: t.user, createdAt: now() });
    const tokenOf = async (user: string, session: string) => (await w.on(w.at(user), `SELECT "token" FROM "session" WHERE "id" = ?`, session))[0]!.token as string;
    const email = (await w.rowOf("user", t.user))!.email as string;
    return { ...t, owner, ownerMember, team2, inTeam2, email, ownerToken: await tokenOf(owner, await w.session(owner, active ? t.id : null)), memberToken: await tokenOf(t.user, t.session) };
  }
  const left = async (t: { member: string; teamMember: string; inTeam2: string }) => [await w.rowOf("member", t.member), await w.rowOf("teamMember", t.teamMember), await w.rowOf("teamMember", t.inTeam2)].map((r) => r !== undefined);

  // Shard 1 is the organization's own: the case that worked.
  describe.each(N === 1 ? [0] : [1, 3])("the caller's session on shard %i", (home) => {
    it.each([
      ["by member id", (t: Awaited<ReturnType<typeof world>>) => ({ memberIdOrEmail: t.member, organizationId: t.id }), false],
      ["by email", (t: Awaited<ReturnType<typeof world>>) => ({ memberIdOrEmail: t.email, organizationId: t.id }), false],
      ["by email, with the active organization only", (t: Awaited<ReturnType<typeof world>>) => ({ memberIdOrEmail: t.email }), true],
    ] as const)("removeMember %s: the member and their team rows are gone", async (_name, body, active) => {
      const t = await world(home, active);
      expect(await api("removeMember", t.ownerToken, body(t))).toMatchObject({ ok: true, value: { member: { id: t.member, userId: t.user } } });
      expect(await left(t)).toEqual([false, false, false]);
      expect(await w.rowOf("member", t.ownerMember)).toBeDefined();
    });

    it("removeTeam, named or by the active organization: the team and its members are gone, the other's stay", async () => {
      for (const active of [false, true]) {
        const t = await world(home, active);
        expect(await api("removeTeam", t.ownerToken, { teamId: t.team, ...(active ? {} : { organizationId: t.id }) })).toMatchObject({ ok: true });
        expect(await w.rowOf("team", t.team)).toBeUndefined();
        expect(await left(t)).toEqual([true, false, true]);
      }
    });

    it("a refusal is Better Auth's, and writes nothing: no right, no organization, no session", async () => {
      const t = await world(home);
      expect(await api("removeMember", t.memberToken, { memberIdOrEmail: t.ownerMember, organizationId: t.id })).toMatchObject({ ok: false, error: { status: 400 } });
      expect(await api("removeMember", t.ownerToken, { memberIdOrEmail: t.member })).toMatchObject({ ok: false, error: { status: 400, code: "NO_ACTIVE_ORGANIZATION" } });
      expect(await api("removeMember", w.idOn(home), { memberIdOrEmail: t.member, organizationId: t.id })).toMatchObject({ ok: false, error: { status: 401 } });
      expect(await left(t)).toEqual([true, true, true]);
    });
  });

  it("leaveOrganization, the member homed on another shard: gone, and no longer active in their session", async () => {
    const t = await world(N === 1 ? 0 : 3);
    expect(await api("leaveOrganization", t.memberToken, { organizationId: t.id })).toMatchObject({ ok: true, value: { id: t.member } });
    expect(await left(t)).toEqual([false, false, false]);
    expect((await w.rowOf("session", t.session))!.activeOrganizationId).toBeNull();
  });

  it("deleteOrganization: gone with its members and teams, only by its owner", async () => {
    const t = await world(N === 1 ? 0 : 3, true);
    expect(await api("deleteOrganization", t.memberToken, { organizationId: t.id })).toMatchObject({ ok: false, error: { status: 403 } });
    // Better Auth does not take the active one for it.
    expect(await api("deleteOrganization", t.ownerToken, {})).toMatchObject({ ok: false, error: { status: 400 } });
    expect(await left(t)).toEqual([true, true, true]);
    expect(await api("deleteOrganization", t.ownerToken, { organizationId: t.id })).toMatchObject({ ok: true });
    expect(await left(t)).toEqual([false, false, false]);
    expect([await w.rowOf("organization", t.id), await w.rowOf("team", t.team), await w.rowOf("member", t.ownerMember)]).toEqual([undefined, undefined, undefined]);
  });

  describe("into a team (#604)", () => {
    /** What `user` is of `t`: their member rows, their rows in its second team, and that team's own count of members. */
    const joined = async (t: { id: string; team2: string }, user: string) => {
      const rows = async (q: string, ...a: string[]) => (await w.on(w.at(t.id), q, ...a)).map((r) => Number(r.n));
      return [
        ...(await rows(`SELECT COUNT(*) AS n FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, t.id, user)),
        ...(await rows(`SELECT COUNT(*) AS n FROM "teamMember" WHERE "teamId" = ? AND "userId" = ?`, t.team2, user)),
        ...(await rows(`SELECT "memberCount" AS n FROM "team" WHERE "id" = ?`, t.team2)),
      ];
    };
    const homes = N === 1 ? [0] : [1, 3];

    it("addMember with a teamId, the user homed with the organization or elsewhere: both rows, or none", async () => {
      for (const home of homes) {
        const [t, user] = [await world(home), await w.userOn(home)];
        const [, , before] = await joined(t, user);
        const body = { userId: user, role: "member", organizationId: t.id, teamId: t.team2 };
        const add = (b: Data) => auth.api("addMember", { body: b }, env as never);
        // The second write fails: Better Auth takes the member back, which needs the organization's shard too.
        await w.on(w.at(t.id), `CREATE TRIGGER "test_no_team" BEFORE INSERT ON "teamMember" BEGIN SELECT RAISE(ABORT, 'test: no team member'); END`);
        try {
          await expect(add(body)).rejects.toThrow(/no team member/);
        } finally {
          await w.on(w.at(t.id), `DROP TRIGGER "test_no_team"`);
        }
        expect(await joined(t, user)).toEqual([0, 0, before]);
        expect(await add(body)).toMatchObject({ ok: true, value: { userId: user, organizationId: t.id } });
        expect(await joined(t, user)).toEqual([1, 1, before! + 1]);
        expect(await add(body)).toMatchObject({ ok: false, error: { status: 400, code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION" } });
        // Without a team, and by the active organization of the caller's session.
        const [plain, active] = [await w.userOn(home), await w.userOn(home)];
        expect(await add({ userId: plain, role: "member", organizationId: t.id })).toMatchObject({ ok: true });
        expect(await add({ userId: active, role: "member", teamId: t.team2 })).toMatchObject({ ok: false, error: { status: 400, code: "NO_ACTIVE_ORGANIZATION" } });
        const token = (await w.on(w.at(t.owner), `SELECT "token" FROM "session" WHERE "id" = ?`, await w.session(t.owner, t.id)))[0]!.token as string;
        expect(await api("addMember", token, { userId: active, role: "member", teamId: t.team2 })).toMatchObject({ ok: true });
        expect([await joined(t, plain), await joined(t, active)]).toEqual([[1, 0, before! + 2], [1, 1, before! + 2]]);
      }
    });

    it("several addMember calls at once, and one against an accept: one member, the user homed with the organization or elsewhere", async () => {
      const already = { status: 400, code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION" };
      for (const home of homes) {
        const t = await world(home);
        for (const teamId of [undefined, t.team2]) {
          const [, , before] = await joined(t, t.user);
          const add = (userId: string) => auth.api("addMember", { body: { userId, role: "member", organizationId: t.id, ...(teamId ? { teamId } : {}) } }, env as never);
          const one = async (user: string, all: Array<{ ok: boolean; error?: Data }>) => {
            expect(all.filter((r) => r.ok), JSON.stringify(all)).toHaveLength(1);
            for (const r of all) if (!r.ok) expect(r.error).toMatchObject(already);
            const [members, inTeam] = await joined(t, user);
            expect([members, teamId ? inTeam : 0], JSON.stringify(all)).toEqual([1, teamId ? 1 : 0]);
          };
          const user = await w.userOn(home);
          await one(user, await Promise.all([add(user), add(user), add(user)]));

          const invited = await w.userOn(home);
          const token = (await w.on(w.at(invited), `SELECT "token" FROM "session" WHERE "id" = ?`, await w.session(invited, null)))[0]!.token as string;
          const invitationId = await w.make("invitation", t.id, { organizationId: t.id, email: (await w.rowOf("user", invited))!.email, role: "member", status: "pending", expiresAt: now() + 60_000, inviterId: t.owner, createdAt: now(), ...(teamId ? { teamId } : {}) });
          await one(invited, await Promise.all([api("acceptInvitation", token, { invitationId }), add(invited)]));
          expect((await joined(t, invited))[2]).toBe(before! + (teamId ? 2 : 0));
        }
      }
    });

    it("addTeamMember, the organization named or active; a caller with no right adds nobody", async () => {
      for (const home of homes) {
        for (const active of [false, true]) {
          const t = await world(home, active);
          const user = await w.userOn(home);
          await w.make("member", t.id, w.rowsOf.member(t.id, user));
          const [, , before] = await joined(t, user);
          const body = { userId: user, teamId: t.team2, ...(active ? {} : { organizationId: t.id }) };
          expect(await api("addTeamMember", t.memberToken, { ...body, organizationId: t.id })).toMatchObject({ ok: false, error: { status: 403 } });
          expect(await joined(t, user)).toEqual([1, 0, before]);
          expect(await api("addTeamMember", t.ownerToken, body)).toMatchObject({ ok: true, value: { userId: user, teamId: t.team2 } });
          expect(await joined(t, user)).toEqual([1, 1, before! + 1]);
        }
      }
    });

    it("acceptInvitation to a team: a member of both, active in the session; somebody else's stays pending", async () => {
      for (const home of homes) {
        const [t, user] = [await world(home), await w.userOn(home)];
        const session = await w.session(user, null);
        const token = (await w.on(w.at(user), `SELECT "token" FROM "session" WHERE "id" = ?`, session))[0]!.token as string;
        const email = (await w.rowOf("user", user))!.email as string;
        const invitationId = await w.make("invitation", t.id, { organizationId: t.id, email, role: "member", status: "pending", expiresAt: now() + 60_000, inviterId: t.owner, createdAt: now(), teamId: t.team2 });
        const [, , before] = await joined(t, user);
        expect(await api("acceptInvitation", t.memberToken, { invitationId })).toMatchObject({ ok: false, error: { status: 403 } });
        expect((await w.rowOf("invitation", invitationId))!.status).toBe("pending");
        expect(await api("acceptInvitation", token, { invitationId })).toMatchObject({ ok: true, value: { member: { userId: user, organizationId: t.id } } });
        expect(await joined(t, user)).toEqual([1, 1, before! + 1]);
        expect(await w.rowOf("session", session)).toMatchObject({ activeOrganizationId: t.id, activeTeamId: t.team2 });
      }
    });

    it("several removals of one member at once, with a hook that waits: Better Auth's own, at one Auth DO too", async () => {
      const t = await world(N === 1 ? 0 : 3);
      const ran: string[] = [];
      tenantHooks.removing = async (when) => {
        ran.push(when);
        if (when === "before") await until(async () => ran.length, (n) => n >= 3, 5_000);
      };
      const all = await Promise.all([1, 2, 3].map(() => api("removeMember", t.ownerToken, { memberIdOrEmail: t.member, organizationId: t.id })));
      expect(all.map((r) => r.ok)).toEqual([true, true, true]);
      expect(ran.filter((x) => x === "after")).toHaveLength(3);
      expect(await left(t)).toEqual([false, false, false]);
    });
  });

  it("a stale cookie cache is not read when the query disables it: the organization is the row's", async () => {
    const [t, before] = [await world(N === 1 ? 0 : 3), await w.tenant(2, 2)];
    const session = await w.session(t.owner, before.id);
    const token = (await w.on(w.at(t.owner), `SELECT "token" FROM "session" WHERE "id" = ?`, session))[0]!.token as string;
    const authorization: [string, string] = ["authorization", `Bearer ${token}`];
    const res = (await auth.fetch(new Request(`${ORIGIN}/api/auth/get-session`, { headers: [authorization] }), env as never))!;
    expect(await res.json()).toMatchObject({ session: { activeOrganizationId: before.id } });
    const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");
    expect(cookie).toContain("session_data=");
    await w.on(w.at(t.owner), `UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?`, t.id, session);
    const remove = (query?: Data) => auth.api("removeMember", { body: { memberIdOrEmail: t.email }, headers: [authorization, ["cookie", cookie]], ...(query ? { query } : {}) }, env as never);
    // With the cache, Better Auth takes the organization it still names.
    expect(await remove()).toMatchObject({ ok: false, error: { status: 400 } });
    expect(await left(t)).toEqual([true, true, true]);
    expect(await remove({ disableCookieCache: true })).toMatchObject({ ok: true, value: { member: { id: t.member } } });
    expect(await left(t)).toEqual([false, false, false]);
  });

  it("an app's hook that throws the code of a misrouted call: its error is the answer, and nothing runs twice", async () => {
    for (const when of ["before", "after"] as const) {
      const t = await world(N === 1 ? 0 : 3);
      const ran: string[] = [];
      tenantHooks.removing = (w) => {
        ran.push(w);
        if (w === when) throw new APIError("CONFLICT", { code: "AuthMisrouted", message: "AuthMisrouted: the app's own" });
      };
      expect(await api("removeMember", t.ownerToken, { memberIdOrEmail: t.member, organizationId: t.id })).toEqual({ ok: false, error: { status: 409, code: "AuthMisrouted", message: "AuthMisrouted: the app's own" } });
      expect(ran).toEqual(when === "before" ? ["before"] : ["before", "after"]);
      expect((await left(t))[0]).toBe(when === "before");
    }
  });

  if (N === 1) return;

  it("one call to the organization's shard; an endpoint that works where it is stays there", async () => {
    const t = await world(3);
    const calls: Array<[number, string]> = [];
    const real = tenantFour.Auth.prototype.api;
    vi.spyOn(tenantFour.Auth.prototype, "api").mockImplementation(async function (this: AuthRpc & { ctx: DurableObjectState }, endpoint: string, input?: AuthApiInput, home?: number) {
      calls.push([[0, 1, 2, 3].findIndex((k) => w.stub(k).id.equals(this.ctx.id)), endpoint]);
      return real.call(this as never, endpoint, input, home);
    } as never);
    await api("updateMemberRole", t.ownerToken, { memberId: t.member, role: "admin", organizationId: t.id });
    expect(await api("removeMember", t.ownerToken, { memberIdOrEmail: t.member, organizationId: t.id })).toMatchObject({ ok: true });
    expect(calls).toEqual([[3, "updateMemberRole"], [3, "removeMember"], [1, "removeMember"]]);
  });

  it("a call named for another shard than the one it reached is refused, and an older target's refusal is not an answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await world(3);
    const input: AuthApiInput = { body: { memberIdOrEmail: t.member, organizationId: t.id }, headers: [["authorization", `Bearer ${t.ownerToken}`]] };
    const direct = w.stub(2) as unknown as AuthRpc;
    expect(await direct.api("removeMember", input, 1)).toMatchObject({ ok: false, error: { code: "AuthMisrouted" } });
    expect(await direct.api("removeMember", input)).toMatchObject({ ok: false, error: { code: "AuthMisrouted" } });
    // A target from before #589: it reads two arguments, and refuses a credential of another shard. Then as it was.
    const real = tenantFour.Auth.prototype.api;
    let older = 0;
    const old = vi.spyOn(tenantFour.Auth.prototype, "api").mockImplementation(async function (this: AuthRpc, endpoint: string, i?: AuthApiInput, home?: number) {
      if (home !== undefined) older++;
      return real.call(this as never, endpoint, i);
    } as never);
    expect(await api("removeMember", t.ownerToken, input.body as Data)).toMatchObject({ ok: false, error: { code: "AuthNotRoutable" } });
    expect(older).toBe(1);
    old.mockRestore();
    // No answer at all: the call fails, and nothing runs here.
    const lost = vi.spyOn(tenantFour.Auth.prototype, "api").mockImplementation(async function (this: AuthRpc, endpoint: string, i?: AuthApiInput, home?: number) {
      if (home !== undefined) throw new Error("test: the connection was lost");
      return real.call(this as never, endpoint, i);
    } as never);
    await expect(api("removeMember", t.ownerToken, input.body as Data)).rejects.toThrow(/connection was lost/);
    lost.mockRestore();
    expect(await left(t)).toEqual([true, true, true]);
  });
});
