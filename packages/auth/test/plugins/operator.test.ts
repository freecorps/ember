/**
 * Operator mode (`fromAuth(claim, { operator })`, #249) with the real Auth object: how long each credential of a staff
 * member opens a tenant's shard, what a `sensitive` call decides by, API keys and impersonation.
 */
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ember } from "./auth.config.ts";
import { claimsOf, Client, jwtOf, ORIGIN, rnd, signedUp } from "./helpers.ts";

const authSql = (sql: string, ...params: string[]) => runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), (_o, s: DurableObjectState) => void s.storage.sql.exec(sql, ...params));
async function call(kind: "query" | "mutation" | "action", fn: string, shard: string, token?: string): Promise<any> {
  const res = await SELF.fetch(`${ORIGIN}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ fn: `operator:${fn}`, args: {}, shard }) });
  const { value, error } = (await res.json()) as { value?: unknown; error?: { code: string } };
  return error ? error.code : value;
}
const everyWay = async (shard: string, token: string) => [await call("query", "who", shard, token), await call("mutation", "whoSensitive", shard, token), await call("action", "actSensitive", shard, token)];
const staff = async () => {
  const s = await signedUp("staff");
  ember.tiers.set(s.user.id, "staff");
  return s;
};
const asStaff = expect.objectContaining({ operator: { claim: "tier", value: "staff" } });

let tenant: string;
beforeEach(async () => {
  tenant = `org:t${rnd()}`;
  expect(await call("mutation", "create", tenant)).toBeNull();
});
afterEach(() => ember.tiers.clear());

it("a JWT opens a tenant's shard, `sensitive` too: the session's days do not count for a token of minutes", async () => {
  const s = await staff();
  const org = (await s.c.req("/api/auth/organization/create", { body: { name: "Home", slug: `home-${rnd()}` } })).json.id as string;
  await s.c.req("/api/auth/organization/set-active", { body: { organizationId: org } });
  const jwt = await jwtOf(s.c);
  expect(claimsOf(jwt)).toMatchObject({ org, tier: "staff" });
  const answers = await everyWay(tenant, jwt);
  expect(answers).toEqual([asStaff, asStaff, asStaff]);
  for (const a of answers) expect(a.claims).not.toHaveProperty("org");
  // The role is gone: a sensitive call is refused at once, the others when the token ends.
  ember.tiers.delete(s.user.id);
  expect(await everyWay(tenant, jwt)).toEqual([asStaff, "WrongShard", "WrongShard"]);
  expect(await everyWay(tenant, await jwtOf(s.c))).toEqual(["WrongShard", "WrongShard", "WrongShard"]);
  // And the session.
  ember.tiers.set(s.user.id, "staff");
  await s.c.req("/api/auth/sign-out", { body: {} });
  expect(await everyWay(tenant, jwt)).toEqual([expect.anything(), "unauthenticated", "unauthenticated"]);
});

it("a session token and an API key are asked about at each call; the key outlives the sessions", async () => {
  const s = await staff();
  // The session lasts for days; what its token said, for minutes.
  expect(await everyWay(tenant, s.sessionToken)).toEqual([asStaff, asStaff, asStaff]);
  ember.tiers.delete(s.user.id);
  expect(await everyWay(tenant, s.sessionToken)).toEqual(["WrongShard", "WrongShard", "WrongShard"]);
  ember.tiers.set(s.user.id, "staff");
  const { key, id } = (await s.c.req("/api/auth/api-key/create", { body: { name: "ci" } })).json as { key: string; id: string };
  await authSql(`UPDATE "apikey" SET "rateLimitEnabled" = 0 WHERE id = ?`, id);
  // (Better Auth's made-up session of a key ends minutes later.)
  expect(await everyWay(tenant, key)).toEqual([asStaff, asStaff, asStaff]);
  const jwt = await jwtOf(new Client(), { "x-api-key": key });
  expect(await everyWay(tenant, jwt)).toEqual([asStaff, asStaff, asStaff]);
  // Without the sessions the key still opens, and mints. The role ends it.
  expect((await s.c.req("/api/auth/revoke-sessions", { body: {} })).status).toBe(200);
  expect(await everyWay(tenant, await jwtOf(new Client(), { "x-api-key": key }))).toEqual([asStaff, asStaff, asStaff]);
  expect(await everyWay(tenant, key)).toEqual([asStaff, asStaff, asStaff]);
  ember.tiers.delete(s.user.id);
  expect(await everyWay(tenant, key)).toEqual(["WrongShard", "WrongShard", "WrongShard"]);
  expect(await everyWay(tenant, await jwtOf(new Client(), { "x-api-key": key }))).toEqual(["WrongShard", "WrongShard", "WrongShard"]);
  expect(await everyWay(tenant, jwt)).toEqual([expect.anything(), "WrongShard", "WrongShard"]);
});

it("impersonation: staff who are somebody else are no staff; whoever is staff meanwhile is known as the one acting", async () => {
  const admin = await staff();
  await authSql(`UPDATE "user" SET "role" = 'admin' WHERE id = ?`, admin.user.id);
  const [customer, colleague] = [await signedUp("customer"), await staff()];
  const as = async (userId: string) => {
    const r = await admin.c.req("/api/auth/admin/impersonate-user", { body: { userId } });
    expect(r.status, r.text).toBe(200);
    const answers = await everyWay(tenant, await jwtOf(admin.c));
    expect((await admin.c.req("/api/auth/admin/stop-impersonating", { body: {} })).status).toBe(200);
    return answers;
  };
  expect(await everyWay(tenant, await jwtOf(admin.c))).toEqual([asStaff, asStaff, asStaff]);
  expect(await as(customer.user.id)).toEqual(["WrongShard", "WrongShard", "WrongShard"]);
  for (const a of await as(colleague.user.id)) expect(a).toMatchObject({ operator: { value: "staff" }, claims: { act: { sub: admin.user.id }, email: colleague.email } });
});
