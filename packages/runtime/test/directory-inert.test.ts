// The bucketed catalog's slice-2 paths without the test flag (#218, catalog §13, W24): the `runtime` project builds
// without `__EMBER_DIR_TEST__`, as a deployed Worker does, so this file checks that every slice-2 path is inert there.
// The layout (secret or `dirTest`) is ignored, no shard calls a bucket, and `global:main`'s migration RPCs refuse. The flag-on behaviour is test/directory-legacy.test.ts (the `catalog` project).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { action, bucketOf, DIR_PROTOCOL, query, unsafeRef, v, type ActionCtx } from "@freecorps/ember-server";
import { DIR_TEST_FLAG, dirLayoutOf, dirTest } from "../src/directory.ts";
import { ActionRunner, type EmberConfig, type Shard, type ShardApi } from "../src/index.ts";
import { shardStub as runtimeShardStub } from "../src/stubs.ts";
import { config } from "./worker.ts";

const N = 32;
const SECRET = `buckets:${N}:inc-inert`;

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const gm = () => byName("global:main");
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`http://ember${path}`, { ...init, headers: { authorization: "Bearer admin-secret" } });

type Inner = {
  hasE2eeTablesMemo: boolean | undefined;
  registerInCatalog(resync: boolean): Promise<void>;
  setShardName(name: string): void;
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  registrationDue(): boolean;
  dir: { get(a: { b: number; shard: string }): unknown } | null;
};
const inner = (i: Shard) => i as unknown as Inner;
const rowsOf = (stub: DurableObjectStub<Shard>, sql: string, ...params: SqlStorageValue[]) => runInDurableObject(stub, (_i: Shard, state) => state.storage.sql.exec(sql, ...params).toArray());

afterEach(() => {
  delete dirTest.layout;
  delete dirTest.gen;
  delete dirTest.now;
});

