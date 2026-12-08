/**
 * #217 slice b2 with the internal test flag OFF (the shipped build, docs/design/auth-refresh.md §10 row b2): the Auth DO
 * behaves as before the feed. Its boot runs only the separate feed check (one read, nothing found, nothing written):
 * no feed table, trigger, index or meta row; writes write no feed row; no grant key; `invalidations()` and
 * `signingKey()` refuse with `RefreshDisabled`. Full (`emberAuth`) and lazy (`emberAuthLazy`) classes. Slice b3: no spill
 * table, `invalidations({ spill })` refuses too, and `handle(…, { refresh, prev })` answers exactly as `handle(…)`: no
 * `x-ember-refresh`, no `x-ember-grant-reset`, Better Auth's own status, headers and body.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AuthRpc } from "../src/worker.ts";
import { Client, ORIGIN, rnd } from "./helpers.ts";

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
        await expect((i as unknown as AuthRpc).invalidations({ spill: 0 })).rejects.toThrow(/^RefreshDisabled/);
        await expect((i as unknown as AuthRpc).signingKey()).rejects.toThrow(/^RefreshDisabled/);
      });
      expect(await objects(stub)).toEqual([]);
    }
  });

  it("handle with { refresh, prev } answers as handle without it: no internal header, the same answer, full and lazy", async () => {
    for (const [ns, lazy] of [[env.AUTH, {}], [env.AUTH_LAZY, { "x-lazy": "1" }]] as const) {
      // Signed up through the Worker (strictHashing: the Worker hashes), on that binding's object "auth".
      const c = new Client();
      const up = await c.req("/api/auth/sign-up/email", { headers: lazy, body: { email: `off-${rnd()}@example.com`, password: "correct horse battery staple", name: "Off" } });
      expect(up.status, up.text).toBe(200);
      const stub = ns.get(ns.idFromName("auth")) as unknown as AuthRpc;
      const call = async (path: string, o?: { refresh: boolean; prev?: string }, body?: unknown) => {
        const headers = new Headers({ origin: ORIGIN, cookie: c.cookieHeader() });
        if (body !== undefined) headers.set("content-type", "application/json");
        const req = new Request(`${ORIGIN}${path}`, { method: body !== undefined ? "POST" : "GET", headers, body: body !== undefined ? JSON.stringify(body) : null });
        const r = o ? await stub.handle(req, undefined, o) : await stub.handle(req);
        return { status: r.status, headers: [...r.headers].filter(([k]) => k !== "set-cookie" && k !== "date"), cookies: r.headers.getSetCookie().map((x) => x.split("=")[0]), text: await r.text() };
      };
      for (const [path, body] of [["/api/auth/token"], ["/api/auth/get-session"], ["/api/auth/update-user", { name: "Off 2" }]] as const) {
        const plain = await call(path, undefined, body);
        const opted = await call(path, { refresh: true, prev: "eg1.x.y.z" }, body);
        expect(plain.status, `${path}: ${plain.text}`).toBe(200);
        expect(opted.status).toBe(plain.status);
        expect(opted.headers.map(([k]) => k)).toEqual(plain.headers.map(([k]) => k));
        expect(opted.headers.some(([k]) => k.startsWith("x-ember-"))).toBe(false);
        expect(opted.cookies).toEqual(plain.cookies);
        if (path === "/api/auth/get-session") expect(JSON.parse(opted.text).user.id).toBe(JSON.parse(plain.text).user.id);
      }
      expect(await objects(stub as unknown as DurableObjectStub)).toEqual([]);
    }
  });
});
