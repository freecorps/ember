// The bucketed catalog in the build that ships (#218 slice 6b′, catalog §13, II4, W24): the `runtime` project builds
// without `__EMBER_DIR_TEST__`, as a deployed Worker does, and binds no `EMBER_DIR_LAYOUT`, as a `global` environment.
// Since slice 6b′ the flag gates only the `dirTest` knobs: the secret turns the layout on, every catalog endpoint is
// served and advertised, and `capabilities.directory.protocol` is set (the marker `migrate` checks). A `global`
// environment still sees nothing of it on its request path: no shard calls a bucket or the root, and reading never
// creates the root (always-on items 1 and 3). The flag-on behaviour is the `catalog` project (test/directory-*.test.ts).
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { action, bucketOf, DIR_PROTOCOL, query, unsafeRef, v, type ActionCtx } from "@freecorps/ember-server";
import { GUARD_DDL, GUARD_OPEN } from "@freecorps/ember-server/turn-guard";
import { ADMIN_API_LEVEL, handleAdminApi, type AdminDeps } from "../src/admin-api.ts";
import { DIR_TEST_FLAG, dirGenOf, dirLayoutOf, dirTest } from "../src/directory.ts";
import { ActionRunner, type EmberConfig, type Shard, type ShardApi } from "../src/index.ts";
import { shardStub as runtimeShardStub } from "../src/stubs.ts";
import { config } from "./worker.ts";

const N = 32;
const SECRET = `buckets:${N}:inc-shipped`;

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const gm = () => byName("global:main");
const root = () => byName("_dir:root");
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`http://ember${path}`, { ...init, headers: { authorization: "Bearer admin-secret" } });

type Inner = {
  registerInCatalog(resync: boolean): Promise<void>;
  setShardName(name: string): void;
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  registrationDue(): boolean;
};
const inner = (i: Shard) => i as unknown as Inner;
const rowsOf = (stub: DurableObjectStub<Shard>, sql: string, ...params: SqlStorageValue[]) => runInDurableObject(stub, (_i: Shard, state) => state.storage.sql.exec(sql, ...params).toArray());
/** What the root holds: its meta keys and its directory tables (none until a deciding call created it). */
const rootState = async () => [
  ...(await rowsOf(root(), "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_ember_dir_%'")).map((r) => String(r.name)),
  ...((await rowsOf(root(), "SELECT name FROM sqlite_master WHERE name = '_ember_rt_meta'")).length ? (await rowsOf(root(), "SELECT k FROM _ember_rt_meta WHERE k LIKE 'dir_%' OR k IN ('boot_check', 'restores_lost')")).map((r) => String(r.k)) : []),
];

afterEach(() => {
  delete dirTest.layout;
  delete dirTest.gen;
  delete dirTest.now;
});

describe("the build that ships: the secret, not the test flag, turns the layout on (II4, W24)", () => {
  it("has the flag off; dirTest's knobs are ignored, the secret is read", () => {
    expect(DIR_TEST_FLAG).toBe(false);
    dirTest.layout = SECRET;
    dirTest.gen = JSON.stringify({ all: [3, 600] });
    expect(dirLayoutOf({})).toBeNull();
    expect(dirLayoutOf({ EMBER_DIR_LAYOUT: SECRET })).toEqual({ layout: "buckets", n: N, incarnation: "inc-shipped", born: false });
    expect(dirGenOf({})).toBeNull();
    expect(dirGenOf({ EMBER_DIR_LAYOUT: SECRET, EMBER_DIR_GEN: JSON.stringify({ all: [2, 600] }) })?.all).toEqual([2, 600]);
  });

  it("capabilities: level 41, every catalog feature, and the bucket-support marker (protocol) with or without the secret", async () => {
    const caps = (await (await call("/api/_ember/capabilities")).json()) as { level: number; features: string[]; directory: Record<string, unknown> };
    expect(caps.level).toBe(ADMIN_API_LEVEL);
    expect(ADMIN_API_LEVEL).toBe(41);
    expect(caps.features).toEqual(expect.arrayContaining(["shards-migration", "shards-migration-start", "shards-migration-copy", "shards-migrate", "shards-losses", "shards-buckets", "shards-occupancy-cross-check", "shards-report", "auth-revoke-derived", "capabilities-directory"]));
    // Never the name the 4b2′–6a′ guards read as "checked" without running the check (Opus review A on #379, M2): a CLI
    // that knows only that name finds it absent here, keeps its "cannot cross-check" gap and fails closed.
    expect(caps.features).not.toContain("shards-occupancy-check");
    expect(caps.directory).toEqual({ layout: "global", n: null, protocol: DIR_PROTOCOL, gen: 0, born: false, instance: null });
    // The same handler with the secret bound (a bucketed environment), no flag: the layout is the secret's.
    const url = new URL("http://ember/api/_ember/capabilities");
    const deps = {
      config: {},
      env: { EMBER_DIR_LAYOUT: SECRET, EMBER_DIR_GEN: JSON.stringify({ all: [2, 600] }) },
      json: (b: unknown, status = 200) => new Response(JSON.stringify(b), { status }),
      error: (status: number, code: string, message: string) => new Response(JSON.stringify({ ok: false, error: { code, message } }), { status }),
    } as unknown as AdminDeps;
    const bucketed = (await (await handleAdminApi(new Request(url), url, deps))!.json()) as { directory: Record<string, unknown> };
    expect(bucketed.directory).toMatchObject({ layout: "buckets", n: N, protocol: DIR_PROTOCOL, gen: 2, gens: { all: 2, b: {} }, born: false });
  });
});

