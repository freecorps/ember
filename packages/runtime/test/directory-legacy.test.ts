// The bucketed shard catalog, slice 2 (#218, docs/design/catalog.md §5, §9.2, §13): under the test flag (the
// `catalog` project's `define`, vitest.config.ts; test/directory-inert.test.ts checks the build without it) the
// registration with a layout (the bucket alone since slice 4a1; slice 2's dual write still served), global:main's legacy
// copy (rowid cursor, ≤ 32 RPCs per invocation, quarantine, `malformed`, eviction between its awaits), the mirror
// (forwards queued too, `applied`/`retired`/`frozen`/`Unavailable`, the EE4 upsert, the freeze recorded root-first and
// read back, crash between the mirror's awaits), the forward's synchronous legacy write, and the admin endpoints,
// first as a `global` environment sees them.
import { AsyncLocalStorage } from "node:async_hooks";
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, onTestFailed } from "vitest";
import { bucketOf, DIR_PROTOCOL, type DirLayoutRecord } from "@freecorps/ember-server";
import { DIR_TEST_FLAG, dirTest, legacyRank, type DirBucket, type LegacyMirrorAnswer, type LegacyMirrorArgs, type LegacyPhase } from "../src/directory.ts";
import { LegacyCatalog, type LegacyHost } from "../src/directory-legacy.ts";
import { BROADCAST_DDL } from "../src/replicated.ts";
import { singletonCallsBetween, singletonTotals } from "../src/singletons.ts";
import type { Shard } from "../src/shard.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-2" };
const SECRET = `buckets:${N}:${REC.incarnation}:60`;
const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation };
/** `start`'s arguments (admin `POST /shards/migration`), with the fence the fixture's adoption raised. */
const START = { n: N, incarnation: REC.incarnation, fence: 2000 };

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const bucket = (b: number) => byName(`_dir:${b}`);
const root = () => byName("_dir:root");
const gm = () => byName("global:main");

const call = (path: string, init: RequestInit = {}) => SELF.fetch(`http://ember${path}`, { ...init, headers: { authorization: "Bearer admin-secret", ...(init.headers as Record<string, string> | undefined) } });
const getJson = async (path: string, init?: RequestInit) => (await call(path, init)).json() as Promise<Record<string, unknown>>;

/** The private parts of a Shard these tests drive. */
type Inner = {
  hasE2eeTablesMemo: boolean | undefined;
  catalogKnown: boolean;
  catalogMoved: boolean;
  registerInCatalog(resync: boolean): Promise<void>;
  setShardName(name: string): void;
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  deleteMeta(k: string): void;
  legacy: LegacyCatalog;
  driver: { rowsWritten: number };
  dir: DirBucket;
};
type LegacyInner = { host: LegacyHost; inflight: Promise<boolean> | null; freezeRead: boolean };
const inner = (i: Shard) => i as unknown as Inner;
const legacyOf = (i: Shard) => inner(i).legacy as unknown as LegacyInner;

async function rowsOf(stub: DurableObjectStub<Shard>, sql: string, ...params: SqlStorageValue[]): Promise<Array<Record<string, unknown>>> {
  return runInDurableObject(stub, (_i: Shard, state) => state.storage.sql.exec(sql, ...params).toArray());
}
const legacyRow = async (shard: string) => (await rowsOf(gm(), "SELECT registered_at FROM _ember_shard_directory WHERE shard = ?", shard))[0]?.registered_at ?? null;
const bucketRow = async (shard: string) => {
  const b = bucketOf(shard, N);
  const r = await bucket(b).dirGet({ b, shard });
  return r.ok ? r.row : null;
};
const gmMeta = (k: string) => runInDurableObject(gm(), (i: Shard) => inner(i).getMeta(k));

/**
 * Registers the app shard `name` (its boot's background registration replaced by this awaited one): the time it
 * registered, from a bucket's ack (`dir_registered`, also a forward's from slice 4a1) or a `global` one.
 */
async function register(name: string): Promise<string | null> {
  return runInDurableObject(byName(name), async (i: Shard) => {
    inner(i).setShardName(name);
    await inner(i).registerInCatalog(false);
    return inner(i).getMeta("dir_registered") ?? inner(i).getMeta("catalog_registered");
  });
}

/** `count` shard names of `kind` in bucket `b` at N (or anywhere, b < 0). */
function names(kind: string, count: number, b = -1): string[] {
  const out: string[] = [];
  for (let i = 0; out.length < count; i++) {
    const name = `${kind}:${crypto.randomUUID().slice(0, 8)}${i}`;
    if (b < 0 || bucketOf(name, N) === b) out.push(name);
  }
  return out;
}

/** Makes a bucket's queued rows (and any backoff) due now, then runs its alarm. */
async function drain(b: number): Promise<{ queued: number; stopped: string | null; frozenAt: number | null; retryAt: number | null }> {
  return runInDurableObject(bucket(b), async (i: Shard, state) => {
    if (state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_ember_dir_mirror'").toArray().length) state.storage.sql.exec("UPDATE _ember_dir_mirror SET at = at - 120000");
    state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'mirror_retry_at'");
    await inner(i).dir.alarm();
    return inner(i).dir.mirrorState();
  });
}

/** The quarantine's entries the copy makes: one invalid name per kind of reason. */
const INVALID = ["nocolon", "bad name:x", "1digit:x"];

// Each describe's starting state, made by its fixture when a test runs alone (`-t`) and a no-op in the file's order
// (CodeRabbit r4832167789): the root's layout, the copy done, the quarantine holding INVALID, the freeze recorded.

/** The root holds REC, and global:main its legacy table (as any global:main that registered a shard does); idempotent. */
async function adopted(): Promise<void> {
  expect(await root().adopt({ record: REC, fence: 2000 })).toMatchObject({ ok: true, record: REC });
  await runInDurableObject(gm(), (_i: Shard, state) => {
    for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
  });
}

/** The root and global:main at `copied`, the copy cursor at max(rowid). */
async function copied(): Promise<void> {
  await adopted();
  if ((await gmMeta("dir_legacy")) !== "copied") {
    expect(await gm().dirStart(START)).toMatchObject({ ok: true });
    for (let n = 0; n < 100 && (await gmMeta("dir_legacy")) !== "copied"; n++) await runDurableObjectAlarm(gm());
  }
  expect(await gmMeta("dir_legacy")).toBe("copied");
}

/** The quarantine exists, as the copy made it from INVALID (old code's rows, brought in by the tail copy). */
async function quarantined(): Promise<void> {
  await copied();
  if ((await rowsOf(gm(), "SELECT name FROM sqlite_master WHERE name = '_ember_dir_quarantine'")).length) return;
  await runInDurableObject(gm(), (_i: Shard, state) => {
    for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
    for (const s of INVALID) {
      const colon = s.indexOf(":");
      state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, ?, ?, 1)", s, colon < 0 ? s : s.slice(0, colon), s.slice(colon + 1));
    }
  });
  await evictDurableObject(gm());
  await gm().dirMigrationStatus(); // boots it: the tail copy (F15)
  const held = async () => ((await getJson("/api/_ember/shards/quarantine")) as { entries: Array<{ shard: string }> }).entries.length;
  for (let n = 0; n < 50 && (await held()) < INVALID.length; n++) await runDurableObjectAlarm(gm());
  expect(await held()).toBe(INVALID.length);
}

/** global:main and the root hold the freeze (the first batch at the threshold starts it). */
async function frozen(): Promise<void> {
  await copied();
  if ((await gmMeta("dir_frozen_at")) === null) {
    dirTest.freezeBytes = 1;
    try {
      for (let n = 0; n < 20 && (await gmMeta("dir_frozen_at")) === null; n++) {
        await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [] });
        await runInDurableObject(gm(), async (i: Shard) => void (await legacyOf(i).inflight));
      }
    } finally {
      delete dirTest.freezeBytes;
    }
  }
  expect(await gmMeta("dir_frozen_at")).not.toBeNull();
}

afterEach(() => {
  delete dirTest.layout;
  delete dirTest.freezeBytes;
  delete dirTest.copyBatch;
  delete dirTest.copyRpcs;
});

describe("a global environment (no layout): the always-on items only", () => {
  it("GET /shards/migration answers layout global, /shards/quarantine an empty list, a prune drops nothing", async () => {
    expect(DIR_TEST_FLAG).toBe(true); // the define reached the modules the Worker and the DOs run
    const m = await getJson("/api/_ember/shards/migration");
    expect(m).toMatchObject({ ok: true, layout: "global", root: "none", legacy: "global", legacyFrozenAt: null, globalMain: { legacy: "global", legacyFrozenAt: null }, quarantined: 0 });
    expect(await getJson("/api/_ember/shards/quarantine")).toEqual({ ok: true, entries: [], drops: [], next: null, dropped: [] });
    expect(await getJson("/api/_ember/shards/quarantine", { method: "POST", body: JSON.stringify({ drop: "all", caller: "test" }) })).toEqual({ ok: true, entries: [], drops: [], next: null, dropped: [] });
    expect((await call("/api/_ember/shards/quarantine?limit=0")).status).toBe(400);
    expect((await call("/api/_ember/shards/quarantine", { method: "POST", body: JSON.stringify({ drop: 3 }) })).status).toBe(400);
    // Under the flag a POST is slice 4a1's `start`, which needs its body (the shipped build answers 405: directory-inert.test.ts).
    expect((await call("/api/_ember/shards/migration", { method: "POST" })).status).toBe(400);
    // Reading wrote nothing: no quarantine table in global:main, and the root is still "none".
    expect(await rowsOf(gm(), "SELECT name FROM sqlite_master WHERE name LIKE '_ember_dir_%'")).toEqual([]);
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "none" });
  });

  it("a registration without a layout is today's: global:main only, no bucket, no directory meta", async () => {
    const [name] = names("plain", 1);
    expect(await register(name!)).not.toBeNull();
    expect(await legacyRow(name!)).not.toBeNull();
    expect(await runInDurableObject(byName(name!), (i: Shard) => inner(i).getMeta("dir_registered"))).toBeNull();
    // No bucket calls legacyMirror in a `global` environment; one that did would find no root to read the freeze from
    // (and create none): Unavailable, nothing written.
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: "plain:mirrored", registeredAt: 1 }] })).toMatchObject({ ok: false, code: "Unavailable", reason: "directory" });
    expect(await legacyRow("plain:mirrored")).toBeNull();
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "none" });
    expect(await gm().legacyMirror({ p: 0, rows: [] })).toMatchObject({ ok: false, code: "Unavailable", reason: "protocol" });
  });
});

