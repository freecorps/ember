// An index bucket in the runtime (docs/design/routing.md §3.2, §3.5 to §3.8, #248): its role, the layout on every call, an
// object an older runtime booted, one that was saved halfway, its limits, and the alarm that deletes. The protocol itself is
// tested in packages/server/test/gidx.test.ts and checked by the model. Nothing calls a bucket yet (slices 2b2 and 2b3).
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DIR_PROTOCOL, GIDX_SWEEP_MS, type GidxMessage } from "@freecorps/ember-server";
import { dirRoleOfName, dirTest } from "../src/directory.ts";
import { GIDX_LIMITS, GIDX_SHED_MS, GIDX_SHED_STEP_MS, type GidxOp, type GidxOpAnswer, type IndexBucket } from "../src/index-bucket.ts";
import { INDEX_SENDER } from "../src/index-sender.ts";
import type { Shard } from "../src/shard.ts";
import { singletonCallsBetween, singletonTotals } from "../src/singletons.ts";
import { dirStub, gidxStub } from "../src/stubs.ts";
import { shardStub, SOON } from "./helpers.ts";

const N = 32;
const L = { p: DIR_PROTOCOL, n: N, incarnation: "inc-1" };
const IX = "00000000000000a1";
const dk = (x: number) => new Uint8Array(16).fill(x);

const stub = (b: number) => gidxStub(env as never, b);
const onStorage = <T>(s: DurableObjectStub<Shard>, fn: (s: DurableObjectStorage, i: Shard) => T | Promise<T>): Promise<T> => runInDurableObject(s, (i: Shard, state) => fn(state.storage, i));
const rows = (b: number, sql: string) => onStorage(stub(b), (s) => [...s.sql.exec(sql).raw()].map((r) => r.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x)[0] : x))));
const tables = (s: DurableObjectStorage) => s.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").toArray().map((r) => String(r.name));

/** A shard's first call: it has rows `ids` with the key `key`, and nothing else to send unless `more`. */
const opening = (shard: string, key: number, ids: string[], o: Partial<GidxMessage> = {}): GidxMessage => ({ kind: "open", shard, check: "s", index: IX, build: 1, was: null, nonce: `n-${shard}`, v: 1, more: false, pairs: ids.map((id) => ({ dk: dk(key), id, present: true })), ...o }) as GidxMessage;
const receive = async (b: number, ...calls: GidxMessage[]) => stub(b).gidxReceive({ ...L, b, calls });
const lookup = async (b: number, key: number, build = 1) => stub(b).gidxLookup({ ...L, b, index: IX, dk: dk(key), build, check: "s" });
const manage = async (b: number, ...ops: GidxOp[]) => stub(b).gidxManage({ ...L, b, ops });
const incOf = (x: GidxOpAnswer): string => (x as { inc: string }).inc;
/** The bucket is ready for build 1. */
async function ready(b: number, build = 1): Promise<void> {
  const a = await manage(b, { op: "announce", index: IX, build, check: "s", since: 0 });
  if (!a.ok) throw new Error(a.message);
  expect(await manage(b, { op: "ready", index: IX, build, inc: incOf(a.answers[0]!), check: "s" })).toMatchObject({ ok: true, answers: [true] });
}
/** The alarm runs by itself, as in production: until the bucket says nothing is owed. */
const idle = (b: number) => vi.waitFor(async () => expect(await manage(b)).toEqual({ ok: true, answers: [], busy: false }), { timeout: 10_000, interval: 20 });
/** Several steps in one turn of the object, so that no alarm runs in between. */
const inOneTurn = <T>(b: number, fn: (bucket: IndexBucket, count: () => number, s: DurableObjectStorage) => T): Promise<T> =>
  onStorage(stub(b), (s, i) => fn((i as unknown as { dir: IndexBucket }).dir, () => Number(s.sql.exec("SELECT COUNT(*) AS n FROM _ember_gidx").one().n), s));

