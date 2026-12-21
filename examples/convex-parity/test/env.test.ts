// The module-level `env` of ./_generated/server on workerd (#245): an action module reading it at module scope and in
// its actions, an HTTP action, a query reading a `publicEnv` var; a secret read in a query or mutation is refused
// (EnvNotPublic) and a declared var that is not set throws EnvMissing on read. The crons.ts condition is read in the
// Worker from its own vars.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { EmberError } from "@freecorps/ember-client";
import { testClient } from "@freecorps/ember-example-testing";
import { api } from "../ember/_generated/api";

const BASE = "http://ember.test";

async function rejection(p: Promise<unknown>): Promise<EmberError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(EmberError);
  return e as EmberError;
}

describe("module-level env", () => {
  it("an action module reads every var, at module scope and in its actions", async () => {
    const client = testClient();
    expect(await client.action(api.billing.status, {})).toEqual({ keyMode: "test", keyLength: "sk_test_123".length, app: "Parity" });
    client.close();
  });

  it("an HTTP action reads every var", async () => {
    const r = await SELF.fetch(`${BASE}/about`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ app: "Parity", billing: true });
  });

  it("a query reads a publicEnv var", async () => {
    const client = testClient();
    expect(await client.query(api.settings.appName, {})).toBe("Parity");
    client.close();
  });

  it("a query or mutation reading any other var is refused with EnvNotPublic", async () => {
    const client = testClient();
    const q = await rejection(client.query(api.settings.leak, {}));
    expect(q.code).toBe("EnvNotPublic");
    expect(q.message).toMatch(/query settings:leak read env STRIPE_KEY/);
    expect(q.message).not.toContain("sk_test_123");
    const m = await rejection(client.mutation(api.settings.leakFromMutation, {}));
    expect(m.code).toBe("EnvNotPublic");
    expect(m.message).toMatch(/mutation settings:leakFromMutation read env STRIPE_KEY/);
    client.close();
  });

  it("a declared var that is not set throws EnvMissing on read", async () => {
    const client = testClient();
    const e = await rejection(client.action(api.billing.missing, {}));
    expect(e.code).toBe("EnvMissing");
    expect(e.message).toMatch(/env MISSING_KEY is not set: `ember env set MISSING_KEY`/);
    client.close();
  });
});

describe("crons.ts with a condition on env", () => {
  it("is evaluated in the Worker with the Worker's vars: ENABLE_DIGEST=1 registers the digest cron", async () => {
    const r = await SELF.fetch(`${BASE}/api/_ember/crons`, { headers: { authorization: "Bearer admin-secret" } });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { crons: Array<{ name: string; fn: string; schedule: string }> };
    expect(body.crons.map((c) => [c.name, c.fn, c.schedule])).toEqual([["digest", "settings:digest", "0 7 * * *"]]);
  });

  it("process.env holds the Worker's vars too (nodejs_compat), as a Convex-style `process.env.X` in crons.ts reads them", () => {
    const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    expect(p?.env?.ENABLE_DIGEST).toBe("1");
  });
});