describe("a global environment in the build that ships (always-on items 1 and 3)", () => {
  it("registers in global:main only: no bucket call, no root call, no directory meta; dirTest's layout is ignored", async () => {
    dirTest.layout = SECRET;
    const name = `shipped:${crypto.randomUUID().slice(0, 8)}`;
    const registered = await runInDurableObject(byName(name), async (i: Shard) => {
      inner(i).setShardName(name);
      await inner(i).registerInCatalog(false);
      return { gate: inner(i).getMeta("catalog_registered"), dir: inner(i).getMeta("dir_registered") };
    });
    expect(registered.gate).not.toBeNull();
    expect(registered.dir).toBeNull();
    expect(await rowsOf(gm(), "SELECT shard FROM _ember_shard_directory WHERE shard = ?", name)).toHaveLength(1);
    // The bucket the name hashes to holds no row for it (its tables come from its name, slice 1).
    const b = byName(`_dir:${bucketOf(name, N)}`);
    expect(await rowsOf(b, "SELECT COUNT(*) AS n FROM _ember_dir_shards")).toEqual([{ n: 0 }]);
    expect(await rowsOf(gm(), "SELECT k FROM _ember_rt_meta WHERE k LIKE 'dir_%'")).toEqual([]);
    expect(await rootState()).toEqual([]);
  });

  it("a generation in dirTest changes nothing; the daily re-registration stays (24 h on catalog_registered)", async () => {
    dirTest.layout = SECRET;
    dirTest.gen = JSON.stringify({ all: [3, 600] });
    dirTest.now = () => Date.now() + 365 * 86_400_000; // ignored without the flag: Date.now() stays the clock
    const name = `shippedg:${crypto.randomUUID().slice(0, 8)}`;
    const due = await runInDurableObject(byName(name), async (i: Shard) => {
      inner(i).setShardName(name);
      await inner(i).registerInCatalog(false);
      const fresh = inner(i).registrationDue();
      inner(i).setMeta("catalog_registered", String(Date.now() - 24 * 3_600_000 - 1));
      return { fresh, stale: inner(i).registrationDue(), rereg: inner(i).getMeta("dir_rereg_at"), gen: inner(i).getMeta("dir_gen") };
    });
    expect(due).toEqual({ fresh: false, stale: true, rereg: null, gen: null });
  });

  it("ctx.shards reads the legacy table with today's RPC; list(\"global\") makes no call; nothing waits on the root", async () => {
    dirTest.layout = SECRET;
    const kind = `shippedr${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`;
    const shards = Array.from({ length: 6 }, (_, i) => `${kind}:k${i}`);
    await runInDurableObject(gm(), async (g: Shard) => {
      for (const s of shards) await g.registerShard(s);
    });
    const calls: Array<{ shard: string; method: string; args: unknown[] }> = [];
    const page = action({ args: { kind: v.string(), limit: v.optional(v.number()) }, handler: async (ctx: ActionCtx, a: { kind: string; limit?: number }) => ctx.shards.list(a.kind, a.limit ? { limit: a.limit } : {}) });
    const fan = action({ args: { kind: v.string(), limit: v.number() }, handler: async (ctx: ActionCtx, a: { kind: string; limit: number }) => (await ctx.shards.fanOut(a.kind, unsafeRef<"query">("shipped:noop"), {}, { limit: a.limit })).map((r) => r.shard) });
    const noop = query({ args: {}, handler: () => null });
    const cfg: EmberConfig = { ...config, functions: { ...(config.functions as Record<string, unknown>), shipped: { page, fan, noop } } };
    const runner = new ActionRunner(cfg, env as never, (s) => {
      const stub = runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi;
      return new Proxy(stub, {
        get(t, prop) {
          const f = Reflect.get(t, prop) as unknown;
          return typeof f === "function" ? (...a: unknown[]) => (calls.push({ shard: s, method: String(prop), args: a }), Reflect.apply(f as (...x: unknown[]) => unknown, t, a)) : f;
        },
      });
    });
    const out = await runner.run("shipped:page", { kind, limit: 4 }, "shipped:x", null, { internal: true });
    expect(out).toMatchObject({ ok: true, value: { shards: shards.slice(0, 4).map((shard) => ({ shard })), next: "k3" } });
    expect(calls).toEqual([{ shard: "global:main", method: "shardDirectory", args: [kind, { cursor: null, limit: 4 }] }]);
    calls.length = 0;
    expect(await runner.run("shipped:page", { kind: "global" }, "shipped:x", null, { internal: true })).toMatchObject({ ok: true, value: { shards: [{ shard: "global:main" }], next: null } });
    expect(calls).toEqual([]);
    expect(await runner.run("shipped:fan", { kind, limit: 2 }, "shipped:x", null, { internal: true })).toMatchObject({ ok: true, value: shards.slice(0, 2) });
    expect(calls[0]).toEqual({ shard: "global:main", method: "shardDirectory", args: [kind, { cursor: null, limit: 2 }] });
    expect(calls.slice(1).map((c) => c.shard)).toEqual(shards.slice(0, 2));
    expect(await rootState()).toEqual([]);
  });

  it("admin reads never create the root (Y1): /shards/migration, /shards, /shards/buckets, the losses read", async () => {
    const m = (await (await call("/api/_ember/shards/migration")).json()) as Record<string, unknown>;
    expect(m).toMatchObject({ ok: true, layout: "global", n: null, incarnation: null, maxRowid: expect.any(Number) });
    expect(m).not.toHaveProperty("restoresLost");
    expect((await call("/api/_ember/shards?kinds=all")).status).toBe(200);
    const plain = await (await call("/api/_ember/shards?kinds=all")).json();
    expect(await (await call("/api/_ember/shards?kinds=all&lossy=ok")).json()).toEqual(plain);
    await call("/api/_ember/shards/buckets");
    await call("/api/_ember/shards/buckets?check=occupancy");
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "none" });
    expect(await rootState()).toEqual([]);
    expect(await rowsOf(gm(), "SELECT name FROM sqlite_master WHERE name LIKE '_ember_dir_%'")).toEqual([]);
  });
});