const JOB = "INSERT INTO _jobs (run_at, fn, args, kind, max_attempts, created_at, updated_at) VALUES (9000000000000, 'x:y', '{}', 'mutation', 1, 1, 1)";
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => undefined);
afterEach(() => {
  vi.restoreAllMocks();
  dirTest.now = undefined;
});

describe("the role", () => {
  it("comes from the name, survives a restart, and has its own tables only", async () => {
    expect(["_dir:gidx:0", "_dir:gidx:4095", "_dir:gidx:4096", "_dir:gidx:01", "_dir:gidx:", "_dir:7"].map((n) => dirRoleOfName(n))).toEqual([{ kind: "gidx", b: 0 }, { kind: "gidx", b: 4095 }, null, null, null, { kind: "bucket", b: 7 }]);
    expect(await receive(1, opening("org:a", 7, ["d1", "d2"]))).toEqual({ ok: true, replies: [{ ok: true, ep: 1 }] });
    await ready(1);
    const found = { ok: true, claimants: [{ shard: "org:a", ids: ["d1", "d2"], more: false }], cursor: null, complete: true };
    expect(await lookup(1, 7)).toEqual(found);
    await evictDurableObject(stub(1));
    expect(await lookup(1, 7)).toEqual(found);
    expect(await onStorage(stub(1), tables)).toEqual(["_ember_gidx", "_ember_gidx_indexes", "_ember_gidx_sources", "_ember_gidx_sweep", "_ember_guard", "_ember_never", "_ember_proj", "_ember_proj_feed", "_ember_proj_news", "_ember_proj_ord", "_ember_rt_meta"]);
    expect(await rows(1, "SELECT k, v FROM _ember_rt_meta ORDER BY k")).toEqual([["dir_layout", JSON.stringify({ layout: "buckets", n: N, incarnation: "inc-1" })], ["dir_role", "gidx:1"], ["rt_schema", "dir"]]);
  });

  it("is refused to the other roles' calls and theirs to it; an app call never runs", async () => {
    const other = { ok: false, code: "DirectoryRole", reason: "role" };
    expect(await stub(2).dirKinds(2)).toMatchObject({ ...other, message: "a bucket call reached index bucket 2" });
    expect(await dirStub(env as never, 2).gidxLookup({ ...L, b: 2, index: IX, dk: dk(1), build: 1, check: "s" })).toMatchObject({ ...other, message: "a gidx call reached bucket 2" });
    expect(await stub(3).gidxManage({ ...L, b: 4, ops: [] })).toMatchObject(other);
    expect(await shardStub("org:app").gidxManage({ ...L, b: 4, ops: [] })).toMatchObject({ ok: false, code: "DirectoryRole", reason: "app" });
    expect(await stub(2).status("x:y").then(() => null, (e: Error) => e.message)).toMatch(/app request \(status\) reached index bucket 2/);
  });

  it("without `ctx.id.name`, the first call says which bucket it is", async () => {
    const byId = env.SHARD.get(env.SHARD.idFromString(env.SHARD.idFromName("_dir:gidx:5").toString())) as unknown as DurableObjectStub<Shard>;
    expect(await byId.gidxManage({ ...L, b: 5, ops: [] })).toEqual({ ok: true, answers: [], busy: false });
    expect(await rows(5, "SELECT v FROM _ember_rt_meta WHERE k = 'dir_role'")).toEqual([["gidx:5"]]);
  });

  it("every call carries the layout: the first that writes gives it, and another one is refused and changes nothing", async () => {
    const b = 20;
    const bad = async (o: object) => (await stub(b).gidxReceive({ ...L, b, calls: [opening("org:x", 1, ["x"])], ...o })) as { code?: string; reason?: string };
    expect(await bad({ p: 0 })).toMatchObject({ code: "DirectoryMismatch", reason: "protocol" });
    expect(await bad({ incarnation: "" })).toMatchObject({ code: "DirectoryMismatch", reason: "layout" });
    expect(await bad({ n: 16 })).toMatchObject({ code: "DirectoryMismatch", reason: "bucket" });
    await lookup(b, 1);
    expect(await rows(b, "SELECT * FROM _ember_rt_meta WHERE k = 'dir_layout'")).toEqual([]);
    await receive(b, opening("org:a", 1, ["a"]));
    for (const o of [{ n: 64 }, { incarnation: "inc-2" }]) {
      expect(await bad(o)).toMatchObject({ code: "DirectoryMismatch", reason: "layout" });
      expect(await stub(b).gidxLookup({ ...L, b, index: IX, dk: dk(1), build: 1, check: "s", ...o })).toMatchObject({ code: "DirectoryMismatch" });
      expect(await stub(b).gidxManage({ ...L, b, ops: [{ op: "forget", shard: "org:a" }], ...o })).toMatchObject({ code: "DirectoryMismatch" });
    }
    expect(await rows(b, "SELECT shard FROM _ember_gidx_sources")).toEqual([["org:a"]]);
  });

  it("no call of it reaches a singleton", async () => {
    const before = singletonTotals();
    await receive(7, opening("org:a", 1, ["a"]));
    await ready(7);
    await lookup(7, 1);
    expect(singletonCallsBetween(before, singletonTotals())).toEqual([]);
  });
});

