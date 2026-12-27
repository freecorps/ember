// Whoever stops being a member no longer has the organization active, whatever deleted the row (`src/active-org.ts`), so the
// next token has no claim `org`: at one Auth DO and at N = 4, where the sessions are on the person's own shard. Synthetic
// data only.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthRpc } from "../../src/worker.ts";
import { ORIGIN } from "./auth.config.ts";
import { claimsOf, password, rnd, sendCommandsTo, until } from "./helpers.ts";
import { subsSerial } from "./subscriptions-world.ts";
import { by, type Data, MAIN, type Tenant, tenantWorld } from "./tenant-world.ts";
import { tenantFour, tenantHooks, tenantOne } from "./worker.ts";

type Auth = { fetch(r: Request, env: never): Promise<Response> | Response | null };
async function call(auth: unknown, path: string, token: string, body?: unknown): Promise<any> {
  const res = (await (auth as Auth).fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), env as never))!;
  const text = await res.text();
  expect(res.status, `${path}: ${text}`).toBe(200);
  return JSON.parse(text);
}

afterEach(() => {
  tenantHooks.on = undefined;
  vi.restoreAllMocks();
});

describe.each([1, 4])("N = %i", (N) => {
  const w = tenantWorld(N);
  const auth = N === 1 ? tenantOne : tenantFour;
  const active = async (session: string) => {
    const r = (await w.rowOf("session", session))!;
    return [r.activeOrganizationId, r.activeTeamId];
  };
  const tokenOf = async (session: string) => String((await w.rowOf("session", session))!.token);
  const orgOf = async (session: string) => claimsOf((await call(auth, "/token", await tokenOf(session))).token).org;

  /** An organization on shard 1 with an owner, and a member homed on `home` with two sessions in it and one elsewhere. */
  async function world(home: number) {
    const X = await w.tenant(1, 2);
    w.applied(await w.update(MAIN, "member", X.member, { role: "owner" }));
    const user = await w.userOn(home);
    const member = await w.make("member", X.id, w.rowsOf.member(X.id, user));
    const other = (await w.tenant(3, 2)).id;
    await w.make("member", other, w.rowsOf.member(other, user));
    return { X, user, member, other, here: [await w.session(user, X.id, X.team), await w.session(user, X.id)], elsewhere: await w.session(user, other) };
  }
  type World = Awaited<ReturnType<typeof world>>;
  const owner = (X: Tenant) => tokenOf(X.session);

  const paths: Array<[string, (p: World) => Promise<unknown>]> = [
    ["the HTTP route", async ({ X, member }) => call(auth, "/organization/remove-member", await owner(X), { memberIdOrEmail: member, organizationId: X.id })],
    ["auth.api", async ({ X, member }) => {
      const headers = new Headers({ authorization: `Bearer ${await owner(X)}`, origin: ORIGIN }) as never;
      expect(await auth.api("removeMember", { headers, body: { memberIdOrEmail: member, organizationId: X.id } }, env as never)).toMatchObject({ ok: true });
    }],
    ["a command", async ({ member }) => w.applied(await w.remove(MAIN, "member", member))],
    ["the member, who leaves", async ({ X, here }) => call(auth, "/organization/leave", await tokenOf(here[0]!), { organizationId: X.id })],
    ["the organization's delete", async ({ X }) => call(auth, "/organization/delete", await owner(X), { organizationId: X.id })],
  ];
  // The member with the organization, or homed on another shard.
  describe.each(N === 1 ? [0] : [1, 3])("the member homed on shard %i", (home) => {
    it.each(paths)("removed by %s: no session of theirs has it active, and the next token has no org", async (by, remove) => {
      const p = await world(home);
      expect(await orgOf(p.here[0]!)).toBe(p.X.id);
      await remove(p);
      const cleared = await Promise.all(p.here.map((s) => until(() => active(s), (a) => a[0] === null, 5_000)));
      // On the session of the request itself Better Auth may clear the organization first, and it leaves the team there.
      const self = by.includes("leaves");
      expect(self ? cleared[0]![0] : cleared[0]).toEqual(self ? null : [null, null]);
      expect(cleared[1]).toEqual([null, null]);
      expect(await Promise.all([...p.here, p.elsewhere].map(orgOf))).toEqual([undefined, undefined, p.other]);
      // The other members are where they were, unless the organization is gone.
      if (by.includes("delete")) expect((await until(() => active(p.X.session), (a) => a[0] === null, 5_000))[0]).toBeNull();
      else expect(await active(p.X.session)).toEqual([p.X.id, p.X.team]);
    });
  });

  it("a role that changes, a team left and a member added back clear nothing", async () => {
    const { X, user, member, here } = await world(3);
    w.applied(await w.update(MAIN, "member", member, { role: "admin" }));
    w.applied(await w.remove(MAIN, "teamMember", X.teamMember));
    expect([await active(here[0]!), await active(X.session)]).toEqual([[X.id, X.team], [X.id, X.team]]);
    w.applied(await w.remove(MAIN, "member", member));
    await until(() => active(here[0]!), (a) => a[0] === null, 5_000);
    await w.make("member", X.id, w.rowsOf.member(X.id, user));
    const again = await w.session(user, X.id);
    expect([await orgOf(again), await active(here[0]!)]).toEqual([X.id, [null, null]]);
  });

  // The organization's own shard signs out whom it has removed, as before the trigger (docs/design/auth-commands.md §7.1).
  describe.each(N === 1 ? [0] : [1, 3])("signed out by the organization's shard, the member homed on shard %i", (home) => {
    const cleared = (p: World) => until(() => Promise.all(p.here.map(active)), (a) => a.every((x) => x[0] === null), 5_000);
    const removed = async () => {
      const p = await world(home);
      w.applied(await w.remove(p.X.from, "member", p.member));
      await cleared(p);
      return p;
    };
    const signOut = (source: string, p: World, ...more: unknown[]) => w.to(w.at(p.user), source, "session", "deleteMany", [...by("userId", p.user), ...more]);
    const left = async (p: World) => (await Promise.all([...p.here, p.elsewhere].map((s) => w.rowOf("session", s)))).map((r) => r !== undefined);
    const kept = (p: World) => w.on(w.at(p.user), `SELECT "session" FROM "_ember_active_org_ended" WHERE "org" = ?`, p.X.id);

    it.each([["one mutation", 1], ["two mutations", 2]])("member.delete, then session.deleteMany, in %s: their sessions in it end, with the app's hook", async (_in, mutations) => {
      const p = await world(home);
      const ended: string[] = [];
      tenantHooks.on = (model, op) => void (model === "session" && op === "delete" && ended.push(op));
      await sendCommandsTo(p.X.from, auth);
      try {
        const commands = [{ model: "member", op: "delete", where: by("id", p.member) }, { model: "session", op: "deleteMany", where: by("userId", p.user) }];
        for (const some of mutations === 1 ? [commands] : commands.map((c) => [c])) {
          const res = await SELF.fetch(`${ORIGIN}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:issue", args: { commands: some }, shard: p.X.from }) });
          expect(res.status).toBe(200);
          if (mutations === 2 && some[0]!.model === "member") await cleared(p);
        }
        expect(await until(() => left(p), (l) => !l[0] && !l[1], 10_000)).toEqual([false, false, true]);
        expect(ended.length).toBeGreaterThanOrEqual(2);
      } finally {
        await sendCommandsTo(p.X.from);
      }
    });

    it("one by one too, and by the organization's id, which the sessions no longer have; then nothing of them is kept", async () => {
      const p = await removed();
      expect(await kept(p)).toHaveLength(2);
      const third = await w.session(p.user, p.X.id);
      w.applied(await w.remove(p.X.from, "session", p.here[0]!));
      w.applied(await signOut(p.X.from, p, ...by("activeOrganizationId", p.X.id)), { count: 2 });
      expect([await left(p), await w.rowOf("session", third), await kept(p)]).toEqual([[false, false, true], undefined, []]);
    });

    it("nobody else's organization can, nor this one for another person's session", async () => {
      const p = await removed();
      const Y = await w.tenant(2, 3);
      for (const s of p.here) expect(w.answer(await w.remove(Y.from, "session", s))).toEqual(w.answer(await w.remove(Y.from, "session", w.idOn(w.at(p.user)))));
      w.applied(await signOut(Y.from, p), { count: 0 });
      expect(w.code(await w.remove(p.X.from, "session", Y.session))).toBe("NotFound");
      expect(w.code(await w.remove(p.X.from, "session", p.elsewhere))).toBe("NotFound");
      // An OR of the command's own widens nothing.
      w.applied(await signOut(p.X.from, p, { field: "id", value: p.elsewhere, connector: "OR" }, { field: "id", value: Y.session, connector: "OR" }), { count: 0 });
      expect(await left(p)).toEqual([true, true, true]);
    });

    it("the right ends when the active organization is written again: another, none, or by the organization itself", async () => {
      const p = await removed();
      const [a, b] = p.here as [string, string];
      const third = await w.session(p.user, null);
      await call(auth, "/organization/set-active", await tokenOf(a), { organizationId: p.other });
      expect(w.code(await w.remove(p.X.from, "session", a))).toBe("NotFound");
      await call(auth, "/organization/set-active", await tokenOf(a), { organizationId: null });
      expect(w.code(await w.remove(p.X.from, "session", a))).toBe("NotFound");
      w.applied(await w.update(p.X.from, "session", b, { activeOrganizationId: null }), { activeOrganizationId: null });
      expect(w.code(await w.remove(p.X.from, "session", b))).toBe("NotFound");
      expect(w.code(await w.remove(p.X.from, "session", third))).toBe("NotFound");
      expect([await left(p), await kept(p)]).toEqual([[true, true, true], []]);
    });

    if (N > 1 && home !== 1)
      it("also before the person's home has heard of the delete, and after it", async () => {
        const [p, q] = [await world(home), await world(home)];
        let late = true;
        const proto = await runInDurableObject(w.stub(home), (i) => Object.getPrototypeOf(i) as { deliver(m: unknown): Promise<number> });
        const { deliver } = proto;
        vi.spyOn(proto, "deliver").mockImplementation(function (this: unknown, m) {
          return late ? Promise.reject(new Error("late (test)")) : deliver.call(this, m);
        });
        for (const x of [p, q]) w.applied(await w.remove(x.X.from, "member", x.member));
        expect((await active(p.here[1]!))[0]).toBe(p.X.id);
        w.applied(await signOut(p.X.from, p), { count: 2 });
        late = false;
        await runInDurableObject(w.stub(1), (_i, s) => s.storage.setAlarm(Date.now()));
        await until(() => active(q.here[0]!), (a) => a[0] === null, 15_000);
        w.applied(await signOut(q.X.from, q), { count: 2 });
        expect([await left(p), await left(q)]).toEqual([[false, false, true], [false, false, true]]);
      });
  });

  if (N === 1)
    it("one of two rows from before #611 goes: the other still makes them a member", async () => {
      const { X, member, here } = await world(0);
      const twin = await w.double(member);
      w.applied(await w.remove(MAIN, "member", member));
      expect(await active(here[0]!)).toEqual([X.id, X.team]);
      w.applied(await w.remove(MAIN, "member", twin));
      expect(await active(here[0]!)).toEqual([null, null]);
    });
});

it("with integer ids, which a session holds as text", async () => {
  const signUp = () => call(subsSerial, "/sign-up/email", "", { email: `active-${rnd()}@example.test`, password, name: "Synthetic" }) as Promise<{ token: string; user: Data }>;
  const [owner, bea] = [await signUp(), await signUp()];
  const org = await call(subsSerial, "/organization/create", owner.token, { name: "Synthetic", slug: `active-${rnd()}` });
  const i = await call(subsSerial, "/organization/invite-member", owner.token, { email: bea.user.email, role: "member", organizationId: org.id });
  await runInDurableObject(env.AUTH_SUBS_SERIAL.get(env.AUTH_SUBS_SERIAL.idFromName("auth")), (_i, s) => void s.storage.sql.exec(`UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?`, String(bea.user.email)));
  const { member } = await call(subsSerial, "/organization/accept-invitation", bea.token, { invitationId: i.id });
  const org_ = async () => claimsOf((await call(subsSerial, "/token", bea.token)).token).org;
  expect(String(await org_())).toBe(String(org.id));
  await call(subsSerial, "/organization/remove-member", owner.token, { memberIdOrEmail: String(member.id), organizationId: String(org.id) });
  expect(await org_()).toBeUndefined();
  // Its shard may still end the session, named by its integer id.
  const auth = env.AUTH_SUBS_SERIAL.get(env.AUTH_SUBS_SERIAL.idFromName("auth"));
  const of = () => runInDurableObject(auth, (_i, s) => s.storage.sql.exec(`SELECT "id" FROM "session" WHERE "userId" = ?`, Number(bea.user.id)).toArray());
  const n = (await of()).length;
  expect(n).toBeGreaterThan(0);
  const c = { id: rnd(), model: "session", op: "deleteMany", where: by("userId", String(bea.user.id)), data: {}, createdAt: Date.now() };
  expect(await (auth as unknown as AuthRpc).applyCommands(`org:${org.id}`, [c])).toMatchObject([{ ok: true, result: { count: 1 } }]);
  expect(await of()).toHaveLength(n - 1);
});
