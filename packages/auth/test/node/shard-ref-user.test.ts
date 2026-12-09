/**
 * #217 c4a-9 (D-82, review A-2, A-3, A-11 on #381): a member or team-member row for a user homed on another shard than
 * the organization is refused (`AuthNotRoutable`, naming c5a) while the shard's schema still references the user
 * table, by the organization plugin's own hooks, before anything is written: on every path (HTTP JSON and form, and
 * `api()`), on whatever shard serves it, the user's home compared with the organization's by their ids' tags. Real
 * Better Auth on Ember's adapter and router (`directory-harness.ts`), the foreign key to the user table in place (the
 * DDL before c5a). The other branch (the reference dropped: the accept commits) is c3b's `test/rerun.test.ts`.
 */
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
  }));
}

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

  it("a user homed with the organization is served: the check refuses only a user homed elsewhere", async () => {
    const { c, owner, org } = await world();
    const r = await c.call(0, "signUpEmail", { body: { email: "local@example.com", password: "password-1234", name: "x" } });
    const local = (r.user as { id: string }).id;
    expect(shardOf(local, 2)).toBe(0);
    const m = await c.call(0, "addMember", { body: { userId: local, organizationId: org.id, role: "member" }, headers: owner.headers });
    expect(m).toMatchObject({ userId: local, organizationId: org.id });
  });
});