describe("the build without the test flag (the one that ships)", () => {
  it("has the flag off and ignores a layout, from the secret or from dirTest", () => {
    expect(DIR_TEST_FLAG).toBe(false);
    dirTest.layout = SECRET;
    expect(dirLayoutOf({ EMBER_DIR_LAYOUT: SECRET })).toBeNull();
  });

  it("registers in global:main only, with a layout set: no bucket call, no directory meta, global:main stays global", async () => {
    dirTest.layout = SECRET;
    const name = `inert:${crypto.randomUUID().slice(0, 8)}`;
    const registered = await runInDurableObject(byName(name), async (i: Shard) => {
      inner(i).setShardName(name);
      await inner(i).registerInCatalog(false);
      return { gate: inner(i).getMeta("catalog_registered"), dir: inner(i).getMeta("dir_registered") };
    });
    expect(registered.gate).not.toBeNull();
    expect(registered.dir).toBeNull();
    expect(await rowsOf(gm(), "SELECT shard FROM _ember_shard_directory WHERE shard = ?", name)).toHaveLength(1);
    // The bucket the name hashes to holds no row for it and queued nothing (its tables come from its name, slice 1).
    const b = byName(`_dir:${bucketOf(name, N)}`);
    expect(await rowsOf(b, "SELECT COUNT(*) AS n FROM _ember_dir_shards")).toEqual([{ n: 0 }]);
    expect(await rowsOf(gm(), "SELECT k FROM _ember_rt_meta WHERE k LIKE 'dir_%'")).toEqual([]);
  });

  it("slice 6a′: a generation bump in the secret changes nothing; the daily re-registration stays (24 h on catalog_registered)", async () => {
    dirTest.layout = SECRET;
    dirTest.gen = JSON.stringify({ all: [3, 600] });
    dirTest.now = () => Date.now() + 365 * 86_400_000; // ignored without the flag: Date.now() stays the clock
    const name = `inertg:${crypto.randomUUID().slice(0, 8)}`;
    const due = await runInDurableObject(byName(name), async (i: Shard) => {
      inner(i).setShardName(name);
      await inner(i).registerInCatalog(false);
      const fresh = inner(i).registrationDue();
      inner(i).setMeta("catalog_registered", String(Date.now() - 24 * 3_600_000 - 1));
      return { fresh, stale: inner(i).registrationDue(), rereg: inner(i).getMeta("dir_rereg_at"), gen: inner(i).getMeta("dir_gen") };
    });
    expect(due).toEqual({ fresh: false, stale: true, rereg: null, gen: null });
    const b = byName(`_dir:${bucketOf(name, N)}`);
    expect(await rowsOf(b, "SELECT name FROM sqlite_master WHERE name = '_ember_dir_shed'")).toEqual([]);
  });

  it("global:main's migration RPCs (start, the copy) refuse and write nothing", async () => {
    await runInDurableObject(gm(), (_i: Shard, state) => {
      state.storage.sql.exec("CREATE TABLE IF NOT EXISTS _ember_shard_directory (shard TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, registered_at INTEGER NOT NULL)");
      state.storage.sql.exec("INSERT OR IGNORE INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES ('inertc:a', 'inertc', 'a', 1)");
    });
    expect(await gm().dirStart({ n: 32, incarnation: "inc" })).toMatchObject({ ok: false, code: "unavailable", message: expect.stringMatching(/not available in this runtime/) });
    expect(await gm().dirCopy({ n: 32, incarnation: "inc", after: 0 })).toMatchObject({ ok: false, code: "unavailable", message: expect.stringMatching(/not available in this runtime/) });
    expect(await rowsOf(gm(), "SELECT k FROM _ember_rt_meta WHERE k LIKE 'dir_%'")).toEqual([]);
    const b = byName(`_dir:${bucketOf("inertc:a", 32)}`);
    expect(await rowsOf(b, "SELECT COUNT(*) AS n FROM _ember_dir_shards WHERE kind = 'inertc'")).toEqual([{ n: 0 }]);
  });

  it("the always-on admin endpoint answers a global layout; the quarantine endpoint is gone (#218 R)", async () => {
    const m = (await (await call("/api/_ember/shards/migration")).json()) as Record<string, unknown>;
    expect(m).toMatchObject({ ok: true, layout: "global", n: null, incarnation: null, maxRowid: expect.any(Number) });
    for (const gone of ["legacy", "legacyFrozenAt", "globalMain", "copy", "quarantined"]) expect(m, gone).not.toHaveProperty(gone);
    // `start` and the copy are not served without the flag: not advertised, and POST stays 405, with or without a body.
    const caps = (await (await call("/api/_ember/capabilities")).json()) as { level: number; features: string[] };
    expect(caps.level).toBe(31); // #220 slice 3: `replicas/migration`, served by the build that ships
    expect(caps.features).toContain("replicas/migration");
    expect(caps.features).not.toContain("shards-migrate");
    expect(caps.features).not.toContain("shards-migration-start");
    expect(caps.features).not.toContain("shards-migration-copy");
    expect(caps.features).not.toContain("shards-quarantine");
    expect((await call("/api/_ember/shards/migration", { method: "POST" })).status).toBe(405);
    expect((await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify({ start: true, n: 32, incarnation: "inc" }) })).status).toBe(405);
    expect((await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify({ copy: true, n: 32, incarnation: "inc", after: 0 }) })).status).toBe(405);
    expect((await call("/api/_ember/shards/quarantine")).status).toBe(404);
    // Level 28 (slice 4b2′): `open`, `abort`, `dropLegacy` and the verify are not served without the flag either.
    for (const body of [{ open: true, incarnation: "inc", maxRowid: 0 }, { abort: true, incarnation: "inc", n: 32 }, { dropLegacy: true }]) {
      expect((await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify(body) })).status, JSON.stringify(body)).toBe(405);
    }
    expect((await call("/api/_ember/shards/migration/verify?side=legacy&after=0")).status).toBe(404);
    expect(await gm().dirMigrateOpen({ incarnation: "inc", maxRowid: 0 })).toMatchObject({ ok: false, code: "unavailable" });
    expect(await gm().dirMigrateAbort({ incarnation: "inc", n: 32 })).toMatchObject({ ok: false, code: "unavailable" });
    expect(await gm().dirDropLegacy()).toMatchObject({ ok: false, code: "unavailable" });
    expect(await gm().dirVerifyLegacy({ after: 0 })).toMatchObject({ ok: false, code: "unavailable" });
    expect(m).not.toHaveProperty("state");
    expect(m).not.toHaveProperty("keepLegacy");
    // Level 29 (slice 5a′): no loss facts, `POST /shards/losses` not served (405 like `start`: the path falls to the
    // per-shard routes, which take no POST), and `lossy=ok` changes nothing (no 503 either).
    expect(caps.features).not.toContain("shards-losses");
    expect(m).not.toHaveProperty("losses");
    expect((await call("/api/_ember/shards/losses", { method: "POST", body: JSON.stringify({ ack: { loss: 1 } }) })).status).toBe(405);
    const plain = await (await call("/api/_ember/shards?kinds=all")).json();
    expect(await (await call("/api/_ember/shards?kinds=all&lossy=ok")).json()).toEqual(plain);
    expect(await rowsOf(gm(), "SELECT name FROM sqlite_master WHERE name LIKE '_ember_dir_%'")).toEqual([]);
    // Level 30 (slice 6a′): `GET /shards/buckets` is neither advertised nor served (the path falls to the per-shard
    // routes, which refuse it as a shard name).
    expect(caps.features).not.toContain("shards-buckets");
    const buckets = await call("/api/_ember/shards/buckets");
    expect(buckets.status).not.toBe(200);
    expect(await buckets.text()).not.toMatch(/"buckets"/);
  });
});