describe("a restore of global:main in the build that ships (catalog §4.6, V10, V13; the boot check on global:main's call)", () => {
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

  it("global:main's call creates the root, decided new (rule 3); the root records the restore and raises bcast_floor", async () => {
    const before = await recorded();
    // Local workerd has no PITR: the scheduling itself fails afterwards (501); the root's record stays.
    expect((await restore()).status).toBe(501);
    expect(await recorded()).toBe(before + 1);
    expect((await rowsOf(root(), "SELECT v FROM _ember_rt_meta WHERE k = 'bcast_floor'"))[0]?.v).toBe("1");
    expect((await rowsOf(gm(), "SELECT v FROM _ember_rt_meta WHERE k = 'restore_pending'"))[0]).toBeUndefined();
    // Decided, no layout, nothing lost: a `global` environment's root holds restore records only.
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "decided", dirDoId: expect.any(String), record: null, state: null, occupied: 0, losses: null, restoresLost: false });
    expect(await rowsOf(root(), "SELECT v FROM _ember_rt_meta WHERE k = 'boot_check'")).toEqual([{ v: "done" }]);
    expect(await rowsOf(root(), "SELECT v FROM _ember_rt_meta WHERE k = 'restores_lost'")).toEqual([]);
    // global:main remembers the identity of the root that answered (§4.5 rule 1).
    const id = (await rowsOf(root(), "SELECT v FROM _ember_rt_meta WHERE k = 'dir_do_id'"))[0]?.v;
    expect(id).toEqual(expect.any(String));
    expect(await rowsOf(gm(), "SELECT v FROM _ember_rt_meta WHERE k = 'dir_root_do_id'")).toEqual([{ v: id }]);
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

describe("a global environment's root wiped (always-on item 1: a reset sets restores_lost and records no loss)", () => {
  it("global:main's next call carries the older identity: reset, restores_lost, no loss, and global:main remembers the new root", async () => {
    const id0 = (await rowsOf(gm(), "SELECT v FROM _ember_rt_meta WHERE k = 'dir_root_do_id'"))[0]?.v;
    expect(id0).toEqual(expect.any(String)); // the restore above created and decided the root
    await runInDurableObject(root(), async (_i: Shard, state) => {
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
    await evictDurableObject(root());
    // Reading never decides (Y1): the wiped root answers "none" and stays empty.
    expect(await root().dirRootStatus()).toMatchObject({ ok: true, root: "none" });
    expect(await rootState()).toEqual([]);
    // global:main's restore record carries id0 (rule 1): reset without a layout.
    expect((await SELF.fetch("http://ember/api/_ember/restore", {
      method: "POST",
      headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
      body: JSON.stringify({ shard: "global:main", bookmark: "0000000a-0000000b-0000000c-0123456789abcdef" }),
    })).status).toBe(501);
    const id1 = (await rowsOf(root(), "SELECT v FROM _ember_rt_meta WHERE k = 'dir_do_id'"))[0]?.v;
    expect(id1).not.toBe(id0);
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "decided", dirDoId: id1, record: null, state: null, occupied: 0, losses: null, restoresLost: true });
    expect(await rowsOf(root(), "SELECT k FROM _ember_rt_meta WHERE k IN ('reset_loss', 'id_owed', 'evidence_loss')")).toEqual([]);
    expect(await rowsOf(gm(), "SELECT v FROM _ember_rt_meta WHERE k = 'dir_root_do_id'")).toEqual([{ v: id1 }]);
  });
});

describe("`migrate` is served by the build that ships (slice 6b′: `migrate` becomes available)", () => {
  // Last in the file: `start` adopts the layout (closed), which the rest of the file must not see.
  it("POST /shards/migration `start` runs without the flag: the root adopts the layout, closed, and answers decided", async () => {
    const res = await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify({ start: true, cli: 32, n: N, incarnation: "inc-shipped" }) });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ ok: true, lossy: expect.any(Boolean), record: { layout: "buckets", n: N, incarnation: "inc-shipped" } });
    expect(await root().dirRootStatus()).toMatchObject({ ok: true, root: "decided", record: { layout: "buckets", n: N, incarnation: "inc-shipped" } });
    expect(await root().dirStartCheck({ p: DIR_PROTOCOL })).toMatchObject({ ok: true });
    const m = (await (await call("/api/_ember/shards/migration")).json()) as Record<string, unknown>;
    expect(m).toMatchObject({ ok: true, layout: "buckets", state: "closed", incarnation: "inc-shipped" });
  });

  it("a transaction of the root or of a bucket saved halfway: they go on, and the admin reads say so (#493)", async () => {
    const objects = [root(), byName("_dir:5")];
    const read = async () => ({
      root: (await (await call("/api/_ember/shards/migration")).json()) as Record<string, unknown>,
      buckets: ((await (await call("/api/_ember/shards/buckets?from=4&limit=2")).json()) as { buckets: Array<Record<string, unknown>> }).buckets,
    });
    const before = await read();
    expect([before.root, ...before.buckets].filter((x) => "savedHalfway" in x || "error" in x)).toEqual([]);
    for (const o of objects) {
      await runInDurableObject(o, (_i: Shard, s) => {
        s.storage.sql.exec(GUARD_DDL);
        s.storage.sql.exec(GUARD_OPEN);
        s.storage.sql.exec("PRAGMA defer_foreign_keys = OFF"); // forgets the violation, as nothing should
      });
      await evictDurableObject(o);
    }
    const savedHalfway = { first: expect.any(Number), last: expect.any(Number), times: 1 };
    const after = await read();
    expect(after).toEqual({ root: { ...before.root, savedHalfway }, buckets: [before.buckets[0], { ...before.buckets[1], savedHalfway, bytes: expect.any(Number) }] });
  });
});
