// The bucketed shard catalog's directory objects, slice 1 (#218, docs/design/catalog.md §2.1, §3, §4.5, §9.2 W5):
// the roles (marker before any DDL, deferred boot, refusals both ways, an empty root answering "no root" without
// writing), the bucket RPCs (dirRegister, dirImport, dirPage, dirGet, dirKinds: negotiation, layout and route checks,
// tables and counters, single-flight dirOccupy), the root (adopt, sticky and validated, dirOccupy refusing b >= n,
// dirOccupancy), crash injection between their steps, and the `"<n>+catalog"` marker on global:main. No caller
// reaches any of it in a `global` environment: the tests call the objects directly.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { action, bucketOf, DIR_PROTOCOL, type ActionCtx, type DirLayoutRecord } from "@freecorps/ember-server";
import { dirRoleOfName } from "../src/directory.ts";
import { catalogMarker, forgetVerifiedInIsolate, runtimeSchemaAhead, type Shard } from "../src/shard.ts";
import { singletonCallsBetween, singletonTotals } from "../src/singletons.ts";
import { ActionRunner, type EmberConfig, type ShardApi } from "../src/index.ts";
import { shardStub as runtimeShardStub } from "../src/stubs.ts";
import { alarmUntil, api, shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-1" };
const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation };

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const bucket = (b: number) => byName(`_dir:${b}`);
const root = () => byName("_dir:root");
/** The object of `name` reached through `idFromString`: it has no `ctx.id.name` (§14). */
const asId = (name: string) => env.SHARD.get(env.SHARD.idFromString(env.SHARD.idFromName(name).toString()));

/** Every table and index in an object's SQLite (workerd's own `_cf_*` excluded). */
async function schemaOf(stub: DurableObjectStub<Shard>): Promise<string[]> {
  return runInDurableObject(stub, (_i: Shard, state) =>
    state.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .toArray()
      .map((r) => String(r.name)),
  );
}
async function metaOf(stub: DurableObjectStub<Shard>): Promise<Record<string, string>> {
  return runInDurableObject(stub, (_i: Shard, state) => Object.fromEntries(state.storage.sql.exec("SELECT k, v FROM _ember_rt_meta").toArray().map((r) => [String(r.k), String(r.v)])));
}
async function rowsOf(stub: DurableObjectStub<Shard>, sql: string): Promise<Array<Record<string, unknown>>> {
  return runInDurableObject(stub, (_i: Shard, state) => state.storage.sql.exec(sql).toArray());
}

/** The root with REC adopted (idempotent across tests, whether or not storage is isolated per test). */
async function adopted(): Promise<void> {
  const s = await root().dirRootStatus();
  if (s.ok && s.root === "decided" && s.record) return;
  const a = await root().adopt({ record: REC });
  expect(a.ok).toBe(true);
}

/** `count` shard names of `kind` that hash to bucket `b` at N. */
function namesIn(b: number, kind: string, count: number, prefix = "k"): string[] {
  const out: string[] = [];
  for (let i = 0; out.length < count; i++) {
    const name = `${kind}:${prefix}${i}`;
    if (bucketOf(name, N) === b) out.push(name);
  }
  return out;
}

/** The error an RPC rejects with (a JsRpcPromise awaited this way leaves no unhandled rejection behind). */
const errorOf = (p: Promise<unknown>): Promise<unknown> => p.then(() => null, (e: unknown) => e);
const message = async (p: Promise<unknown>): Promise<string> => String((await errorOf(p) as Error | null)?.message);

const rootCalls = (fn: () => Promise<unknown>) => async () => {
  const before = singletonTotals();
  await fn();
  return singletonCallsBetween(before, singletonTotals()).filter((c) => c.startsWith("root."));
};

/** The guard against half-saved transactions (docs/design/partial-writes.md §4): every object with its own SQLite has it. */
const GUARD_TABLES = ["_ember_guard", "_ember_never"];
const BUCKET_TABLES = [
  "_ember_dir_gen_counts",
  "_ember_dir_kinds",
  "_ember_dir_origin_counts",
  "_ember_dir_schema_counts",
  "_ember_dir_schemas",
  "_ember_dir_shards",
  "_ember_dir_shards_size",
  "_ember_dir_shed", // the shed record (slice 6a′), served by the build that ships since 6b′
  "_ember_dir_stats",
  ...GUARD_TABLES,
  "_ember_rt_meta",
];

