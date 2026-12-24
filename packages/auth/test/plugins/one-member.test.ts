// #611: one `member` row per person and organization, held by the write itself, at one Auth DO and at N = 4. Two writers at
// once are made by a hook of the app that waits: each finds no member, and only the insert can tell. #605: a team is
// never moved to another organization. Synthetic data only. (SSO, writes sent to another Auth shard, and an update by
// the adapter: test/node/one-member.test.ts.)
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ORIGIN } from "./auth.config.ts";
import { until } from "./helpers.ts";
import { by, type Data, MAIN, now, type Row, type Tenant, tenantWorld } from "./tenant-world.ts";
import { tenantFour, tenantHooks, tenantOne } from "./worker.ts";

const ALREADY = { code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION", message: "User is already a member of this organization" };

afterEach(() => {
  tenantHooks.joining = undefined;
  tenantHooks.on = undefined;
});

describe.each([1, 4])("N = %i", (N) => {
  const w = tenantWorld(N);
  const auth = N === 1 ? tenantOne : tenantFour;
  const add = (userId: string, organizationId: string, more: Data = {}) => auth.api("addMember", { body: { userId, role: "member", organizationId, ...more } }, env as never);
  let X: Tenant;
  beforeEach(async () => void (X = await w.tenant(1, 2)));
  const members = async (user: string, org = X.id) => (await w.on(w.at(org), `SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, org, user)).map((r) => r.id as string);

  /** Holds the app's hook of `who` until `run` is over: what the endpoint looked up before it is out of date by then. */
  function during(who: "accept" | "addMember", run: () => Promise<void>) {
    const s = { waiting: 0, go: false };
    tenantHooks.joining = async (joins) => {
      if (joins !== who || s.go) return;
      s.waiting++;
      await until(async () => s.go, Boolean, 5_000);
    };
    return (async () => {
      try {
        await until(async () => s.waiting, (n) => n > 0, 5_000);
        await run();
      } finally {
        s.go = true;
      }
    })();
  }

  // The accepting user with the organization, or homed on another shard.
  describe.each(N === 1 ? [0] : [1, 3])("the person homed on shard %i", (home) => {
    /** Somebody invited to the organization's team, and their accept. */
    async function invited() {
      const user = await w.userOn(home);
      const session = await w.session(user, null);
      const token = (await w.on(w.at(user), `SELECT "token" FROM "session" WHERE "id" = ?`, session))[0]!.token as string;
      const email = (await w.rowOf("user", user))!.email as string;
      const id = await w.make("invitation", X.id, { organizationId: X.id, email, role: "member", status: "pending", expiresAt: now() + 60_000, inviterId: X.user, createdAt: now(), teamId: X.team });
      const accept = async () => {
        const r = await (auth.fetch(new Request(`${ORIGIN}/api/auth/organization/accept-invitation`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, authorization: `Bearer ${token}` }, body: JSON.stringify({ invitationId: id }) }), env as never) as Promise<Response>);
        return { status: r.status, json: (await r.json()) as Data, cookies: r.headers.getSetCookie() };
      };
      const state = async () => {
        const [invitation, team, signedIn] = (await Promise.all([w.rowOf("invitation", id), w.rowOf("team", X.team), w.rowOf("session", session)])) as [Row, Row, Row];
        const inTeam = (await w.on(w.at(X.id), `SELECT 1 FROM "teamMember" WHERE "teamId" = ? AND "userId" = ?`, X.team, user)).length;
        return { invitation: invitation.status, inTeam, seats: Number(team.memberCount), active: [signedIn.activeOrganizationId, signedIn.activeTeamId] };
      };
      return { user, accept, state };
    }

    it.each([
      ["an addMember", async (user: string): Promise<void> => expect(await add(user, X.id)).toMatchObject({ ok: true })],
      ["a command", async (user: string): Promise<void> => void (await w.make("member", X.id, w.rowsOf.member(X.id, user)))],
    ] as const)("%s during their accept: one member; the accept is refused whole, and good again once they are removed", async (_by, join) => {
      const p = await invited();
      const before = await p.state();
      const [refused] = await Promise.all([p.accept(), during("accept", () => join(p.user))]);
      expect([refused.status, refused.json]).toEqual([400, ALREADY]);
      // No cookie of a session with the team active either: its write was rolled back.
      expect(refused.cookies).toEqual([]);
      expect(await p.state()).toEqual(before);
      expect(before).toMatchObject({ invitation: "pending", inTeam: 0, active: [null, null] });
      const [member, ...more] = await members(p.user);
      expect(more).toEqual([]);

      w.applied(await w.remove(MAIN, "member", member!));
      expect(await p.accept()).toMatchObject({ status: 200 });
      expect([await members(p.user), await p.state()]).toMatchObject([[expect.any(String)], { invitation: "accepted", inTeam: 1, seats: before.seats + 1, active: [X.id, X.team] }]);
    });

    it("two addMember calls whose hook waits, into a team: one member, in the team once; the other is Better Auth's refusal", async () => {
      const user = await w.userOn(home);
      const seats = Number((await w.rowOf("team", X.team))!.memberCount);
      let waiting = 0;
      tenantHooks.joining = async () => {
        waiting++;
        await until(async () => waiting, (n) => n >= 2, 5_000);
      };
      const both = await Promise.all([add(user, X.id, { teamId: X.team }), add(user, X.id, { teamId: X.team })]);
      expect(both.filter((r) => r.ok), JSON.stringify(both)).toHaveLength(1);
      expect(both.find((r) => !r.ok)).toMatchObject({ error: { status: 400, ...ALREADY } });
      expect(await members(user)).toHaveLength(1);
      expect(Number((await w.rowOf("team", X.team))!.memberCount)).toBe(seats + 1);
    });

    it("a command during an addMember: one member; a command for a member says the same, as a Conflict", async () => {
      const user = await w.userOn(home);
      const [refused] = await Promise.all([add(user, X.id), during("addMember", async () => void (await w.make("member", X.id, w.rowsOf.member(X.id, user))))]);
      expect(refused).toMatchObject({ ok: false, error: { status: 400, ...ALREADY } });
      for (const source of [X.from, MAIN]) {
        const again = await w.to(w.at(X.id), source, "member", "create", [], { id: w.idOn(1), ...w.rowsOf.member(X.id, user) });
        expect(w.answer(again)).toEqual({ code: "Conflict", message: ALREADY.message });
      }
      expect(await members(user)).toHaveLength(1);
    });

    it("the same command again, after its row is there: its own answer, the same row", async () => {
      const user = await w.userOn(home);
      const [id, command] = [w.idOn(1), crypto.randomUUID().replaceAll("-", "")];
      const send = () => w.to(w.at(X.id), MAIN, "member", "create", [], { id, ...w.rowsOf.member(X.id, user) }, { id: command });
      const first = await send();
      w.applied(first, { id });
      expect(await send()).toEqual(first);
      expect(await members(user)).toEqual([id]);
    });
  });

  it("a member twice from before: no third row; both rows are updated and deleted, by command and by Better Auth", async () => {
    const twin = await w.double(X.member);
    expect((await members(X.user)).sort()).toEqual([X.member, twin].sort());
    expect(await add(X.user, X.id)).toMatchObject({ ok: false, error: ALREADY });
    await expect(w.on(w.at(X.id), `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', 0)`, w.idOn(1), X.id, X.user)).rejects.toThrow(ALREADY.code);

    const owner = await w.userOn(1);
    await w.make("member", X.id, { ...w.rowsOf.member(X.id, owner), role: "owner" });
    const token = (await w.on(w.at(owner), `SELECT "token" FROM "session" WHERE "id" = ?`, await w.session(owner, X.id)))[0]!.token as string;
    const api = (endpoint: string, body: Data) => auth.api(endpoint, { body: { organizationId: X.id, ...body }, headers: [["authorization", `Bearer ${token}`]] }, env as never);
    for (const id of [X.member, twin]) {
      w.applied(await w.update(X.from, "member", id, { role: "admin" }));
      expect(await api("updateMemberRole", { memberId: id, role: "member" })).toMatchObject({ ok: true });
      expect((await w.rowOf("member", id))!.role).toBe("member");
      // Every column again, as they are: no other row than before.
      const row = (await w.rowOf("member", id))!;
      await w.on(w.at(X.id), `UPDATE "member" SET "organizationId" = ?, "userId" = ?, "role" = 'admin' WHERE "id" = ?`, row.organizationId!, row.userId!, id);
      expect((await w.rowOf("member", id))!.role).toBe("admin");
    }
    expect(await api("removeMember", { memberIdOrEmail: twin })).toMatchObject({ ok: true });
    w.applied(await w.remove(X.from, "member", X.member));
    expect(await members(X.user)).toEqual([]);
    expect(await add(X.user, X.id)).toMatchObject({ ok: true });
  });

  it("the documented query finds who is a member twice, with both rows", async () => {
    const twin = await w.double(X.member);
    const rows = await w.on(w.at(X.id), `SELECT "organizationId", "userId", COUNT(*) AS "rows", json_group_array("id") AS "ids" FROM "member" GROUP BY "organizationId", "userId" HAVING COUNT(*) > 1`);
    const mine = rows.filter((r) => r.organizationId === X.id);
    expect(mine).toMatchObject([{ userId: X.user, rows: 2 }]);
    expect((JSON.parse(String(mine[0]!.ids)) as string[]).sort()).toEqual([X.member, twin].sort());
  });

  it("the check costs the same in a large organization: it never reads the organization's members", async () => {
    const reads = (user: string) =>
      runInDurableObject(w.stub(w.at(X.id)), (_i, s) => {
        const c = s.storage.sql.exec(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") SELECT ?, ?, "userId", 'member', 0 FROM "member" WHERE "id" = ?`, w.idOn(1), X.id, user);
        c.toArray();
        return c.rowsRead;
      });
    // Rows of others there, each a member of another organization on this shard; then of X, two at different sizes.
    const Z = await w.tenant(1, 1);
    const fill = async (count: number) => {
      const ids: string[] = [];
      for (let i = 0; i < count; i++) ids.push(await w.make("member", Z.id, w.rowsOf.member(Z.id, await w.userOn(1))));
      return ids;
    };
    const ids = await fill(42);
    const small = await reads(ids[0]!);
    for (const id of ids.slice(1, 41)) await reads(id);
    expect(await reads(ids[41]!)).toBeLessThanOrEqual(small + 2);
  });

  describe("a team stays in its organization (#605)", () => {
    const said = { code: "CommandRefused", message: "a team row is never moved to another organization: delete it and create the new one" };

    it("a system source does not move it, on this shard or to another one's organization; nor to where it is", async () => {
      const [near, far] = [await w.tenant(1, 1), await w.tenant(3, 0)];
      const before = await w.rowOf("team", X.team);
      for (const organizationId of [near.id, far.id, X.id, null]) {
        expect(w.answer(await w.update(MAIN, "team", X.team, { name: "Moved", organizationId }))).toEqual(said);
        expect(w.answer(await w.to(w.at(X.id), MAIN, "team", "update", by("organizationId", X.id), { organizationId }))).toEqual(said);
      }
      expect(await w.rowOf("team", X.team)).toEqual(before);
      w.applied(await w.update(MAIN, "team", X.team, { name: "Renamed" }), { name: "Renamed", organizationId: X.id });
    });

    it("nor does a hook of the app, in a command", async () => {
      const near = await w.tenant(1, 1);
      tenantHooks.on = (model, op) => (model === "team" && op === "update" ? { data: { organizationId: near.id } } : undefined);
      for (const source of [MAIN, X.from]) expect(w.code(await w.update(source, "team", X.team, { name: "Moved" }))).toBe("CommandRefused");
      expect(await w.rowOf("team", X.team)).toMatchObject({ organizationId: X.id, name: "Synthetic team" });
    });
  });
});

it("integer ids: the same rule", async () => {
  const stub = env.AUTH_TENANT_SERIAL.get(env.AUTH_TENANT_SERIAL.idFromName("one-member"));
  await (stub as unknown as { stats(): Promise<unknown> }).stats();
  await runInDurableObject(stub, (_i, s) => {
    const { sql } = s.storage;
    const at = new Date().toISOString();
    for (const u of [7, 8]) sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'Synthetic', ?, 0, ?, ?)`, u, `serial-${u}@example.test`, at, at);
    sql.exec(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (5, 'Synthetic', 'serial-5', ?)`, at);
    const join = (org: unknown, user: unknown) => sql.exec(`INSERT INTO "member" ("organizationId", "userId", "role", "createdAt") VALUES (?, ?, 'member', ?)`, org as string, user as string, at);
    join(5, 7);
    join("5", "8");
    for (const [o, u] of [[5, 7], ["5", "7"], [5, 8]]) expect(() => join(o, u)).toThrow(ALREADY.code);
    expect(() => sql.exec(`UPDATE "member" SET "userId" = '7' WHERE "userId" = 8`)).toThrow(ALREADY.code);
  });
});