describe("the dual write and the gate (catalog §5)", () => {
  beforeAll(adopted);

  it("adopts the layout in the root (the copy's and the buckets' precondition)", async () => {
    expect(await root().adopt({ record: REC, fence: 2000 })).toMatchObject({ ok: true, record: REC });
    const m = await getJson("/api/_ember/shards/migration");
    expect(m).toMatchObject({ layout: "buckets", n: N, incarnation: REC.incarnation, root: "decided", legacy: "global" });
  });

  it("with the layout: the bucket alone (slice 4a1 ends the dual write); its ack opens the gate and persists dir_layout", async () => {
    dirTest.layout = SECRET;
    const [name] = names("dual", 1);
    // global:main refuses everything: the registration never needs it.
    await runInDurableObject(gm(), (g: Shard) => void (inner(g).catalogMoved = true));
    await runInDurableObject(byName(name!), async (i: Shard) => {
      const s = inner(i);
      s.setShardName(name!);
      await s.registerInCatalog(false);
      expect(s.getMeta("dir_registered")).not.toBeNull();
      expect(s.getMeta("catalog_registered")).toBeNull();
      expect(JSON.parse(s.getMeta("dir_layout")!)).toEqual(REC);
      expect(s.getMeta("dir_legacy")).toBe("global");
    });
    const row = await bucketRow(name!);
    expect(row).toMatchObject({ shard: name, origin: "shard", malformed: false });
    expect(await legacyRow(name!)).toBeNull(); // the mirror brings it (§9.2)
    // The persisted layout outlives the secret (§9.5): a mutation commits with no layout configured.
    delete dirTest.layout;
    const res = await SELF.fetch("http://ember/api/mutation", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "messages:send", args: { channel: "c", body: "x" }, shard: name }) });
    expect(res.status).toBe(200);
    await runInDurableObject(gm(), (g: Shard) => void (inner(g).catalogMoved = false));
    // A dual write from slice-2 code (a split deploy) is still served: the legacy row with the bucket's time.
    expect(await gm().registerShard(name!, { dir: { registeredAt: row!.registeredAt } })).toMatchObject({ registered: true });
    expect(await legacyRow(name!)).toBe(row!.registeredAt);
    // The dual write is gated in `global` too (EE15): global:main read the root's freeze before writing.
    expect(await runInDurableObject(gm(), (g: Shard) => legacyOf(g).freezeRead)).toBe(true);
    // `registered` is whether the legacy row was inserted (A9): a repeat inserts nothing.
    expect(await gm().registerShard(name!, { dir: { registeredAt: row!.registeredAt } })).toMatchObject({ registered: false });
    // The bucket queued the row for the mirror (every inserted origin=shard row, §9.2).
    expect((await rowsOf(bucket(bucketOf(name!, N)), "SELECT kind, key FROM _ember_dir_mirror WHERE kind = 'dual'")).length).toBe(1);
  });

  it("a bucket refusal (an incarnation the root does not hold) leaves it to global:main, which in `global` writes today's row", async () => {
    dirTest.layout = `buckets:${N}:other-inc:60`;
    const [name] = names("refused", 1);
    expect(await register(name!)).not.toBeNull();
    expect(await bucketRow(name!)).toBeNull();
    expect(await legacyRow(name!)).not.toBeNull();
  });

  it("the root's refusal is answered as the bucket's own object (no RPC disposer carried over): the bucket evicts at once", async () => {
    // An RPC result carries the RPC layer's disposer (a non-enumerable Symbol.dispose). Returned as is from the bucket's
    // own RPC, it kept the bucket's request open until its caller disposed or collected the answer: until then the
    // bucket could neither be evicted nor hibernate (an eviction here waited for the caller's GC, up to workerd's 30 s).
    expect(await root().adopt({ record: REC, fence: 2000 })).toMatchObject({ ok: true }); // the root holds REC (as above)
    const [name] = names("refusedown", 1);
    const b = bucketOf(name!, N);
    const other = { ...L, incarnation: "other-inc", b, shard: name! };
    const own = await runInDurableObject(bucket(b), async (i: Shard) => {
      const r = await inner(i).dir.register(other);
      return { ok: r.ok, symbols: Object.getOwnPropertySymbols(r).map(String) };
    });
    expect(own).toEqual({ ok: false, symbols: [] });
    expect(await bucket(b).dirRegister(other)).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "layout" });
    await evictDurableObject(bucket(b));
  });
});