describe("directory roles (catalog §2.1)", () => {
  it("an empty root answers admin reads with 'no root' and writes nothing; a deciding call creates it", async () => {
    // First in the file: the root's storage is empty. The first read reaches it by id, without a name: the admin read
    // takes the root role (the deferred boot's equals check) and still writes nothing (Y1).
    expect(await runInDurableObject(asId("_dir:root"), (_i: Shard, state) => state.id.name)).toBeUndefined();
    expect(await asId("_dir:root").dirRootStatus()).toEqual({ ok: true, root: "none" });
    expect(await schemaOf(asId("_dir:root"))).toEqual([]);
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "none" });
    expect(await schemaOf(root())).toEqual([]);
    // dirOccupy is a deciding caller: the first transaction runs (marker, dir_role, dir_do_id), nothing adopted yet.
    const occ = await root().dirOccupy({ p: DIR_PROTOCOL, b: 0, pairs: [["shards", "org"]] });
    expect(occ).toMatchObject({ ok: true, adopted: false, p: DIR_PROTOCOL });
    const meta = await metaOf(root());
    expect(meta).toMatchObject({ rt_schema: "dir", dir_role: "root" });
    expect(meta.dir_do_id).toMatch(/^[0-9a-f-]{36}$/);
    // The boot check ran on this deciding call (slice 6b′, §4.5): no evidence (a bucket that never met a root, no
    // registry row, not born) is rule 4's conservative path, which without a layout sets nothing (Y1).
    expect(meta.boot_check).toBe("done");
    expect(meta).not.toHaveProperty("restores_lost");
    expect(meta).not.toHaveProperty("reset_loss");
    expect(await schemaOf(root())).toEqual(["_ember_dir_occupancy", ...GUARD_TABLES, "_ember_rt_meta"]);
    expect(await rowsOf(root(), "SELECT * FROM _ember_dir_occupancy")).toEqual([]); // nothing occupied before adoption
    // A bucket's first write against a root with no layout is refused, holds nothing, and asks again next time.
    const b = 20;
    const shard = namesIn(b, "early", 1)[0]!;
    for (let i = 0; i < 2; i++) {
      const calls = await rootCalls(async () => expect(await bucket(b).dirRegister({ ...L, b, shard })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "not-adopted" }))();
      expect(calls).toEqual(["root.dirOccupy"]);
    }
    expect(await rowsOf(bucket(b), "SELECT * FROM _ember_dir_shards")).toEqual([]);
    expect(await metaOf(bucket(b))).toEqual({ rt_schema: "dir", dir_role: "bucket:20" }); // no layout learned
    // Crash between the root's first transaction and adopt: decided, with its identity, and still no layout.
    await evictDurableObject(root());
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "decided", dirDoId: meta.dir_do_id, record: null, occupied: 0, state: null, losses: null, restoresLost: false });
    const a = await root().adopt({ record: REC });
    expect(a).toEqual({ ok: true, record: REC, dirDoId: meta.dir_do_id, state: "open" });
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "decided", dirDoId: meta.dir_do_id, record: REC, occupied: 0, state: "open", losses: null, restoresLost: false });
    // The refused bucket now registers: the root occupies the pair and the bucket learns the layout and the root's id.
    expect(await bucket(b).dirRegister({ ...L, b, shard })).toMatchObject({ ok: true, layout: REC });
    expect(await metaOf(bucket(b))).toMatchObject({ dir_layout: JSON.stringify(REC), root_do_id: meta.dir_do_id });
  });

  it("a bucket persists its marker and role before anything else, and never gets runtime or app tables (I9)", async () => {
    const b = bucket(3);
    expect(await b.dirKinds(3)).toEqual({ ok: true, pairs: [] });
    expect(await metaOf(b)).toEqual({ rt_schema: "dir", dir_role: "bucket:3" });
    expect(await schemaOf(b)).toEqual(BUCKET_TABLES);
    // After a restart it reads its role from the marker (no `_dir:` name needed), still with no app tables.
    await evictDurableObject(bucket(3));
    expect(await bucket(3).dirKinds(3)).toEqual({ ok: true, pairs: [] });
    expect(await schemaOf(bucket(3))).toEqual(BUCKET_TABLES);
  });

  it("I9 by statement log: every statement a bucket and the root run names only _ember_rt_meta, _ember_dir_* or the guard's tables", async () => {
    await adopted();
    const b = 21;
    await bucket(b).dirKinds(b); // booted: its first transaction is checked by the schema test above
    // Log every statement the two objects run from here on (the instances keep the wrapper until they restart).
    const tap = (stub: DurableObjectStub<Shard>) =>
      runInDurableObject(stub, (_i: Shard, state) => {
        const sql = state.storage.sql as SqlStorage & { log?: string[] };
        const exec = sql.exec.bind(sql);
        sql.log = [];
        sql.exec = ((q: string, ...a: SqlStorageValue[]) => (sql.log!.push(q), exec(q, ...a))) as SqlStorage["exec"];
      });
    const logOf = (stub: DurableObjectStub<Shard>) => runInDurableObject(stub, (_i: Shard, state) => [...((state.storage.sql as SqlStorage & { log?: string[] }).log ?? [])]);
    await tap(bucket(b));
    await tap(root());
    const [s1, s2] = namesIn(b, "i9", 2);
    expect(await bucket(b).dirRegister({ ...L, b, shard: s1! })).toMatchObject({ ok: true });
    expect(await bucket(b).dirImport({ ...L, b, rows: [{ shard: s2!, registeredAt: 1 }] })).toMatchObject({ ok: true });
    expect(await bucket(b).dirPage({ ...L, b, ns: "shards", range: "i9" })).toMatchObject({ ok: true });
    expect(await bucket(b).dirGet({ b, shard: s1! })).toMatchObject({ ok: true });
    expect(await bucket(b).dirKinds(b)).toMatchObject({ ok: true });
    expect(await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards" })).toMatchObject({ ok: true });
    expect(await root().adopt({ record: REC })).toMatchObject({ ok: true });
    expect(await root().dirRootStatus()).toMatchObject({ ok: true });
    const statements = [...(await logOf(bucket(b))), ...(await logOf(root()))];
    expect(statements.length).toBeGreaterThan(10);
    for (const q of statements) {
      const tables = [...q.matchAll(/\b(?:FROM|INTO|UPDATE|JOIN|TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ON)\s+([A-Za-z_][A-Za-z0-9_]*)/gi)].map((m) => m[1]!).filter((t) => !/^(CONFLICT|SET)$/i.test(t)); // `ON CONFLICT`, `DO UPDATE SET`
      expect(tables.length, q).toBeGreaterThan(0);
      for (const t of tables) expect(t, q).toMatch(/^_ember_(rt_meta|dir_[a-z_]+|guard|never)$/);
    }
  });

  it("a _dir: name past the largest N is no directory role (it can never serve)", () => {
    expect(dirRoleOfName("_dir:4095")).toEqual({ kind: "bucket", b: 4095 });
    expect(dirRoleOfName("_dir:4096")).toBeNull();
    expect(dirRoleOfName("_dir:5000")).toBeNull();
    expect(dirRoleOfName("_dir:007")).toBeNull();
    expect(dirRoleOfName("_dir:root")).toEqual({ kind: "root" });
  });

  it("pre-bucket code reads the marker of a bucket and of the root as a newer runtime schema and refuses before any DDL", async () => {
    // `runtimeSchemaAhead` is the pre-bucket boot's check, the same function as in v0.10.0 (this slice adds no case to
    // it: `"<n>+catalog"` is read by `catalogMarker` before it), so an older runtime booting either object refuses it.
    await adopted();
    await bucket(4).dirKinds(4);
    for (const stub of [bucket(4), root()]) {
      const marker = (await metaOf(stub)).rt_schema;
      expect(marker).toBe("dir");
      expect(runtimeSchemaAhead(marker!)).toBe(true);
    }
    expect(runtimeSchemaAhead("5")).toBe(false);
  });

  it("refuses an app request on a directory object, and a directory call on an app shard", async () => {
    await adopted();
    // App requests on a bucket and on the root are refused; their storage stays directory-only.
    expect(await message(bucket(5).status("x:y"))).toMatch(/app request \(status\) reached the shard catalog's bucket 5/);
    expect(await message(root().status("_dir:root"))).toMatch(/app request \(status\) reached the shard catalog's directory root/);
    expect(await message(bucket(5).bookmarks("_dir:5"))).toMatch(/DirectoryRole|reached the shard catalog/); // PITR refused (C6)
    expect(await message(bucket(5).restorePrepare("_dir:5", "00", "x"))).toMatch(/reached the shard catalog/);
    expect(await schemaOf(bucket(5))).toEqual(BUCKET_TABLES);
    // A directory call on an app shard is refused and writes nothing there.
    const app = "dirapp:one";
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: app })).status).toBe(200);
    const before = await schemaOf(shardStub(app));
    expect(await shardStub(app).dirKinds(0)).toMatchObject({ ok: false, code: "DirectoryRole", reason: "app" });
    expect(await shardStub(app).dirOccupy({ p: DIR_PROTOCOL, b: 0, pairs: [["shards", "x"]] })).toMatchObject({ ok: false, code: "DirectoryRole", reason: "app" });
    expect(await shardStub(app).adopt({ record: REC })).toMatchObject({ ok: false, code: "DirectoryRole" });
    expect(await schemaOf(shardStub(app))).toEqual(before);
    expect((await metaOf(shardStub(app))).rt_schema).toBe("5");
  });

  it("a bucket RPC on the root, a root RPC on a bucket, or another bucket's RPC is refused", async () => {
    await adopted();
    expect(await root().dirKinds(0)).toMatchObject({ ok: false, code: "DirectoryRole", reason: "role" });
    expect(await root().dirRegister({ ...L, b: 0, shard: namesIn(0, "org", 1)[0]! })).toMatchObject({ ok: false, code: "DirectoryRole" });
    expect(await bucket(6).dirOccupy({ p: DIR_PROTOCOL, b: 6, pairs: [["shards", "x"]] })).toMatchObject({ ok: false, code: "DirectoryRole", reason: "role" });
    expect(await bucket(6).adopt({ record: REC })).toMatchObject({ ok: false, code: "DirectoryRole" });
    expect(await bucket(6).dirKinds(7)).toMatchObject({ ok: false, code: "DirectoryRole", reason: "role" });
    expect(await bucket(6).dirKinds(-1)).toMatchObject({ ok: false, code: "DirectoryRole", reason: "bucket" });
  });

  it("deferred boot: an object with no name and empty storage takes its role from the first call (equals check)", async () => {
    expect(await runInDurableObject(asId("_dir:9"), (_i: Shard, state) => state.id.name)).toBeUndefined();
    expect(await schemaOf(asId("_dir:9"))).toEqual([]); // the boot created nothing
    // Another bucket's or the root's call does not match its id: refused, nothing written.
    expect(await asId("_dir:9").dirKinds(8)).toMatchObject({ ok: false, code: "DirectoryRole", reason: "app" });
    expect(await asId("_dir:9").dirRootStatus()).toMatchObject({ ok: false, code: "DirectoryRole" });
    expect(await schemaOf(asId("_dir:9"))).toEqual([]);
    // Its own bucket's call matches: it becomes bucket 9.
    expect(await asId("_dir:9").dirKinds(9)).toEqual({ ok: true, pairs: [] });
    expect(await metaOf(asId("_dir:9"))).toEqual({ rt_schema: "dir", dir_role: "bucket:9" });
    expect(await message(asId("_dir:9").status("x:y"))).toMatch(/reached the shard catalog's bucket 9/);
    // A fresh unnamed object (an app shard reached by a unique id) starts empty too.
    const fresh = env.SHARD.newUniqueId();
    expect(await runInDurableObject(env.SHARD.get(fresh), (_i: Shard, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE '_cf_%'").one().n)).toBe(0);
    // An unnamed app object: the first app request runs today's boot, after which directory calls are refused.
    const appStub = env.SHARD.get(fresh);
    expect(await appStub.dirKinds(0)).toMatchObject({ ok: false, code: "DirectoryRole" });
    const st = await appStub.status("deferred:app");
    expect(st.schemaVersion).toBeTruthy();
    expect((await metaOf(appStub)).rt_schema).toBe("5");
    expect(await appStub.dirKinds(0)).toMatchObject({ ok: false, code: "DirectoryRole", reason: "app" });
  });
});

describe("the root (catalog §4.5, §9.1)", () => {
  it("adopt is sticky and validated: the same record is idempotent, another one or a malformed one is refused, nothing recorded", async () => {
    await adopted();
    expect(await root().adopt({ record: REC })).toMatchObject({ ok: true, record: REC });
    expect(await root().adopt({ record: { ...REC, incarnation: "inc-2" } })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "layout" });
    expect(await root().adopt({ record: { ...REC, n: 64 } })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "layout" });
    expect(await root().adopt({ record: { ...REC, n: 24 } })).toMatchObject({ ok: false, reason: "layout" });
    expect(await root().adopt({ record: { ...REC, incarnation: "" } })).toMatchObject({ ok: false, reason: "layout" });
    const s = await root().dirRootStatus();
    expect(s).toEqual({ ok: true, root: "decided", dirDoId: expect.any(String), record: REC, occupied: expect.any(Number), state: "open", losses: null, restoresLost: false });
    expect(await rowsOf(root(), "SELECT k FROM _ember_rt_meta WHERE k IN ('max_fence', 'legacy', 'legacy_frozen_at')")).toEqual([]);
  });

  it("dirOccupy refuses b >= n and a protocol below the floor; pairs are keyed by (namespace, group) (V7)", async () => {
    await adopted();
    expect(await root().dirOccupy({ p: DIR_PROTOCOL, b: N, pairs: [["shards", "org"]] })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "bucket" });
    expect(await root().dirOccupy({ p: DIR_PROTOCOL, b: -1, pairs: [["shards", "org"]] })).toMatchObject({ ok: false, reason: "bucket" });
    expect(await root().dirOccupy({ p: 0, b: 1, pairs: [["shards", "org"]] })).toMatchObject({ ok: false, reason: "protocol" });
    expect(await root().dirOccupy({ p: DIR_PROTOCOL, b: 1, pairs: [["nope", "org"]] })).toMatchObject({ ok: false, reason: "pairs" });
    const ok = await root().dirOccupy({ p: DIR_PROTOCOL + 3, b: 1, pairs: [["shards", "same"], ["gidx", "same"]] });
    expect(ok).toMatchObject({ ok: true, adopted: true, p: DIR_PROTOCOL, record: REC });
    expect(await root().dirOccupy({ p: DIR_PROTOCOL, b: 2, pairs: [["gidx", "same"]] })).toMatchObject({ ok: true });
    const shardsSame = await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards", grp: "same" });
    const gidxSame = await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "gidx", grp: "same" });
    expect(shardsSame).toMatchObject({ ok: true, buckets: [["shards", "same", 1]] });
    expect(gidxSame).toMatchObject({ ok: true, buckets: [["gidx", "same", 1], ["gidx", "same", 2]] });
    // A reader carrying another record is refused, and so is an unknown namespace.
    expect(await root().dirOccupancy({ p: DIR_PROTOCOL, record: { ...REC, incarnation: "zz" }, ns: "shards" })).toMatchObject({ ok: false, reason: "layout" });
    expect(await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "nope" })).toMatchObject({ ok: false, reason: "namespace" });
    // A bucket whose caller sent another layout is refused before the root records anything (#218 review).
    expect(await root().dirOccupy({ p: DIR_PROTOCOL, b: 3, pairs: [["shards", "wrongly"]], layout: { n: 64, incarnation: REC.incarnation } })).toMatchObject({ ok: false, reason: "layout" });
    expect(await root().dirOccupy({ p: DIR_PROTOCOL, b: 3, pairs: [["shards", "wrongly"]], layout: { n: N, incarnation: "zz" } })).toMatchObject({ ok: false, reason: "layout" });
    expect(await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards", grp: "wrongly" })).toMatchObject({ ok: true, buckets: [] });
    expect(await root().dirOccupy({ p: DIR_PROTOCOL, b: 3, pairs: [["shards", "wrongly"]], layout: { n: N, incarnation: REC.incarnation } })).toMatchObject({ ok: true, adopted: true });
  });

  it("a restart keeps the root's identity and record (dir_do_id is drawn once)", async () => {
    await adopted();
    // The root's owed work is its alarm's, off every ack path (K12's sentinels, §4.5's identity record): settled first,
    // so the comparison sees a restart and never an alarm that lands between the two reads (CI on #379, #986).
    await alarmUntil(root(), async () => !Object.keys(await metaOf(root())).some((k) => k.endsWith("_owed")), 20);
    const meta = await metaOf(root());
    expect(Object.keys(meta).filter((k) => k.endsWith("_owed"))).toEqual([]);
    await evictDurableObject(root());
    expect(await metaOf(root())).toEqual(meta); // the identity survives a restart (never re-drawn)
    expect(await root().dirRootStatus()).toMatchObject({ ok: true, root: "decided", dirDoId: meta.dir_do_id, record: REC });
  });
});

