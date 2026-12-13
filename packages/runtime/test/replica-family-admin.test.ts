// #217 c5b2 (docs/design/auth-sharding.md §6.5, D-95): the admin replicas endpoints over N Auth shards. The auth hook's
// `appSync.replicas` (a fake here; the real one over real Auth shards: examples/files-auth-jobs/test/replica-family.test.ts)
// replaces the single `auth` source: a target reaches its home alone and answers under `auth`; without a target each
// Auth shard answers under its own source name (`auth`, `auth:<k>`), a failed one as `{ ok: false, error }`.
import { describe, expect, it } from "vitest";
import { handleAdminApi, type AdminDeps } from "../src/admin-api.ts";
import type { ReplicaResyncResult, ReplicationSourceRpc } from "../src/config.ts";
import { config } from "./worker.ts";

const at: string[] = [];
const member = (name: string): ReplicationSourceRpc => ({
  replicaResync: async (shard) => (at.push(`resync ${name} ${shard}`), { ok: true, targets: 1 }),
  replicaStatus: async (shard) => (at.push(`status ${name} ${shard ?? "*"}`), { enabled: true, of: name }),
});
const family = {
  at: (_env: unknown, shard: string) => member(shard === "org:x3" ? "auth:3" : "auth"),
  resyncAll: async (): Promise<Record<string, ReplicaResyncResult>> => (at.push("resyncAll"), { auth: { ok: true, targets: 2 }, "auth:1": { ok: false, error: "Auth shard 1 did not answer in time" }, "auth:2": { ok: true, targets: 0 }, "auth:3": { ok: true, targets: 1 } }),
  statusAll: async (): Promise<Record<string, unknown>> => (at.push("statusAll"), { auth: { of: "auth" }, "auth:1": { ok: false, error: "down" }, "auth:2": { of: "auth:2" }, "auth:3": { of: "auth:3" } }),
};
const single = () => {
  throw new Error("the single `auth` source is never used with a family");
};

async function admin(method: "GET" | "POST", path: string, body?: unknown) {
  const deps = {
    config: { ...config, replicas: { tables: [], sources: { auth: single } }, auth: { verify: () => null, appSync: { shards: 4, replicas: family } } },
    env: {},
    json: (b: unknown, status = 200) => Response.json(b, { status }),
    error: (status: number, code: string, message: string) => Response.json({ ok: false, error: { code, message } }, { status }),
    validShard: (s: string) => /^[a-z]+:\S+$/.test(s),
  } as unknown as AdminDeps;
  const url = new URL(`http://ember/api/_ember/${path}`);
  const res = (await handleAdminApi(new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), url, deps))!;
  return (await res.json()) as Record<string, any>;
}

describe("admin replicas at N Auth shards (#217 c5b2, D-95)", () => {
  it("status: without a shard, each Auth shard under its source name; with one, its home's under `auth`", async () => {
    at.length = 0;
    expect((await admin("GET", "replicas")).sources).toEqual({ auth: { of: "auth" }, "auth:1": { ok: false, error: "down" }, "auth:2": { of: "auth:2" }, "auth:3": { of: "auth:3" } });
    expect((await admin("GET", "replicas?shard=org:x3")).sources).toEqual({ auth: { enabled: true, of: "auth:3" } });
    expect(at).toEqual(["statusAll", "status auth:3 org:x3"]);
  });

  it("resync: a shard at its home under `auth`; `all` per Auth shard, a failed one reported alone", async () => {
    at.length = 0;
    expect(await admin("POST", "replicas/resync", { shard: "org:x3" })).toEqual({ ok: true, value: { auth: { ok: true, targets: 1 } } });
    expect(await admin("POST", "replicas/resync", { all: true })).toEqual({
      ok: true,
      value: { auth: { ok: true, targets: 2 }, "auth:1": { ok: false, error: "Auth shard 1 did not answer in time" }, "auth:2": { ok: true, targets: 0 }, "auth:3": { ok: true, targets: 1 } },
    });
    expect(at).toEqual(["resync auth:3 org:x3", "resyncAll"]);
  });
});
