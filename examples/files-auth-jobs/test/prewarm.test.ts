// The pre-warm of #243 whole: the real Auth DO, the Worker and the shards. A user signs in or changes organization, their
// client asks for a JWT, and the organization's shard is awake before the first query.
import { env, runInDurableObject } from "cloudflare:test";
import { selfFetch } from "@freecorps/ember-example-testing";
import { describe, expect, it } from "vitest";

const BASE = "http://localhost:8787";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function auth(path: string, o: { body?: unknown; session?: string; headers?: Record<string, string> } = {}) {
  const r = await selfFetch(`${BASE}/api/auth${path}`, {
    method: o.body === undefined ? "GET" : "POST",
    headers: { origin: BASE, ...(o.body === undefined ? {} : { "content-type": "application/json" }), ...(o.session ? { authorization: `Bearer ${o.session}` } : {}), ...o.headers },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  });
  return { status: r.status, token: r.headers.get("set-auth-token"), json: (await r.json().catch(() => null)) as any };
}
/** How often `org`'s shard was woken by a pre-warm. */
const woken = async (org: string) => {
  await sleep(150);
  return runInDurableObject(env.SHARD.get(env.SHARD.idFromName(`org:${org}`)), (i) => (i as unknown as { stats: { prewarms: number } }).stats.prewarms);
};
const orgOf = (jwt: string) => (JSON.parse(atob(jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { org?: string }).org;

async function signUp() {
  const r = await auth("/sign-up/email", { body: { email: `pw-${crypto.randomUUID().slice(0, 8)}@x.com`, password: "correct horse battery staple", name: "P" } });
  expect(r.status).toBe(200);
  return r.token!;
}
const newOrg = async (session: string) => (await auth("/organization/create", { session, body: { name: "O", slug: `pw-${crypto.randomUUID().slice(0, 8)}` } })).json.id as string;

describe("pre-warm of the tenant's shard (#243)", () => {
  it("sign-in and a change of organization wake each organization's shard once; a renewal and a second token do not", async () => {
    const session = await signUp();
    const [a, b] = [await newOrg(session), await newOrg(session)];
    // `create` made `b` the active one; no JWT was handed out yet, so no shard was woken.
    expect([await woken(a), await woken(b)]).toEqual([0, 0]);
    expect((await auth("/token?renewal=1", { session })).status).toBe(200);
    expect([await woken(a), await woken(b)]).toEqual([0, 0]);
    for (let i = 0; i < 3; i++) expect(orgOf((await auth("/token", { session })).json.token)).toBe(b);
    expect([await woken(a), await woken(b)]).toEqual([0, 1]);
    expect((await auth("/organization/set-active", { session, body: { organizationId: a } })).status).toBe(200);
    expect(orgOf((await auth("/token", { session })).json.token)).toBe(a);
    expect([await woken(a), await woken(b)]).toEqual([1, 1]);
  });

  it("nobody wakes another organization's shard: not signed in, or signed in and naming it everywhere", async () => {
    const victim = await newOrg(await signUp());
    const before = await woken(victim);
    const forged = `${btoa('{"alg":"EdDSA"}')}.${btoa(JSON.stringify({ org: victim, sub: "u", sid: "s" })).replace(/=+$/, "")}.AAAA`;
    const headers = { "set-auth-jwt": forged, "x-ember-shard": `org:${victim}`, "x-ember-grant": forged };
    const path = `/token?shard=org:${victim}&org=${victim}&activeOrganizationId=${victim}`;
    expect((await auth(path, { headers })).status).toBe(401);
    expect((await auth(path, { headers, session: forged })).status).toBe(401);
    const other = await signUp();
    const mine = await auth(path, { headers, session: other });
    expect([mine.status, orgOf(mine.json.token)]).toEqual([200, undefined]);
    // Better Auth refuses to make it active, so no later token names it.
    expect((await auth("/organization/set-active", { session: other, body: { organizationId: victim } })).status).toBeGreaterThanOrEqual(400);
    await auth("/token", { session: other });
    expect(await woken(victim)).toBe(before);
  });
});
