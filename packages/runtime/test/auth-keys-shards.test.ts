// Key operations at N Auth shards (#217 c6c, level 38, feature `keys/rotate-shards`; docs/design/auth-sharding.md §7.3,
// §15 row 12): `POST keys/rotate`, `keys/rotate-once`, `keys/rotate-emergency` and `GET keys/rotate-emergency` pass each
// shard's line through (`shards`), and a hook that throws `AuthRemoteUnavailable` with `missingShards` (a shard that did
// not rotate, or did not confirm an emergency) is a 503 `auth_shards_missing` naming them, with the lines of the ones
// that answered: never a 500 read as "nothing happened", never a success. Any other error is a JSON 500 `internal` (the
// Worker's catch-all, #424: before it, keys/rotate let it escape `fetch`); N = 1 answers carry no `shards`.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { defineSchema } from "@freecorps/ember-server";
import { ADMIN_API_LEVEL, ADMIN_FEATURES } from "../src/admin-api.ts";
import { createEmberWorker } from "../src/index.ts";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
const keys = [{ kid: "k0", kty: "OKP" }, { kid: "k1", kty: "OKP" }];
const shards = [
  { shard: 0, wrappedUnder: 2, kids: ["k0"], order: "newest-first" },
  { shard: 1, wrappedUnder: 2, kids: ["k1"], order: "newest-first" },
];
const missing = () =>
  Object.assign(new Error("AuthRemoteUnavailable: the key rotation needs every Auth shard, and shard 2 (test: down) failed"), {
    code: "AuthRemoteUnavailable",
    missingShards: [{ shard: 2, error: "test: down" }],
    shards,
  });