describe("slice 3's readers without the test flag (catalog §13 rows 3a/3b, the always-on items)", () => {
  it("ctx.shards reads today's legacy table with today's RPC; list(\"global\") makes no call; fanOut passes the remaining limit", async () => {
    dirTest.layout = SECRET;
    const kind = `inertr${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const shards = Array.from({ length: 6 }, (_, i) => `${kind}:k${i}`);
    await runInDurableObject(gm(), async (g: Shard) => {
      for (const s of shards) await g.registerShard(s);
    });
    const calls: Array<{ shard: string; method: string; args: unknown[] }> = [];
    const page = action({ args: { kind: v.string(), limit: v.optional(v.number()) }, handler: async (ctx: ActionCtx, a: { kind: string; limit?: number }) => ctx.shards.list(a.kind, a.limit ? { limit: a.limit } : {}) });
    const fan = action({ args: { kind: v.string(), limit: v.number() }, handler: async (ctx: ActionCtx, a: { kind: string; limit: number }) => (await ctx.shards.fanOut(a.kind, unsafeRef<"query">("inert:noop"), {}, { limit: a.limit })).map((r) => r.shard) });
    const noop = query({ args: {}, handler: () => null });
    const cfg: EmberConfig = { ...config, functions: { ...(config.functions as Record<string, unknown>), inert: { page, fan, noop } } };
    const runner = new ActionRunner(cfg, env as never, (s) => {
      const stub = runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi;
      return new Proxy(stub, {
        get(t, prop) {
          const f = Reflect.get(t, prop) as unknown;
          return typeof f === "function" ? (...a: unknown[]) => (calls.push({ shard: s, method: String(prop), args: a }), Reflect.apply(f as (...x: unknown[]) => unknown, t, a)) : f;
        },
      });
    });
    const out = await runner.run("inert:page", { kind, limit: 4 }, "inert:x", null, { internal: true });
    expect(out).toMatchObject({ ok: true, value: { shards: shards.slice(0, 4).map((shard) => ({ shard })), next: "k3" } });
    // Today's RPC and arguments: no `p`, nothing else called (no root, no bucket).
    expect(calls).toEqual([{ shard: "global:main", method: "shardDirectory", args: [kind, { cursor: null, limit: 4 }] }]);
    calls.length = 0;
    expect(await runner.run("inert:page", { kind: "global" }, "inert:x", null, { internal: true })).toMatchObject({ ok: true, value: { shards: [{ shard: "global:main" }], next: null } });
    expect(calls).toEqual([]);
    expect(await runner.run("inert:fan", { kind, limit: 2 }, "inert:x", null, { internal: true })).toMatchObject({ ok: true, value: shards.slice(0, 2) });
    // One listing call (a page that ends exactly at the limit with more rows left asks for no second page, never with
    // limit 0), then one call per target shard and nothing else.
    expect(calls[0]).toEqual({ shard: "global:main", method: "shardDirectory", args: [kind, { cursor: null, limit: 2 }] });
    expect(calls.slice(1).map((c) => c.shard)).toEqual(shards.slice(0, 2));
    expect(new Set(calls.slice(1).map((c) => c.method)).size).toBe(1);
    expect(calls[1]!.method).not.toBe("shardDirectory");
  });

  it("capabilities.directory: layout global, no protocol, no instance without the secret", async () => {
    dirTest.layout = SECRET;
    dirTest.gen = JSON.stringify({ all: [3, 600] }); // slice 6a′: no `gens`, and `gen` stays 0
    const caps = (await (await call("/api/_ember/capabilities")).json()) as { features: string[]; directory: Record<string, unknown> };
    expect(caps.features).toEqual(expect.arrayContaining(["shards-kinds-all", "capabilities-directory"]));
    expect(caps.directory).toEqual({ layout: "global", n: null, protocol: null, gen: 0, born: false, instance: null });
  });

  it("GET /shards?kinds=all streams the legacy table by full shard name", async () => {
    // Its own rows, so the test also runs alone (CodeRabbit r4834972411).
    const kind = `inerta${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`;
    await runInDurableObject(gm(), async (g: Shard) => {
      for (const s of [`${kind}:b`, `${kind}:a`]) await g.registerShard(s);
    });
    const body = (await (await call("/api/_ember/shards?kinds=all&limit=1000")).json()) as { ok: boolean; shards: Array<{ shard: string }>; next: string | null };
    expect(body.ok).toBe(true);
    const names = body.shards.map((r) => r.shard);
    expect(names.filter((n) => n.startsWith(`${kind}:`))).toEqual([`${kind}:a`, `${kind}:b`]);
    expect([...names].sort()).toEqual(names);
    // A kind-by-kind cursor handed to this mode, and a shard name handed to the kind-by-kind mode, are refused.
    expect((await call("/api/_ember/shards?kinds=all&cursor=0.k3")).status).toBe(400);
    expect((await call(`/api/_ember/shards?cursor=${encodeURIComponent(names[0]!)}`)).status).toBe(400);
  });
});

describe("a restore of global:main in the build that ships (catalog §4.6, V10, V13; slice 4a1's always-on item 2)", () => {
  const root = () => byName("_dir:root");
  const restore = () =>
    SELF.fetch("http://ember/api/_ember/restore", {
      method: "POST",
      headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
      body: JSON.stringify({ shard: "global:main", bookmark: "0000000a-0000000b-0000000c-0123456789abcdef" }),
    });
  const recorded = async () => {
    const t = await rowsOf(root(), "SELECT name FROM sqlite_master WHERE name = '_ember_dir_restores'");
    return t.length ? Number((await rowsOf(root(), "SELECT COUNT(*) AS n FROM _ember_dir_restores"))[0]!.n) : 0;
  };

  it("the root records the restore and raises bcast_floor before anything is scheduled", async () => {
    const before = await recorded();
    // Local workerd has no PITR: the scheduling itself fails afterwards (501); the root's record stays.
    expect((await restore()).status).toBe(501);
    expect(await recorded()).toBe(before + 1);
    expect((await rowsOf(root(), "SELECT v FROM _ember_rt_meta WHERE k = 'bcast_floor'"))[0]?.v).toBe("1");
    expect((await rowsOf(gm(), "SELECT v FROM _ember_rt_meta WHERE k = 'restore_pending'"))[0]).toBeUndefined();
  });

  it("an unreachable root refuses it: 503 directory_unavailable after 3 attempts, nothing scheduled", async () => {
    const before = await recorded();
    // The root's `restorePrepared` shadowed on its instance: every RPC to it throws, as for an unreachable root.
    await runInDurableObject(root(), (i: Shard) => void Object.defineProperty(i, "restorePrepared", { value: undefined, configurable: true }));
    try {
      const res = await restore();
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ ok: false, error: { code: "directory_unavailable" } });
    } finally {
      await runInDurableObject(root(), (i: Shard) => void delete (i as unknown as { restorePrepared?: unknown }).restorePrepared);
    }
    expect(await recorded()).toBe(before);
    expect((await rowsOf(gm(), "SELECT v FROM _ember_rt_meta WHERE k = 'restore_pending'"))[0]).toBeUndefined();
  });
});

describe("slice 2's directory paths without the test flag (CodeRabbit r4832167755, r4832167768)", () => {
  // A layout adopted by a caller outside this repository (`adopt` and `dirRegister` are slice 1's, always on): the
  // bucket still registers, and nothing of slice 2 runs. Last in the file: the root it adopts stays adopted.
  const REC = { layout: "buckets" as const, n: N, incarnation: "inc-inert" };
  const root = () => byName("_dir:root");

  it("a bucket's first registration arms no alarm", async () => {
    expect(await root().adopt({ record: REC })).toMatchObject({ ok: true });
    const name = `inertq:${crypto.randomUUID().slice(0, 8)}`;
    const b = bucketOf(name, N);
    const bucket = byName(`_dir:${b}`);
    expect(await bucket.dirRegister({ p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation, b, shard: name })).toMatchObject({ ok: true });
    expect(await rowsOf(bucket, "SELECT key FROM _ember_dir_shards WHERE kind = 'inertq'")).toHaveLength(1);
    expect(await runInDurableObject(bucket, (_i: Shard, state) => state.storage.getAlarm())).toBeNull();
  });

  it("slice 6a′: a bucket admits every call (no admission control), records no shed and arms no watch", async () => {
    expect(await root().adopt({ record: REC })).toMatchObject({ ok: true });
    dirTest.gen = JSON.stringify({ all: [3, 600] });
    const name = `inerts:${crypto.randomUUID().slice(0, 8)}`;
    const b = bucketOf(name, N);
    const bucket = byName(`_dir:${b}`);
    const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation, b };
    expect(await bucket.dirRegister({ ...L, shard: name })).toMatchObject({ ok: true });
    // Above every admission threshold within the second (1,000 reads): a re-registration carrying g and `late`, and a
    // first registration, are admitted.
    await runInDurableObject(bucket, (i: Shard) => {
      for (let k = 0; k < 1_000; k++) inner(i).dir!.get({ b, shard: name });
    });
    expect(await bucket.dirRegister({ ...L, shard: name, gen: 3, late: true })).toMatchObject({ ok: true, gen: 3 });
    let other = name;
    while (other === name || bucketOf(other, N) !== b) other = `inerts:${crypto.randomUUID().slice(0, 8)}`;
    expect(await bucket.dirRegister({ ...L, shard: other })).toMatchObject({ ok: true });
    expect(await rowsOf(bucket, "SELECT name FROM sqlite_master WHERE name = '_ember_dir_shed'")).toEqual([]);
    expect(await rowsOf(bucket, "SELECT k FROM _ember_rt_meta WHERE k = 'dir_boot_gen'")).toEqual([]);
    expect(await runInDurableObject(bucket, (_i: Shard, state) => state.storage.getAlarm())).toBeNull();
    // No status RPC either: `dirBucketStatus` refuses.
    expect(await bucket.dirBucketStatus({ b, gens: [3], t0: null })).toMatchObject({ ok: false, code: "DirectoryMismatch" });
  });

  it("the root refuses `start`'s check and answers its status without a migration phase", async () => {
    expect(await root().adopt({ record: REC })).toMatchObject({ ok: true });
    expect(await root().dirStartCheck({ p: DIR_PROTOCOL })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "protocol" });
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "decided", dirDoId: expect.any(String), record: REC, occupied: expect.any(Number) });
  });
});
