// Admin endpoints added for the Ember Dashboard (admin-api.ts; docs/design/contracts.md "Dashboard").
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { E2EE_PLANNER_VERSION } from "@freecorps/ember-server";
import { ADMIN_API_LEVEL, ADMIN_FEATURES, advertisedFeatures, handleAdminApi, type AdminDeps } from "../src/admin-api.ts";
import { refuseUnless } from "./helpers.ts";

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
    // Every feature: since slice 6b′ (#218) the bucketed catalog's endpoints (`start`, the copy, `migrate`, losses,
    // buckets, the occupancy check) are served by the build that ships, not only under its test flag (II4).
    // `replicas/publish` is listed since level 31 (#220 slice 3: the layout decides, not a flag).
    expect(body.features).toEqual(ADMIN_FEATURES);
    // The test Worker's EMBER_VERSION (vitest.config.ts).
    expect((body as { version?: unknown }).version).toBe("test-version-1");
    expect((await call("/api/_ember/capabilities", { method: "POST", body: "{}" })).status).toBe(405);
  });

  it("leaves metrics/singletons out when the Worker has no AsyncLocalStorage (nothing counted: never a 0 nobody measured)", () => {
    expect(advertisedFeatures(true)).toEqual(ADMIN_FEATURES);
    expect(advertisedFeatures(false)).toEqual(ADMIN_FEATURES.filter((f) => f !== "metrics/singletons"));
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

  it("#203: e2eePlannerVersion; GET shards pages global:main's catalog over every kind; preflight takes an arm token only with a flag", async () => {
    const dir: Record<string, string[]> = { org: ["org:a", "org:b", "org:c"], team: ["team:x"] };
    const calls: Array<{ kind: string; cursor: string | null | undefined; limit: number | undefined }> = [];
    const preflights: unknown[][] = [];
    const deps = {
      config: { schema: { manifest: { version: "v", tables: {}, shards: { org: {}, team: {}, global: {} } } } },
      env: {},
      validShard: (s: string) => /^[^:]+:.+$/.test(s), refuseShard: refuseUnless((s: string) => /^[^:]+:.+$/.test(s)),
      stub: () => ({
        shardDirectory: async (kind: string, o: { cursor?: string | null; limit?: number } = {}) => {
          calls.push({ kind, cursor: o.cursor, limit: o.limit });
          const all = dir[kind] ?? [];
          const at = o.cursor ? Number(o.cursor) : 0;
          const n = Math.min(o.limit ?? 1000, 2);
          return { shards: all.slice(at, at + n).map((shard) => ({ shard, kind, key: shard.split(":")[1]!, registeredAt: 1 })), next: at + n < all.length ? String(at + n) : null };
        },
        preflight: async (...a: unknown[]) => (preflights.push(a), { shard: a[0], schemaVersion: null, refused: null, result: { status: "ok" }, ...(a[3] ? { armed: true } : {}) }),
      }),
      json: (b: unknown, status = 200) => new Response(JSON.stringify(b), { status }),
      error: (status: number, code: string, message: string) => new Response(JSON.stringify({ ok: false, error: { code, message } }), { status }),
    } as unknown as AdminDeps;
    const get = async (path: string) => {
      const url = new URL(`http://ember${path}`);
      const res = (await handleAdminApi(new Request(url), url, deps))!;
      return { status: res.status, body: (await res.json()) as any };
    };
    expect((await get("/api/_ember/capabilities")).body.e2eePlannerVersion).toBe(E2EE_PLANNER_VERSION);
    // Every kind (global left out), page after page: the cursor names the kind and that kind's own cursor.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const r = await get(`/api/_ember/shards?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(r.status).toBe(200);
      seen.push(...r.body.shards.map((x: { shard: string }) => x.shard));
      cursor = r.body.next;
      if (cursor === null) break;
    }
    expect(seen).toEqual(["org:a", "org:b", "org:c", "team:x"]);
    // Today's kind-boundary quirk, pinned (catalog §6.1, #218): a page that fills on a kind's last row names the next
    // kind's start, and that page holds the rest.
    const full = await get("/api/_ember/shards?limit=3");
    expect(full.body).toMatchObject({ ok: true, shards: [{ shard: "org:a" }, { shard: "org:b" }, { shard: "org:c" }], next: "1." });
    expect((await get(`/api/_ember/shards?limit=3&cursor=${full.body.next}`)).body).toMatchObject({ shards: [{ shard: "team:x" }], next: null });
    expect(calls.every((c) => c.kind !== "global")).toBe(true);
    expect((await get("/api/_ember/shards?kind=team")).body.shards.map((x: { shard: string }) => x.shard)).toEqual(["team:x"]);
    for (const bad of ["kind=global", "kind=nope", "limit=0", "limit=5000", "cursor=9.x", "cursor=zz"]) expect((await get(`/api/_ember/shards?${bad}`)).status, bad).toBe(400);
    // Forward progress: a cursor that does not move is an error (no loop, no skipped kind); an empty page with a new
    // cursor ends the response there, and the caller follows `next`.
    const paging = async (shardDirectory: (kind: string, o: { cursor?: string | null }) => Promise<unknown>, path: string) => {
      const url = new URL(`http://ember${path}`);
      const res = (await handleAdminApi(new Request(url), url, { ...deps, stub: () => ({ shardDirectory }) } as unknown as AdminDeps))!;
      return { status: res.status, body: (await res.json()) as any };
    };
    let stuckCalls = 0;
    const stuck = await paging(async () => (stuckCalls++, { shards: [], next: "same" }), "/api/_ember/shards?kind=org&cursor=0.same");
    expect([stuck.status, stuckCalls]).toEqual([500, 1]);
    const empty = await paging(async (_k, o) => (o.cursor ? { shards: [{ shard: "org:z", kind: "org", key: "z", registeredAt: 1 }], next: null } : { shards: [], next: "1" }), "/api/_ember/shards?kind=org");
    expect(empty.body).toMatchObject({ ok: true, shards: [], next: "0.1" });
    expect((await paging(async (_k, o) => (o.cursor ? { shards: [{ shard: "org:z", kind: "org", key: "z", registeredAt: 1 }], next: null } : { shards: [], next: "1" }), `/api/_ember/shards?kind=org&cursor=${empty.body.next}`)).body).toMatchObject({ shards: [{ shard: "org:z" }], next: null });
    // preflight: `arm` only as a token, and only with a relaxing flag.
    const post = async (body: unknown) => {
      const url = new URL("http://ember/api/_ember/preflight");
      const res = (await handleAdminApi(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, deps))!;
      return { status: res.status, body: (await res.json()) as any };
    };
    const schema = { version: "a".repeat(64), tables: {} };
    const token = "QXJtLXRva2VuLWZvci0yMDM";
    const ok = await post({ shard: "org:a", schema, e2eeAllow: { downgrade: true }, arm: token });
    expect(ok.body.value).toMatchObject({ armed: true, e2eePlannerVersion: E2EE_PLANNER_VERSION });
    expect(preflights.at(-1)).toEqual(["org:a", schema, { downgrade: true }, token]);
    for (const bad of [{ arm: token }, { e2eeAllow: {}, arm: token }, { e2eeAllow: { downgrade: true }, arm: "short" }, { e2eeAllow: { downgrade: true }, arm: 7 }]) expect((await post({ shard: "org:a", schema, ...bad })).status).toBe(400);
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

describe("GET /api/_ember/auth/status (#217)", () => {
  const url = new URL("http://ember/api/_ember/auth/status");
  const depsWith = (auth: unknown) =>
    ({
      config: { auth },
      env: {},
      json: (b: unknown, status = 200) => Response.json(b, { status }),
      error: (status: number, code: string, message: string) => Response.json({ ok: false, error: { code, message } }, { status }),
    }) as unknown as AdminDeps;
  const get = async (auth: unknown, method = "GET") => {
    const res = (await handleAdminApi(new Request(url, { method }), url, depsWith(auth)))!;
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("answers the hook's key status; listed as the feature auth/status", async () => {
    expect(ADMIN_FEATURES).toContain("auth/status");
    const seen: unknown[] = [];
    const auth = { verify: () => null, rotateKeys: async () => ({ keys: [] }), status: async (env: unknown) => (seen.push(env), { grantKey: "ok", wrappedUnder: 2, extra: "dropped" }) };
    expect(await get(auth)).toEqual({ status: 200, body: { ok: true, grantKey: "ok", wrappedUnder: 2 } });
    expect(seen).toEqual([{}]);
    // Worker refresh's fields (#217 b5) pass through, when well-typed.
    const claimsVersion = { cv: "2", cvAt: 1, cvW: 0, cv1: "1", cvAt1: 0, cvW1: 0, cv2: null, open: false, previousOpen: false };
    const refresh = { status: async () => ({ grantKey: "ok", wrappedUnder: 0, claimsVersion, sessions: 12, reconfirmRate: 0.5, beyondSupportedScale: false, extra: 1 }) };
    expect(await get({ ...auth, ...refresh })).toEqual({ status: 200, body: { ok: true, grantKey: "ok", wrappedUnder: 0, claimsVersion, sessions: 12, reconfirmRate: 0.5, beyondSupportedScale: false } });
    // A transaction of the Auth object found saved halfway (#493).
    const savedHalfway = { first: 1, last: 2, times: 2 };
    expect((await get({ ...auth, status: async () => ({ grantKey: "ok", wrappedUnder: 0, savedHalfway }) })).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 0, savedHalfway });
    // What is encrypted under older auth secrets (#299).
    const encrypted = { newest: 2, under: { 1: 3 }, state: "waiting", movesAt: 5 };
    expect((await get({ ...auth, status: async () => ({ grantKey: "ok", wrappedUnder: 2, encrypted }) })).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 2, encrypted });
    // #217 Q12: the DO's effective /get-session state passes through when well-typed (what `ember deploy` compares).
    const gs = (getSession: unknown) => ({ status: async () => ({ grantKey: "ok", wrappedUnder: 0, getSession }) });
    expect((await get({ ...auth, ...gs({ on: false, why: "a plugin's init", extra: 1 }) })).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 0, getSession: { on: false, why: "a plugin's init" } });
    expect((await get({ ...auth, ...gs({ on: true, why: 3 }) })).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 0, getSession: { on: true } });
    expect((await get({ ...auth, ...gs({ on: "no" }) })).body).toEqual({ ok: true, grantKey: "ok", wrappedUnder: 0 });
    const wrong = { status: async () => ({ grantKey: "ok", wrappedUnder: 0, claimsVersion: "2", sessions: "12", reconfirmRate: null, beyondSupportedScale: 1 }) };
    expect(await get({ ...auth, ...wrong })).toEqual({ status: 200, body: { ok: true, grantKey: "ok", wrappedUnder: 0 } });
    // Each field on its own: a well-typed one passes whatever the others are.
    const mixed = { status: async () => ({ grantKey: "ok", wrappedUnder: 0, claimsVersion: "2", sessions: 12, reconfirmRate: null, beyondSupportedScale: true }) };
    expect(await get({ ...auth, ...mixed })).toEqual({ status: 200, body: { ok: true, grantKey: "ok", wrappedUnder: 0, sessions: 12, beyondSupportedScale: true } });
    const onlyRecord = { status: async () => ({ grantKey: "ok", wrappedUnder: 0, claimsVersion, sessions: "12", reconfirmRate: 3, beyondSupportedScale: 1 }) };
    expect(await get({ ...auth, ...onlyRecord })).toEqual({ status: 200, body: { ok: true, grantKey: "ok", wrappedUnder: 0, claimsVersion, reconfirmRate: 3 } });
    expect(ADMIN_FEATURES).toContain("keys/rotate-once");
    expect((await get(auth, "POST")).status).toBe(405);
    // The hook is called with its receiver: a class-based hook reading `this` works.
    class Hook {
      #wrappedUnder = 5;
      verify() {
        return null;
      }
      async rotateKeys() {
        return { keys: [] };
      }
      async status() {
        return { grantKey: "absent" as const, wrappedUnder: this.#wrappedUnder };
      }
    }
    expect(await get(new Hook())).toEqual({ status: 200, body: { ok: true, grantKey: "absent", wrappedUnder: 5 } });
    const failing = { ...auth, status: async () => Promise.reject(new Error("boom")) };
    expect(await get(failing)).toEqual({ status: 500, body: { ok: false, error: { code: "AuthError", message: "boom" } } });
  });

  it("an older auth package (keys, no status): 501; no local Auth DO or remote auth: 404 no_local_auth", async () => {
    expect(await get({ verify: () => null, rotateKeys: async () => ({ keys: [] }) })).toMatchObject({ status: 501, body: { error: { code: "auth_status_unsupported" } } });
    expect(await get(undefined)).toMatchObject({ status: 404, body: { error: { code: "no_local_auth" } } });
    expect(await get({ verify: () => null, remote: { from: "https://origin.test" } })).toMatchObject({ status: 404, body: { error: { code: "no_local_auth", message: expect.stringMatching(/^auth is handled by https:\/\/origin\.test/) } } });
  });
});

describe("POST /api/_ember/keys/rotate-emergency (#217 b4)", () => {
  const url = new URL("http://ember/api/_ember/keys/rotate-emergency");
  const depsWith = (auth: unknown) =>
    ({
      config: { auth },
      env: {},
      json: (b: unknown, status = 200) => Response.json(b, { status }),
      error: (status: number, code: string, message: string) => Response.json({ ok: false, error: { code, message } }, { status }),
    }) as unknown as AdminDeps;
  // `body: null`: none.
  const post = async (auth: unknown, body: string | null = JSON.stringify({ emergency: true }), method = "POST") => {
    const res = (await handleAdminApi(new Request(url, { method, ...(body === null ? {} : { body }) }), url, depsWith(auth)))!;
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const keys = [{ kid: "new", kty: "OKP" }];

  it("is a feature; passes `{ emergency: true }` to the hook and answers the deleted kids, the grant key and the new set", async () => {
    expect(ADMIN_FEATURES).toContain("keys/rotate-emergency");
    expect(ADMIN_API_LEVEL).toBeGreaterThanOrEqual(24);
    const seen: unknown[] = [];
    const auth = { verify: () => null, rotateKeys: async (_env: unknown, o: unknown) => (seen.push(o), { keys, emergency: true, deletedKids: ["a", "b"], grantKid: "g2", wrappedUnder: 1, embeddedJwksStale: true }) };
    expect(await post(auth)).toEqual({ status: 200, body: { ok: true, emergency: true, deletedKids: ["a", "b"], grantKid: "g2", kids: ["new"], keys, wrappedUnder: 1 } });
    expect(seen).toEqual([{ emergency: true }]);
  });

  it("refuses a body other than exactly { emergency: true } (400), another method (405), no local Auth DO (404); runs nothing", async () => {
    let calls = 0;
    const auth = { verify: () => null, rotateKeys: async () => (calls++, { keys, emergency: true, deletedKids: [] }) };
    for (const bad of [null, "{}", "[]", "{nope", JSON.stringify({ emergency: "true" }), JSON.stringify({ emergency: true, rotationId: "x".repeat(20) })]) {
      expect((await post(auth, bad)).status, String(bad)).toBe(400);
    }
    expect((await post(auth, null, "PUT")).status).toBe(405);
    expect(await post(undefined)).toMatchObject({ status: 404, body: { error: { code: "no_local_auth" } } });
    expect(calls).toBe(0);
  });

  it("an answer without `emergency: true` (an older auth package) or an unconfirmed Auth DO is a 502, never a silent plain rotation", async () => {
    const older = { verify: () => null, rotateKeys: async () => ({ keys }) };
    expect(await post(older)).toMatchObject({ status: 502, body: { error: { code: "emergency_unconfirmed" } } });
    // Matched by the error's code, whatever its message says.
    const unconfirmed = { verify: () => null, rotateKeys: async () => Promise.reject(Object.assign(new Error("reworded in a later release"), { code: "emergency_unconfirmed" })) };
    expect(await post(unconfirmed)).toMatchObject({ status: 502, body: { error: { code: "emergency_unconfirmed" } } });
    const failing = { verify: () => null, rotateKeys: async () => Promise.reject(new Error("boom")) };
    expect(await post(failing)).toEqual({ status: 500, body: { ok: false, error: { code: "AuthError", message: "boom" } } });
  });
});

describe("GET /api/_ember/keys/rotate-emergency: the Auth DO's current keys (#217 b4, --resume)", () => {
  const url = new URL("http://ember/api/_ember/keys/rotate-emergency");
  const depsWith = (auth: unknown) =>
    ({
      config: { auth },
      env: {},
      json: (b: unknown, status = 200) => Response.json(b, { status }),
      error: (status: number, code: string, message: string) => Response.json({ ok: false, error: { code, message } }, { status }),
    }) as unknown as AdminDeps;
  const get = async (auth: unknown) => {
    const res = (await handleAdminApi(new Request(url), url, depsWith(auth)))!;
    return { status: res.status, cache: res.headers.get("cache-control"), body: (await res.json()) as Record<string, unknown> };
  };

  it("answers the hook's set, no-store, and never rotates", async () => {
    let rotations = 0;
    const keys = [{ kid: "new", kty: "OKP" }];
    const auth = { verify: () => null, rotateKeys: async () => (rotations++, { keys }), jwks: async () => ({ keys, order: "newest-first" as const }) };
    expect(await get(auth)).toEqual({ status: 200, cache: "no-store", body: { ok: true, keys, order: "newest-first" } });
    expect(rotations).toBe(0);
  });

  it("an auth package without the read is a 501; no local Auth DO a 404; a failing read a 500", async () => {
    expect(await get({ verify: () => null, rotateKeys: async () => ({ keys: [] }) })).toMatchObject({ status: 501, body: { error: { code: "jwks_read_unsupported" } } });
    expect(await get(undefined)).toMatchObject({ status: 404, body: { error: { code: "no_local_auth" } } });
    expect(await get({ verify: () => null, remote: { from: "https://origin.test" }, jwks: async () => ({ keys: [] }) })).toMatchObject({ status: 404 });
    expect(await get({ verify: () => null, jwks: async () => Promise.reject(new Error("boom")) })).toMatchObject({ status: 500, body: { error: { message: "boom" } } });
  });
});

describe("GET /api/_ember/shards/migration when global:main cannot be read (#218, Mira r756)", () => {
  const url = new URL("http://ember/api/_ember/shards/migration");
  it("answers 503 `unavailable` with the reason, and never reaches the root", async () => {
    const asked: string[] = [];
    const deps = {
      config: {},
      env: {},
      stub: (name: string) => (
        asked.push(name),
        {
          dirMigrationStatus: async () => {
            throw new Error("global:main reset mid-call " + "x".repeat(400));
          },
        }
      ),
      json: (b: unknown, status = 200) => Response.json(b, { status }),
      error: (status: number, code: string, message: string) => Response.json({ ok: false, error: { code, message } }, { status }),
    } as unknown as AdminDeps;
    const res = (await handleAdminApi(new Request(url), url, deps))!;
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("unavailable");
    expect(body.error.message).toMatch(/^global:main could not be read: global:main reset mid-call x+; retry$/);
    // The reason is cut to 300 characters.
    expect(body.error.message.length).toBe("global:main could not be read: ".length + 300 + "; retry".length);
    expect(asked).toEqual(["global:main"]);
  });
});