type Hook = { rotateKeys: (...a: unknown[]) => Promise<unknown>; rotateKeysOnce: (...a: unknown[]) => Promise<unknown>; jwks: () => Promise<unknown> };
const workerWith = (auth: Hook) => createEmberWorker({ schema: defineSchema({}), functions: {}, auth: { verify: () => null, ...auth } as never });
const call = async (auth: Hook, path: string, method: string, body?: unknown) => {
  const res = await workerWith(auth).fetch(
    new Request(`http://ember/api/_ember/${path}`, { method, headers: { authorization: "Bearer admin-secret" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    { ...env, EMBER_ADMIN_TOKEN: "admin-secret" } as never,
    ctx,
  );
  return { status: res.status, retryAfter: res.headers.get("retry-after"), body: (await res.json()) as Record<string, unknown> };
};
const ID = "rotation-id-0123456789";
const ROUTES: Array<[string, string, unknown]> = [
  ["keys/rotate", "POST", undefined],
  ["keys/rotate", "POST", { rotationId: ID }],
  ["keys/rotate-once", "POST", { rotationId: ID }],
  ["keys/rotate-emergency", "POST", { emergency: true }],
  ["keys/rotate-emergency", "POST", { emergency: true, shards: true }],
  ["keys/rotate-emergency", "GET", undefined],
];

describe("key operations at N Auth shards (level 38)", () => {
  it("is a feature since level 38", () => {
    expect(ADMIN_API_LEVEL).toBe(42);
    expect(ADMIN_FEATURES).toContain("keys/rotate-shards");
  });

  it("a shard missing is a 503 auth_shards_missing naming it, with the other shards' lines, on every key route", async () => {
    const failing: Hook = { rotateKeys: async () => Promise.reject(missing()), rotateKeysOnce: async () => Promise.reject(missing()), jwks: async () => Promise.reject(missing()) };
    for (const [path, method, body] of ROUTES) {
      expect(await call(failing, path, method, body), `${method} ${path}`).toEqual({
        status: 503,
        retryAfter: "1",
        body: {
          ok: false,
          error: { code: "auth_shards_missing", message: "AuthRemoteUnavailable: the key rotation needs every Auth shard, and shard 2 (test: down) failed" },
          missingShards: [{ shard: 2, error: "test: down" }],
          shards,
        },
      });
    }
  });

  it("any other error (an AuthRemoteUnavailable without missingShards too) is a 500: keys/rotate's through the catch-all (#424), the emergency routes' their own", async () => {
    const other = Object.assign(new Error("AuthRemoteUnavailable: another call"), { code: "AuthRemoteUnavailable" });
    for (const err of [new Error("boom"), other]) {
      const failing: Hook = { rotateKeys: async () => Promise.reject(err), rotateKeysOnce: async () => Promise.reject(err), jwks: async () => Promise.reject(err) };
      for (const [path, method, body] of ROUTES) {
        if (path === "keys/rotate-emergency") expect((await call(failing, path, method, body)).status, `${method} ${path}`).toBe(500);
        else expect(await call(failing, path, method, body), `${method} ${path}`).toEqual({ status: 500, retryAfter: null, body: { ok: false, error: { code: "internal", message: "internal error" } } });
      }
    }
  });

  it("every shard answered: `shards` passed through; at N = 1 (no `shards`) the answer is unchanged", async () => {
    const sharded: Hook = {
      rotateKeys: async (_e, o) => ((o as { emergency?: boolean } | undefined)?.emergency ? { keys, emergency: true, deletedKids: ["old"], embeddedJwksStale: true, shards } : { keys, wrappedUnder: 2, shards }),
      rotateKeysOnce: async () => ({ keys, wrappedUnder: 2, shards }),
      jwks: async () => ({ keys, shards }),
    };
    const one: Hook = {
      rotateKeys: async (_e, o) => ((o as { emergency?: boolean } | undefined)?.emergency ? { keys, emergency: true, deletedKids: ["old"], embeddedJwksStale: true } : { keys, wrappedUnder: 2 }),
      rotateKeysOnce: async () => ({ keys, wrappedUnder: 2 }),
      jwks: async () => ({ keys }),
    };
    for (const [path, method, body] of ROUTES) {
      const a = await call(sharded, path, method, body);
      const b = await call(one, path, method, body);
      expect(a.status, `${method} ${path}`).toBe(200);
      expect(a.body.shards).toEqual(shards);
      expect(b).toEqual({ ...a, body: Object.fromEntries(Object.entries(a.body).filter(([k]) => k !== "shards")) });
      expect("shards" in b.body).toBe(false);
    }
  });

  it("the emergency's opt-in (M-2 on #419): `shards: true` reaches the hook, a body without it reaches it as before, and the hook's refusal is a 400 cli_outdated", async () => {
    const seen: unknown[] = [];
    const hook: Hook = {
      rotateKeys: async (_e, o) => (seen.push(o), { keys, emergency: true, deletedKids: [] }),
      rotateKeysOnce: async () => ({ keys }),
      jwks: async () => ({ keys }),
    };
    expect((await call(hook, "keys/rotate-emergency", "POST", { emergency: true, shards: true })).status).toBe(200);
    expect((await call(hook, "keys/rotate-emergency", "POST", { emergency: true })).status).toBe(200);
    expect(seen).toEqual([{ emergency: true, shards: true }, { emergency: true }]);
    for (const bad of [{ emergency: true, shards: false }, { emergency: true, shards: "true" }, { shards: true }, { emergency: true, shards: true, x: 1 }]) {
      expect(await call(hook, "keys/rotate-emergency", "POST", bad), JSON.stringify(bad)).toMatchObject({ status: 400, body: { error: { code: "bad_request" } } });
    }
    expect(seen).toHaveLength(2);
    // At N Auth shards the auth package refuses an emergency without the opt-in before any shard is asked: a 400, which a
    // CLI before level 38 reads as "nothing changed".
    const refusing: Hook = { ...hook, rotateKeys: async () => Promise.reject(Object.assign(new Error("AuthCliOutdated: ..."), { code: "cli_outdated" })) };
    expect(await call(refusing, "keys/rotate-emergency", "POST", { emergency: true })).toEqual({
      status: 400,
      retryAfter: null,
      body: { ok: false, error: { code: "cli_outdated", message: "at N Auth shards an emergency rotation needs an ember CLI that handles a shard that did not rotate: update @freecorps/ember-cli; nothing was changed" } },
    });
  });

  it("a failed emergency's lines go through as the auth package threw them: each shard's public keys, the missing shard's static line (M-1 on #419)", async () => {
    const lines = [
      { shard: 0, wrappedUnder: 2, kids: ["k0"], keys: [keys[0]], deletedKids: ["old0"] },
      { shard: 1, wrappedUnder: null, kids: ["k1"], keys: [keys[1]], static: true },
    ];
    const err = Object.assign(new Error("AuthRemoteUnavailable: the emergency key rotation needs every Auth shard, and shard 1 (down) failed"), { code: "AuthRemoteUnavailable", missingShards: [{ shard: 1, error: "down" }], shards: lines });
    const failing: Hook = { rotateKeys: async () => Promise.reject(err), rotateKeysOnce: async () => Promise.reject(err), jwks: async () => Promise.reject(err) };
    expect(await call(failing, "keys/rotate-emergency", "POST", { emergency: true, shards: true })).toMatchObject({ status: 503, body: { error: { code: "auth_shards_missing" }, missingShards: [{ shard: 1, error: "down" }], shards: lines } });
  });
});
