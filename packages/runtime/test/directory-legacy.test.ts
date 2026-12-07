// The bucketed shard catalog, slice 2 (#218, docs/design/catalog.md §5, §9.2, §13): under the test flag (Vitest's
// `define`, vitest.config.ts) the dual write (bucket, then global:main, the gate needing both), global:main's legacy
// copy (rowid cursor, ≤ 32 RPCs per invocation, quarantine, `malformed`, eviction between its awaits), the mirror
// (forwards queued too, `applied`/`retired`/`frozen`/`Unavailable`, the EE4 upsert, the freeze recorded root-first and
// read back, crash between the mirror's awaits), the forward's synchronous legacy write, and the admin endpoints,
// first as a `global` environment sees them.
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { bucketOf, DIR_PROTOCOL, type DirLayoutRecord } from "@freecorps/ember-server";
import { DIR_TEST_FLAG, dirTest, type DirBucket, type LegacyMirrorAnswer, type LegacyMirrorArgs } from "../src/directory.ts";
import { LegacyCatalog, type LegacyHost } from "../src/directory-legacy.ts";
import { BROADCAST_DDL } from "../src/replicated.ts";
import type { Shard } from "../src/shard.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-2" };
const SECRET = `buckets:${N}:${REC.incarnation}:60`;
const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation };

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
  registerInBucket(name: string): Promise<unknown>;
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

