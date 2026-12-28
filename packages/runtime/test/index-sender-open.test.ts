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

/** What a restore to before `open` leaves of the marker. */
const unmarked = (i: Inner, s: DurableObjectStorage) => {
  i.setMeta("rt_schema", i.getMeta("rt_schema")!.replace("+catalog", ""));
  s.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('dir_open_record', 'keep_legacy')");
};
const marker = () => inside("global:main", (i) => [i.getMeta("rt_schema")!.endsWith("+catalog"), i.getMeta("dir_open_record"), i.getMeta("keep_legacy")]);

const OLD = "org:from-before";
beforeAll(() => {
  setEmberConfig({ ...config, schema, functions: { boxes: { put } }, triggers: undefined, app: undefined } as unknown as EmberConfig);
  vars.EMBER_GIDX = JSON.stringify({ [IX]: 1 });
  vars.EMBER_DIRECTORY_SECRET = SECRET;
});
afterEach(() => {
  vi.restoreAllMocks();
  dirTest.failRegister = undefined;
});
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
    // `global:main` has the shard's registration, and with it the tables of the legacy catalog.
    await until(async () => expect(await inside("global:main", (_i, s) => s.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_ember_shard_directory'").toArray())).toHaveLength(1));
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
    // `open`, whose step at the root is done above, writes its marker and the record.
    await inside("global:main", (i) => (i as unknown as { legacy: { host: { writeMarker(keep: boolean): void } } }).legacy.host.writeMarker(false));
    await until(async () => expect(await arm("global:main")).toBe(1));
    await until(async () => expect(await claims("first@global:main")).toEqual(["global:main"]));
  });

  it("a version with another incarnation in its secret writes nothing under it: the bucket is the environment's once the secret is right again", async () => {
    const address = Array.from({ length: 4000 }, (_, i) => `other-${i}@example.test`);
    const free = await (async () => {
      for (const a of address) if ((await holds(bucketOf(a))) === null) return a;
      throw new Error("every bucket is taken");
    })();
    deploy({ ...I2, incarnation: "mig-3" });
    await evictDurableObject(shardStub("global:main"));
    await add("global:main", free);
    await sleep(500);
    expect([await holds(bucketOf(free)), await arm("global:main")]).toEqual([null, 0]);
    deploy(I2);
    await evictDurableObject(shardStub("global:main"));
    await until(async () => expect(await arm("global:main")).toBe(1));
    await until(async () => expect([await claims(free), await holds(bucketOf(free))]).toEqual([["global:main"], I2.incarnation]));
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
      unmarked(i, s);
      // It never had a legacy catalog.
      s.sql.exec("DELETE FROM _ember_shard_directory");
      if (isNew) s.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'shard'");
      for (const t of ["out", "lanes", "state", "job"]) s.sql.exec(`DROP TABLE _ember_gidx_${t}`);
    });
    await evictDurableObject(shardStub("global:main"));
    await add("global:main", address);
    await until(async () => expect(await claims(address)).toEqual(["global:main"]));
    deploy(I2);
  });

  it("a marker from a version that stored no record beside it: the root says which one is open", async () => {
    await inside("global:main", (_i, s) => void s.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_open_record'"));
    await evictDurableObject(shardStub("global:main"));
    await add("global:main", "norecord@example.test");
    await until(async () => expect(await claims("norecord@example.test")).toEqual(["global:main"]));
    expect((await marker()).slice(0, 2)).toEqual([true, `${N}:${I2.incarnation}`]);
  });

  it("a new shard is registered before its first commit, which is sent", async () => {
    await add("org:new", "new@example.test");
    await until(async () => expect(await claims("new@example.test")).toEqual(["org:new"]));
  });
});

