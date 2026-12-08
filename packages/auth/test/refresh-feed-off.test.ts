/**
 * #217 slice b2 with the internal test flag OFF (the shipped build, docs/design/auth-refresh.md §10 row b2): the Auth DO
 * behaves as before the feed. Its boot runs only the separate feed check (one read, nothing found, nothing written):
 * no feed table, trigger, index or meta row; writes write no feed row; no grant key; `invalidations()` and
 * `signingKey()` refuse with `RefreshDisabled`. Full (`emberAuth`) and lazy (`emberAuthLazy`) classes.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AuthRpc } from "../src/worker.ts";
import { Client, rnd } from "./helpers.ts";

const objects = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_i, state) =>
    state.storage.sql
      .exec(
        `SELECT type, name FROM sqlite_master WHERE name LIKE '%feed%' OR name LIKE '%invalidation%' OR name LIKE '%expiresAt_idx%' ` +
          `UNION ALL SELECT 'meta', "key" FROM "_ember_auth_meta" WHERE "key" IN ('feed_epoch', 'feed_cov', 'feed_floor', 'claims_version', 'grant_keys')`,
      )
      .toArray(),
  );

describe("the flag off: the shipped build", () => {
  it("sign-up, an update, a sign-out: no feed object, row or meta; no grant key", async () => {
    const c = new Client();
    const email = `off-${rnd()}@example.com`;
    expect((await c.req("/api/auth/sign-up/email", { body: { email, password: "correct horse battery staple", name: "Off" } })).status).toBe(200);
    expect((await c.req("/api/auth/update-user", { body: { name: "Off 2" } })).status).toBe(200);
    expect((await c.req("/api/auth/sign-out", { body: {} })).status).toBe(200);
    // The Client's default route is `auth` (binding `AUTH`, object "auth"): the user is there, so the checks below read
    // the object written to. `AUTH_NOSYNC` (another config, same build) only boots.
    const written = env.AUTH.get(env.AUTH.idFromName("auth"));
    expect(await runInDurableObject(written, (_i, state) => state.storage.sql.exec(`SELECT 1 FROM "user" WHERE email = ?`, email).toArray())).toHaveLength(1);
    for (const ns of [env.AUTH, env.AUTH_NOSYNC]) {
      const stub = ns.get(ns.idFromName("auth"));
      expect(await objects(stub)).toEqual([]);
    }
    expect(await (env.AUTH.get(env.AUTH.idFromName("auth")) as unknown as AuthRpc).authStatus()).toMatchObject({ grantKey: "absent" });
  });

  it("invalidations() and signingKey() refuse with RefreshDisabled, full and lazy", async () => {
    for (const ns of [env.AUTH, env.AUTH_LAZY]) {
      const stub = ns.get(ns.idFromName(`off-${rnd()}`));
      await runInDurableObject(stub, async (i) => {
        await expect((i as unknown as AuthRpc).invalidations({ from: 0 })).rejects.toThrow(/^RefreshDisabled/);
        await expect((i as unknown as AuthRpc).signingKey()).rejects.toThrow(/^RefreshDisabled/);
      });
      expect(await objects(stub)).toEqual([]);
    }
  });
});