describe("the legacy copy (catalog §9.2)", () => {
  beforeAll(adopted);
  const COPY_ROWS = 300;
  let valid: string[] = [];
  const invalid = INVALID;
  const astral = "astral:a\uD800b"; // a lone surrogate: valid, not well formed

  it("copies every legacy row by rowid, ≤ copyRpcs RPCs per invocation, across evictions, quarantining what the catalog cannot hold", async () => {
    valid = names("legacy", COPY_ROWS);
    // A shard registered in its bucket (origin=shard, the bucket's time) whose legacy row is older: the copy keeps the
    // registration's origin and takes the earlier time (MIN).
    const [dual] = names("dualcopy", 1);
    const db = bucketOf(dual!, N);
    expect(await bucket(db).dirRegister({ ...L, b: db, shard: dual! })).toMatchObject({ ok: true });
    // Legacy rows as old code wrote them (one invalid name per kind of reason, and one not well formed).
    await runInDurableObject(gm(), (i: Shard, state) => {
      for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
      const at = 1_700_000_000_000;
      for (const [k, s] of [...valid, astral, dual!, ...invalid].entries()) {
        const colon = s.indexOf(":");
        state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, ?, ?, ?)", s, colon < 0 ? s : s.slice(0, colon), s.slice(colon + 1), at + k);
      }
      void i;
    });
    // N = 32 with a cap of 4 RPCs per invocation (the real cap is 32 at N = 4096): the same splitting, at a size a test runs.
    dirTest.copyBatch = 100;
    dirTest.copyRpcs = 4;
    // Drive the alarm (the platform runs it too: every invocation is counted, on the prototype), evicting global:main
    // every third round; count dirImport per invocation. The platform's alarm and `runDurableObjectAlarm` can overlap
    // in the test pool, so each invocation counts in its own AsyncLocalStorage scope (one wrapper per host instance):
    // a wrapper swapped per invocation would count an overlapping invocation's RPCs twice.
    const perTick: number[] = [];
    const scope = new AsyncLocalStorage<{ c: number }>();
    const counted = new WeakSet<object>();
    const proto = LegacyCatalog.prototype as unknown as { tick(this: LegacyInner): Promise<void> };
    const realTick = proto.tick;
    proto.tick = async function (this: LegacyInner) {
      const host = this.host;
      if (!counted.has(host)) {
        counted.add(host);
        const real = host.bucket;
        host.bucket = (b) => {
          const s = real(b);
          return { dirImport: (a) => (scope.getStore() && scope.getStore()!.c++, s.dirImport(a)), dirRegister: (a) => s.dirRegister(a), dirGet: (a) => s.dirGet(a) };
        };
      }
      const mine = { c: 0 };
      try {
        await scope.run(mine, () => realTick.call(this));
      } finally {
        perTick.push(mine.c);
      }
    };
    try {
      // V2 (A7): the root acks `copying` and global:main dies before its commit; its next boot proposes it again (the
      // pending proposal, persisted before the send), in the alarm.
      await runInDurableObject(gm(), (i: Shard) => {
        const host = legacyOf(i).host;
        const real = host.dirLegacy;
        host.dirLegacy = async (a) => {
          await real(a);
          throw new Error("global:main died before its commit");
        };
      });
      expect(await gm().dirStart(START)).toMatchObject({ ok: false, code: "directory_unavailable" });
      expect(await root().dirRootStatus()).toMatchObject({ ok: true, legacy: "copying" });
      expect(JSON.parse((await gmMeta("dir_root_pending"))!)).toEqual({ legacy: "copying", fence: START.fence });
      await evictDurableObject(gm());
      await gm().dirMigrationStatus(); // boots it
      for (let n = 0; n < 100 && (await gmMeta("dir_legacy")) === null; n++) await new Promise((r) => setTimeout(r, 10));
      expect(await gmMeta("dir_legacy")).not.toBeNull(); // `copying` proposed again and committed (the copy woken), no second `start`
      expect(await gmMeta("dir_root_pending")).toBeNull();
      for (let n = 0; n < 300 && (await gmMeta("dir_legacy")) !== "copied"; n++) {
        if (n % 3 === 2) await evictDurableObject(gm());
        await runDurableObjectAlarm(gm());
      }
    } finally {
      proto.tick = realTick;
    }
    const maxPerTick = Math.max(...perTick);
    expect(perTick.filter((c) => c > 0).length).toBeGreaterThan(5); // several invocations per batch
    expect(await gmMeta("dir_legacy")).toBe("copied");
    expect(await root().dirRootStatus()).toMatchObject({ ok: true, legacy: "copied" });
    expect(maxPerTick).toBeGreaterThan(0);
    expect(maxPerTick).toBeLessThanOrEqual(4);
    for (const s of valid) expect(await bucketRow(s), s).toMatchObject({ shard: s, origin: "legacy", malformed: false });
    // DO SQLite keeps the lone surrogate as WTF-8 bytes (read as text: three U+FFFD); the copy reads the bytes, so the
    // bucket gets the canonical name (one U+FFFD), in the bucket of the name the shard itself uses, flagged malformed.
    expect(String((await rowsOf(gm(), "SELECT shard FROM _ember_shard_directory WHERE kind = 'astral'"))[0]?.shard)).toBe("astral:a\uFFFD\uFFFD\uFFFDb");
    expect(await bucketRow(astral)).toMatchObject({ shard: "astral:a\uFFFDb", origin: "legacy", malformed: true });
    // The dual-written row kept origin=shard (dirImport never overwrites a registration) and took the legacy time.
    const dualAt = Number((await rowsOf(gm(), "SELECT registered_at FROM _ember_shard_directory WHERE shard = ?", dual!))[0]?.registered_at);
    expect(await bucketRow(dual!)).toMatchObject({ origin: "shard", registeredAt: dualAt });
    const q = (await getJson("/api/_ember/shards/quarantine")) as { entries: Array<{ shard: string }> };
    expect(q.entries.map((e) => e.shard).sort()).toEqual([...invalid].sort());
    const m = await getJson("/api/_ember/shards/migration");
    expect(m).toMatchObject({ legacy: "copied", quarantined: invalid.length, globalMain: { legacy: "copied" } });
    expect((m.copy as { cursor: number; maxRowid: number; batchEnd: number | null }).cursor).toBe((m.copy as { maxRowid: number }).maxRowid);
  });

  it("`start` from `global`, acked: { ok: true, legacy: copying }, committed, the copy woken; again it is a no-op", async () => {
    // Its own LegacyCatalog over an in-memory host: this file's global:main left `global` in the copy test above, by
    // the A7 path (the ack lost). The root here merges `legacy` by maximum, as DirRoot does.
    const meta = new Map<string, string>();
    const sent: Array<{ legacy: string | undefined; pending: string | null }> = [];
    const woken: number[] = [];
    let rootLegacy: LegacyPhase = "global";
    const host: LegacyHost = {
      db: { exec: () => ({ rows: [] }) as unknown as ReturnType<LegacyHost["db"]["exec"]>, transaction: <T>(f: () => T) => f() },
      getMeta: (k) => meta.get(k) ?? null,
      setMeta: (k, v) => void meta.set(k, v),
      deleteMeta: (k) => void meta.delete(k),
      databaseSize: () => 0,
      dirLegacy: async (a) => {
        sent.push({ legacy: a.legacy, pending: meta.get("dir_root_pending") ?? null });
        if (a.legacy === "copying" && rootLegacy === "global") rootLegacy = "copying";
        return { ok: true, p: DIR_PROTOCOL, legacy: rootLegacy, legacyFrozenAt: null, record: REC, dirDoId: "root" };
      },
      bucket: () => {
        throw new Error("no bucket call expected");
      },
      wake: (at) => void woken.push(at),
      background: () => {},
      rootStart: async () => ({ ok: true, restores: 0, restoresLost: false }),
      adopt: async (a) => ({ ok: true, record: a.record }),
      restoreBusy: () => false,
      hasRegistry: true,
      restoreTraces: () => false,
    };
    const legacy = new LegacyCatalog(host);
    expect(legacy.phase).toBe("global");
    expect(await legacy.start(START)).toEqual({ ok: true, legacy: "copying", lossy: false, record: REC });
    // Root-first: the proposal persisted before the send, the root's answer committed, the pending cleared.
    expect(sent).toEqual([{ legacy: "copying", pending: JSON.stringify({ legacy: "copying", fence: START.fence }) }]);
    expect(meta.get("dir_legacy")).toBe("copying");
    expect(meta.get("dir_record")).toBe(JSON.stringify(REC));
    expect(meta.has("dir_root_pending")).toBe(false);
    expect(woken.length).toBeGreaterThan(0);
    // At `copying` it sends nothing to the root.
    expect(await legacy.start(START)).toEqual({ ok: true, legacy: "copying", lossy: false, record: REC });
    expect(sent).toHaveLength(1);
  });

  /** `global:main`'s legacy side over a root modelled on DirRoot.legacy; `lose`: "before" or "after" the root merges. */
  function fencedRoot() {
    const meta = new Map<string, string>();
    const sent: Array<{ legacy: string | undefined; fence: number | undefined }> = [];
    const root = { legacy: "global" as LegacyPhase, maxFence: 0, lose: "before" as "before" | "after" | null, refuseUnfenced: false };
    const host: LegacyHost = {
      db: { exec: () => ({ rows: [] }) as unknown as ReturnType<LegacyHost["db"]["exec"]>, transaction: <T>(f: () => T) => f() },
      getMeta: (k) => meta.get(k) ?? null,
      setMeta: (k, v) => void meta.set(k, v),
      deleteMeta: (k) => void meta.delete(k),
      databaseSize: () => 0,
      // The root as DirRoot.legacy: a fence below max_fence is refused before anything is merged; an unfenced call merges.
      dirLegacy: async (a) => {
        sent.push({ legacy: a.legacy, fence: a.fence });
        if (root.lose === "before") throw new Error("the call was lost before the root merged it");
        if (a.fence !== undefined && a.fence < root.maxFence) return { ok: false, code: "DirectoryFenced", reason: "fence", message: `fence ${a.fence} is below ${root.maxFence}` };
        if (a.fence === undefined && root.refuseUnfenced) return { ok: false, code: "DirectoryMismatch", reason: "protocol", message: "the root refuses the read back" };
        if (a.fence !== undefined) root.maxFence = Math.max(root.maxFence, a.fence);
        if (legacyRank(a.legacy) > legacyRank(root.legacy)) root.legacy = a.legacy!;
        if (root.lose === "after") throw new Error("the root merged the call; its answer was lost");
        return { ok: true, p: DIR_PROTOCOL, legacy: root.legacy, legacyFrozenAt: null, record: REC, dirDoId: "root" };
      },
      bucket: () => {
        throw new Error("no bucket call expected");
      },
      wake: () => {},
      background: () => {},
      rootStart: async () => ({ ok: true, restores: 0, restoresLost: false }),
      adopt: async (a) => ({ ok: true, record: a.record }),
      restoreBusy: () => false,
      hasRegistry: true,
      restoreTraces: () => false,
    };
    return { meta, sent, root, legacy: new LegacyCatalog(host) };
  }

  it("a pending `copying` keeps its start's fence: replayed after another holder raised the root's fence, it is refused, never merged unfenced", async () => {
    const { meta, sent, root, legacy } = fencedRoot();
    expect(await legacy.start({ ...START, fence: 1 })).toMatchObject({ ok: false, code: "directory_unavailable" });
    expect(JSON.parse(meta.get("dir_root_pending")!)).toEqual({ legacy: "copying", fence: 1 });
    // Another holder's fenced call raises the root's fence; then the alarm replays the pending proposal.
    root.maxFence = 2;
    root.lose = null;
    await legacy.tick();
    // The replay carries fence 1 and is refused; the read back (unfenced, no raise) finds the root never merged it.
    expect(sent.slice(-2)).toEqual([
      { legacy: "copying", fence: 1 },
      { legacy: "global", fence: undefined },
    ]);
    expect(root.legacy).toBe("global");
    expect(legacy.phase).toBe("global");
    expect(meta.has("dir_root_pending")).toBe(false);
  });

  it("a fenced replay refused after an earlier call was merged: the read back brings global:main up to the root (A7)", async () => {
    const { meta, root, legacy } = fencedRoot();
    // `start` (fence 1): the root merges `copying`, the answer is lost.
    root.lose = "after";
    expect(await legacy.start({ ...START, fence: 1 })).toMatchObject({ ok: false, code: "directory_unavailable" });
    expect(root.legacy).toBe("copying");
    expect(JSON.parse(meta.get("dir_root_pending")!)).toEqual({ legacy: "copying", fence: 1 });
    // Another holder raises the fence to 2 (and fails before its own root-first call); the alarm replays fence 1.
    root.maxFence = 2;
    root.lose = null;
    await legacy.tick();
    // Refused for its fence, the replay's read back commits the root's `copying`: nothing is left ahead of global:main.
    expect(legacy.phase).toBe("copying");
    expect(meta.has("dir_root_pending")).toBe(false);
  });

  it("a fenced replay whose read back is refused keeps the pending raise: the root may have merged it (A7, CodeRabbit r4839392099)", async () => {
    const { meta, sent, root, legacy } = fencedRoot();
    // `start` (fence 1): the root merges `copying`, the answer is lost.
    root.lose = "after";
    expect(await legacy.start({ ...START, fence: 1 })).toMatchObject({ ok: false, code: "directory_unavailable" });
    expect(root.legacy).toBe("copying");
    // Another holder raises the fence; the alarm replays fence 1, refused, and the read back is refused too.
    root.maxFence = 2;
    root.lose = null;
    root.refuseUnfenced = true;
    await legacy.tick();
    expect(sent.slice(-2)).toEqual([
      { legacy: "copying", fence: 1 },
      { legacy: "global", fence: undefined },
    ]);
    // Nothing was learned: global:main stays below a root that holds `copying`, so the raise stays pending.
    expect(legacy.phase).toBe("global");
    expect(JSON.parse(meta.get("dir_root_pending")!)).toEqual({ legacy: "copying", fence: 1 });
    // Once the root answers the read back, the next replay brings global:main up to it.
    root.refuseUnfenced = false;
    await legacy.tick();
    expect(legacy.phase).toBe("copying");
    expect(meta.has("dir_root_pending")).toBe(false);
  });

  describe("`start`'s refusals and its lossy decision (§9.1), over an in-memory host", () => {
    /** A host whose calls are recorded; `o` overrides the root's answers, the restore state and the traces. */
    const startHost = (o: Partial<Pick<LegacyHost, "rootStart" | "adopt" | "restoreBusy" | "hasRegistry" | "restoreTraces">> = {}) => {
      const meta = new Map<string, string>();
      const calls: string[] = [];
      const host: LegacyHost = {
        db: { exec: () => ({ rows: [] }) as unknown as ReturnType<LegacyHost["db"]["exec"]>, transaction: <T>(f: () => T) => f() },
        getMeta: (k) => meta.get(k) ?? null,
        setMeta: (k, v) => void meta.set(k, v),
        deleteMeta: (k) => void meta.delete(k),
        databaseSize: () => 0,
        dirLegacy: async () => (calls.push("dirLegacy"), { ok: true, p: DIR_PROTOCOL, legacy: "copying", legacyFrozenAt: null, record: REC, dirDoId: "root" }),
        bucket: () => {
          throw new Error("no bucket call expected");
        },
        wake: () => void calls.push("wake"),
        background: () => {},
        rootStart: async (a) => (calls.push(`rootStart${a.fence ? `@${a.fence}` : ""}`), o.rootStart ? o.rootStart(a) : { ok: true, restores: 0, restoresLost: false }),
        adopt: async (a) => (calls.push("adopt"), o.adopt ? o.adopt(a) : { ok: true, record: a.record }),
        restoreBusy: o.restoreBusy ?? (() => false),
        hasRegistry: o.hasRegistry ?? true,
        restoreTraces: o.restoreTraces ?? (() => false),
      };
      return { legacy: new LegacyCatalog(host), meta, calls };
    };

    it("a fenced root refuses before anything is recorded (n4): no adoption, no proposal, no wake", async () => {
      const { legacy, meta, calls } = startHost({ rootStart: async () => ({ ok: false, code: "DirectoryFenced", reason: "fence", message: "a newer fence holds the root" }) });
      expect(await legacy.start(START)).toMatchObject({ ok: false, code: "directory_fenced" });
      expect(calls).toEqual(["rootStart@2000"]);
      expect([...meta.keys()]).toEqual([]);
      expect(legacy.phase).toBe("global");
    });

    it("an adoption the root refuses records nothing: a layout mismatch is bad_request, a fence directory_fenced", async () => {
      for (const [r, code] of [
        [{ ok: false, code: "DirectoryMismatch", reason: "layout", message: "another record" }, "bad_request"],
        [{ ok: false, code: "DirectoryFenced", reason: "fence", message: "stale fence" }, "directory_fenced"],
        [{ ok: false, code: "DirectoryRole", reason: "role", message: "not a root" }, "directory_unavailable"],
      ] as const) {
        const { legacy, meta, calls } = startHost({ adopt: async () => r });
        expect(await legacy.start(START)).toMatchObject({ ok: false, code });
        expect(calls).toEqual(["rootStart@2000", "adopt"]);
        expect([...meta.keys()]).toEqual([]);
      }
    });

    it("busy while a restore of global:main is in progress, and while another start runs; bad arguments are bad_request", async () => {
      expect(await startHost({ restoreBusy: () => true }).legacy.start(START)).toMatchObject({ ok: false, code: "directory_busy" });
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const { legacy, calls } = startHost({ rootStart: async () => (await gate, { ok: true, restores: 0, restoresLost: false }) });
      const first = legacy.start(START);
      expect(await legacy.start(START)).toMatchObject({ ok: false, code: "directory_busy" });
      release();
      expect(await first).toMatchObject({ ok: true, legacy: "copying" });
      expect(calls.filter((c) => c.startsWith("rootStart"))).toHaveLength(1);
      // Once it is done, a start goes through again (at `copying`: nothing sent to the root).
      expect(await legacy.start(START)).toMatchObject({ ok: true, legacy: "copying" });
      for (const bad of [{ n: 3, incarnation: REC.incarnation }, { n: N, incarnation: "" }, { n: N, incarnation: REC.incarnation, fence: 0 }, { n: N, incarnation: REC.incarnation, fence: 1.5 }]) {
        expect(await startHost().legacy.start(bad)).toMatchObject({ ok: false, code: "bad_request" });
      }
    });

    it("lossy when any evidence of a lost registration exists: no registry, the root's restore count or its loss, or a restore trace here", async () => {
      const lossyOf = async (o: Parameters<typeof startHost>[0]) => ((await startHost(o).legacy.start(START)) as { lossy?: boolean }).lossy;
      expect(await lossyOf({})).toBe(false);
      expect(await lossyOf({ hasRegistry: false })).toBe(true);
      expect(await lossyOf({ rootStart: async () => ({ ok: true, restores: 1, restoresLost: false }) })).toBe(true);
      expect(await lossyOf({ rootStart: async () => ({ ok: true, restores: 0, restoresLost: true }) })).toBe(true);
      expect(await lossyOf({ restoreTraces: () => true })).toBe(true);
    });
  });

  it("the tail copy at boot (F15): a row old code wrote after the cursor comes in", async () => {
    await copied();
    const [late] = names("tail", 1);
    await runInDurableObject(gm(), (_i: Shard, state) => void state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, 'tail', ?, 5)", late!, late!.slice(5)));
    await evictDurableObject(gm());
    await gm().dirMigrationStatus(); // boots it: boot() wakes the copy (the platform may run that alarm first)
    for (let n = 0; n < 50 && !(await bucketRow(late!)); n++) await runDurableObjectAlarm(gm());
    expect(await bucketRow(late!)).toMatchObject({ origin: "legacy", registeredAt: 5 });
  });

  it("prune --quarantined drops entries and records each drop with its caller", async () => {
    await quarantined();
    const r = (await getJson("/api/_ember/shards/quarantine", { method: "POST", body: JSON.stringify({ drop: ["nocolon"], caller: "cli:test" }) })) as { dropped: string[]; entries: unknown[]; drops: Array<{ shard: string; reason: string; caller: string }> };
    expect(r.dropped).toEqual(["nocolon"]);
    expect(r.entries).toHaveLength(invalid.length - 1);
    expect(r.drops).toEqual([expect.objectContaining({ shard: "nocolon", reason: "pruned", caller: "cli:test" })]);
  });
});

