// #589: `auth.api(…)` for an organization on another Auth shard than the caller's session. Better Auth's `removeMember`,
// `leaveOrganization`, `removeTeam` and `deleteOrganization` delete rows in a transaction and need the count, so they run on
// the organization's home. The issue's table, with teams on, at one Auth DO and at N = 4.
import { env } from "cloudflare:test";
import { APIError } from "better-auth/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthApiInput, AuthRpc } from "../../src/worker.ts";
import { ORIGIN } from "./helpers.ts";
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
