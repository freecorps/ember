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