describe("bucket RPCs (catalog §3, §5)", () => {
  it("refuses a malformed incarnation and a bucket outside the caller's layout, even with nothing to route (#218 review)", async () => {
    await adopted();
    // Fresh buckets: no stored layout to compare, no row to route; the call itself must be refused.
    expect(await bucket(26).dirPage({ ...L, incarnation: "", b: 26, ns: "shards", range: "org" })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "layout" });
    expect(await bucket(26).dirImport({ ...L, incarnation: "", b: 26, rows: [] })).toMatchObject({ ok: false, reason: "layout" });
    expect(await bucket(25).dirPage({ ...L, n: 16, b: 25, ns: "shards", range: "org" })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "bucket" });
    expect(await bucket(25).dirImport({ ...L, n: 16, b: 25, rows: [] })).toMatchObject({ ok: false, reason: "bucket" });
    expect(await rowsOf(bucket(25), "SELECT k FROM _ember_rt_meta WHERE k IN ('dir_layout', 'root_do_id')")).toEqual([]);
    // The last bucket of a layout is in it: an empty page (bucket 15 at n = 16 holds nothing yet, and a page writes
    // nothing) and an empty import answer.
    expect(await bucket(15).dirPage({ ...L, n: 16, b: 15, ns: "shards", range: "none-here" })).toEqual({ ok: true, p: DIR_PROTOCOL, rows: [], more: false });
    expect(await bucket(31).dirPage({ ...L, b: 31, ns: "shards", range: "none-here" })).toEqual({ ok: true, p: DIR_PROTOCOL, rows: [], more: false });
    expect(await bucket(31).dirImport({ ...L, b: 31, rows: [] })).toEqual({ ok: true, p: DIR_PROTOCOL, inserted: 0, existing: 0 });
  });

  it("an import whose second group's root call fails writes nothing, metadata included; a retry commits it all (#218 review)", async () => {
    await adopted();
    const b = 27;
    const ok = namesIn(b, "kok", 1)[0]!;
    const bad = namesIn(b, "kfail", 1)[0]!;
    await runInDurableObject(root(), (_i: Shard, state) => {
      state.storage.sql.exec("CREATE TRIGGER fail_kfail BEFORE INSERT ON _ember_dir_occupancy WHEN NEW.grp = 'kfail' BEGIN SELECT RAISE(ABORT, 'injected'); END");
    });
    expect(await message(bucket(b).dirImport({ ...L, b, rows: [{ shard: ok, registeredAt: 1 }, { shard: bad, registeredAt: 2 }] }))).toMatch(/injected/);
    // The root acknowledged kok (insert-only), but the bucket wrote nothing: no layout, no root identity, no pair, no row.
    expect(await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards", grp: "kok" })).toMatchObject({ ok: true, buckets: [["shards", "kok", b]] });
    expect(await metaOf(bucket(b))).toEqual({ rt_schema: "dir", dir_role: `bucket:${b}` });
    expect(await bucket(b).dirKinds(b)).toEqual({ ok: true, pairs: [] });
    expect(await rowsOf(bucket(b), "SELECT * FROM _ember_dir_shards")).toEqual([]);
    await runInDurableObject(root(), (_i: Shard, state) => {
      state.storage.sql.exec("DROP TRIGGER fail_kfail");
    });
    expect(await bucket(b).dirImport({ ...L, b, rows: [{ shard: ok, registeredAt: 1 }, { shard: bad, registeredAt: 2 }] })).toEqual({ ok: true, p: DIR_PROTOCOL, inserted: 2, existing: 0 });
    expect(await metaOf(bucket(b))).toMatchObject({ dir_layout: JSON.stringify(REC), root_do_id: (await metaOf(root())).dir_do_id });
    expect(await bucket(b).dirKinds(b)).toEqual({ ok: true, pairs: [["shards", "kfail"], ["shards", "kok"]], rootDoId: (await metaOf(root())).dir_do_id });
  });

  it("dirRegister: the MIN upsert with its counters; the answer carries the layout and the protocol", async () => {
    await adopted();
    const b = 11;
    const [s1, s2] = namesIn(b, "org", 2);
    const r1 = await bucket(b).dirRegister({ ...L, b, shard: s1!, gen: 0 });
    expect(r1).toEqual({ ok: true, registeredAt: expect.any(Number), gen: 0, p: DIR_PROTOCOL, layout: REC });
    const at1 = (r1 as { registeredAt: number }).registeredAt;
    await new Promise((r) => setTimeout(r, 5));
    // A later registration keeps the first registeredAt (MIN) and raises gen (MAX).
    const r2 = await bucket(b).dirRegister({ ...L, b, shard: s1!, gen: 2 });
    expect(r2).toMatchObject({ ok: true, registeredAt: at1, gen: 2 });
    expect(await bucket(b).dirRegister({ ...L, b, shard: s1!, gen: 1 })).toMatchObject({ ok: true, registeredAt: at1, gen: 2 });
    await bucket(b).dirRegister({ ...L, b, shard: s2! });
    expect(await bucket(b).dirGet({ b, shard: s1! })).toEqual({ ok: true, row: { shard: s1, kind: "org", key: s1!.slice(4), registeredAt: at1, gen: 2, origin: "shard", malformed: false } });
    expect(await bucket(b).dirGet({ b, shard: namesIn(b, "org", 3)[2]! })).toEqual({ ok: true, row: null });
    expect(await rowsOf(bucket(b), "SELECT kind, shards, bytes FROM _ember_dir_stats")).toEqual([{ kind: "org", shards: 2, bytes: 0 }]);
    expect(await rowsOf(bucket(b), "SELECT gen, n FROM _ember_dir_gen_counts ORDER BY gen")).toEqual([
      { gen: 0, n: 1 },
      { gen: 2, n: 1 },
    ]);
    expect(await rowsOf(bucket(b), "SELECT origin, n FROM _ember_dir_origin_counts")).toEqual([{ origin: "shard", n: 2 }]);
    expect(await bucket(b).dirKinds(b)).toEqual({ ok: true, pairs: [["shards", "org"]], rootDoId: (await metaOf(root())).dir_do_id });
    expect(await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards", grp: "org" })).toMatchObject({ ok: true, buckets: expect.arrayContaining([["shards", "org", b]]) });
    expect((await metaOf(bucket(b))).root_do_id).toBe((await metaOf(root())).dir_do_id);
  });

  it("refuses a misrouted shard, another layout, a protocol below the floor, and a bad name, changing nothing", async () => {
    await adopted();
    const b = 12;
    const mine = namesIn(b, "org", 1)[0]!;
    const other = namesIn(13, "org", 1)[0]!;
    await bucket(b).dirRegister({ ...L, b, shard: mine });
    const rows = await rowsOf(bucket(b), "SELECT * FROM _ember_dir_shards");
    expect(await bucket(b).dirRegister({ ...L, b, shard: other })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "route" });
    expect(await bucket(b).dirRegister({ ...L, incarnation: "inc-2", b, shard: mine })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "layout" });
    const at64 = namesIn(b, "org", 50).find((s) => bucketOf(s, 64) === b)!;
    expect(await bucket(b).dirRegister({ ...L, n: 64, b, shard: at64 })).toMatchObject({ ok: false, reason: "layout" });
    expect(await bucket(b).dirRegister({ ...L, p: 0, b, shard: mine })).toMatchObject({ ok: false, reason: "protocol" });
    expect(await bucket(b).dirRegister({ ...L, b, shard: "_dir:root" })).toMatchObject({ ok: false, reason: "shard" });
    // global:main is never in the catalog (today's registerInDirectory refuses it too).
    const gb = bucketOf("global:main", N);
    expect(await bucket(gb).dirRegister({ ...L, b: gb, shard: "global:main" })).toMatchObject({ ok: false, reason: "shard" });
    expect(await bucket(gb).dirImport({ ...L, b: gb, rows: [{ shard: "global:main", registeredAt: 1 }] })).toMatchObject({ ok: false, reason: "shard" });
    expect(await bucket(b).dirGet({ b, shard: other })).toMatchObject({ ok: false, reason: "route" });
    expect(await bucket(b).dirImport({ ...L, b, rows: [{ shard: mine, registeredAt: 1 }, { shard: other, registeredAt: 1 }] })).toMatchObject({ ok: false, reason: "route" });
    expect(await rowsOf(bucket(b), "SELECT * FROM _ember_dir_shards")).toEqual(rows);
  });

  it("dirImport: legacy rows keep their registeredAt, never overwrite a registration, and a registration takes them over", async () => {
    await adopted();
    const b = 14;
    const [reg, leg, both] = namesIn(b, "team", 3);
    const r = (await bucket(b).dirRegister({ ...L, b, shard: reg! })) as { registeredAt: number };
    const imp = await bucket(b).dirImport({ ...L, b, rows: [{ shard: reg!, registeredAt: 5 }, { shard: leg!, registeredAt: 7 }, { shard: both!, registeredAt: 9 }] });
    expect(imp).toEqual({ ok: true, p: DIR_PROTOCOL, inserted: 2, existing: 1 });
    // The registered row keeps origin = shard (and takes the older registeredAt: MIN commutes with the copy).
    expect(await bucket(b).dirGet({ b, shard: reg! })).toMatchObject({ row: { origin: "shard", registeredAt: Math.min(5, r.registeredAt) } });
    expect(await bucket(b).dirGet({ b, shard: leg! })).toMatchObject({ row: { origin: "legacy", registeredAt: 7, gen: 0 } });
    expect(await rowsOf(bucket(b), "SELECT origin, n FROM _ember_dir_origin_counts ORDER BY origin")).toEqual([
      { origin: "legacy", n: 2 },
      { origin: "shard", n: 1 },
    ]);
    // Re-importing is idempotent; a registration turns a legacy row into a shard row and moves the counters.
    expect(await bucket(b).dirImport({ ...L, b, rows: [{ shard: leg!, registeredAt: 3 }] })).toMatchObject({ ok: true, inserted: 0, existing: 1 });
    expect(await bucket(b).dirGet({ b, shard: leg! })).toMatchObject({ row: { origin: "legacy", registeredAt: 3 } });
    await bucket(b).dirRegister({ ...L, b, shard: both!, gen: 1 });
    expect(await bucket(b).dirGet({ b, shard: both! })).toMatchObject({ row: { origin: "shard", registeredAt: 9, gen: 1 } });
    expect(await rowsOf(bucket(b), "SELECT origin, n FROM _ember_dir_origin_counts ORDER BY origin")).toEqual([
      { origin: "legacy", n: 1 },
      { origin: "shard", n: 2 },
    ]);
    expect(await rowsOf(bucket(b), "SELECT gen, n FROM _ember_dir_gen_counts ORDER BY gen")).toEqual([
      { gen: 0, n: 2 },
      { gen: 1, n: 1 },
    ]);
    expect(await rowsOf(bucket(b), "SELECT shards FROM _ember_dir_stats WHERE kind = 'team'")).toEqual([{ shards: 3 }]);
    expect(await bucket(b).dirImport({ ...L, b, rows: [{ shard: leg!, registeredAt: -1 }] })).toMatchObject({ ok: false, reason: "batch" });
  });

  it("a name with a lone surrogate is stored canonically and flagged malformed (§2)", async () => {
    await adopted();
    const raw = Array.from({ length: 400 }, (_, i) => `odd:x${i}\ud800`).find((s) => bucketOf(s, N) === 15)!;
    await bucket(15).dirRegister({ ...L, b: 15, shard: raw });
    const got = (await bucket(15).dirGet({ b: 15, shard: raw })) as { row: { shard: string; malformed: boolean } };
    expect(got.row).toMatchObject({ shard: raw.slice(0, -1) + "�", malformed: true });
  });

  it("dirPage: one kind in UTF-8 byte order, cursors and `more` (the merge reproduces today's order, §6.1)", async () => {
    await adopted();
    const b = 16;
    const keys = ["a", "B", "z", "é", "日本", "🔥", "", "￿", "a0", "a_"];
    const names: string[] = [];
    for (const k of keys) for (let i = 0; names.filter((n) => n.startsWith(`pg:${k}-`)).length < 1; i++) if (bucketOf(`pg:${k}-${i}`, N) === b) names.push(`pg:${k}-${i}`);
    for (const s of names) await bucket(b).dirRegister({ ...L, b, shard: s });
    const enc = new TextEncoder();
    const cmp = (x: string, y: string) => {
      const a = enc.encode(x);
      const c = enc.encode(y);
      for (let i = 0; i < Math.min(a.length, c.length); i++) if (a[i] !== c[i]) return a[i]! - c[i]!;
      return a.length - c.length;
    };
    const want = names.map((s) => s.slice(3)).sort(cmp);
    for (const limit of [1, 3, 7, 100]) {
      const got: string[] = [];
      let after: string | null = null;
      for (;;) {
        const page = (await bucket(b).dirPage({ ...L, b, ns: "shards", range: "pg", after, limit })) as { ok: true; rows: Array<{ key: string }>; more: boolean };
        expect(page.ok).toBe(true);
        got.push(...page.rows.map((r) => r.key));
        if (!page.more) break;
        after = page.rows.at(-1)!.key;
      }
      expect(got).toEqual(want);
    }
    expect(await bucket(b).dirPage({ ...L, b, ns: "gidx", range: "pg" })).toMatchObject({ ok: false, reason: "namespace" });
  });

  it("single flight: concurrent first registrations of one group in a bucket make exactly one dirOccupy (V8)", async () => {
    await adopted();
    const b = 17;
    const names = namesIn(b, "burst", 12);
    // Callers at different protocol levels share the one call: the bucket calls the root with its own protocol, and
    // each caller gets the bucket's own `p` back (the caller uses the lower one, §4.1).
    const answers: unknown[] = [];
    const calls = await rootCalls(() => Promise.all(names.map((shard, i) => bucket(b).dirRegister({ ...L, p: DIR_PROTOCOL + (i % 3), b, shard }).then((a) => answers.push(a)))))();
    expect(calls).toEqual(["root.dirOccupy"]);
    for (const a of answers) expect(a).toMatchObject({ ok: true, p: DIR_PROTOCOL });
    expect(await rowsOf(bucket(b), "SELECT shards FROM _ember_dir_stats WHERE kind = 'burst'")).toEqual([{ shards: 12 }]);
    // Held now: later registrations of the group make no root call; a new group makes one.
    expect(await rootCalls(() => bucket(b).dirRegister({ ...L, b, shard: namesIn(b, "burst", 13)[12]! }))()).toEqual([]);
    const two = await rootCalls(() => Promise.all([...namesIn(b, "kA", 3), ...namesIn(b, "kB", 3)].map((shard) => bucket(b).dirRegister({ ...L, b, shard }))))();
    expect(two).toEqual(["root.dirOccupy", "root.dirOccupy"]);
    // A restarted bucket re-asserts its held pairs once at boot (V1, slice 6b′: one dirOccupy in waitUntil, started
    // before the waking call answers, off every ack path)...
    await evictDurableObject(bucket(b));
    expect(await rootCalls(() => bucket(b).dirKinds(b))()).toEqual(["root.dirOccupy"]);
    // ...and finds the pair in `_ember_dir_kinds`: its registration makes no root call.
    expect(await rootCalls(() => bucket(b).dirRegister({ ...L, b, shard: namesIn(b, "burst", 14)[13]! }))()).toEqual([]);
  });

  it("a refused first contact is not cached: the next write asks the root again", async () => {
    // A layout the root refuses for this bucket: N = 16 here would route the shard elsewhere, so use a group whose
    // root answer is refused by the protocol floor instead (p below the floor never reaches the root: checked first).
    await adopted();
    const b = 18;
    const shard = namesIn(b, "retry", 1)[0]!;
    // Inject a failed first contact: the root's occupancy write throws once (a crash of the root mid-call).
    await runInDurableObject(root(), (_i: Shard, state) => {
      state.storage.sql.exec("CREATE TRIGGER fail_once BEFORE INSERT ON _ember_dir_occupancy WHEN NEW.grp = 'retry' BEGIN SELECT RAISE(ABORT, 'injected'); END");
    });
    expect(await message(bucket(b).dirRegister({ ...L, b, shard }))).toMatch(/injected/);
    expect(await rowsOf(bucket(b), "SELECT * FROM _ember_dir_shards WHERE kind = 'retry'")).toEqual([]);
    expect(await bucket(b).dirKinds(b)).toEqual({ ok: true, pairs: [] });
    await runInDurableObject(root(), (_i: Shard, state) => {
      state.storage.sql.exec("DROP TRIGGER fail_once");
    });
    const calls = await rootCalls(() => bucket(b).dirRegister({ ...L, b, shard }))();
    expect(calls).toEqual(["root.dirOccupy"]);
    expect(await bucket(b).dirGet({ b, shard })).toMatchObject({ ok: true, row: { origin: "shard" } });
  });

  it("crash after the root's occupy and before the bucket's commit leaves an occupied, empty bucket; a retry commits", async () => {
    await adopted();
    const b = 19;
    const shard = namesIn(b, "crash", 1)[0]!;
    // The root acknowledged the pair (as the bucket's dirOccupy did), then the bucket died before its transaction.
    expect(await root().dirOccupy({ p: DIR_PROTOCOL, b, pairs: [["shards", "crash"]] })).toMatchObject({ ok: true, adopted: true });
    await bucket(b).dirKinds(b);
    await evictDurableObject(bucket(b));
    expect(await rowsOf(bucket(b), "SELECT * FROM _ember_dir_shards")).toEqual([]);
    // The retry asks again (insert-only at the root) and commits the row and the pair together.
    expect(await rootCalls(() => bucket(b).dirRegister({ ...L, b, shard }))()).toEqual(["root.dirOccupy"]);
    expect(await bucket(b).dirKinds(b)).toEqual({ ok: true, pairs: [["shards", "crash"]], rootDoId: (await metaOf(root())).dir_do_id });
    expect(await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards", grp: "crash" })).toMatchObject({ buckets: [["shards", "crash", b]] });
  });
});