describe("a restore to before the shard was registered in a bucket", () => {
  /** `before`: what the bookmark is from. `legacy`: the shard was in the legacy catalog; `new`: in none; `marker`: `global:main` had no marker. */
  const back = async (name: string, id: string, before: "legacy" | "new" | "marker" = "legacy") => {
    await inside(name, (_i, s) => void ((s as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => "undo"));
    const mark = (await shardStub(name).bookmarks(name))[0]!.bookmark;
    const p = await shardStub(name).restorePrepare(name, mark, "t");
    await inside(name, (i, s) => {
      s.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('restore_pending', 'dir_registered', 'dir_layout', 'dir_gen', 'dir_reg_at')");
      if (before === "legacy") s.sql.exec("INSERT OR REPLACE INTO _ember_rt_meta (k, v) VALUES ('catalog_registered', '1'), ('dir_rereg_at', ?)", String(Date.now() + 80_000_000));
      if (before === "marker") {
        unmarked(i, s);
        s.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES ('org:old', 'org', 'old', 1)");
      }
      for (const t of ["out", "lanes", "state", "job"]) s.sql.exec(`DROP TABLE _ember_gidx_${t}`);
      s.sql.exec("DELETE FROM boxes WHERE _id = ?", id);
    });
    await evictDurableObject(shardStub(name));
    return { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark: mark, label: "t" };
  };

  const heard = (name: string) => Promise.all(Array.from({ length: N }, (_, b) => runInDurableObject(gidxStub(env as never, b), (_i: Shard, s) => s.storage.sql.exec("SELECT ep FROM _ember_gidx_sources WHERE shard = ?", name).toArray().map((x) => Number(x.ep)))));
  const all = Array.from({ length: N }, () => [expect.any(Number)]);

  it("it registers and tells every bucket before `restoreFinish` answers", async () => {
    const name = "org:restored";
    await add(name, "kept@example.test");
    const id = await add(name, "undone@example.test");
    await until(async () => expect(await claims("undone@example.test")).toEqual([name]));
    const info = await back(name, id);
    await shardStub(name).restoreFinish(name, info);
    expect(await heard(name)).toEqual(all);
    await until(async () => expect([await claims("undone@example.test"), await claims("kept@example.test")]).toEqual([[], [name]]));
  });

  it("nor does it wait for what follows the registration: `global:main` may not answer", async () => {
    const name = "org:restored-alone";
    const id = await add(name, "alone@example.test");
    await until(async () => expect(await claims("alone@example.test")).toEqual([name]));
    const info = await back(name, id);
    await inside(name, (i) => void ((i as unknown as { announcePending: () => Promise<void> }).announcePending = () => new Promise(() => {})));
    const t = performance.now();
    await shardStub(name).restoreFinish(name, info);
    expect(performance.now() - t).toBeLessThan(5000);
    expect(await heard(name)).toEqual(all);
  });

  it("`global:main`, which does not register, asks the root", async () => {
    const id = await add("global:main", "undone@main.test");
    await until(async () => expect(await claims("undone@main.test")).toEqual(["global:main"]));
    const info = await back("global:main", id, "marker");
    await shardStub("global:main").restoreFinish("global:main", info);
    expect(await heard("global:main")).toEqual(all);
    await until(async () => expect(await claims("undone@main.test")).toEqual([]));
    // The marker is back, and another start does not start over. The legacy rows stay: `--keep-legacy` may have gone with it.
    expect(await marker()).toEqual([true, `${N}:${I2.incarnation}`, "1"]);
    const before = await heard("global:main");
    await evictDurableObject(shardStub("global:main"));
    await add("global:main", "later@main.test");
    await until(async () => expect(await claims("later@main.test")).toEqual(["global:main"]));
    expect(await heard("global:main")).toEqual(before);
  });

  it.each(["legacy", "new"] as const)("the catalog does not answer meanwhile: the shard's alarm asks again within a minute (%s)", async (before) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const name = `org:restored-idle-${before}`;
    const id = await add(name, `${before}@idle.test`);
    await until(async () => expect(await claims(`${before}@idle.test`)).toEqual([name]));
    const info = await back(name, id, before);
    dirTest.failRegister = 1000;
    await shardStub(name).restoreFinish(name, info);
    const at = (await inside(name, (_i, s) => s.getAlarm()))!;
    expect(at - Date.now()).toBeLessThanOrEqual(60_000);
    dirTest.failRegister = undefined;
    // The minute is over: the clock of the shard, whose own alarm then runs.
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now() + 61_000);
    await inside(name, (i) => (i as unknown as Shard).alarm());
    await until(async () => expect(await claims(`${before}@idle.test`)).toEqual([]));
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
