// A shard sends nothing to an index bucket before it knows that the bucket layout is open (docs/design/routing.md §3.2, #248):
// a bucket keeps the first layout it is written under for good, and a migration that is not open can still be aborted. The
// steps run in order on one environment, as `ember shards directory migrate` would.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { defineSchema, defineTable, DIR_PROTOCOL, gidxBucketOf, gidxDigests, gidxKeyOf, globalIndexesOf, mutation, v, type DirLayoutRecord } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { dirTest } from "../src/directory.ts";
import type { EmberConfig } from "../src/index.ts";
import type { Shard } from "../src/shard.ts";
import { gidxStub, rootStub } from "../src/stubs.ts";
import { shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const N = 32;
const I1: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "mig-1" };
const I2: DirLayoutRecord = { ...I1, incarnation: "mig-2" };
const SECRET = "directory-secret-of-the-tests";
const vars = env as unknown as { EMBER_GIDX: string | undefined; EMBER_DIRECTORY_SECRET: string | undefined };
const schema = defineSchema({ tables: { boxes: defineTable({ address: v.string() }).index("by_address", ["address"], { global: true }) } });
const { id: IX } = globalIndexesOf(schema.manifest)[0]!;
type Ctx = { db: { insert(t: string, d: unknown): string } };
const put = mutation({ args: { address: v.string() }, handler: (ctx, a) => (ctx as unknown as Ctx).db.insert("boxes", a) });

type Inner = { setShardName(n: string): void; getMeta(k: string): string | null; setMeta(k: string, v: string): void };
const inside = <T>(name: string, fn: (i: Inner, s: DurableObjectStorage) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(name), (i: Shard, s) => fn(i as unknown as Inner, s.storage));
const root = () => rootStub(env as never) as unknown as Shard;
const add = async (name: string, address: string) => {
  const r = await shardStub(name).mutation(name, "boxes:put", { address }, null);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value as unknown as string;
};
const bucketOf = (address: string) => gidxBucketOf(IX, gidxKeyOf([address]), N);
/** The layout a bucket holds: null when nobody has written to it. */
const holds = (b: number) => runInDurableObject(gidxStub(env as never, b), (_i: Shard, s) => {
  const stored: Record<string, SqlStorageValue> | undefined = s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'dir_layout'").toArray()[0];
  return stored ? (JSON.parse(String(stored.v)) as DirLayoutRecord).incarnation : null;
});
const claims = async (address: string) => {
  const [d, b] = [await gidxDigests(SECRET), bucketOf(address)];
  const r = await gidxStub(env as never, b).gidxLookup({ b, p: DIR_PROTOCOL, n: N, incarnation: I2.incarnation, index: IX, dk: await d.of(IX, gidxKeyOf([address])), build: 1, check: d.check });
  return r.ok ? r.claimants.map((c) => c.shard) : r.code;
};
const until = (fn: () => Promise<void>) => vi.waitFor(fn, { timeout: 15_000, interval: 25 });
const arm = async (name: string) => (await shardStub(name).gidxArm(name)).done[IX];
const deploy = (rec: DirLayoutRecord | null) => void (dirTest.layout = rec ? `buckets:${N}:${rec.incarnation}` : undefined);

const OLD = "org:from-before";
beforeAll(() => {
  setEmberConfig({ ...config, schema, functions: { boxes: { put } }, triggers: undefined, app: undefined } as unknown as EmberConfig);
  vars.EMBER_GIDX = JSON.stringify({ [IX]: 1 });
  vars.EMBER_DIRECTORY_SECRET = SECRET;
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  deploy(null);
  vars.EMBER_GIDX = undefined;
  vars.EMBER_DIRECTORY_SECRET = undefined;
  setEmberConfig(config);
});

