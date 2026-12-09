/**
 * #217 c4a-9 (D-82, review A-2, A-3, A-11 on #381): a member or team-member row for a user homed on another shard than
 * the organization is refused (`AuthNotRoutable`, naming c5a) while the shard's schema still references the user
 * table, by the organization plugin's own hooks, before anything is written: on every path (HTTP JSON and form, and
 * `api()`), on whatever shard serves it, the user's home compared with the organization's by their ids' tags. Real
 * Better Auth on Ember's adapter and router (`directory-harness.ts`), the foreign key to the user table in place (the
 * DDL before c5a). The other branch (the reference dropped: the accept commits) is c3b's `test/rerun.test.ts`.
 */
import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { apiShard, importPlaceKey, shardOf, taggedRandom } from "../../src/routing.ts";
import { routeRequest, type RouteHost } from "../../src/shards/route.ts";
import { cluster, KEY, ORIGIN, pluginsConfig, type Cluster } from "./directory-harness.ts";

const cookieOf = (h: Headers) =>
  h
    .getSetCookie()
    .map((s) => s.split(";")[0])
    .join("; ");

/** Owner and organization on shard 0, the invitee homed on shard 1, invited. */
async function world(config = pluginsConfig()) {
  const c = await cluster(2, { router: {}, config });
  const sign = async (i: number, email: string) => {
    const r = await c.call(i, "signUpEmail", { body: { email, password: "password-1234", name: "x" }, returnHeaders: true });
    return { id: (r.response.user as { id: string }).id, headers: new Headers({ cookie: cookieOf(r.headers) }) };
  };
  const owner = await sign(0, "owner@example.com");
  const invitee = await sign(1, "invitee@example.com");
  expect([shardOf(owner.id, 2), shardOf(invitee.id, 2)]).toEqual([0, 1]);
  const org = (await c.call(0, "createOrganization", { body: { name: "o", slug: "org-o" }, headers: owner.headers })) as { id: string };
  expect(shardOf(org.id, 2)).toBe(0);
  const invitation = (await c.call(0, "createInvitation", { body: { email: "invitee@example.com", role: "member", organizationId: org.id }, headers: owner.headers })) as { id: string };
  return { c, owner, invitee, org, invitation };
}

/** Every shard's org rows and the invitee's sessions: what a refusal must leave as it found it. */
function rows(c: Cluster, table = "user") {
  return c.shards.map((s) => ({
    member: s.store.peek(`SELECT * FROM "member" ORDER BY "id"`),
    invitation: s.store.peek(`SELECT * FROM "invitation" ORDER BY "id"`),
    session: s.store.peek(`SELECT "id", "activeOrganizationId" FROM "session" ORDER BY "id"`),
    users: s.store.peek(`SELECT COUNT(*) AS n FROM "${table}"`),
    organization: s.store.peek(`SELECT * FROM "organization" ORDER BY "id"`),
    // A slug's active entries (state 2). A pending reservation (state 1) a refused request leaves is the directory's own
    // to cancel (its message, or the pending timeout, §5.2): no organization holds it.
    slugs: s.store.peek(`SELECT "key", "home", "owner" FROM "_ember_auth_dir" WHERE "kind" = 'slug' AND "state" = 2 ORDER BY "key"`),
  }));
}

/**
 * What @better-auth/sso 1.7.28's organization provisioning does last (`assignOrganization`, `dist/index.mjs:258-266`),
 * after the SAML ACS or the OIDC callback has signed the user in: the member row through the adapter, never through
 * the organization plugin's hooks (review B-2's probe). Also a team member row, the same way.
 */
const provision: BetterAuthPlugin = {
  id: "test-provision",
  endpoints: {
    testProvision: createAuthEndpoint("/test/provision", { method: "POST" }, async (ctx) => {
      const b = ctx.body as { organizationId?: string; teamId?: string; userId: string };
      if (b.teamId) await ctx.context.adapter.create({ model: "teamMember", data: { teamId: b.teamId, userId: b.userId, createdAt: new Date() } });
      else await ctx.context.adapter.create({ model: "member", data: { organizationId: b.organizationId, userId: b.userId, role: "member", createdAt: new Date() } });
      return ctx.json({ ok: true });
    }),
  },
};
const withProvision = (o: Parameters<typeof organization>[0] = {}) => {
  const base = pluginsConfig();
  return pluginsConfig({ plugins: [...(base.plugins ?? []).filter((p) => p.id !== "organization"), organization({ async sendInvitationEmail() {}, ...o }), provision] });
};