describe("the forward and the mirror (catalog §4.2, §9.2)", () => {
  beforeAll(copied);
  it("a registration without a layout is forwarded to its bucket, and global:main writes the legacy row itself (V12), queued too (m5)", async () => {
    const [name] = names("fwd", 1);
    expect(await register(name!)).not.toBeNull();
    const row = await bucketRow(name!);
    expect(row).toMatchObject({ origin: "shard" });
    expect(await legacyRow(name!)).toBe(row!.registeredAt);
    const b = bucketOf(name!, N);
    expect((await rowsOf(bucket(b), "SELECT key FROM _ember_dir_mirror WHERE kind = 'fwd'")).length).toBe(1);
    // The mirror's duplicate is harmless: applied, nothing inserted, the time unchanged.
    expect(await drain(b)).toMatchObject({ queued: 0, stopped: null });
    expect(await legacyRow(name!)).toBe(row!.registeredAt);
  });

  it("a row registered only in its bucket reaches the legacy table through the mirror; the cursor follows it", async () => {
    const [name] = names("mir", 1);
    const b = bucketOf(name!, N);
    expect(await bucket(b).dirRegister({ ...L, b, shard: name! })).toMatchObject({ ok: true });
    expect(await legacyRow(name!)).toBeNull();
    // Not before 60 s (or 1,000 rows): the alarm re-arms and sends nothing.
    await runInDurableObject(bucket(b), async (i: Shard) => {
      await inner(i).dir.alarm();
      expect(inner(i).dir.mirrorState().queued).toBeGreaterThan(0);
    });
    expect(await legacyRow(name!)).toBeNull();
    const before = await getJson("/api/_ember/shards/migration");
    expect(await drain(b)).toMatchObject({ queued: 0 });
    expect(await legacyRow(name!)).not.toBeNull();
    const after = (await getJson("/api/_ember/shards/migration")).copy as { cursor: number; maxRowid: number };
    expect((before.copy as { cursor: number; maxRowid: number }).cursor).toBe((before.copy as { maxRowid: number }).maxRowid);
    expect(after.cursor).toBe(after.maxRowid); // mirrored rows are not copied back
  });

  it("EE4: the upsert keeps the minimum and writes nothing for an unchanged or later row", async () => {
    const [name] = names("ee4", 1);
    const mirror = (registeredAt: number) => gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: name!, registeredAt }] });
    expect(await mirror(1000)).toEqual({ ok: true, state: "applied", applied: 1 });
    const written = async (fn: () => Promise<unknown>) => {
      const w0 = await runInDurableObject(gm(), (i: Shard) => inner(i).driver.rowsWritten);
      await fn();
      return (await runInDurableObject(gm(), (i: Shard) => inner(i).driver.rowsWritten)) - w0;
    };
    expect(await written(() => mirror(1000))).toBe(0);
    expect(await written(() => mirror(2000))).toBe(0);
    expect(await legacyRow(name!)).toBe(1000);
    expect(await written(() => mirror(500))).toBeGreaterThan(0);
    expect(await legacyRow(name!)).toBe(500);
  });

  it("a mirror batch reads max(rowid) once, upserts each row in one statement, and counts only real inserts (Mira r4828487833)", async () => {
    const [older, later, fresh1, fresh2] = names("once", 4);
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: older!, registeredAt: 900 }, { shard: later!, registeredAt: 100 }] })).toMatchObject({ applied: 2 });
    type Recorded = LegacyHost & { stmts?: string[]; realDb?: LegacyHost["db"] };
    await runInDurableObject(gm(), (i: Shard) => {
      const host = legacyOf(i).host as Recorded;
      const db = (host.realDb = host.db);
      const stmts: string[] = (host.stmts = []);
      host.db = { exec: (sql, ...p) => (stmts.push(sql), db.exec(sql, ...p)), transaction: (f) => db.transaction(f) };
    });
    // One row updated to an earlier time, one unchanged (a later time), two new: `applied` counts the two inserts.
    const rows = [{ shard: older!, registeredAt: 500 }, { shard: later!, registeredAt: 200 }, { shard: fresh1!, registeredAt: 7 }, { shard: fresh2!, registeredAt: 8 }];
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows })).toEqual({ ok: true, state: "applied", applied: 2 });
    const stmts = await runInDurableObject(gm(), (i: Shard) => {
      const host = legacyOf(i).host as Recorded;
      const out = host.stmts!;
      host.db = host.realDb!;
      delete host.stmts;
      delete host.realDb;
      return out;
    });
    const onTable = stmts.filter((q) => q.includes("_ember_shard_directory"));
    expect(onTable.filter((q) => /MAX\(rowid\)/i.test(q))).toHaveLength(1);
    expect(onTable.filter((q) => /^INSERT INTO _ember_shard_directory .* RETURNING rowid/.test(q))).toHaveLength(rows.length);
    expect(onTable.filter((q) => /^\s*SELECT/i.test(q) && !/MAX\(rowid\)/i.test(q))).toEqual([]);
    expect([await legacyRow(older!), await legacyRow(later!), await legacyRow(fresh1!), await legacyRow(fresh2!)]).toEqual([500, 100, 7, 8]);
  });

  it("crash between the mirror's awaits: global:main applied, the bucket did not record it; the batch is resent and is harmless", async () => {
    const [name] = names("crash", 1);
    const b = bucketOf(name!, N);
    expect(await bucket(b).dirRegister({ ...L, b, shard: name! })).toMatchObject({ ok: true });
    const st = await runInDurableObject(bucket(b), async (i: Shard, state) => {
      state.storage.sql.exec("UPDATE _ember_dir_mirror SET at = at - 120000");
      const d = inner(i).dir as unknown as { callLegacy: (a: LegacyMirrorArgs) => Promise<LegacyMirrorAnswer> };
      const real = d.callLegacy;
      d.callLegacy = async (a) => {
        await real(a);
        throw new Error("the bucket died before its commit");
      };
      await inner(i).dir.alarm();
      d.callLegacy = real;
      return inner(i).dir.mirrorState();
    });
    expect(st.queued).toBeGreaterThan(0);
    expect(st.retryAt).not.toBeNull(); // backs off as for Unavailable
    const at = await legacyRow(name!);
    expect(at).not.toBeNull();
    await evictDurableObject(bucket(b));
    expect(await drain(b)).toMatchObject({ queued: 0, stopped: null });
    expect(await legacyRow(name!)).toBe(at);
  });

  it("a `retired` answer stops the bucket's mirror for good", async () => {
    const [name] = names("ret", 1, 7);
    expect(await bucket(7).dirRegister({ ...L, b: 7, shard: name! })).toMatchObject({ ok: true });
    const st = await runInDurableObject(bucket(7), async (i: Shard, state) => {
      state.storage.sql.exec("UPDATE _ember_dir_mirror SET at = at - 120000");
      const d = inner(i).dir as unknown as { callLegacy: (a: LegacyMirrorArgs) => Promise<LegacyMirrorAnswer> };
      d.callLegacy = async () => ({ ok: true, state: "retired" });
      await inner(i).dir.alarm();
      return inner(i).dir.mirrorState();
    });
    expect(st).toMatchObject({ queued: 0, stopped: "retired", frozenAt: null });
    // A later registration in that bucket queues nothing.
    const [next] = names("ret2", 1, 7);
    expect(await bucket(7).dirRegister({ ...L, b: 7, shard: next! })).toMatchObject({ ok: true });
    await evictDurableObject(bucket(7));
    expect(await rowsOf(bucket(7), "SELECT key FROM _ember_dir_mirror")).toEqual([]);
  });
});