describe("migrate, abort, migrate again", () => {
  it("while the first one is closed, a shard from before it and `global:main` write rows and tell no bucket", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await inside(OLD, (i) => (i.setShardName(OLD), i.setMeta("catalog_registered", String(Date.now()))));
    expect(await root().adopt({ record: I1, closed: true })).toMatchObject({ ok: true });
    deploy(I1);
    for (const s of [OLD, "global:main"]) {
      await evictDurableObject(shardStub(s));
      await add(s, `first@${s}`);
    }
    // The walk of a build asks a bucket of the catalog, which refuses the registration.
    expect([await arm(OLD), await arm("global:main")]).toEqual([0, 0]);
    await sleep(500);
    expect([await holds(bucketOf(`first@${OLD}`)), await holds(bucketOf("first@global:main"))]).toEqual([null, null]);
    for (const s of [OLD, "global:main"]) expect((await shardStub(s).inspect()).globalIndexes).toMatchObject([{ build: 0, target: 1, lastError: expect.stringContaining("open bucket layout") }]);
  });

  it("aborted, and a second one opened: they send all their rows, also those from before", async () => {
    expect(await root().dirAbort({ incarnation: I1.incarnation })).toMatchObject({ ok: true });
    deploy(null);
    expect(await root().adopt({ record: I2, closed: true })).toMatchObject({ ok: true });
    deploy(I2);
    for (const s of [OLD, "global:main"]) await evictDurableObject(shardStub(s));
    await add(OLD, "second@example.test");
    expect(await arm(OLD)).toBe(0);
    expect(await root().dirOpen({ incarnation: I2.incarnation })).toMatchObject({ ok: true });
    // The walk registers it now, not at its time in the 24 hours after the migration.
    await until(async () => expect(await arm(OLD)).toBe(1));
    for (const a of [`first@${OLD}`, "second@example.test"]) await until(async () => expect([await claims(a), await holds(bucketOf(a))]).toEqual([[OLD], I2.incarnation]));
    expect(await arm("global:main")).toBe(0);
    // `open` writes its marker.
    await inside("global:main", (i) => i.setMeta("rt_schema", `${i.getMeta("rt_schema")}+catalog`));
    await evictDurableObject(shardStub("global:main"));
    await until(async () => expect(await arm("global:main")).toBe(1));
    await until(async () => expect(await claims("first@global:main")).toEqual(["global:main"]));
  });

  it("`global:main` under a version without the layout secret records nothing: once the secret is back it sends everything again", async () => {
    deploy(null);
    await evictDurableObject(shardStub("global:main"));
    await add("global:main", "meanwhile@example.test");
    deploy(I2);
    await evictDurableObject(shardStub("global:main"));
    await until(async () => expect(await arm("global:main")).toBe(1));
    await until(async () => expect(await claims("meanwhile@example.test")).toEqual(["global:main"]));
  });

  it.each(["a new one, which learns its name with its first request", "one that has its name"])("in an environment that was born bucketed `global:main` starts with its marker: %s", async (which) => {
    dirTest.layout = `buckets:${N}:${I2.incarnation}:86400:born`;
    const [isNew, address] = [which.startsWith("a new"), `${which.length}@example.test`];
    await inside("global:main", (i, s) => {
      i.setMeta("rt_schema", i.getMeta("rt_schema")!.replace("+catalog", ""));
      if (isNew) s.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'shard'");
      for (const t of ["out", "lanes", "state", "job"]) s.sql.exec(`DROP TABLE _ember_gidx_${t}`);
    });
    await evictDurableObject(shardStub("global:main"));
    await add("global:main", address);
    await until(async () => expect(await claims(address)).toEqual(["global:main"]));
    deploy(I2);
  });

  it("a new shard is registered before its first commit, which is sent", async () => {
    await add("org:new", "new@example.test");
    await until(async () => expect(await claims("new@example.test")).toEqual(["org:new"]));
  });
});

describe("a restore to before the shard was registered in a bucket", () => {
  const back = async (name: string, id: string) => {
    await inside(name, (_i, s) => void ((s as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => "undo"));
    const mark = (await shardStub(name).bookmarks(name))[0]!.bookmark;
    const p = await shardStub(name).restorePrepare(name, mark, "t");
    await inside(name, (_i, s) => {
      s.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('restore_pending', 'dir_registered', 'dir_layout', 'dir_gen', 'dir_reg_at')");
      s.sql.exec("INSERT OR REPLACE INTO _ember_rt_meta (k, v) VALUES ('catalog_registered', '1'), ('dir_rereg_at', ?)", String(Date.now() + 80_000_000));
      for (const t of ["out", "lanes", "state", "job"]) s.sql.exec(`DROP TABLE _ember_gidx_${t}`);
      s.sql.exec("DELETE FROM boxes WHERE _id = ?", id);
    });
    await evictDurableObject(shardStub(name));
    return { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark: mark, label: "t" };
  };

  it("it registers and tells every bucket before `restoreFinish` answers", async () => {
    const name = "org:restored";
    await add(name, "kept@example.test");
    const id = await add(name, "undone@example.test");
    await until(async () => expect(await claims("undone@example.test")).toEqual([name]));
    const info = await back(name, id);
    await shardStub(name).restoreFinish(name, info);
    const more = await Promise.all(Array.from({ length: N }, (_, b) => runInDurableObject(gidxStub(env as never, b), (_i: Shard, s) => s.storage.sql.exec("SELECT ep FROM _ember_gidx_sources WHERE shard = ?", name).toArray().length)));
    expect(more).toEqual(Array.from({ length: N }, () => 1));
    await until(async () => expect([await claims("undone@example.test"), await claims("kept@example.test")]).toEqual([[], [name]]));
  });

  it("the catalog does not answer meanwhile: the next start registers, and tells them then", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const name = "org:restored-later";
    const id = await add(name, "gone@example.test");
    await until(async () => expect(await claims("gone@example.test")).toEqual([name]));
    const info = await back(name, id);
    dirTest.failRegister = 1000;
    await shardStub(name).restoreFinish(name, info);
    expect(await arm(name)).toBe(0);
    dirTest.failRegister = undefined;
    await evictDurableObject(shardStub(name));
    await shardStub(name).inspect();
    await until(async () => expect(await claims("gone@example.test")).toEqual([]));
  });
});