describe('the retirement marker "<n>+catalog" on global:main (W5, §9.2)', () => {
  it("is accepted only on global:main at or below this runtime's schema", () => {
    expect(catalogMarker("5+catalog", "global:main")).toBe("5");
    expect(catalogMarker("3+catalog", "global:main")).toBe("3");
    expect(catalogMarker("6+catalog", "global:main")).toBeNull(); // newer: refused as today
    expect(catalogMarker("5+catalog", "org:a")).toBeNull(); // app shards never get it
    expect(catalogMarker("5", "global:main")).toBeNull();
    expect(catalogMarker("dir", "global:main")).toBeNull();
    expect(catalogMarker(null, "global:main")).toBeNull();
  });

  it("serves app traffic on global:main while refusing shardDirectory and registerShard with Unavailable (catalog-moved)", async () => {
    const g = "global:main";
    expect((await api("mutation", { fn: "messages:send", args: { channel: "w5", body: "before" }, shard: g })).status).toBe(200);
    // Retirement wrote the marker at an older runtime schema: this runtime upgrades from it and keeps the suffix.
    await runInDurableObject(shardStub(g), (_i: Shard, state) => {
      state.storage.sql.exec("UPDATE _ember_rt_meta SET v = '4+catalog' WHERE k = 'rt_schema'");
    });
    await evictDurableObject(shardStub(g));
    forgetVerifiedInIsolate(env.SHARD.idFromName(g).toString()); // as a fresh isolate: the boot reads the marker
    expect((await api("mutation", { fn: "messages:send", args: { channel: "w5", body: "after" }, shard: g })).status).toBe(200);
    expect((await api("query", { fn: "messages:list", args: { channel: "w5" }, shard: g })).body.value.map((m: { body: string }) => m.body)).toEqual(["before", "after"]);
    expect((await metaOf(shardStub(g))).rt_schema).toBe("5+catalog");
    const directory = await runInDurableObject(shardStub(g), async (i: Shard) => i.shardDirectory("org").then(() => null, (e: { code: string; data: unknown }) => ({ code: e.code, data: e.data })));
    expect(directory).toEqual({ code: "Unavailable", data: { reason: "catalog-moved" } });
    const register = await runInDurableObject(shardStub(g), async (i: Shard) => i.registerShard("org:a").then(() => null, (e: { code: string; data: unknown }) => ({ code: e.code, data: e.data })));
    expect(register).toEqual({ code: "Unavailable", data: { reason: "catalog-moved" } });
    // Over RPC the caller sees the refusal too.
    expect(await message(shardStub(g).shardDirectory("org"))).toMatch(/moved into the bucketed directory/);
    // ...and an action whose `ctx.shards.list` lets it propagate returns `data.reason` to its client (§15 row 25).
    const listShards = action({ handler: async (ctx: ActionCtx) => (await ctx.shards.list("org", { limit: 1 })).shards.length });
    const cfg: EmberConfig = { ...config, functions: { ...(config.functions as Record<string, unknown>), w5: { listShards } } };
    const runner = new ActionRunner(cfg, env as never, (s) => runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi);
    const out = await runner.run("w5:listShards", {}, "w5:x", null, { internal: true });
    expect(out).toMatchObject({ ok: false, error: { code: "Unavailable", data: { reason: "catalog-moved" } } });
    // Restore the ordinary marker for the rest of the suite.
    await runInDurableObject(shardStub(g), (_i: Shard, state) => {
      state.storage.sql.exec("UPDATE _ember_rt_meta SET v = '5' WHERE k = 'rt_schema'");
    });
    await evictDurableObject(shardStub(g));
    expect(await shardStub(g).shardDirectory("global")).toMatchObject({ shards: [{ shard: g }] });
  });

  it("on an app shard, the marker is a newer runtime schema: refused as today", async () => {
    const s = "w5app:one";
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: s })).status).toBe(200);
    await runInDurableObject(shardStub(s), (_i: Shard, state) => {
      state.storage.sql.exec("UPDATE _ember_rt_meta SET v = '5+catalog' WHERE k = 'rt_schema'");
    });
    await evictDurableObject(shardStub(s));
    expect((await api("query", { fn: "messages:list", args: { channel: "c" }, shard: s })).body.error.code).toBe("RuntimeSchemaTooNew");
  });
});
