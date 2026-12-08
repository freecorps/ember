// The bucketed catalog's slice-2 paths without the test flag (#218, catalog §13, W24): the `runtime` project builds
// without `__EMBER_DIR_TEST__`, as a deployed Worker does, so this file checks that every slice-2 path is inert there.
// The layout (secret or `dirTest`) is ignored, no shard calls a bucket, `global:main` stays `global`, and its new RPCs
// refuse. The flag-on behaviour is test/directory-legacy.test.ts (the `catalog` project).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { bucketOf, DIR_PROTOCOL } from "@freecorps/ember-server";
import { DIR_TEST_FLAG, dirLayoutOf, dirTest } from "../src/directory.ts";
import type { Shard } from "../src/shard.ts";

const N = 32;
const SECRET = `buckets:${N}:inc-inert:60`;

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const gm = () => byName("global:main");
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`http://ember${path}`, { ...init, headers: { authorization: "Bearer admin-secret" } });

type Inner = { hasE2eeTablesMemo: boolean | undefined; registerInCatalog(resync: boolean): Promise<void>; setShardName(name: string): void; getMeta(k: string): string | null };
const inner = (i: Shard) => i as unknown as Inner;
const rowsOf = (stub: DurableObjectStub<Shard>, sql: string, ...params: SqlStorageValue[]) => runInDurableObject(stub, (_i: Shard, state) => state.storage.sql.exec(sql, ...params).toArray());

afterEach(() => {
  delete dirTest.layout;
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
    expect(await rowsOf(b, "SELECT name FROM sqlite_master WHERE name = '_ember_dir_mirror'")).toEqual([]);
    expect(await rowsOf(gm(), "SELECT k FROM _ember_rt_meta WHERE k LIKE 'dir_%'")).toEqual([]);
  });

  it("global:main's slice-2 RPCs refuse and write nothing", async () => {
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: "inert:mirrored", registeredAt: 1 }] })).toMatchObject({ ok: false, code: "Unavailable", reason: "protocol" });
    expect(await rowsOf(gm(), "SELECT shard FROM _ember_shard_directory WHERE shard = 'inert:mirrored'")).toEqual([]);
    const refused = await gm().dirLegacyStart().then(() => null, (e: unknown) => e);
    expect(String(refused)).toMatch(/not available in this runtime/);
    expect(await rowsOf(gm(), "SELECT k FROM _ember_rt_meta WHERE k LIKE 'dir_%'")).toEqual([]);
  });

  it("the always-on admin endpoints answer a global layout and an empty quarantine", async () => {
    const m = (await (await call("/api/_ember/shards/migration")).json()) as Record<string, unknown>;
    expect(m).toMatchObject({ ok: true, layout: "global", legacy: "global", legacyFrozenAt: null, quarantined: 0 });
    expect(await (await call("/api/_ember/shards/quarantine")).json()).toEqual({ ok: true, entries: [], drops: [], next: null, dropped: [] });
    expect(await rowsOf(gm(), "SELECT name FROM sqlite_master WHERE name LIKE '_ember_dir_%'")).toEqual([]);
  });
});

describe("slice 2's directory paths without the test flag (CodeRabbit r4832167755, r4832167768)", () => {
  // A layout adopted by a caller outside this repository (`adopt` and `dirRegister` are slice 1's, always on): the
  // bucket still registers, and nothing of slice 2 runs. Last in the file: the root it adopts stays adopted.
  const REC = { layout: "buckets" as const, n: N, incarnation: "inc-inert" };
  const root = () => byName("_dir:root");

  it("a bucket's first registration queues nothing for the legacy mirror and arms no alarm", async () => {
    expect(await root().adopt({ record: REC, fence: 1 })).toMatchObject({ ok: true });
    const name = `inertq:${crypto.randomUUID().slice(0, 8)}`;
    const b = bucketOf(name, N);
    const bucket = byName(`_dir:${b}`);
    expect(await bucket.dirRegister({ p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation, b, shard: name })).toMatchObject({ ok: true });
    expect(await rowsOf(bucket, "SELECT key FROM _ember_dir_shards WHERE kind = 'inertq'")).toHaveLength(1);
    expect(await rowsOf(bucket, "SELECT name FROM sqlite_master WHERE name = '_ember_dir_mirror'")).toEqual([]);
    expect(await rowsOf(bucket, "SELECT k FROM _ember_rt_meta WHERE k LIKE 'mirror%'")).toEqual([]);
    expect(await runInDurableObject(bucket, (_i: Shard, state) => state.storage.getAlarm())).toBeNull();
  });

  it("the root refuses `dirLegacy`, a phase or a freeze, and persists neither", async () => {
    expect(await root().adopt({ record: REC, fence: 1 })).toMatchObject({ ok: true });
    expect(await root().dirLegacy({ p: DIR_PROTOCOL, legacy: "copying", frozenAt: 5 })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "protocol" });
    expect(await root().dirLegacy({ p: DIR_PROTOCOL })).toMatchObject({ ok: false, code: "DirectoryMismatch" });
    const status = (await root().dirRootStatus()) as object;
    expect(status).toMatchObject({ ok: true, root: "decided" });
    expect(status).not.toHaveProperty("legacy");
    expect(status).not.toHaveProperty("legacyFrozenAt");
    expect(await rowsOf(root(), "SELECT k FROM _ember_rt_meta WHERE k IN ('legacy', 'legacy_frozen_at')")).toEqual([]);
  });
});