/** Registers the app shard `name` (its boot's background registration replaced by this awaited one). */
async function register(name: string): Promise<string | null> {
  return runInDurableObject(byName(name), async (i: Shard) => {
    inner(i).setShardName(name);
    await inner(i).registerInCatalog(false);
    return inner(i).getMeta("catalog_registered");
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
    expect(await getJson("/api/_ember/shards/quarantine")).toEqual({ ok: true, entries: [], drops: [], dropped: [] });
    expect(await getJson("/api/_ember/shards/quarantine", { method: "POST", body: JSON.stringify({ drop: "all", caller: "test" }) })).toEqual({ ok: true, entries: [], drops: [], dropped: [] });
    expect((await call("/api/_ember/shards/quarantine", { method: "POST", body: JSON.stringify({ drop: 3 }) })).status).toBe(400);
    expect((await call("/api/_ember/shards/migration", { method: "POST" })).status).toBe(405);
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
  it("adopts the layout in the root (the copy's and the buckets' precondition)", async () => {
    expect(await root().adopt({ record: REC, fence: 2000 })).toMatchObject({ ok: true, record: REC });
    const m = await getJson("/api/_ember/shards/migration");
    expect(m).toMatchObject({ layout: "buckets", n: N, incarnation: REC.incarnation, root: "decided", legacy: "global" });
  });

  it("with the layout: the bucket first, then global:main with the bucket's time; the gate opens only after both", async () => {
    dirTest.layout = SECRET;
    const [name] = names("dual", 1);
    await runInDurableObject(gm(), (g: Shard) => void (inner(g).catalogMoved = true));
    await runInDurableObject(byName(name!), async (i: Shard) => {
      const s = inner(i);
      s.hasE2eeTablesMemo = true;
      s.setShardName(name!);
      // global:main refuses (a stand-in for any failure after the bucket's commit): the bucket row exists, the gate stays shut.
      await s.registerInCatalog(false);
      expect(s.getMeta("catalog_registered")).toBeNull();
      expect(s.getMeta("dir_registered")).not.toBeNull();
    });
    const row = await bucketRow(name!);
    expect(row).toMatchObject({ shard: name, origin: "shard", malformed: false });
    expect(await legacyRow(name!)).toBeNull();
    // A mutation waits for the catalog: it is refused while global:main refuses.
    const res = await SELF.fetch("http://ember/api/mutation", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "messages:send", args: { channel: "c", body: "x" }, shard: name }) });
    expect(await res.text()).toMatch(/Unavailable|not in global:main's shard catalog/);
    // global:main back: the next registration writes its legacy row with the bucket's time (the bucket is not called again).
    await runInDurableObject(gm(), (g: Shard) => void (inner(g).catalogMoved = false));
    expect(await register(name!)).not.toBeNull();
    expect(await legacyRow(name!)).toBe(row!.registeredAt);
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
});

describe("the legacy copy (catalog §9.2)", () => {
  const COPY_ROWS = 300;
  let valid: string[] = [];
  const invalid = ["nocolon", "bad name:x", "1digit:x"];
  const astral = "astral:a\uD800b"; // a lone surrogate: valid, not well formed

  it("copies every legacy row by rowid, ≤ copyRpcs RPCs per invocation, across evictions, quarantining what the catalog cannot hold", async () => {
    valid = names("legacy", COPY_ROWS);
    // Legacy rows as old code wrote them (one invalid name per kind of reason, and one not well formed).
    await runInDurableObject(gm(), (i: Shard, state) => {
      for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
      const at = 1_700_000_000_000;
      for (const [k, s] of [...valid, astral, ...invalid].entries()) {
        const colon = s.indexOf(":");
        state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, ?, ?, ?)", s, colon < 0 ? s : s.slice(0, colon), s.slice(colon + 1), at + k);
      }
      void i;
    });
    dirTest.copyBatch = 100;
    dirTest.copyRpcs = 4;
    expect(await gm().dirLegacyStart()).toEqual({ ok: true, legacy: "copying" });
    // Root-first (V2): the root knows `copying` as soon as global:main does.
    expect(await root().dirRootStatus()).toMatchObject({ ok: true, legacy: "copying" });
    // Drive the alarm (the platform runs it too: every invocation is counted, on the prototype), evicting global:main
    // every third round; count dirImport per invocation.
    const perTick: number[] = [];
    const proto = LegacyCatalog.prototype as unknown as { tick(this: LegacyInner): Promise<void> };
    const realTick = proto.tick;
    proto.tick = async function (this: LegacyInner) {
      const host = this.host;
      const real = host.bucket;
      let c = 0;
      host.bucket = (b) => {
        const s = real(b);
        return { dirImport: (a) => (c++, s.dirImport(a)), dirRegister: (a) => s.dirRegister(a), dirGet: (a) => s.dirGet(a) };
      };
      try {
        await realTick.call(this);
      } finally {
        host.bucket = real;
        perTick.push(c);
      }
    };
    try {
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
    // The dual-written row kept origin=shard (dirImport never overwrites a registration).
    const q = (await getJson("/api/_ember/shards/quarantine")) as { entries: Array<{ shard: string }> };
    expect(q.entries.map((e) => e.shard).sort()).toEqual([...invalid].sort());
    const m = await getJson("/api/_ember/shards/migration");
    expect(m).toMatchObject({ legacy: "copied", quarantined: invalid.length, globalMain: { legacy: "copied" } });
    expect((m.copy as { cursor: number; maxRowid: number; batchEnd: number | null }).cursor).toBe((m.copy as { maxRowid: number }).maxRowid);
  });

  it("the tail copy at boot (F15): a row old code wrote after the cursor comes in", async () => {
    const [late] = names("tail", 1);
    await runInDurableObject(gm(), (_i: Shard, state) => void state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, 'tail', ?, 5)", late!, late!.slice(5)));
    await evictDurableObject(gm());
    await gm().dirMigrationStatus(); // boots it: boot() wakes the copy (the platform may run that alarm first)
    for (let n = 0; n < 50 && !(await bucketRow(late!)); n++) await runDurableObjectAlarm(gm());
    expect(await bucketRow(late!)).toMatchObject({ origin: "legacy", registeredAt: 5 });
  });

  it("prune --quarantined drops entries and records each drop with its caller", async () => {
    const r = (await getJson("/api/_ember/shards/quarantine", { method: "POST", body: JSON.stringify({ drop: ["nocolon"], caller: "cli:test" }) })) as { dropped: string[]; entries: unknown[]; drops: Array<{ shard: string; reason: string; caller: string }> };
    expect(r.dropped).toEqual(["nocolon"]);
    expect(r.entries).toHaveLength(invalid.length - 1);
    expect(r.drops).toEqual([expect.objectContaining({ shard: "nocolon", reason: "pruned", caller: "cli:test" })]);
  });
});

describe("the forward and the mirror (catalog §4.2, §9.2)", () => {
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

describe("the freeze (catalog §9.2, V5, DD7, EE15, FF4)", () => {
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
    await evictDurableObject(gm()); // the real stubs again
  });

  it("the batch that finds the threshold starts the freeze root-first and gets Unavailable; the next one gets `frozen`", async () => {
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
