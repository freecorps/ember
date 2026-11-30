// Admin endpoints added for the Ember Dashboard (admin-api.ts; docs/design/contracts.md "Dashboard").
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ADMIN_API_LEVEL, ADMIN_FEATURES, handleAdminApi, type AdminDeps } from "../src/admin-api.ts";

const call = (path: string, init: RequestInit & { token?: string | null } = {}) => {
  const { token = "admin-secret", ...rest } = init;
  return SELF.fetch(`http://ember${path}`, { ...rest, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(rest.headers as Record<string, string> | undefined) } });
};

describe("GET /api/_ember/capabilities", () => {
  it("lists the admin endpoints this runtime serves, behind the admin token", async () => {
    expect((await call("/api/_ember/capabilities", { token: null })).status).toBe(401);
    expect((await call("/api/_ember/capabilities", { token: "nope" })).status).toBe(401);
    const res = await call("/api/_ember/capabilities");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; level: number; features: string[]; system: boolean };
    expect(body).toMatchObject({ ok: true, level: ADMIN_API_LEVEL, system: true });
    expect(body.features).toEqual([...ADMIN_FEATURES]);
    // The test Worker's EMBER_VERSION (vitest.config.ts).
    expect((body as { version?: unknown }).version).toBe("test-version-1");
    expect((await call("/api/_ember/capabilities", { method: "POST", body: "{}" })).status).toBe(405);
  });

  it("says which Worker version answered (EMBER_VERSION), for callers that pin their next requests to it", async () => {
    const url = new URL("http://ember/api/_ember/capabilities");
    const deps = {
      config: {},
      env: { EMBER_VERSION: { id: "0f1e2d3c-v14", tag: "", timestamp: "" } },
      json: (b: unknown, status = 200) => new Response(JSON.stringify(b), { status }),
      error: (status: number, code: string, message: string) => new Response(JSON.stringify({ ok: false, error: { code, message } }), { status }),
    } as unknown as AdminDeps;
    const res = await handleAdminApi(new Request(url), url, deps);
    expect(await res!.json()).toMatchObject({ ok: true, level: ADMIN_API_LEVEL, version: "0f1e2d3c-v14" });
    // `e2ee`: whether the deployed schema has an `.e2ee()` table (`ember deploy` then guards a schema dropping it).
    expect(((await (await handleAdminApi(new Request(url), url, deps))!.json()) as { e2ee: unknown }).e2ee).toBe(false);
    const withE2ee = { ...deps, config: { schema: { manifest: { tables: { notes: { e2ee: { mode: "optional" } }, plain: {} } } } } } as unknown as AdminDeps;
    expect(((await (await handleAdminApi(new Request(url), url, withE2ee))!.json()) as { e2ee: unknown }).e2ee).toBe(true);
    // ... or an earlier one had (the deploy's sticky marker).
    const seen = { ...deps, env: { ...deps.env, EMBER_E2EE_SEEN: "1" } } as unknown as AdminDeps;
    expect(((await (await handleAdminApi(new Request(url), url, seen))!.json()) as { e2ee: unknown }).e2ee).toBe(true);
    // Without the binding: null (nothing to pin to; `ember mcp` refuses such a deployment).
    const bare = await handleAdminApi(new Request(url), url, { ...deps, env: {} } as AdminDeps);
    expect(((await bare!.json()) as { version: unknown }).version).toBeNull();
  });

  it("every listed GET feature answers (no listed endpoint is a 404)", async () => {
    for (const f of ["status", "data", "crons", "inspect", "bookmarks"]) {
      const res = await call(`/api/_ember/${f}?shard=global:main`);
      expect([f, res.status]).toEqual([f, 200]);
    }
    // An unknown admin path is the generic 404 the dashboard maps to "update the runtime".
    const res = await call("/api/_ember/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: { code: "not_found", message: "not found" } });
  });

  it("env lists names only (managed marked); users need a local Auth DO", async () => {
    const r = await call("/api/_ember/env");
    const body = (await r.json()) as { vars: Array<{ name: string; managed: boolean }> };
    expect(body.vars).toEqual(expect.arrayContaining([{ name: "EMBER_ADMIN_TOKEN", managed: true }]));
    expect(JSON.stringify(body)).not.toContain("admin-secret");
    const users = await call("/api/_ember/auth/users");
    expect(users.status).toBe(404);
    expect(((await users.json()) as { error: { code: string } }).error.code).toBe("no_local_auth");
  });
});
