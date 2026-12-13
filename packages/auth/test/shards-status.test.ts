/**
 * The status at N = 4 (#217 c6a, docs/design/auth-sharding.md §9, §15 row 13): `EmberAuth.status` asks every Auth shard
 * (both entry points), each call bounded by its deadline and failing alone; a shard that does not answer is listed in
 * `missingShards`, never read as "nothing there", and the top-level `wrappedUnder` is then null (§7.3). Each shard's
 * lines are checked against its own tables. N = 1 answers as before: one Auth DO, no `shards`.
 *
 * Isolated (vitest.config.ts `ISOLATED_AUTH`): the counts read fresh tables, and a shard's counts are kept 5 minutes.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { ShardedAuthStatus } from "../src/shards/admin.ts";
import { staticFingerprint } from "../src/shards/keys.ts";
import { authStub, uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { ORIGIN, rnd } from "./helpers.ts";
import { DIRECTORY_DELIVER_HOOK, shardsAuth, shardsLazy, shardsN1Auth, SHARDS_DEADLINE, SHARDS_DOWN } from "./worker.ts";

const bindings = env as unknown as Record<string, unknown>;
const e = env as never;
const shardStub = (k: number) => authStub<AuthRpc>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const count = (k: number, table: string) =>
  runInDurableObject(uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k }), (_i, state) => Number(state.storage.sql.exec(`SELECT COUNT(*) AS "n" FROM "${table}"`).one().n));

async function signUpOn(k: number) {
  const request = new Request(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "x-ember-auth-shard": String(k) },
    body: JSON.stringify({ email: `${rnd()}@status.test`, password: "password-123456", name: "S" }),
  });
  const res = await shardStub(k).handle(request);
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; user: { id: string } };
}

const hooks = globalThis as unknown as Record<symbol, unknown>;
afterEach(() => {
  delete hooks[DIRECTORY_DELIVER_HOOK];
  SHARDS_DOWN.authStatus.clear();
  delete SHARDS_DEADLINE.of;
});

describe("EmberAuth.status at N = 4 (§9)", () => {
  it("lists every shard with its own counts, queues, sensitive rate and AUTH_BUSY count, from both entry points", async () => {
    // Every delivery between shards refused: a queued message stays until its delivery succeeds, so the queues hold
    // still while the status and the tables are read one after the other.
    hooks[DIRECTORY_DELIVER_HOOK] = () => {
      throw new Error("test: deliveries held");
    };
    const a = await signUpOn(1);
    await signUpOn(2);
    await signUpOn(2);
    // A `sensitive` check (by session id) on shard 1: its rate only.
    const sid = (await shardStub(1).lookupSession({ token: a.token }))!.sessionId;
    expect(await shardStub(1).lookupSession({ sessionId: sid })).not.toBeNull();
    const ns = env.AUTH_SHARDS as DurableObjectNamespace;
    for (const auth of [shardsAuth, shardsLazy]) {
      const s = (await auth.status(e)) as ShardedAuthStatus;
      expect(s.missingShards).toBeUndefined();
      expect(s.shards.map((l) => l.shard).sort()).toEqual([0, 1, 2, 3]);
      for (const l of s.shards) {
        expect(l.objectId).toBe(ns.idFromName(l.shard === 0 ? "auth" : `auth:${l.shard}`).toString());
        expect(l.users).toBe(await count(l.shard, "user"));
        expect(l.directoryEntries).toBe(await count(l.shard, "_ember_auth_dir"));
        expect(l.outboxDepth).toBe(await count(l.shard, "_ember_auth_queue"));
        expect(l).toMatchObject({ directoryPending: 0, stuckQueues: [], authBusy: 0 });
        // AUTH_SHARDS serves no Worker refresh: no feed, no live count.
        expect(l.feedPages).toBeUndefined();
        expect(l.sensitiveRate > 0).toBe(l.shard === 1);
      }
      expect(s.shards.find((l) => l.shard === 2)!.users).toBe(2);
      const gens = s.shards.map((l) => l.wrappedUnder);
      expect(s.wrappedUnder).toBe(gens.some((g) => g === null) ? null : Math.min(...(gens as number[])));
      // The serving isolate's static set (B-1 on #419): none in this Worker, so null; its fingerprint once the env holds one.
      expect(s.staticJwks).toBeNull();
      expect(s.staticSource).toBeNull();
      const set = { keys: [{ kid: "b", kty: "OKP", crv: "Ed25519", x: "x" }, { kid: "a", kty: "OKP", crv: "Ed25519", x: "x" }] };
      const withSet = (await auth.status({ ...bindings, EMBER_AUTH_JWKS: JSON.stringify(set) } as never)) as ShardedAuthStatus;
      expect(withSet.staticJwks).toBe(await staticFingerprint(set));
      expect(withSet.staticJwks).toMatch(/^[0-9a-f]{64}$/);
      expect(withSet.staticSource).toBe("env");
    }
  });

  it("a shard that does not answer is listed, never counted: wrappedUnder is null, the rest still answer", async () => {
    SHARDS_DOWN.authStatus.add(3);
    for (const auth of [shardsAuth, shardsLazy]) {
      const s = (await auth.status(e)) as ShardedAuthStatus;
      expect(s.missingShards).toEqual([{ shard: 3, error: expect.stringContaining("test: Auth shard 3 is down") }]);
      expect(s.shards.map((l) => l.shard).sort()).toEqual([0, 1, 2]);
      expect(s.wrappedUnder).toBeNull();
    }
  });

  it("each call is bounded by its deadline (the test's promise, never the clock); no shard answering is an error, not an empty tier", async () => {
    SHARDS_DEADLINE.of = (of) => (of === "status" ? Promise.resolve() : undefined);
    for (const auth of [shardsAuth, shardsLazy]) await expect(auth.status(e)).rejects.toThrow(/AuthRemoteUnavailable: no Auth shard answered \(0: Auth shard 0 did not answer in time; 1: /);
  });

  it("N = 1 answers as before: the one Auth DO's own answer, no shards", async () => {
    const s = await shardsN1Auth.status(e);
    expect(s).not.toHaveProperty("shards");
    expect(s).toEqual(await authStub<AuthRpc>(bindings, "AUTH_SHARDS_N1", "auth").authStatus());
  });
});
