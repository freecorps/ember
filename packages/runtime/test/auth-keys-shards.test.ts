// Key operations at N Auth shards (#217 c6c, level 38, feature `keys/rotate-shards`; docs/design/auth-sharding.md §7.3,
// §15 row 12): `POST keys/rotate`, `keys/rotate-once`, `keys/rotate-emergency` and `GET keys/rotate-emergency` pass each
// shard's line through (`shards`), and a hook that throws `AuthRemoteUnavailable` with `missingShards` (a shard that did
// not rotate, or did not confirm an emergency) is a 503 `auth_shards_missing` naming them, with the lines of the ones
// that answered: never a 500 read as "nothing happened", never a success. Any other error is today's answer; N = 1
// answers carry no `shards`.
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
  ["keys/rotate-emergency", "GET", undefined],
];

describe("key operations at N Auth shards (level 38)", () => {
  it("is a feature at level 38", () => {
    expect(ADMIN_API_LEVEL).toBe(38);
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

  it("any other error is today's answer (an AuthRemoteUnavailable without missingShards too): keys/rotate throws it, the emergency routes a 500", async () => {
    const other = Object.assign(new Error("AuthRemoteUnavailable: another call"), { code: "AuthRemoteUnavailable" });
    for (const err of [new Error("boom"), other]) {
      const failing: Hook = { rotateKeys: async () => Promise.reject(err), rotateKeysOnce: async () => Promise.reject(err), jwks: async () => Promise.reject(err) };
      for (const [path, method, body] of ROUTES) {
        if (path === "keys/rotate-emergency") expect((await call(failing, path, method, body)).status, `${method} ${path}`).toBe(500);
        else await expect(call(failing, path, method, body), `${method} ${path}`).rejects.toBe(err);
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
});