const refusedC5a = { code: "AuthNotRoutable", message: expect.stringMatching(/AuthNotRoutable: .*user homed on Auth shard 1 in an organization on shard 0.*#217 c5a/) };

describe("c4a-9: a member row for a user homed elsewhere, refused before any write (D-82)", () => {
  it("accept-invitation steered by a client's ?organizationId: the Worker routes by the invitation, and every shard refuses it", async () => {
    const { c, invitee, invitation } = await world();
    const url = `${ORIGIN}/api/auth/organization/accept-invitation?organizationId=${taggedRandom(1 + 2 * 9)}`;
    const request = () =>
      new Request(url, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, cookie: invitee.headers.get("cookie")! }, body: JSON.stringify({ invitationId: invitation.id }) });
    const host: RouteHost = { n: 2, project: "acme", apiKeyHeader: null, placeKey: () => importPlaceKey(KEY), secret: () => "s".repeat(40), stub: () => ({}) as never };
    // The Worker: by the body's invitation id (O = 0), never the query's organization id (A-2).
    expect((await routeRequest(host, request(), "/organization/accept-invitation", {})).shard).toBe(0);
    const before = rows(c);
    // On O, and on the invitee's home H (as if a request reached it anyway): refused, nothing changed anywhere.
    for (const k of [0, 1]) {
      const res = await c.handle(k, request());
      expect([k, res.status]).toEqual([k, 500]);
      expect(await res.json()).toMatchObject(refusedC5a);
      expect(rows(c)).toEqual(before);
    }
    expect(before[0]!.invitation).toMatchObject([{ id: invitation.id, status: "pending" }]);
  });

  it("accept-invitation with a form-encoded body: Better Auth 1.7.28 refuses its media type before the endpoint runs", async () => {
    const { c, invitee, invitation } = await world();
    const before = rows(c);
    const res = await c.handle(
      0,
      new Request(`${ORIGIN}/api/auth/organization/accept-invitation`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: invitee.headers.get("cookie")! },
        body: new URLSearchParams({ invitationId: invitation.id }).toString(),
      }),
    );
    expect(res.status).toBe(415);
    expect(rows(c)).toEqual(before);
  });

  it("api(\"addMember\") (server-only in 1.7.28): refused on the shard apiShard picks and on O, nothing written", async () => {
    const { c, invitee, org } = await world();
    const input = { body: { userId: invitee.id, organizationId: org.id, role: "member" } };
    const before = rows(c);
    for (const k of new Set([apiShard(input, { n: 2, project: "acme" }), 0])) {
      const e = await c.call(k, "addMember", input).then(
        () => null,
        (x: unknown) => x,
      );
      expect(e, `shard ${k}`).toMatchObject({ body: refusedC5a });
      expect(rows(c)).toEqual(before);
    }
  });

  it("a renamed user model keeps the check (the table name from Better Auth's schema)", async () => {
    const { c, invitee, invitation } = await world(pluginsConfig({ user: { modelName: "people" } }));
    expect(c.shards[0]!.store.peek(`SELECT "sql" FROM "sqlite_master" WHERE "name" = 'member'`)[0]!.sql).toMatch(/REFERENCES "people"/);
    const before = rows(c, "people");
    const res = await c.handle(
      0,
      new Request(`${ORIGIN}/api/auth/organization/accept-invitation`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie: invitee.headers.get("cookie")! },
        body: JSON.stringify({ invitationId: invitation.id }),
      }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject(refusedC5a);
    expect(rows(c, "people")).toEqual(before);
  });

  it("a member row written through the adapter (SSO's provisioning path) is refused by the placement's backstop, nothing written (review B-2)", async () => {
    const { c, invitee, org } = await world(withProvision());
    const before = rows(c);
    for (const k of [0, 1]) {
      const e = await c.call(k, "testProvision", { body: { organizationId: org.id, userId: invitee.id } }).then(
        () => null,
        (x: unknown) => x,
      );
      // Never SQLite's `FOREIGN KEY constraint failed`: the router's refusal, naming c5a, before the insert.
      expect(e, `shard ${k}`).toMatchObject({ name: "AuthNotRoutable", message: refusedC5a.message });
      expect(rows(c)).toEqual(before);
    }
    // Over HTTP: the request answers the refusal's code (recorded through the router's `fail`), nothing written.
    const res = await c.handle(0, new Request(`${ORIGIN}/api/auth/test/provision`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ organizationId: org.id, userId: invitee.id }) }));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject(refusedC5a);
    expect(rows(c)).toEqual(before);
  });

  it("a team member row through the adapter, and an app hook that rewrites the member after the check, meet the same backstop (B-2, B-8)", async () => {
    // The app's own beforeAddMember runs after Ember's check and may rewrite the row (Better Auth 1.7.28 merges its
    // `data`): adding the owner (homed with the organization) becomes a row for the invitee, homed elsewhere.
    let swap: string | undefined;
    const { c, owner, invitee, org } = await world(
      withProvision({ teams: { enabled: true }, organizationHooks: { beforeAddMember: async () => (swap ? { data: { userId: swap } } : undefined) } }),
    );
    const team = (await c.call(0, "createTeam", { body: { name: "t", organizationId: org.id }, headers: owner.headers })) as { id: string };
    expect(shardOf(team.id, 2)).toBe(0);
    const teamMembers = () => c.shards.map((s) => s.store.peek(`SELECT * FROM "teamMember" ORDER BY "id"`));
    const r = await c.call(0, "signUpEmail", { body: { email: "local2@example.com", password: "password-1234", name: "x" } });
    const before = [rows(c), teamMembers()];
    const e = await c.call(0, "testProvision", { body: { teamId: team.id, userId: invitee.id } }).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toMatchObject({ name: "AuthNotRoutable", message: expect.stringMatching(/teamMember row for a user homed on Auth shard 1 in an organization on shard 0.*#217 c5a/) });
    expect([rows(c), teamMembers()]).toEqual(before);
    swap = invitee.id;
    const added = await c.call(0, "addMember", { body: { userId: (r.user as { id: string }).id, organizationId: org.id, role: "member" } }).then(
      () => null,
      (x: unknown) => x,
    );
    expect(added).toMatchObject({ name: "AuthNotRoutable", message: refusedC5a.message });
    expect([rows(c), teamMembers()]).toEqual(before);
  });

  it("createOrganization by a creator homed elsewhere is refused before the organization row: no row, no slug (review B-4)", async () => {
    const { c, invitee } = await world();
    const before = rows(c);
    // Served on shard 0 for a user homed on 1 (Better Auth's credential differs from the Worker's: A-11's case). In
    // 1.7.28 the endpoint's first read, `listOrganizations(user.id)` (`crud-org.mjs:59`), is already refused by the
    // router (the membership mirror is c5b's), before any write.
    const res = await c.handle(
      0,
      new Request(`${ORIGIN}/api/auth/organization/create`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie: invitee.headers.get("cookie")! },
        body: JSON.stringify({ name: "p", slug: "org-p" }),
      }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "AuthNotRoutable", message: expect.stringMatching(/member where userId.*#217 c5b/) });
    // Nothing written: no organization row, no member, no active slug.
    expect(rows(c)).toEqual(before);
    // Behind it (once c5b's mirror answers that read), `beforeCreateOrganization`, which Better Auth runs before
    // `createOrganization` (`crud-org.mjs:62-69`): the creator homed elsewhere refused, naming c5a.
    const hooks = (c.shards[0]!.auth.options.plugins ?? []).find((p) => p.id === "organization") as unknown as {
      options: { organizationHooks: { beforeCreateOrganization: (d: unknown) => Promise<unknown> } };
    };
    const refused = await hooks.options.organizationHooks.beforeCreateOrganization({ organization: { name: "p", slug: "org-p" }, user: { id: invitee.id } }).then(
      () => null,
      (x: unknown) => x,
    );
    expect(refused).toMatchObject({ body: refusedC5a });
    expect(rows(c)).toEqual(before);
    // On the creator's home it is served.
    expect(shardOf(((await c.call(1, "createOrganization", { body: { name: "q", slug: "org-q" }, headers: invitee.headers })) as { id: string }).id, 2)).toBe(1);
  });

  it("beforeAddTeamMember refuses a user homed elsewhere (review B-6: through the endpoint, 1.7.28 asks for a member first)", async () => {
    const { c, owner, invitee, org } = await world(withProvision({ teams: { enabled: true } }));
    const team = (await c.call(0, "createTeam", { body: { name: "t", organizationId: org.id }, headers: owner.headers })) as { id: string };
    // Through the endpoint, Better Auth 1.7.28 refuses a user who is no member of the organization before its hook, and
    // a member homed elsewhere cannot exist before c5a; the walk (test/shards-walk.test.ts) serves the team rows. The
    // hook itself, as Better Auth calls it (`crud-team.mjs`): refused, naming c5a.
    const hooks = (c.shards[0]!.auth.options.plugins ?? []).find((p) => p.id === "organization") as unknown as {
      options: { organizationHooks: { beforeAddTeamMember: (d: unknown) => Promise<unknown> } };
    };
    const refused = await hooks.options.organizationHooks.beforeAddTeamMember({ teamMember: { teamId: team.id, userId: invitee.id }, team, user: { id: invitee.id }, organization: { id: org.id } }).then(
      () => null,
      (x: unknown) => x,
    );
    expect(refused).toMatchObject({ body: { code: "AuthNotRoutable", message: expect.stringMatching(/teamMember row for a user homed on Auth shard 1 in an organization on shard 0.*#217 c5a/) } });
  });

  it("a user homed with the organization is served: the check refuses only a user homed elsewhere", async () => {
    const { c, owner, org } = await world();
    const r = await c.call(0, "signUpEmail", { body: { email: "local@example.com", password: "password-1234", name: "x" } });
    const local = (r.user as { id: string }).id;
    expect(shardOf(local, 2)).toBe(0);
    const m = await c.call(0, "addMember", { body: { userId: local, organizationId: org.id, role: "member" }, headers: owner.headers });
    expect(m).toMatchObject({ userId: local, organizationId: org.id });
  });
});