describe("the registration's legacy write (V12, m9) and the bucket's alarm (I15)", () => {
  beforeAll(copied);
  /** Holds global:main's root calls of one kind (a plain flag: a promise cannot be settled across objects). */
  const hold = { on: false };
  const holdRoot = (match: (a: { legacy?: string; frozenAt?: number }) => boolean) =>
    runInDurableObject(gm(), (i: Shard) => {
      const host = legacyOf(i).host;
      const real = host.dirLegacy;
      host.dirLegacy = async (a) => {
        while (hold.on && match(a)) await new Promise((r) => setTimeout(r, 5));
        return real(a);
      };
    });
  /** Starts registrations of `ns` (each forwarded: no layout), and reports which have returned. */
  function registering(ns: string[]) {
    const done = new Set<string>();
    const all = Promise.all(ns.map((n) => register(n).then((r) => (done.add(n), r))));
    return { done, all };
  }

  it("concurrent registrations during the first boot read wait for it, and each acks with its legacy row", async () => {
    await evictDurableObject(gm()); // a new instance: the freeze is unread
    hold.on = true;
    await holdRoot((a) => a.frozenAt === undefined);
    const ns = names("boot", 6);
    const r = registering(ns);
    await new Promise((res) => setTimeout(res, 100));
    expect(r.done.size).toBe(0); // nobody acked while the read is in flight
    hold.on = false;
    expect((await r.all).every((x) => x !== null)).toBe(true);
    for (const n of ns) expect(await legacyRow(n), n).not.toBeNull();
    await evictDurableObject(gm());
  });

  it("registrations during another root-first commit (the copy's `copied`) wait it out and write their rows", async () => {
    await gm().dirMigrationStatus();
    hold.on = true;
    await holdRoot((a) => a.legacy === "copied");
    await runInDurableObject(gm(), (i: Shard) => void (legacyOf(i) as unknown as { rootFirst(p: object): Promise<boolean> }).rootFirst({ legacy: "copied" }));
    const ns = names("round", 4);
    const r = registering(ns);
    await new Promise((res) => setTimeout(res, 100));
    expect(r.done.size).toBe(0);
    hold.on = false;
    await r.all;
    for (const n of ns) expect(await legacyRow(n), n).not.toBeNull();
    await evictDurableObject(gm());
  });

  it("every root-first commit goes through the counted root stub (PLAN D16): each one is counted as root.dirLegacy", async () => {
    await gm().dirMigrationStatus(); // running, with the Shard's own host (no test double installed on it)
    await new Promise((res) => setTimeout(res, 50));
    const before = singletonTotals();
    // A read (whatever the root answers: the call is what is counted).
    await runInDurableObject(gm(), (i: Shard) => (legacyOf(i) as unknown as { rootFirst(p: object): Promise<boolean> }).rootFirst({}));
    const calls = singletonCallsBetween(before, singletonTotals());
    expect(calls).toContain("root.dirLegacy");
    expect(singletonTotals().counts.root - before.counts.root).toBeGreaterThanOrEqual(1);
    await evictDurableObject(gm()); // the next test needs an instance whose freeze is unread
  });

  it("a freeze that cannot be read refuses the registration (m9): the gate stays shut, and opens with the row once it can", async () => {
    // A new instance (the freeze unread), whether or not one runs now: booted, then evicted.
    await runInDurableObject(gm(), () => {});
    await evictDurableObject(gm());
    await runInDurableObject(gm(), (i: Shard) => {
      legacyOf(i).host.dirLegacy = async () => {
        throw new Error("the directory root is unreachable");
      };
    });
    const [name] = names("m9", 1);
    expect(await register(name!)).toBeNull();
    expect(await legacyRow(name!)).toBeNull();
    await evictDurableObject(gm());
    expect(await register(name!)).not.toBeNull();
    expect(await legacyRow(name!)).not.toBeNull();
  });

  it("registrations waiting on a freeze read share it: its failure refuses them all after one root call (m9 kept)", async () => {
    await evictDurableObject(gm()); // a new instance: the freeze is unread
    type Counted = LegacyHost & { rootCalls?: number };
    await runInDurableObject(gm(), (i: Shard) => {
      const host = legacyOf(i).host as Counted;
      host.rootCalls = 0;
      host.dirLegacy = async () => {
        host.rootCalls!++;
        while (hold.on) await new Promise((res) => setTimeout(res, 5));
        throw new Error("the directory root is unreachable");
      };
    });
    // The read fails only once every registration waits on it: each forward's bucket acked (its row is there).
    hold.on = true;
    const ns = names("shared", 5);
    const r = registering(ns);
    for (let n = 0; n < 400 && (await Promise.all(ns.map(bucketRow))).some((x) => !x); n++) await new Promise((res) => setTimeout(res, 10));
    await new Promise((res) => setTimeout(res, 50));
    expect(r.done.size).toBe(0);
    hold.on = false;
    expect(await r.all).toEqual(ns.map(() => null));
    expect(await runInDurableObject(gm(), (i: Shard) => (legacyOf(i).host as Counted).rootCalls)).toBe(1);
    for (const n of ns) expect(await legacyRow(n), n).toBeNull();
    await evictDurableObject(gm());
    for (const n of ns) expect(await register(n), n).not.toBeNull();
  });

  it("the bucket's real alarm drains its queue, also after a reset between the queued row and the arm", async () => {
    // It once timed out (20 s) at its eviction, as did the `retired` test: an earlier test's refusal had left its bucket's
    // request open (the root's answer returned with its RPC disposer, fixed in `DirBucket.occupy`, tested above), and the
    // eviction waits for it. A failure names the step it stopped at, with the bucket's queue and alarm.
    const at = { step: "" };
    const step = <T,>(label: string, p: T): T => ((at.step = label), p);
    onTestFailed(async () => {
      const state = await runInDurableObject(bucket(11), async (i: Shard, st) => ({ mirror: inner(i).dir.mirrorState(), alarm: await st.storage.getAlarm(), now: Date.now() })).catch((e: unknown) => String(e));
      console.error(`the bucket's real alarm test stopped at "${at.step}"`, JSON.stringify(state));
    });
    // Nothing else queued or armed in this bucket, so no platform alarm runs meanwhile.
    await step("drain", drain(11));
    await step("deleteAlarm", runInDurableObject(bucket(11), (_i: Shard, state) => state.storage.deleteAlarm()));
    const [name] = names("alarm", 1, 11);
    expect(await step("dirRegister", bucket(11).dirRegister({ ...L, b: 11, shard: name! }))).toMatchObject({ ok: true });
    // Armed before the answer: the alarm exists once the registration returned.
    expect(await step("getAlarm", runInDurableObject(bucket(11), (_i: Shard, state) => state.storage.getAlarm()))).not.toBeNull();
    await step("age", runInDurableObject(bucket(11), (_i: Shard, state) => void state.storage.sql.exec("UPDATE _ember_dir_mirror SET at = at - 120000")));
    expect(await step("runAlarm", runDurableObjectAlarm(bucket(11)))).toBe(true);
    expect(await step("legacyRow", legacyRow(name!))).not.toBeNull();
    // The arm lost (a reset after the commit, before the alarm's write landed): the next boot arms it again.
    const [lost] = names("alarm", 1, 11);
    expect(await step("dirRegister lost", bucket(11).dirRegister({ ...L, b: 11, shard: lost! }))).toMatchObject({ ok: true });
    await step("deleteAlarm lost", runInDurableObject(bucket(11), (_i: Shard, state) => state.storage.deleteAlarm()));
    expect(await step("getAlarm lost", runInDurableObject(bucket(11), (_i: Shard, state) => state.storage.getAlarm()))).toBeNull();
    await step("evict", evictDurableObject(bucket(11)));
    expect(await step("boot", bucket(11).dirKinds(11))).toMatchObject({ ok: true }); // any call boots it
    let armed: number | null = null;
    for (let n = 0; n < 50 && armed === null; n++) armed = await step(`poll ${n}`, runInDurableObject(bucket(11), (_i: Shard, state) => state.storage.getAlarm()));
    // Re-armed at the queue's oldest row + MIRROR_WAIT_MS, so it has not fired yet.
    expect(armed).not.toBeNull();
    expect(await step("legacyRow lost (before)", legacyRow(lost!))).toBeNull();
    await step("age lost", runInDurableObject(bucket(11), (_i: Shard, state) => void state.storage.sql.exec("UPDATE _ember_dir_mirror SET at = at - 120000")));
    expect(await step("runAlarm lost", runDurableObjectAlarm(bucket(11)))).toBe(true);
    expect(await step("legacyRow lost", legacyRow(lost!))).not.toBeNull();
  });

  it("the arm is issued before the answer, with no storage read awaited first (an arm after it is lost to a reset in between)", async () => {
    // A reset after the answer and before a later arm strands the queue: the caller got `ok`, so no retry boots the
    // bucket (round 0's A1). With `getAlarm` held, an arm deferred behind it has not run when `register` answers.
    await drain(11);
    await runInDurableObject(bucket(11), (_i: Shard, state) => {
      state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'mirror_alarm'");
      return state.storage.deleteAlarm();
    });
    const [name] = names("armfirst", 1, 11);
    const seen = await runInDurableObject(bucket(11), async (i: Shard, state) => {
      const dir = inner(i).dir as unknown as { storage: DurableObjectStorage };
      const real = dir.storage;
      const armed: number[] = [];
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      dir.storage = new Proxy(real, {
        get(t, k) {
          if (k === "getAlarm") return async (o?: DurableObjectGetAlarmOptions) => (await held, t.getAlarm(o));
          if (k === "setAlarm")
            return (at: number | Date, o?: DurableObjectSetAlarmOptions) => {
              armed.push(Number(at));
              return t.setAlarm(at, o);
            };
          const v: unknown = Reflect.get(t, k);
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
      try {
        const r = await inner(i).dir.register({ ...L, b: 11, shard: name! });
        return { ok: r.ok, armed: [...armed], meta: state.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'mirror_alarm'").toArray().map((m) => Number(m.v)) };
      } finally {
        release();
        dir.storage = real;
      }
    });
    expect(seen.ok).toBe(true);
    expect(seen.armed).toHaveLength(1);
    expect(seen.meta).toEqual(seen.armed);
    expect(await runInDurableObject(bucket(11), (_i: Shard, state) => state.storage.getAlarm())).toBe(seen.armed[0]);
    await drain(11);
    expect(await legacyRow(name!)).not.toBeNull();
  });

  it("a queued row without its catalog row fails the alarm loudly: nothing is sent, nothing dequeued (Mira r4832046084)", async () => {
    // No such row exists (`register` queues a row only in the transaction that inserts its catalog row, which is never
    // deleted); this one is made by hand. An `applied` answer used to dequeue it unsent, so the legacy table never had it.
    await drain(11);
    const [name] = names("orphan", 1, 11);
    expect(await bucket(11).dirRegister({ ...L, b: 11, shard: name! })).toMatchObject({ ok: true });
    const key = name!.slice(name!.indexOf(":") + 1);
    const seen = await runInDurableObject(bucket(11), async (i: Shard, state) => {
      const row = state.storage.sql.exec("SELECT * FROM _ember_dir_shards WHERE kind = 'orphan' AND key = ?", key).toArray()[0]!;
      state.storage.sql.exec("DELETE FROM _ember_dir_shards WHERE kind = 'orphan' AND key = ?", key);
      state.storage.sql.exec("UPDATE _ember_dir_mirror SET at = at - 120000");
      const dir = inner(i).dir as unknown as { callLegacy: (a: LegacyMirrorArgs) => Promise<LegacyMirrorAnswer> };
      const real = dir.callLegacy;
      const sent: LegacyMirrorArgs[] = [];
      dir.callLegacy = async (a) => (sent.push(a), { ok: true, state: "applied", applied: a.rows.length });
      try {
        const error = await inner(i)
          .dir.alarm()
          .then(() => null, (e: unknown) => String((e as Error)?.message ?? e));
        return { error, sent, queued: state.storage.sql.exec("SELECT key FROM _ember_dir_mirror WHERE kind = 'orphan'").toArray().map((r) => r.key) };
      } finally {
        dir.callLegacy = real;
        // Put the catalog row back, so the queue drains for the tests after this one.
        const cols = Object.keys(row);
        state.storage.sql.exec(`INSERT INTO _ember_dir_shards (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => row[c] as SqlStorageValue));
      }
    });
    expect(seen.error).toMatch(new RegExp(`bucket 11 holds ${name} in its legacy mirror queue without its catalog row`));
    expect(seen.sent).toEqual([]);
    expect(seen.queued).toEqual([key]);
    expect(await drain(11)).toMatchObject({ queued: 0, stopped: null });
    expect(await legacyRow(name!)).not.toBeNull();
  });

  /** Runs `fn` in bucket 11 with its storage's `getAlarm` or `setAlarm` failing once, and records unhandled rejections. */
  const failingOnce = (method: "getAlarm" | "setAlarm", fn: (dir: DirBucket, state: DurableObjectState) => Promise<void>) =>
    runInDurableObject(bucket(11), async (i: Shard, state) => {
      const dir = inner(i).dir as unknown as { storage: DurableObjectStorage };
      const real = dir.storage;
      let failures = 0;
      dir.storage = new Proxy(real, {
        get(t, k) {
          if (k === method)
            return (...a: unknown[]) => {
              if (failures++ === 0) return Promise.reject(new Error(`injected ${method} failure`));
              return (t[method] as (...x: unknown[]) => unknown)(...a);
            };
          const v: unknown = Reflect.get(t, k);
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
      const unhandled: string[] = [];
      const onUnhandled = (ev: PromiseRejectionEvent) => {
        unhandled.push(String((ev.reason as Error)?.message ?? ev.reason));
        ev.preventDefault();
      };
      globalThis.addEventListener("unhandledrejection", onUnhandled);
      const errors: unknown[][] = [];
      const realError = console.error;
      console.error = (...a: unknown[]) => void errors.push(a);
      try {
        await fn(inner(i).dir, state);
        return { failures, unhandled, logged: errors.map((a) => String(a[0])) };
      } finally {
        console.error = realError;
        globalThis.removeEventListener("unhandledrejection", onUnhandled);
        dir.storage = real;
      }
    });
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const noAlarm = () =>
    runInDurableObject(bucket(11), (_i: Shard, state) => {
      state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'mirror_alarm'");
      return state.storage.deleteAlarm();
    });

  it("the boot's alarm check that fails is no unhandled rejection: it is logged, and the next request arms the queue (Mira r4832046116)", async () => {
    await drain(11);
    const [name] = names("rearm", 1, 11);
    expect(await bucket(11).dirRegister({ ...L, b: 11, shard: name! })).toMatchObject({ ok: true });
    await noAlarm();
    const seen = await failingOnce("getAlarm", async (dir, state) => {
      (dir as unknown as { rearmAtBoot(): void }).rearmAtBoot();
      await settle();
      expect(await state.storage.getAlarm()).toBeNull(); // the check failed: nothing armed yet
      dir.kinds(); // the next request checks again
      await settle();
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    expect(seen.failures).toBe(2);
    expect(seen.unhandled).toEqual([]);
    expect(seen.logged).toEqual([expect.stringMatching(/bucket 11 could not read its legacy mirror's alarm; its next request checks again/)]);
    await drain(11);
    expect(await legacyRow(name!)).not.toBeNull();
  });

  it("an arm whose setAlarm fails is no unhandled rejection: it is logged, and the next request arms the queue (Mira r4832046116)", async () => {
    await drain(11);
    await noAlarm();
    const [name] = names("rearm", 1, 11);
    const seen = await failingOnce("setAlarm", async (dir, state) => {
      expect(await dir.register({ ...L, b: 11, shard: name! })).toMatchObject({ ok: true });
      await settle();
      expect(await state.storage.getAlarm()).toBeNull(); // the arm failed
      // `mirror_alarm` is cleared, so a later arm is not skipped as already set.
      expect(state.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'mirror_alarm'").toArray()).toEqual([]);
      dir.kinds(); // the next request checks again
      await settle();
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    expect(seen.failures).toBe(2);
    expect(seen.unhandled).toEqual([]);
    expect(seen.logged).toEqual([expect.stringMatching(/bucket 11 could not set its legacy mirror's alarm; its next request checks again/)]);
    await drain(11);
    expect(await legacyRow(name!)).not.toBeNull();
  });

  it("legacyMirror answers per row: a name this version refuses is skipped and reported, the rest applied", async () => {
    const [good] = names("perrow", 1);
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: "nocolon", registeredAt: 1 }, { shard: good!, registeredAt: 7 }] })).toEqual({ ok: true, state: "applied", applied: 1, skipped: ["nocolon"] });
    expect(await legacyRow(good!)).toBe(7);
  });

  it("a malformed name is not mirrored: its canonical form never reaches the legacy table (§2)", async () => {
    const mal = "mal:a\uD800b";
    const b = bucketOf(mal, N);
    expect(await bucket(b).dirRegister({ ...L, b, shard: mal })).toMatchObject({ ok: true });
    expect(await runInDurableObject(bucket(b), (_i: Shard, state) => (state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_ember_dir_mirror'").toArray().length ? state.storage.sql.exec("SELECT key FROM _ember_dir_mirror WHERE kind = 'mal'").toArray() : []))).toEqual([]);
    await drain(b);
    expect(await rowsOf(gm(), "SELECT shard FROM _ember_shard_directory WHERE kind = 'mal'")).toEqual([]);
  });
});

describe("the copy cursor (Mira's two claims) and a rollback", () => {
  beforeAll(copied);
  const oldCodeWrites = (shard: string, at = 3) =>
    runInDurableObject(gm(), (_i: Shard, state) => void state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, ?, ?, ?)", shard, shard.slice(0, shard.indexOf(":")), shard.slice(shard.indexOf(":") + 1), at));
  const copyStatus = async () => (await getJson("/api/_ember/shards/migration")).copy as { cursor: number; maxRowid: number; batchEnd: number | null };

  it("a mirror write moves the cursor only while it is at max(rowid), and only over the rows it inserted: an uncopied row is never passed", async () => {
    const start = await copyStatus();
    expect(start.cursor).toBe(start.maxRowid);
    const [old] = names("cur", 1);
    await oldCodeWrites(old!); // a tail row (old code): max(rowid) moves, the cursor does not
    const [m1, m2] = names("cur", 2);
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: m1!, registeredAt: 1 }] })).toMatchObject({ applied: 1 });
    const mid = await copyStatus();
    expect(mid.cursor).toBe(start.cursor); // not at max: unchanged, the tail is still ahead of it
    expect(mid.maxRowid).toBe(start.maxRowid + 2);
    // The tail copy brings the old row in; then, at max, a mirror write moves the cursor to its own row.
    await evictDurableObject(gm());
    await gm().dirMigrationStatus();
    // Polled on the cursor (persisted after the bucket's import commits), not on the bucket row (CodeRabbit r4832167800).
    for (let n = 0; n < 50; n++) {
      const st = await copyStatus();
      if (st.cursor === st.maxRowid && (await bucketRow(old!))) break;
      await runDurableObjectAlarm(gm());
    }
    expect(await bucketRow(old!)).toMatchObject({ origin: "legacy" });
    const copied = await copyStatus();
    expect(copied.cursor).toBe(copied.maxRowid);
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: m2!, registeredAt: 1 }] })).toMatchObject({ applied: 1 });
    const end = await copyStatus();
    expect(end).toMatchObject({ cursor: copied.maxRowid + 1, maxRowid: copied.maxRowid + 1 });
  });

  it("a batch that fails after its first bucket group resumes after it: dir_copy_done skips only groups already imported", async () => {
    // Old code's tail spread over several buckets, one batch.
    const rows = names("resume", 12);
    for (const r of rows) await oldCodeWrites(r!);
    const buckets = [...new Set(rows.map((r) => bucketOf(r, N)))].sort((a, b) => a - b);
    expect(buckets.length).toBeGreaterThan(2);
    const second = buckets[1]!;
    const seen: Array<{ done: string | null; failed: boolean }> = [];
    let failed = false;
    const proto = LegacyCatalog.prototype as unknown as { tick(this: LegacyInner): Promise<void> };
    const realTick = proto.tick;
    proto.tick = async function (this: LegacyInner) {
      const host = this.host;
      const real = host.bucket;
      host.bucket = (b) => {
        const s = real(b);
        return {
          dirImport: async (a) => {
            if (!failed && b === second) {
              failed = true;
              throw new Error("bucket unreachable mid-batch");
            }
            return s.dirImport(a);
          },
          dirRegister: (a) => s.dirRegister(a),
          dirGet: (a) => s.dirGet(a),
        };
      };
      try {
        await realTick.call(this);
      } finally {
        host.bucket = real;
        seen.push({ done: host.getMeta("dir_copy_done"), failed });
      }
    };
    try {
      await evictDurableObject(gm());
      await gm().dirMigrationStatus();
      // The failure backs off (1 s, then doubling): the alarm is retried until the backoff has passed.
      for (let n = 0; n < 100 && !(await Promise.all(rows.map(bucketRow))).every(Boolean); n++) {
        await runDurableObjectAlarm(gm());
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      proto.tick = realTick;
    }
    expect(failed).toBe(true);
    // The failed invocation left the first group recorded as done; the retry imported the rest.
    expect(seen.some((x) => x.failed && x.done === String(buckets[0]))).toBe(true);
    for (const r of rows) expect(await bucketRow(r), r).toMatchObject({ origin: "legacy", registeredAt: 3 });
    const st = await copyStatus();
    expect(st).toMatchObject({ batchEnd: null });
    expect(st.cursor).toBe(st.maxRowid);
  });

  it("a rollback to pre-bucket code: the queued registrations miss the legacy table until the roll forward, old code's rows come in by the tail copy", async () => {
    const [queued] = names("rb", 1, 13);
    expect(await bucket(13).dirRegister({ ...L, b: 13, shard: queued! })).toMatchObject({ ok: true });
    // Rolled back: global:main has no legacyMirror (the bucket's call throws) and writes its legacy rows itself.
    const proto = (await import("../src/shard.ts")).Shard.prototype as unknown as { legacyMirror: unknown };
    const real = proto.legacyMirror;
    proto.legacyMirror = undefined;
    try {
      const st = await drain(13);
      expect(st.queued).toBeGreaterThan(0); // kept, backing off
      expect(st.retryAt).not.toBeNull();
      expect(await legacyRow(queued!)).toBeNull();
    } finally {
      proto.legacyMirror = real;
    }
    const [byOld] = names("rb", 1);
    await oldCodeWrites(byOld!);
    // Rolled forward: the boot's tail copy and the bucket's next batch.
    await evictDurableObject(gm());
    await gm().dirMigrationStatus();
    for (let n = 0; n < 50 && !(await bucketRow(byOld!)); n++) await runDurableObjectAlarm(gm());
    expect(await bucketRow(byOld!)).toMatchObject({ origin: "legacy" });
    expect(await drain(13)).toMatchObject({ queued: 0, stopped: null });
    expect(await legacyRow(queued!)).not.toBeNull();
  });
});

describe("the quarantine's exits (P1)", () => {
  beforeAll(quarantined);
  it("the daily re-check is scheduled and pages every entry: a name valid now and back in its bucket leaves", async () => {
    // Entries a stricter older rule quarantined (valid now): 34 re-registered, 6 not.
    const back = names("requar", 34);
    const away = names("stays", 6);
    await runInDurableObject(gm(), (_i: Shard, state) => {
      for (const [k, s] of [...back, ...away].entries()) state.storage.sql.exec("INSERT INTO _ember_dir_quarantine (shard, row_id, registered_at, at) VALUES (?, ?, 1, 1)", s, 1_000_000 + k);
      state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('dir_quarantine_check', 'dir_quarantine_after')");
    });
    for (const s of back) {
      const b = bucketOf(s, N);
      expect(await bucket(b).dirRegister({ ...L, b, shard: s })).toMatchObject({ ok: true });
    }
    // The boot schedules the re-check (the quarantine is not empty), 32 entries per invocation.
    await evictDurableObject(gm());
    await gm().dirMigrationStatus();
    const left = async () => ((await getJson("/api/_ember/shards/quarantine")) as { entries: Array<{ shard: string }> }).entries.map((e) => e.shard);
    for (let n = 0; n < 20 && (await left()).some((s) => back.includes(s)); n++) await runDurableObjectAlarm(gm());
    const now = await left();
    expect(now.filter((s) => back.includes(s))).toEqual([]);
    expect(away.every((s) => now.includes(s))).toBe(true);
    const q = (await getJson("/api/_ember/shards/quarantine")) as { drops: Array<{ shard: string; reason: string }> };
    expect(q.drops.filter((d) => d.reason === "re-registered").length).toBeGreaterThan(0);
    // The next one is a day out, and armed.
    const due = Number(await gmMeta("dir_quarantine_check"));
    expect(due).toBeGreaterThan(Date.now() + 86_000_000);
    expect(await gmMeta("dir_quarantine_after")).toBeNull();
    const alarm = await runInDurableObject(gm(), (_i: Shard, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(due);
  });

  it("an entry whose name holds a lone surrogate leaves by re-registration: the re-check reads the stored bytes", async () => {
    // Read back as text, the name is three U+FFFD: another key, in another bucket here, where it is never found.
    const asText = (s: string) => s.replace("\uD800", "\uFFFD\uFFFD\uFFFD");
    let lsq = "";
    do lsq = `lsq:${crypto.randomUUID().slice(0, 8)}\uD800b`;
    while (bucketOf(asText(lsq), N) === bucketOf(lsq, N));
    await runInDurableObject(gm(), (_i: Shard, state) => {
      state.storage.sql.exec("INSERT INTO _ember_dir_quarantine (shard, row_id, registered_at, at) VALUES (?, 3000000, 1, 1)", lsq);
      state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('dir_quarantine_check', 'dir_quarantine_after')");
    });
    const b = bucketOf(lsq, N);
    expect(await bucket(b).dirRegister({ ...L, b, shard: lsq })).toMatchObject({ ok: true });
    await evictDurableObject(gm());
    await gm().dirMigrationStatus();
    const there = async () => (await rowsOf(gm(), "SELECT 1 FROM _ember_dir_quarantine WHERE row_id = 3000000")).length > 0;
    for (let n = 0; n < 20 && (await there()); n++) await runDurableObjectAlarm(gm());
    expect(await there()).toBe(false);
    // The drop keeps the stored bytes and its reason.
    const drop = await rowsOf(gm(), "SELECT CAST(shard AS BLOB) AS raw, reason FROM _ember_dir_quarantine_drops WHERE reason = 're-registered' ORDER BY id DESC LIMIT 1");
    expect(new Uint8Array(drop[0]!.raw as ArrayBuffer)).toEqual(new Uint8Array([...new TextEncoder().encode(lsq.slice(0, -2)), 0xed, 0xa0, 0x80, 0x62]));
  });

  it("an entry whose name holds a lone surrogate is really dropped (matched by row_id, not by the name read back)", async () => {
    await runInDurableObject(gm(), (_i: Shard, state) => void state.storage.sql.exec("INSERT INTO _ember_dir_quarantine (shard, row_id, registered_at, at) VALUES (?, 2000000, 1, 1)", "x:a\uD800 b"));
    const listed = "x:a��� b";
    const before = (await getJson("/api/_ember/shards/quarantine")) as { entries: Array<{ shard: string }> };
    expect(before.entries.map((e) => e.shard)).toContain(listed);
    const r = (await getJson("/api/_ember/shards/quarantine", { method: "POST", body: JSON.stringify({ drop: [listed], caller: "x".repeat(500) }) })) as { dropped: string[]; entries: Array<{ shard: string }>; drops: Array<{ caller: string }> };
    expect(r.dropped).toEqual([listed]);
    expect(r.entries.map((e) => e.shard)).not.toContain(listed);
    expect(await rowsOf(gm(), "SELECT 1 FROM _ember_dir_quarantine WHERE row_id = 2000000")).toEqual([]);
    expect(r.drops.at(-1)!.caller).toHaveLength(200);
  });

  it("GET pages the entries (after, limit, next)", async () => {
    const all = ((await getJson("/api/_ember/shards/quarantine")) as { entries: Array<{ rowId: number }> }).entries;
    expect(all.length).toBeGreaterThan(2);
    const p1 = (await getJson("/api/_ember/shards/quarantine?limit=2")) as { entries: Array<{ rowId: number }>; next: number | null };
    expect(p1.entries).toEqual(all.slice(0, 2));
    expect(p1.next).toBe(all[1]!.rowId);
    const p2 = (await getJson(`/api/_ember/shards/quarantine?after=${p1.next}&limit=1000`)) as { entries: Array<{ rowId: number }>; next: number | null };
    expect(p2.entries).toEqual(all.slice(2));
    expect(p2.next).toBeNull();
  });
});

describe("the freeze (catalog §9.2, V5, DD7, EE15, FF4)", () => {
  beforeAll(copied);
  /** Holds the root's ack of a proposed freeze (a plain flag: a promise cannot be settled across objects). */
  const hold = { on: false };
  const rootDown = (i: Shard) => {
    legacyOf(i).host.dirLegacy = async () => {
      throw new Error("the directory root is unreachable");
    };
  };

  it("at the threshold with the root unreachable: Unavailable, nothing applied, nothing frozen", async () => {
    dirTest.freezeBytes = 1;
    const [name] = names("down", 1);
    await runInDurableObject(gm(), (i: Shard) => rootDown(i));
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: name!, registeredAt: 1 }] })).toMatchObject({ ok: false, code: "Unavailable", reason: "directory" });
    await runInDurableObject(gm(), async (i: Shard) => void (await legacyOf(i).inflight));
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: name!, registeredAt: 1 }] })).toMatchObject({ ok: false, code: "Unavailable" });
    expect(await legacyRow(name!)).toBeNull();
    expect(await gmMeta("dir_frozen_at")).toBeNull();
    expect((await root().dirRootStatus()) as object).not.toHaveProperty("legacyFrozenAt");
    // The freeze it proposed is pending (persisted before the send) and the root never merged it: cleared, or the next
    // boot's repair would send it to the real root before the next test holds it (CodeRabbit r4832167830).
    await runInDurableObject(gm(), (i: Shard) => inner(i).deleteMeta("dir_root_pending"));
    await evictDurableObject(gm()); // the real stubs again
  });

  it("the batch that finds the threshold starts the freeze root-first and gets Unavailable; the next one gets `frozen`", async () => {
    // A clean start: no proposal pending from an earlier test, which the boot's repair would send first.
    expect(await gmMeta("dir_root_pending")).toBeNull();
    dirTest.freezeBytes = 1;
    const [name] = names("frz", 1, 9);
    expect(await bucket(9).dirRegister({ ...L, b: 9, shard: name! })).toMatchObject({ ok: true });
    // The round trip (EE15): the root's ack is held, so the bucket's batch meets the freeze in flight.
    hold.on = true;
    await runInDurableObject(gm(), (i: Shard) => {
      const host = legacyOf(i).host;
      const real = host.dirLegacy;
      host.dirLegacy = async (a) => {
        while (a.frozenAt !== undefined && hold.on) await new Promise((r) => setTimeout(r, 5));
        return real(a);
      };
    });
    const first = await drain(9);
    expect(first).toMatchObject({ stopped: null, frozenAt: null });
    expect(first.queued).toBeGreaterThan(0); // kept, backing off
    expect(first.retryAt).not.toBeNull();
    // A forward meanwhile skips its synchronous legacy write (the bucket's queue holds it, m5).
    const [fwd] = names("frzfwd", 1, 9);
    expect(await register(fwd!)).not.toBeNull();
    expect(await legacyRow(fwd!)).toBeNull();
    hold.on = false;
    await runInDurableObject(gm(), async (i: Shard) => void (await legacyOf(i).inflight));
    const frozenAt = Number(await gmMeta("dir_frozen_at"));
    expect(frozenAt).toBeGreaterThan(0);
    // Recorded in the root first (DD7), and reported from there.
    expect(await root().dirRootStatus()).toMatchObject({ ok: true, legacyFrozenAt: frozenAt });
    expect(await getJson("/api/_ember/shards/migration")).toMatchObject({ legacyFrozenAt: frozenAt, globalMain: { legacyFrozenAt: frozenAt } });
    // The bucket's next call: `frozen` with the time, persisted as mirror_frozen_at; the queue goes, and stays empty.
    expect(await drain(9)).toEqual({ queued: 0, stopped: "frozen", frozenAt, retryAt: null });
    expect(await legacyRow(name!)).toBeNull();
    const [after] = names("frz2", 1, 9);
    expect(await bucket(9).dirRegister({ ...L, b: 9, shard: after! })).toMatchObject({ ok: true });
    expect(await rowsOf(bucket(9), "SELECT key FROM _ember_dir_mirror")).toEqual([]);
    // Frozen: a forward writes no legacy row.
    const [late] = names("frz3", 1);
    expect(await register(late!)).not.toBeNull();
    expect(await bucketRow(late!)).toMatchObject({ origin: "shard" });
    expect(await legacyRow(late!)).toBeNull();
  });

  it("read back (DD7): a global:main whose meta lost the freeze (a restore) re-learns it from the root; unread + root down = Unavailable", async () => {
    await frozen();
    const frozenAt = Number(await gmMeta("dir_frozen_at"));
    await runInDurableObject(gm(), (i: Shard) => inner(i).deleteMeta("dir_frozen_at"));
    await evictDurableObject(gm());
    // Unread in this boot and the root unreachable: Unavailable (FF4), not applied.
    await runInDurableObject(gm(), (i: Shard) => rootDown(i));
    const [name] = names("unread", 1);
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: name!, registeredAt: 1 }] })).toMatchObject({ ok: false, code: "Unavailable" });
    expect(await legacyRow(name!)).toBeNull();
    await evictDurableObject(gm());
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [{ shard: name!, registeredAt: 1 }] })).toEqual({ ok: true, state: "frozen", legacyFrozenAt: frozenAt });
    expect(Number(await gmMeta("dir_frozen_at"))).toBe(frozenAt);
    expect(await legacyRow(name!)).toBeNull();
    // Once global:main's own meta records it, `frozen` holds whatever the root does.
    await runInDurableObject(gm(), (i: Shard) => rootDown(i));
    expect(await gm().legacyMirror({ p: DIR_PROTOCOL, rows: [] })).toEqual({ ok: true, state: "frozen", legacyFrozenAt: frozenAt });
    await evictDurableObject(gm());
  });
});

describe("global:main's write checks run in the write's own synchronous section (CodeRabbit r4832167711, r4832167862, r4832167731)", () => {
  /**
   * A LegacyCatalog of its own, inside a fresh scratch object (its real SQLite holds the legacy table; meta in memory),
   * with a scripted root: nothing here touches this file's root or global:main, so each test runs alone.
   */
  async function scratch<T>(
    o: { phase: LegacyPhase; rootLegacy: LegacyPhase; sizeFromRows?: boolean; busy?: () => boolean },
    fn: (c: { legacy: LegacyCatalog; release: () => void; reads: () => number; rows: () => string[]; settle: () => Promise<void> }) => Promise<T>,
  ): Promise<T> {
    return runInDurableObject(byName(`scratch:${crypto.randomUUID().slice(0, 8)}`), async (i: Shard, state) => {
      const meta = new Map<string, string>([
        ["dir_legacy", o.phase],
        ["dir_record", JSON.stringify(REC)],
      ]);
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      let reads = 0;
      const bg: Array<Promise<unknown>> = [];
      const rows = () =>
        state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_ember_shard_directory'").toArray().length
          ? state.storage.sql.exec("SELECT shard FROM _ember_shard_directory ORDER BY rowid").toArray().map((r) => String(r.shard))
          : [];
      const host: LegacyHost = {
        db: inner(i).driver as unknown as LegacyHost["db"],
        getMeta: (k) => meta.get(k) ?? null,
        setMeta: (k, v) => void meta.set(k, v),
        deleteMeta: (k) => void meta.delete(k),
        // With `sizeFromRows`, the cap (freezeBytes = 1) is reached once the legacy table holds a row.
        databaseSize: () => (o.sizeFromRows ? rows().length : 0),
        dirLegacy: async (a) => {
          reads++;
          await held;
          return { ok: true, p: DIR_PROTOCOL, legacy: legacyRankOf(a.legacy) > legacyRankOf(o.rootLegacy) ? a.legacy! : o.rootLegacy, legacyFrozenAt: a.frozenAt ?? null, record: REC, dirDoId: "root" };
        },
        bucket: () => {
          throw new Error("no bucket call expected");
        },
        wake: () => {},
        background: (p) => void bg.push(p),
        rootStart: async () => ({ ok: true, restores: 0, restoresLost: false }),
        adopt: async (a) => ({ ok: true, record: a.record }),
        restoreBusy: o.busy ?? (() => false),
        hasRegistry: true,
        restoreTraces: () => false,
      };
      const settle = async () => {
        for (let n = 0; n < 5; n++) await Promise.all(bg.splice(0));
      };
      return fn({ legacy: new LegacyCatalog(host), release, reads: () => reads, rows, settle });
    });
  }
  const PHASES: LegacyPhase[] = ["global", "copying", "copied", "retired"];
  const legacyRankOf = (p: LegacyPhase | undefined) => (p === undefined ? -1 : PHASES.indexOf(p));
  const targets = () => ({ registered: true, snapshot: false });

  it("a restore of global:main reserved while a mirror batch awaits the freeze read: the batch is refused and writes nothing (CodeRabbit r4838031011)", async () => {
    let busy = false;
    const seen = await scratch({ phase: "copied", rootLegacy: "copied", busy: () => busy }, async ({ legacy, release, rows }) => {
      // The batch passed `legacyMirror`'s entry check and waits on this boot's freeze read; the restore reserves now.
      const ans = legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: "rst:1", registeredAt: 1 }] });
      busy = true;
      release();
      const during = await ans;
      const rowsDuring = rows().length;
      // Once the restore is done the bucket's retry writes it.
      busy = false;
      const after = await legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: "rst:1", registeredAt: 1 }] });
      return { during, rowsDuring, after, rows: rows() };
    });
    expect(seen.during).toMatchObject({ ok: false, code: "Unavailable", reason: "directory" });
    expect(seen.rowsDuring).toBe(0);
    expect(seen.after).toMatchObject({ ok: true, state: "applied" });
    expect(seen.rows).toEqual(["rst:1"]);
  });

  it("a mirror batch whose freeze read commits `retired` is answered `retired` and writes nothing", async () => {
    const seen = await scratch({ phase: "copied", rootLegacy: "retired" }, async ({ legacy, release, rows }) => {
      const ans = legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: "ret:1", registeredAt: 1 }] });
      release();
      return { ans: await ans, phase: legacy.phase, rows: rows() };
    });
    expect(seen).toEqual({ ans: { ok: true, state: "retired" }, phase: "retired", rows: [] });
  });

  it("`retired` sent and its answer lost (pending): a mirror batch gets Unavailable and a registration writes no row until the repair commits it", async () => {
    const seen = await scratch({ phase: "copied", rootLegacy: "copied" }, async ({ legacy, release, rows }) => {
      release();
      // The freeze read of this instance, then a `retired` proposal the root merges and whose answer is lost.
      expect(await legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: "pend:0", registeredAt: 1 }] })).toMatchObject({ ok: true, state: "applied" });
      const inner = legacy as unknown as { rootFirst(p: { legacy?: LegacyPhase }): Promise<boolean>; tick(): Promise<void>; host: LegacyHost };
      const real = inner.host.dirLegacy;
      inner.host.dirLegacy = async (a) => {
        await real(a);
        throw new Error("the answer was lost");
      };
      expect(await inner.rootFirst({ legacy: "retired" })).toBe(false);
      // The root the proposal reached: from now on it answers `retired` (the scratch root merges what it is sent).
      const sent: Array<LegacyPhase | undefined> = [];
      inner.host.dirLegacy = async (a) => {
        sent.push(a.legacy);
        const r = await real(a);
        return r.ok ? { ...r, legacy: legacyRankOf(r.legacy) < legacyRankOf("retired") ? "retired" : r.legacy } : r;
      };
      const pending = inner.host.getMeta("dir_root_pending");
      const mirrored = await legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: "pend:1", registeredAt: 1 }] });
      const registered = await legacy.register("pend:2", { registeredAt: 5 }, targets);
      const before = { mirrored, registered, phase: legacy.phase, rows: rows(), pending };
      // The repair (the alarm's tick) sends the pending `retired` again and commits it; then the mirror is told `retired`.
      await inner.tick();
      const after = { sent, phase: legacy.phase, pending: inner.host.getMeta("dir_root_pending"), next: await legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: "pend:3", registeredAt: 1 }] }), rows: rows() };
      return { before, after };
    });
    expect(seen.before).toMatchObject({ mirrored: { ok: false, code: "Unavailable" }, registered: { registered: false }, phase: "copied", rows: ["pend:0"] });
    expect(JSON.parse(String(seen.before.pending))).toMatchObject({ legacy: "retired" });
    expect(seen.after).toMatchObject({ phase: "retired", pending: null, next: { ok: true, state: "retired" }, rows: ["pend:0"] });
    expect(seen.after.sent).toContain("retired");
  });

  it("a freeze sent and its answer lost (pending), the size back under the cap: a mirror batch gets Unavailable until the repair commits the freeze, then `frozen` (CodeRabbit r4833585821)", async () => {
    const T = 1_790_000_000_000;
    const seen = await scratch({ phase: "copied", rootLegacy: "copied" }, async ({ legacy, release, rows }) => {
      release();
      expect(await legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: "pfz:0", registeredAt: 1 }] })).toMatchObject({ ok: true, state: "applied" });
      const inner = legacy as unknown as { rootFirst(p: { frozenAt?: number }): Promise<boolean>; tick(): Promise<void>; host: LegacyHost };
      const real = inner.host.dirLegacy;
      inner.host.dirLegacy = async (a) => {
        await real(a);
        throw new Error("the answer was lost");
      };
      // The freeze the cap started, merged by the root, its answer lost. The size reads 0 (under the cap) from here on.
      expect(await inner.rootFirst({ frozenAt: T })).toBe(false);
      // The root the proposal reached holds the freeze from now on.
      inner.host.dirLegacy = async (a) => {
        const r = await real(a);
        return r.ok ? { ...r, legacyFrozenAt: T } : r;
      };
      const pending = inner.host.getMeta("dir_root_pending");
      const refused = await legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: "pfz:1", registeredAt: 1 }] });
      await inner.tick();
      const after = await legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: "pfz:2", registeredAt: 1 }] });
      return { pending, refused, after, cleared: inner.host.getMeta("dir_root_pending"), rows: rows() };
    });
    expect(JSON.parse(String(seen.pending))).toMatchObject({ frozenAt: T });
    expect(seen).toMatchObject({ refused: { ok: false, code: "Unavailable" }, after: { ok: true, state: "frozen", legacyFrozenAt: T }, cleared: null, rows: ["pfz:0"] });
  });

  it("a registration whose freeze read commits `retired` writes no legacy row", async () => {
    const seen = await scratch({ phase: "copied", rootLegacy: "retired" }, async ({ legacy, release, rows }) => {
      const r = legacy.register("ret:2", { registeredAt: 5 }, targets);
      release();
      return { r: await r, phase: legacy.phase, rows: rows() };
    });
    expect(seen).toEqual({ r: { registered: false, snapshot: false }, phase: "retired", rows: [] });
  });

  it("registrations waiting on one freeze read: only the first write is under the cap, the next ones skip theirs and start the freeze", async () => {
    dirTest.freezeBytes = 1;
    const seen = await scratch({ phase: "copied", rootLegacy: "copied", sizeFromRows: true }, async ({ legacy, release, reads, rows, settle }) => {
      const rs = ["cap:1", "cap:2", "cap:3"].map((s) => legacy.register(s, { registeredAt: 5 }, targets));
      release();
      const out = await Promise.all(rs);
      await settle();
      return { registered: out.map((r) => r?.registered), rows: rows(), reads: reads() };
    });
    // One row: the cap is reached by the batch that crossed it (§9.2), never by a write that began past it.
    expect(seen.rows).toEqual(["cap:1"]);
    expect(seen.registered).toEqual([true, false, false]);
    expect(seen.reads).toBe(2); // the shared freeze read, then the freeze's root round trip
  });

  it("a mirror batch never joins a freeze read in flight: the next batch gets Unavailable, so only the first is applied (exact before this round too)", async () => {
    dirTest.freezeBytes = 1;
    const seen = await scratch({ phase: "copied", rootLegacy: "copied", sizeFromRows: true }, async ({ legacy, release, rows, settle }) => {
      const as = ["capm:1", "capm:2"].map((s) => legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: s, registeredAt: 1 }] }));
      release();
      const out = await Promise.all(as);
      await settle();
      return { out: out.map((a) => (a.ok ? a.state : a.code)), rows: rows() };
    });
    expect(seen).toEqual({ out: ["applied", "Unavailable"], rows: ["capm:1"] });
  });

  it("a mirror batch skips `global:main` (never in the catalog) and applies the rest", async () => {
    const seen = await scratch({ phase: "copied", rootLegacy: "copied" }, async ({ legacy, release, rows }) => {
      release();
      const ans = await legacy.mirror({ p: DIR_PROTOCOL, rows: [{ shard: "global:main", registeredAt: 1 }, { shard: "rest:1", registeredAt: 2 }] });
      return { ans, rows: rows() };
    });
    expect(seen).toEqual({ ans: { ok: true, state: "applied", applied: 1, skipped: ["global:main"] }, rows: ["rest:1"] });
  });

  it("a registration of `global:main` itself stays today's no-op: no legacy row, in `global` and from `copying` on (CodeRabbit r4833492325)", async () => {
    for (const phase of ["global", "copied"] as const) {
      const seen = await scratch({ phase, rootLegacy: phase }, async ({ legacy, release, rows }) => {
        release();
        let called = false;
        const out = await legacy.register("global:main", { registeredAt: 5 }, () => {
          called = true;
          return { registered: true, snapshot: false };
        });
        return { out, called, rows: rows() };
      });
      expect(seen, phase).toEqual({ out: undefined, called: false, rows: [] });
    }
    // Through the real object: the direct call with a dual-write time writes no legacy row for the reserved name.
    await adopted();
    await gm().registerShard("global:main", { dir: { registeredAt: 5 } });
    expect(await legacyRow("global:main")).toBeNull();
  });
});