describe("an object that starts with something else in it", () => {
  /** What a runtime that does not know the name leaves in `b`: the tables and rows of an app shard's boot, copied. */
  async function appShard(b: number, more?: (s: DurableObjectStorage) => void): Promise<void> {
    const made = await onStorage(shardStub("org:never-written"), (s) => ({
      // A virtual table's own tables come with it.
      ddl: s.sql.exec("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid").toArray().filter((r) => !/__search_\w+_(data|idx|docsize|config|content)$/.test(String(r.name))).map((r) => String(r.sql)),
      rows: tables(s).filter((t) => t.startsWith("_ember_")).map((t) => ({ t, rows: [...s.sql.exec(`SELECT * FROM "${t}"`).raw()] })),
    }));
    await onStorage(stub(b), async (s) => {
      await s.deleteAll();
      for (const d of made.ddl) s.sql.exec(d);
      for (const { t, rows: of } of made.rows) for (const r of of) s.sql.exec(`INSERT INTO "${t}" VALUES (${r.map(() => "?").join(", ")})`, ...r);
      more?.(s);
      await s.setAlarm(Date.now() + 3_600_000);
    });
    await evictDurableObject(stub(b));
  }

  it("an app shard's empty tables, from a runtime without global indexes: it takes its role back", async () => {
    const log = quiet();
    await appShard(10);
    expect(await receive(10, opening("org:a", 1, ["a"]))).toMatchObject({ ok: true });
    expect(await onStorage(stub(10), async (s) => [tables(s).filter((t) => !/^_ember_(gidx|proj|guard|never|rt_meta)/.test(t)), await s.getAlarm()])).toEqual([[], null]);
    expect(log.mock.calls.flat().join()).toContain("index bucket 10 starts empty, and its shards send its entries again: it had tables and no role, as a runtime without global indexes leaves it");
  });

  it("the marker of a directory object without its role: the name says it, and it starts empty", async () => {
    const log = quiet();
    await receive(22, opening("org:a", 1, ["a"]));
    await onStorage(stub(22), (s) => void s.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_role'"));
    await evictDurableObject(stub(22));
    expect(await lookup(22, 1)).toEqual({ ok: true, claimants: [], cursor: null, complete: false });
    expect(await rows(22, "SELECT k, v FROM _ember_rt_meta ORDER BY k")).toEqual([["dir_role", "gidx:22"], ["rt_schema", "dir"]]);
    expect(log.mock.calls.flat().join()).toContain("index bucket 22 starts empty");
    expect(await receive(22, opening("org:a", 1, ["a"]))).toMatchObject({ ok: true });
  });

  it.each([
    ["a row", "INSERT INTO optPlain (_id, _creationTime) VALUES ('o1', 1)", "optPlain"],
    ["a job", JOB, "_jobs"],
  ])("%s in one of them: nothing is deleted, and every call is refused", async (_what, insert, table) => {
    const log = quiet();
    const b = table === "_jobs" ? 11 : 12;
    await appShard(b, (s) => void s.sql.exec(insert));
    for (const r of [await receive(b, opening("org:a", 1, ["a"])), await lookup(b, 1), await manage(b)]) expect(r).toMatchObject({ ok: false, code: "DirectoryRole", reason: "app" });
    expect(await rows(b, `SELECT COUNT(*) FROM ${table}`)).toEqual([[1]]);
    expect(log.mock.calls.flat().join()).toContain(`_dir:gidx:${b} holds the data of an app shard`);
  });

  it("a transaction saved halfway: it starts empty, says so, and is not complete until a new build", async () => {
    const log = quiet();
    await receive(13, opening("org:a", 1, ["a"]));
    await ready(13);
    await onStorage(stub(13), (s) => void s.sql.exec("INSERT INTO _ember_guard (one, open) VALUES (1, 1) ON CONFLICT (one) DO UPDATE SET open = 1")).catch(() => undefined);
    // The key's check is deferred to the transaction's end, which a kill never reaches: left here with the checks off.
    await onStorage(stub(13), (s) => {
      s.sql.exec("PRAGMA defer_foreign_keys = on");
      s.sql.exec("DROP TABLE _ember_guard");
      s.sql.exec("CREATE TABLE _ember_guard (one INTEGER PRIMARY KEY, open INTEGER)");
      s.sql.exec("INSERT INTO _ember_guard VALUES (1, 1)");
    });
    await evictDurableObject(stub(13));
    expect(await lookup(13, 1)).toEqual({ ok: true, claimants: [], cursor: null, complete: false });
    expect(log.mock.calls.flat().join()).toContain("index bucket 13 starts empty, and its shards send its entries again: a transaction of it was saved halfway");
    // The shard's next batch learns it, and the rest is the protocol's.
    expect(await receive(13, { ...opening("org:a", 1, ["a"]), kind: "batch", ep: 1 } as GidxMessage)).toEqual({ ok: true, replies: [{ ok: false, why: "unknown" }] });
  });
});

describe("the limits", () => {
  const at = Date.UTC(2026, 0, 1);

  it("lookups and deliveries are counted apart: neither takes the other's share", async () => {
    dirTest.now = () => at;
    const b = 14;
    const take = async (n: number, call: () => Promise<{ ok: boolean }>) => (await Promise.all(Array.from({ length: n }, call))).filter((r) => r.ok).length;
    expect(await take(GIDX_LIMITS.lookups + 50, () => lookup(b, 1))).toBe(GIDX_LIMITS.lookups);
    expect(await take(GIDX_LIMITS.deliveries + 50, () => receive(b))).toBe(GIDX_LIMITS.deliveries);
    // An app that lists a projection all the time does not keep `global:main` from its rows, nor an operator from a `forget`.
    const proj = "00000000000000b2";
    const s = stub(b) as unknown as Shard;
    const list = async () => s.projRead({ ...L, b, q: { kind: "get", proj, build: 1, version: 1, shards: [] } as never });
    expect(await take(GIDX_LIMITS.reads + 50, list)).toBe(GIDX_LIMITS.reads);
    expect(await take(GIDX_LIMITS.pulls + 50, async () => s.projPull({ ...L, b, proj, version: 1, ask: { token: null, follow: true } }))).toBe(GIDX_LIMITS.pulls);
    const shed = await lookup(b, 1);
    expect(shed).toMatchObject({ ok: false, code: "DirectoryBusy", reason: "lookups" });
    expect((shed as { retryAfterMs: number }).retryAfterMs).toBeGreaterThanOrEqual(1000);
    dirTest.now = () => at + 1000;
    expect(await lookup(b, 1)).toMatchObject({ ok: true });
    // The CLI's calls are not counted.
    expect(await manage(b)).toMatchObject({ ok: true });
  });

  it("a request is charged by its work: pairs, calls, the claimants of a page, void ones too, and the rows it reads", async () => {
    dirTest.now = () => at;
    const [b, many, few] = [28, 500, ["a", "b", "c"]];
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `x${String(i).padStart(5, "0")}`);
    const taken = async (units: number, call: () => Promise<{ ok: boolean }>, limit: number, from: number) => {
      dirTest.now = () => at + from;
      const n = Math.ceil(limit / units);
      expect((await Promise.all(Array.from({ length: n + 5 }, call))).filter((r) => r.ok), `${units} units each`).toHaveLength(n);
    };
    // 100 shards with the key 1, then the same void: a page goes through 100 and one more is looked for.
    await inOneTurn(b, (bucket) => {
      for (let i = 0; i < 100; i++) bucket.receive({ ...L, b, calls: [opening(`org:${i}`, 1, few)] });
      bucket.receive({ ...L, b, calls: [opening("org:void", 2, ids(5000))] });
    });
    await taken(1, () => lookup(b, 9), GIDX_LIMITS.lookups, 10_000);
    await taken(11, () => lookup(b, 1), GIDX_LIMITS.lookups, 20_000);
    await inOneTurn(b, (bucket) => {
      for (let i = 0; i < 100; i++) bucket.receive({ ...L, b, calls: [opening(`org:${i}`, 9, [], { was: `n-org:${i}`, nonce: "2" })] });
      bucket.receive({ ...L, b, calls: [opening("org:void", 9, [], { was: "n-org:void", nonce: "2" })] });
    });
    dirTest.now = () => at + 25_000;
    expect([await lookup(b, 1), await lookup(b, 2)]).toMatchObject([{ claimants: [] }, { claimants: [] }]);
    await taken(11, () => lookup(b, 1), GIDX_LIMITS.lookups, 30_000);
    await taken(6, () => lookup(b, 2), GIDX_LIMITS.lookups, 40_000);
    // A source that does not count at all: its entries are not read.
    await onStorage(stub(b), (s) => void s.sql.exec("UPDATE _ember_gidx_sources SET build = 0 WHERE shard = 'org:void'"));
    await onStorage(stub(b), (s) => void s.sql.exec("UPDATE _ember_gidx_indexes SET ready = 1"));
    await taken(1, () => lookup(b, 2), GIDX_LIMITS.lookups, 45_000);
    await onStorage(stub(b), (s) => void s.sql.exec("UPDATE _ember_gidx_indexes SET ready = 0"));
    await taken(Math.ceil(many / 50 + 1 / 8), () => receive(b, opening("org:a", 3, ids(many))), GIDX_LIMITS.deliveries, 50_000);
    await taken(4, () => receive(b, ...Array.from({ length: 32 }, () => opening("org:a", 3, []))), GIDX_LIMITS.deliveries, 60_000);
  });

  it.each([2, 10])("with lookups at %i times their limit, each of 100 claimants, every delivery up to its own limit is admitted", async (times) => {
    const b = times === 2 ? 29 : 30;
    dirTest.now = () => at;
    await inOneTurn(b, (bucket) => {
      for (let i = 0; i < 100; i++) bucket.receive({ ...L, b, calls: [opening(`org:${i}`, 1, ["a"])] });
    });
    dirTest.now = () => at + 10_000;
    // One delivery for every so many lookups, all in one second.
    const each = (GIDX_LIMITS.lookups * times) / GIDX_LIMITS.deliveries;
    const got = await inOneTurn(b, (bucket) => {
      let [looked, delivered] = [0, 0];
      for (let i = 0, n = 0; i < GIDX_LIMITS.deliveries; i++) {
        for (; n < (i + 1) * each; n++) looked += bucket.lookup({ ...L, b, index: IX, dk: dk(1), build: 1, check: "s" }).ok ? 1 : 0;
        delivered += bucket.receive({ ...L, b, calls: [opening("org:new", 2, ["n"])] }).ok ? 1 : 0;
      }
      return [looked, delivered];
    });
    expect(got).toEqual([Math.ceil(GIDX_LIMITS.lookups / 11), GIDX_LIMITS.deliveries]);
  });

  it("the time that a shed delivery keeps an index from being complete covers the shard's next try, whatever happens to it", () => {
    // Its longest wait, the alarm behind a run that is killed as it ends, a slot, the call, and a late alarm.
    const { retryMs, fallbackMs, timeoutMs } = INDEX_SENDER;
    expect([retryMs, fallbackMs, timeoutMs, GIDX_SHED_MS]).toEqual([60_000, 30_000, 10_000, 120_000]);
  });

  it("a shed delivery changes nothing, and its index is not complete for two minutes after the last one, also once the bucket was idle and left the memory", async () => {
    dirTest.now = () => at;
    const b = 15;
    await receive(b, opening("org:a", 1, ["a"]));
    await ready(b);
    expect(await lookup(b, 1)).toMatchObject({ complete: true });
    await Promise.all(Array.from({ length: GIDX_LIMITS.deliveries }, () => receive(b)));
    expect(await receive(b, opening("org:b", 1, ["b"], { more: true }))).toMatchObject({ ok: false, code: "DirectoryBusy", reason: "deliveries" });
    const seen = async (ms: number) => {
      dirTest.now = () => at + ms;
      const r = await lookup(b, 1);
      return r.ok && [r.claimants.map((c) => c.shard), r.complete];
    };
    const over = GIDX_SHED_MS + GIDX_SHED_STEP_MS;
    expect([await seen(10), await seen(GIDX_SHED_MS - 1)]).toEqual([[["org:a"], false], [["org:a"], false]]);
    await evictDurableObject(stub(b));
    expect([await seen(GIDX_SHED_MS - 1), await seen(over - 1), await seen(over)]).toEqual([[["org:a"], false], [["org:a"], false], [["org:a"], true]]);
  });

  it("a bucket that sheds all the time writes so once in 30 s, and the last one counts in full", async () => {
    const b = 26;
    dirTest.now = () => at;
    await ready(b);
    const until = await inOneTurn(b, (bucket, _count, s) => {
      const out: number[] = [];
      for (const ms of [0, 1, 29_999, 30_000, 30_001]) {
        dirTest.now = () => at + ms;
        for (let i = 0; i <= GIDX_LIMITS.deliveries; i++) bucket.receive({ ...L, b, calls: [] });
        expect(bucket.receive({ ...L, b, calls: [opening("org:b", 1, ["b"])] })).toMatchObject({ code: "DirectoryBusy" });
        out.push(Number(s.sql.exec("SELECT shed FROM _ember_gidx_indexes").one().shed) - at);
      }
      return out;
    });
    const first = GIDX_SHED_MS + GIDX_SHED_STEP_MS;
    expect(until).toEqual([first, first, first, first, first + 30_001]);
  });

  it("a call from a version before the index was removed is refused, and counts as a shed delivery", async () => {
    dirTest.now = () => at;
    const b = 21;
    await manage(b, { op: "remove", index: IX, upTo: 2 });
    await ready(b, 3);
    expect(await lookup(b, 1, 3)).toMatchObject({ complete: true });
    const other = opening("org:b", 1, ["b"], { index: "00000000000000b2" });
    expect(await receive(b, opening("org:old", 1, ["a"], { build: 1 }), other)).toMatchObject({ replies: [{ ok: false, why: "old" }, { ok: true }] });
    expect(await lookup(b, 1, 3)).toMatchObject({ claimants: [], complete: false });
    dirTest.now = () => at + GIDX_SHED_MS + GIDX_SHED_STEP_MS;
    expect(await lookup(b, 1, 3)).toMatchObject({ complete: true });
  });

  it("so is a call of the same build under another secret", async () => {
    dirTest.now = () => at;
    const b = 25;
    await ready(b);
    expect(await receive(b, opening("org:a", 1, ["a"], { check: "other" }))).toMatchObject({ replies: [{ ok: false, why: "secret" }] });
    expect(await lookup(b, 1)).toMatchObject({ claimants: [], complete: false });
    expect(await receive(b, opening("org:a", 1, ["a"]))).toMatchObject({ replies: [{ ok: true }] });
  });
});

