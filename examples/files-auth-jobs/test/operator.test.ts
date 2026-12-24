// The platform's support in an organization's shard (docs/design/operator-routing.md) with the real Auth Durable Object: the
// claim comes from the user's row, and what taking the role away does.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { selfFetch } from "@freecorps/ember-example-testing";
import { expect, it } from "vitest";

const BASE = "http://localhost:8787";
const auth = () => env.AUTH.get(env.AUTH.idFromName("auth"));
async function call(path: string, body: unknown, token?: string) {
  const res = await selfFetch(`${BASE}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: BASE, ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any, token: res.headers.get("set-auth-token") };
}
let n = 0;
async function signUp(name: string) {
  const r = await call("/api/auth/sign-up/email", { email: `${name}-${Date.now()}-${n++}@example.test`, password: "correct horse battery staple", name });
  expect(r.status).toBe(200);
  return { id: r.json.user.id as string, email: r.json.user.email as string, token: r.token!, jwt: async () => (await call("/api/auth/token", undefined, r.token!)).json?.token as string | undefined };
}
const setRole = (id: string, role: string | null) => runInDurableObject(auth() as never, (_i, s: DurableObjectState) => void s.storage.sql.exec(`UPDATE "user" SET platformRole = ? WHERE id = ?`, role, id));
const run = async (kind: "query" | "mutation", fn: string, org: string, token: string) => {
  const r = await call(`/api/${kind}`, { shard: `org:${org}`, fn, args: {} }, token);
  return r.json?.error ? { status: r.status, code: r.json.error.code } : r.json.value;
};

it("support reads an organization they are not in; without the role, or once their session is revoked, they do not", async () => {
  const [ana, oz] = [await signUp("Ana"), await signUp("Oz")];
  const org = (await call("/api/auth/organization/create", { name: "Acme", slug: `acme-${Date.now()}` }, ana.token)).json.id as string;
  // An organization of their own, which they administer: nothing of it follows them.
  const home = (await call("/api/auth/organization/create", { name: "Home", slug: `home-${Date.now()}` }, oz.token)).json.id as string;
  const wrong = { status: 400, code: "WrongShard" };
  expect(await run("query", "orgs:memberEmails", org, (await oz.jwt())!)).toEqual(wrong);

  // No request of the user writes the field, at sign-up or later.
  expect((await call("/api/auth/update-user", { platformRole: "support" }, oz.token)).status).not.toBe(200);
  await setRole(oz.id, "support");
  // The test Worker mints at the edge (`refresh`, test/worker.ts): a changed row is in new tokens within `feedMaxAge` + 1 s.
  let jwt = "";
  for (let i = 0; i < 1000; i++) {
    jwt = (await oz.jwt())!;
    await runDurableObjectAlarm(auth() as never);
    const seen = await run("query", "orgs:memberEmails", org, jwt);
    if (!seen.code && seen.emails.length) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(await run("query", "orgs:memberEmails", org, jwt)).toEqual({ emails: [ana.email], operator: "support" });
  expect(await run("query", "orgs:memberEmails", org, (await ana.jwt())!)).toEqual({ emails: [ana.email], operator: null });
  // On their own organization they are a member.
  expect(await run("mutation", "testing:sensitiveWho", home, jwt)).toEqual({ operator: null, org: home });
  expect(await run("query", "orgs:memberEmails", "nobody", jwt)).toEqual(wrong);

  // The order of the runbook: the role, then the sessions.
  await setRole(oz.id, null);
  const revoked = await call("/api/_ember/auth/revoke", { userId: oz.id }, (env as unknown as { EMBER_ADMIN_TOKEN: string }).EMBER_ADMIN_TOKEN);
  expect(revoked.status).toBe(200);
  expect((await run("mutation", "testing:sensitiveWho", org, jwt)).status).toBe(401);
  // What is left is the JWT, for the queries and the other mutations, until its `exp`.
  expect((await run("query", "orgs:memberEmails", org, jwt)).operator).toBe("support");
});
