// Whoever stops being a member no longer has the organization active, whatever deleted the row (`src/active-org.ts`), so the
// next token has no claim `org`: at one Auth DO and at N = 4, where the sessions are on the person's own shard. Synthetic
// data only.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ORIGIN } from "./auth.config.ts";
import { claimsOf, password, rnd, until } from "./helpers.ts";
import { subsSerial } from "./subscriptions-world.ts";
import { type Data, MAIN, type Tenant, tenantWorld } from "./tenant-world.ts";
import { tenantFour, tenantOne } from "./worker.ts";

type Auth = { fetch(r: Request, env: never): Promise<Response> | Response | null };
async function call(auth: unknown, path: string, token: string, body?: unknown): Promise<any> {
  const res = (await (auth as Auth).fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), env as never))!;
  const text = await res.text();
  expect(res.status, `${path}: ${text}`).toBe(200);
  return JSON.parse(text);
}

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
});