describe("what is void is deleted by the alarm", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `d${String(i).padStart(5, "0")}`);

  it("a forgotten shard: out of the answers at once, its entries and its name gone after the sweep's turns", async () => {
    const b = 16;
    await receive(b, opening("org:gone", 1, ids(1500)), opening("org:kept", 1, ["k"]));
    await ready(b);
    expect(await manage(b)).toMatchObject({ busy: false });
    expect(await manage(b, { op: "forget", shard: "org:gone" }, { op: "forget", shard: "org:none" })).toEqual({ ok: true, answers: [true, false], busy: true });
    expect(await lookup(b, 1)).toMatchObject({ claimants: [{ shard: "org:kept" }], complete: true });
    await idle(b);
    expect([await rows(b, "SELECT shard FROM _ember_gidx_sources"), await rows(b, "SELECT id FROM _ember_gidx")]).toEqual([[["org:kept"]], [["k"]]]);
  });

  it("a removed index: not complete from then on, and gone page by page, also over a restart that lost the alarm", async () => {
    const b = 17;
    await receive(b, opening("org:a", 1, ids(2200)), opening("org:a", 2, ["other"], { index: "00000000000000b2" }));
    await ready(b);
    const left = await inOneTurn(b, (bucket, count, s) => {
      bucket.manage({ ...L, b, ops: [{ op: "remove", index: IX, upTo: 1 }] });
      const r = bucket.lookup({ ...L, b, index: IX, dk: dk(1), build: 1, check: "s" });
      const at = [r.ok && r.complete, count()];
      bucket.work();
      at.push(count());
      void s.deleteAlarm();
      return at;
    });
    // Out of the answers in the turn that removes it; the pages come after.
    expect(left).toEqual([false, 2201, 1201]);
    await evictDurableObject(stub(b));
    await idle(b);
    expect(await rows(b, "SELECT id FROM _ember_gidx")).toEqual([["other"]]);
    expect(await rows(b, "SELECT index_id, since FROM _ember_gidx_indexes ORDER BY ix")).toEqual([["00000000000000b2", 0], [IX, 2]]);
    expect(await receive(b, opening("org:a", 1, ["d00000"]))).toMatchObject({ replies: [{ ok: false, why: "old" }] });
  });

  it("a removal below a build the bucket has heard of deletes nothing; a build that comes while one is deleted has its own rows", async () => {
    const b = 18;
    await receive(b, opening("org:a", 1, ids(1200), { build: 5 }));
    await ready(b, 5);
    expect(await manage(b, { op: "remove", index: IX, upTo: 4 })).toMatchObject({ answers: [false], busy: false });
    expect(await lookup(b, 1, 5)).toMatchObject({ complete: true });
    await inOneTurn(b, (bucket) => {
      bucket.manage({ ...L, b, ops: [{ op: "remove", index: IX, upTo: 6 }] });
      bucket.work();
      bucket.manage({ ...L, b, ops: [{ op: "announce", index: IX, build: 7, check: "s", since: 7 }] });
      bucket.receive({ ...L, b, calls: [opening("org:a", 1, ["back"], { build: 7 })] });
    });
    await idle(b);
    expect([await rows(b, "SELECT id FROM _ember_gidx"), await rows(b, "SELECT build, ready, since FROM _ember_gidx_indexes")]).toEqual([[["back"]], [[7, 0, 7]]]);
  });

  it("a pass that nobody asked for waits, also over a restart that lost the alarm; an operator's call begins it, and no alarm is left", async () => {
    const b = 23;
    const again = (n: number) => opening("org:a", 1, ["a"], { nonce: `n${n}`, was: n > 1 ? `n${n - 1}` : null } as Partial<GidxMessage>);
    await receive(b, again(1), opening("org:gone", 1, ["g"]));
    const alarm = () => onStorage(stub(b), (s) => s.getAlarm());
    expect(await alarm()).toBeNull();
    const from = Date.now();
    await receive(b, again(2));
    const at = (await alarm())!;
    expect(at - GIDX_SWEEP_MS).toBeGreaterThanOrEqual(from);
    expect(at - GIDX_SWEEP_MS).toBeLessThanOrEqual(Date.now());
    // The CLI waits for what it asked for, and not for this one.
    expect(await manage(b)).toMatchObject({ busy: false });
    await receive(b, again(3));
    expect(await alarm()).toBe(at);
    await onStorage(stub(b), (s) => s.deleteAlarm());
    await evictDurableObject(stub(b));
    await manage(b);
    expect(await alarm()).toBe(at);
    expect(await manage(b, { op: "forget", shard: "org:gone" })).toMatchObject({ answers: [true], busy: true });
    await idle(b);
    await vi.waitFor(async () => expect([await rows(b, "SELECT * FROM _ember_gidx_sweep"), await alarm()]).toEqual([[], null]), SOON);
    // Nor does a turn that finds nothing to do set one.
    await runInDurableObject(stub(b), (i: Shard) => i.alarm());
    expect(await alarm()).toBeNull();
    expect(await rows(b, "SELECT shard FROM _ember_gidx_sources")).toEqual([["org:a"]]);
  });

  it("a pass that waits does not postpone a removal that is under way", async () => {
    const b = 24;
    await receive(b, opening("org:a", 1, ["a"], { nonce: "n1" }), opening("org:a", 1, ids(1500), { index: "00000000000000b2" }));
    const alarms = await inOneTurn(b, async (bucket, _count, s) => {
      bucket.manage({ ...L, b, ops: [{ op: "remove", index: "00000000000000b2", upTo: 1 }] });
      bucket.receive({ ...L, b, calls: [opening("org:a", 1, ["a"], { nonce: "n2", was: "n1" } as Partial<GidxMessage>)] });
      return (await s.getAlarm())! - Date.now();
    });
    expect(alarms).toBeLessThan(1000);
    await idle(b);
    await vi.waitFor(async () => expect((await onStorage(stub(b), (s) => s.getAlarm()))! - Date.now()).toBeGreaterThan(GIDX_SWEEP_MS - 60_000), SOON);
    expect(await rows(b, "SELECT id FROM _ember_gidx")).toEqual([["a"]]);
  });

  it("a turn that fails is tried again in a minute", async () => {
    const b = 19;
    const log = quiet();
    await receive(b, opening("org:a", 1, ["a"]));
    await onStorage(stub(b), (s) => void s.sql.exec("CREATE TRIGGER no BEFORE DELETE ON _ember_gidx BEGIN SELECT RAISE(ABORT, 'no'); END"));
    await manage(b, { op: "forget", shard: "org:a" });
    const next = await vi.waitFor(async () => {
      expect(log.mock.calls.flat().join()).toContain("index bucket 19 could not delete void entries");
      return (await onStorage(stub(b), (s) => s.getAlarm()))!;
    }, SOON);
    expect(next - Date.now()).toBeGreaterThan(50_000);
    await onStorage(stub(b), (s) => (s.sql.exec("DROP TRIGGER no"), s.setAlarm(Date.now())));
    await idle(b);
    expect(await rows(b, "SELECT COUNT(*) FROM _ember_gidx_sources")).toEqual([[0]]);
  });

  it("a turn that fails and cannot arm the next one either fails as a whole, so that the platform repeats it", async () => {
    const b = 20;
    quiet();
    await receive(b, opening("org:a", 1, ["a"]));
    const ended = await onStorage(stub(b), async (s, i) => {
      const { dir } = i as unknown as { dir: IndexBucket };
      vi.spyOn(dir, "work").mockImplementation(() => {
        throw new Error("no work");
      });
      const armed = vi.spyOn(s, "setAlarm").mockImplementation(async () => {
        await Promise.resolve();
        throw new Error("no alarm");
      });
      const how = await i.alarm().then(() => "ended", (e: unknown) => (e as Error).message);
      return [how, armed.mock.calls.length];
    });
    expect(ended).toEqual(["no alarm", 1]);
  });
});
