// The bucketed shard catalog's migration paths (#218, docs/design/catalog.md §5, §9, §13) under the test flag (the
// `catalog` project's `define`, vitest.config.ts; test/directory-shipped.test.ts checks the build without it): the
// registration with a layout (the bucket alone), `global:main`'s forward (the bucket's ack, no legacy row), `start`
// (the lossy decision and the root's adoption, writing nothing in `global:main`), the CLI-driven copy (one batch per
// call, ≤ 32 RPCs per call, `malformed`, the rows the catalog cannot hold returned and never stored), and the admin
// endpoints, first as a `global` environment sees them. Under planned downtime (D-53, D-56) `global:main` keeps no
// migration state: no phase, no mirror, no freeze, no quarantine.
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { bucketOf, DIR_PROTOCOL, type DirLayoutRecord } from "@freecorps/ember-server";
import { DIR_TEST_FLAG, dirTest, type DirBucket } from "../src/directory.ts";
import { LegacyCatalog, type CopyAnswer, type CopyArgs, type LegacyHost, type QuarantinedRow } from "../src/directory-legacy.ts";
import { BROADCAST_DDL } from "../src/replicated.ts";
import type { Shard } from "../src/shard.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-2" };
const SECRET = `buckets:${N}:${REC.incarnation}`;
const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation };
/** `start`'s arguments (admin `POST /shards/migration`). */
const START = { n: N, incarnation: REC.incarnation };

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const bucket = (b: number) => byName(`_dir:${b}`);
const root = () => byName("_dir:root");
const gm = () => byName("global:main");

const call = (path: string, init: RequestInit = {}) => SELF.fetch(`http://ember${path}`, { ...init, headers: { authorization: "Bearer admin-secret", ...(init.headers as Record<string, string> | undefined) } });
const getJson = async (path: string, init?: RequestInit) => (await call(path, init)).json() as Promise<Record<string, unknown>>;

/** The private parts of a Shard these tests drive. */
type Inner = {
  catalogMoved: boolean;
  registerInCatalog(resync: boolean): Promise<void>;
  setShardName(name: string): void;
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  legacy: LegacyCatalog;
  dir: DirBucket;
};
const inner = (i: Shard) => i as unknown as Inner;
type LegacyInner = { host: LegacyHost };

async function rowsOf(stub: DurableObjectStub<Shard>, sql: string, ...params: SqlStorageValue[]): Promise<Array<Record<string, unknown>>> {
  return runInDurableObject(stub, (_i: Shard, state) => state.storage.sql.exec(sql, ...params).toArray());
}
const legacyRow = async (shard: string) => (await rowsOf(gm(), "SELECT registered_at FROM _ember_shard_directory WHERE shard = ?", shard))[0]?.registered_at ?? null;
const bucketRow = async (shard: string) => {
  const b = bucketOf(shard, N);
  const r = await bucket(b).dirGet({ b, shard });
  return r.ok ? r.row : null;
};
/** `global:main`'s directory state: every `dir_` meta key and `_ember_dir_` table (it keeps none, D-53). */
const gmDirState = async () => [
  ...(await rowsOf(gm(), "SELECT k FROM _ember_rt_meta WHERE k LIKE 'dir_%'")).map((r) => String(r.k)),
  ...(await rowsOf(gm(), "SELECT name FROM sqlite_master WHERE name LIKE '_ember_dir_%'")).map((r) => String(r.name)),
];

/**
 * Registers the app shard `name` (its boot's background registration replaced by this awaited one): the time it
 * registered, from a bucket's ack (`dir_registered`, also a forward's) or a `global` one; null when it did not.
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

/** Legacy rows as old code wrote them (no copy of their own: a test's rows only). */
async function oldCodeWrites(rows: Array<{ shard: string; at: number }>): Promise<void> {
  await runInDurableObject(gm(), (_i: Shard, state) => {
    for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
    for (const { shard, at } of rows) {
      const colon = shard.indexOf(":");
      state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, ?, ?, ?)", shard, colon < 0 ? shard : shard.slice(0, colon), shard.slice(colon + 1), at);
    }
  });
}

/** The copy driven as the CLI drives it (§9.2): from `after` until `next` is null; every answer, in order. */
async function copyAll(after: number, between?: (n: number) => Promise<void>): Promise<Array<Extract<CopyAnswer, { ok: true }>>> {
  const out: Array<Extract<CopyAnswer, { ok: true }>> = [];
  let at: Omit<CopyArgs, "n" | "incarnation"> | null = { after };
  for (let n = 0; at !== null && n < 500; n++) {
    await between?.(n);
    const r = await gm().dirCopy({ ...START, ...at });
    if (!r.ok) throw new Error(`copy: ${r.code} ${r.message}`);
    out.push(r);
    at = r.next;
  }
  expect(at).toBeNull();
  return out;
}

/** The highest rowid of the legacy table now (the copy's starting point for rows a test adds after it). */
const maxRowid = async () => Number(((await getJson("/api/_ember/shards/migration")) as { maxRowid: number }).maxRowid);

/** The root holds REC, and global:main its legacy table (as any global:main that registered a shard does); idempotent. */
async function adopted(): Promise<void> {
  expect(await root().adopt({ record: REC })).toMatchObject({ ok: true, record: REC });
  await runInDurableObject(gm(), (_i: Shard, state) => {
    for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
  });
}

afterEach(() => {
  delete dirTest.layout;
  delete dirTest.copyBatch;
  delete dirTest.copyRpcs;
});

describe("a global environment (no layout): the always-on items only", () => {
  it("GET /shards/migration answers layout global, writes nothing; the quarantine endpoint is gone", async () => {
    expect(DIR_TEST_FLAG).toBe(true); // the define reached the modules the Worker and the DOs run
    const m = await getJson("/api/_ember/shards/migration");
    // Level 27 (slice 4b2′) adds the migration state and the legacy table's keep flag, level 29 (5a′) `losses`: none in a
    // global environment (served by both builds since slice 6b′).
    expect(m).toEqual({ ok: true, layout: "global", n: null, incarnation: null, root: "none", dirDoId: null, maxRowid: expect.any(Number), state: null, keepLegacy: false, moved: false, losses: null });
    expect((await call("/api/_ember/shards/quarantine")).status).toBe(404);
    // A POST is `start` or the copy, which needs its body (the build that ships too since slice 6b′: directory-shipped.test.ts).
    expect((await call("/api/_ember/shards/migration", { method: "POST" })).status).toBe(400);
    // Reading wrote nothing: no directory state in global:main, and the root is still "none".
    expect(await gmDirState()).toEqual([]);
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "none" });
  });

  it("a registration without a layout is today's: global:main only, no bucket, no directory meta", async () => {
    const [name] = names("plain", 1);
    expect(await register(name!)).not.toBeNull();
    expect(await legacyRow(name!)).not.toBeNull();
    expect(await runInDurableObject(byName(name!), (i: Shard) => inner(i).getMeta("dir_registered"))).toBeNull();
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "none" });
    expect(await gmDirState()).toEqual([]);
  });
});

describe("the registration with a layout and the gate (catalog §4.2, §5)", () => {
  beforeAll(adopted);

  it("adopts the layout in the root (the copy's and the buckets' precondition)", async () => {
    expect(await root().adopt({ record: REC })).toMatchObject({ ok: true, record: REC });
    const m = await getJson("/api/_ember/shards/migration");
    expect(m).toMatchObject({ layout: "buckets", n: N, incarnation: REC.incarnation, root: "decided" });
  });

  it("with the layout: the bucket alone; its ack opens the gate and persists dir_layout; global:main writes no legacy row", async () => {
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
      expect(s.getMeta("dir_legacy")).toBeNull();
    });
    const row = await bucketRow(name!);
    expect(row).toMatchObject({ shard: name, origin: "shard", malformed: false });
    expect(await legacyRow(name!)).toBeNull();
    // The persisted layout outlives the secret (§9.5): a mutation commits with no layout configured.
    delete dirTest.layout;
    const res = await SELF.fetch("http://ember/api/mutation", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "messages:send", args: { channel: "c", body: "x" }, shard: name }) });
    expect(res.status).toBe(200);
    await runInDurableObject(gm(), (g: Shard) => void (inner(g).catalogMoved = false));
    // A replica target's announcement (`dir`, §8) creates the target only: the row is the bucket's, none in the legacy table.
    expect(await gm().registerShard(name!, { dir: { registeredAt: row!.registeredAt } })).toMatchObject({ registered: false });
    expect(await legacyRow(name!)).toBeNull();
    expect(await rowsOf(bucket(bucketOf(name!, N)), "SELECT name FROM sqlite_master WHERE name = '_ember_dir_mirror'")).toEqual([]);
  });

  it("a shard on a stale layout is refused by its bucket; global:main forwards it on the environment's: the bucket's ack, no legacy row", async () => {
    dirTest.layout = SECRET;
    const [name] = names("fwd", 1);
    const ack = await runInDurableObject(byName(name!), async (i: Shard) => {
      const s = inner(i);
      s.setShardName(name!);
      // The shard persisted another incarnation (a stale ack): its bucket refuses it (the root holds REC).
      s.setMeta("dir_layout", JSON.stringify({ ...REC, incarnation: "stale-inc" }));
      await s.registerInCatalog(false);
      return { at: s.getMeta("dir_registered"), layout: s.getMeta("dir_layout") };
    });
    expect(ack.at).not.toBeNull();
    // The forward's ack names the bucket's layout, which the shard persists in place of the stale one.
    expect(JSON.parse(ack.layout!)).toEqual(REC);
    expect(await bucketRow(name!)).toMatchObject({ origin: "shard", registeredAt: Number(ack.at) });
    expect(await legacyRow(name!)).toBeNull();
  });

  it("a bucket refusal with global:main on the same stale layout: the forward is refused too, nothing registers", async () => {
    dirTest.layout = `buckets:${N}:other-inc`;
    const [name] = names("refused", 1);
    expect(await register(name!)).toBeNull();
    expect(await bucketRow(name!)).toBeNull();
    expect(await legacyRow(name!)).toBeNull();
    // The forward's own refusal, through the real object: Unavailable (`directory`), nothing written.
    // Settled with `.then`, not `expect().rejects`: a property read on the RPC promise pipelines a call that rejects too.
    expect(await gm().registerShard(name!).then(() => null, (e: unknown) => String(e))).toMatch(/could not forward/);
    expect(await legacyRow(name!)).toBeNull();
  });

  it("a registration of `global:main` itself stays today's no-op, with or without a layout (CodeRabbit r4833492325)", async () => {
    for (const layout of [undefined, SECRET]) {
      dirTest.layout = layout;
      await gm().registerShard("global:main", { dir: { registeredAt: 5 } });
      await gm().registerShard("global:main");
      expect(await legacyRow("global:main"), String(layout)).toBeNull();
    }
    expect(await bucketRow("global:main")).toBeNull();
  });

  it("the root's refusal is answered as the bucket's own object (no RPC disposer carried over): the bucket evicts at once", async () => {
    // An RPC result carries the RPC layer's disposer (a non-enumerable Symbol.dispose). Returned as is from the bucket's
    // own RPC, it kept the bucket's request open until its caller disposed or collected the answer: until then the
    // bucket could neither be evicted nor hibernate (an eviction here waited for the caller's GC, up to workerd's 30 s).
    expect(await root().adopt({ record: REC })).toMatchObject({ ok: true }); // the root holds REC (as above)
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

describe("`start` (§9.1 step 2)", () => {
  beforeAll(adopted);

  it("through global:main and the admin endpoint: the lossy decision and the root's record; global:main writes only the root's identity", async () => {
    expect(await gm().dirStart(START)).toEqual({ ok: true, lossy: expect.any(Boolean), record: REC });
    const res = await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify({ start: true, cli: 32, ...START }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, lossy: expect.any(Boolean), record: REC });
    // Another layout than the root's is refused (I7): bad_request.
    const other = await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify({ start: true, cli: 32, n: N, incarnation: "another" }) });
    expect(other.status).toBe(400);
    expect(await other.json()).toMatchObject({ ok: false, error: { code: "bad_request" } });
    for (const body of [{ start: true, cli: 32, n: N }, { start: true, cli: 32, copy: true, ...START }, { start: false, ...START }]) {
      expect((await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify(body) })).status, JSON.stringify(body)).toBe(400);
    }
    // global:main remembers the identity of the root that answered (§4.5 rule 1, slice 6b′), and nothing else.
    expect(await gmDirState()).toEqual(["dir_root_do_id"]);
  });

  describe("its refusals and its lossy decision, over an in-memory host", () => {
    /** A host whose calls are recorded; `o` overrides the root's answers, the restore state and the traces. */
    const startHost = (o: Partial<Pick<LegacyHost, "rootStart" | "adopt" | "restoreBusy" | "hasRegistry" | "restoreTraces">> = {}) => {
      const calls: string[] = [];
      const host: LegacyHost = {
        db: {
          exec: () => {
            calls.push("db");
            return { rows: [] } as unknown as ReturnType<LegacyHost["db"]["exec"]>;
          },
        },
        bucket: () => {
          throw new Error("no bucket call expected");
        },
        rootStart: async (a) => (calls.push("rootStart"), o.rootStart ? o.rootStart(a) : { ok: true, restores: 0, restoresLost: false, record: null }),
        adopt: async (a) => (calls.push("adopt"), o.adopt ? o.adopt(a) : { ok: true, record: a.record }),
        restoreBusy: o.restoreBusy ?? (() => false),
        hasRegistry: o.hasRegistry ?? true,
        restoreTraces: o.restoreTraces ?? (() => false),
        rootOpen: async () => {
          throw new Error("no open expected");
        },
        rootAbort: async () => {
          throw new Error("no abort expected");
        },
        layout: () => null,
        writeMarker: () => {
          throw new Error("no marker expected");
        },
        marker: () => ({ moved: false, keepLegacy: false }),
        dropKeep: () => {
          throw new Error("no drop expected");
        },
      };
      return { legacy: new LegacyCatalog(host), calls };
    };

    it("the root's check, then the adoption; idempotent; no read or write of global:main's database", async () => {
      const { legacy, calls } = startHost();
      expect(await legacy.start(START)).toEqual({ ok: true, lossy: false, record: REC });
      expect(await legacy.start(START)).toEqual({ ok: true, lossy: false, record: REC });
      expect(calls).toEqual(["rootStart", "adopt", "rootStart", "adopt"]);
    });

    it("a root that refuses its check records nothing: no adoption", async () => {
      const { legacy, calls } = startHost({ rootStart: async () => ({ ok: false, code: "DirectoryMismatch", reason: "protocol", message: "an older root" }) });
      expect(await legacy.start(START)).toMatchObject({ ok: false, code: "directory_unavailable" });
      expect(calls).toEqual(["rootStart"]);
    });

    it("an adoption the root refuses: a layout mismatch is bad_request, anything else directory_unavailable", async () => {
      for (const [r, code] of [
        [{ ok: false, code: "DirectoryMismatch", reason: "layout", message: "another record" }, "bad_request"],
        [{ ok: false, code: "DirectoryRole", reason: "role", message: "not a root" }, "directory_unavailable"],
      ] as const) {
        const { legacy, calls } = startHost({ adopt: async () => r });
        expect(await legacy.start(START)).toMatchObject({ ok: false, code });
        expect(calls).toEqual(["rootStart", "adopt"]);
      }
    });

    it("busy while a restore of global:main is in progress; bad arguments are bad_request; nothing is called", async () => {
      const busy = startHost({ restoreBusy: () => true });
      expect(await busy.legacy.start(START)).toMatchObject({ ok: false, code: "directory_busy" });
      expect(busy.calls).toEqual([]);
      for (const bad of [{ n: 3, incarnation: REC.incarnation }, { n: N, incarnation: "" }, { n: N, incarnation: "a:b" }]) {
        const h = startHost();
        expect(await h.legacy.start(bad)).toMatchObject({ ok: false, code: "bad_request" });
        expect(h.calls).toEqual([]);
      }
    });

    it("a restore of global:main prepared while `start` waits on the root: `start` answers directory_busy, never a lossy decision made before it", async () => {
      // The restore reserves during the root's check (F6: `restorePrepare` reserves before its first await): no adoption.
      let reserved = false;
      const during = startHost({ restoreBusy: () => reserved, rootStart: async () => ((reserved = true), { ok: true, restores: 0, restoresLost: false, record: null }) });
      expect(await during.legacy.start(START)).toEqual({ ok: false, code: "directory_busy", message: "ember: a restore of global:main is in progress; retry once it is done" });
      expect(during.calls).toEqual(["rootStart"]);
      // The restore reserves during the adoption: the record is adopted (sticky), the answer is still directory_busy.
      reserved = false;
      const adopting = startHost({ restoreBusy: () => reserved, adopt: async (a) => ((reserved = true), { ok: true, record: a.record }) });
      expect(await adopting.legacy.start(START)).toEqual({ ok: false, code: "directory_busy", message: "ember: a restore of global:main is in progress; retry once it is done" });
      expect(adopting.calls).toEqual(["rootStart", "adopt"]);
      // Once the restore is done, a re-run reads the restore the root recorded meanwhile: lossy.
      reserved = false;
      const rerun = startHost({ rootStart: async () => ({ ok: true, restores: 1, restoresLost: false, record: null }) });
      expect(await rerun.legacy.start(START)).toEqual({ ok: true, lossy: true, record: REC });
    });

    it("lossy when any evidence of a lost registration exists: no registry, the root's restore count or its loss, or a restore trace here", async () => {
      const lossyOf = async (o: Parameters<typeof startHost>[0]) => ((await startHost(o).legacy.start(START)) as { lossy?: boolean }).lossy;
      expect(await lossyOf({})).toBe(false);
      expect(await lossyOf({ hasRegistry: false })).toBe(true);
      expect(await lossyOf({ rootStart: async () => ({ ok: true, restores: 1, restoresLost: false, record: null }) })).toBe(true);
      expect(await lossyOf({ rootStart: async () => ({ ok: true, restores: 0, restoresLost: true, record: null }) })).toBe(true);
      expect(await lossyOf({ restoreTraces: () => true })).toBe(true);
    });
  });

  describe("`open`'s order (§9.1 step 7), over an in-memory host", () => {
    /** A host whose root holds `record`, whose marker is `moved`, and whose restore state is `busy`; the calls in order. */
    const openHost = (o: { record?: DirLayoutRecord | null; moved?: boolean; busy?: () => boolean; rootOpen?: () => Promise<{ ok: true; record: DirLayoutRecord } | { ok: false; code: "DirectoryMismatch"; reason: string; message: string }> } = {}) => {
      const calls: string[] = [];
      let moved = o.moved ?? false;
      const host: LegacyHost = {
        db: { exec: () => ({ rows: [] }) as unknown as ReturnType<LegacyHost["db"]["exec"]> },
        bucket: () => {
          throw new Error("no bucket call expected");
        },
        rootStart: async () => (calls.push("rootStart"), { ok: true, restores: 0, restoresLost: false, record: o.record === undefined ? REC : o.record }),
        adopt: async () => {
          throw new Error("no adoption expected");
        },
        restoreBusy: () => (calls.push("restoreBusy"), o.busy?.() ?? false),
        hasRegistry: true,
        restoreTraces: () => false,
        rootOpen: async () => (calls.push("rootOpen"), o.rootOpen ? o.rootOpen() : { ok: true, record: REC }),
        rootAbort: async () => {
          throw new Error("no abort expected");
        },
        layout: () => ({ ...REC, born: false }),
        writeMarker: () => {
          calls.push("marker");
          moved = true;
        },
        marker: () => ({ moved, keepLegacy: false }),
        dropKeep: () => {
          throw new Error("no drop expected");
        },
      };
      return { legacy: new LegacyCatalog(host), calls };
    };

    it("the marker is written before the root moves to `open` (no restore can be prepared while it is still closed)", async () => {
      const { legacy, calls } = openHost();
      expect(await legacy.open({ incarnation: REC.incarnation, maxRowid: 0 })).toEqual({ ok: true, lossy: false, record: REC, maxRowid: 0 });
      expect(calls).toEqual(["restoreBusy", "rootStart", "restoreBusy", "marker", "rootOpen"]);
    });

    it("a root that holds another layout, or none, refuses before the marker", async () => {
      for (const record of [null, { ...REC, incarnation: "other" }, { ...REC, n: N * 2 }]) {
        const { legacy, calls } = openHost({ record });
        expect(await legacy.open({ incarnation: REC.incarnation, maxRowid: 0 })).toMatchObject({ ok: false, code: "bad_request" });
        expect(calls).not.toContain("marker");
        expect(calls).not.toContain("rootOpen");
      }
    });

    it("the root's `open` fails after the marker: the re-sent `open` only moves the root, whatever the restore state", async () => {
      let fail = true;
      let busy = false;
      const { legacy, calls } = openHost({ busy: () => busy, rootOpen: async () => (fail ? { ok: false, code: "DirectoryMismatch", reason: "unavailable", message: "the root cannot be reached" } : { ok: true, record: REC }) });
      expect(await legacy.open({ incarnation: REC.incarnation, maxRowid: 0 })).toMatchObject({ ok: false, code: "directory_unavailable" });
      expect(calls.filter((c) => c === "marker")).toHaveLength(1);
      fail = false;
      busy = true;
      calls.length = 0;
      // A stale maxRowid too: the alarm may have deleted rows since.
      expect(await legacy.open({ incarnation: REC.incarnation, maxRowid: 9 })).toEqual({ ok: true, lossy: false, record: REC, maxRowid: 9 });
      expect(calls).toEqual(["rootStart", "rootOpen"]);
    });

    it("another run's `open` (an incarnation the deployed secret does not name) is refused before anything (#351 m3)", async () => {
      const { legacy, calls } = openHost();
      expect(await legacy.open({ incarnation: "other", maxRowid: 0 })).toMatchObject({ ok: false, code: "bad_request" });
      expect(calls).toEqual([]);
    });

    it("a restore in progress refuses the first `open` before the marker", async () => {
      const { legacy, calls } = openHost({ busy: () => true });
      expect(await legacy.open({ incarnation: REC.incarnation, maxRowid: 0 })).toMatchObject({ ok: false, code: "directory_busy" });
      expect(calls).toEqual(["restoreBusy"]);
    });
  });
});

describe("the legacy copy (catalog §9.2), driven call by call", () => {
  beforeAll(adopted);
  const COPY_ROWS = 300;
  const INVALID = ["nocolon", "bad name:x", "1digit:x"];
  const astral = "astral:a\uD800b"; // a lone surrogate: valid, not well formed

  it("copies every legacy row by rowid, ≤ copyRpcs RPCs per call, across evictions, returning what the catalog cannot hold", async () => {
    const from = await maxRowid();
    const valid = names("legacy", COPY_ROWS);
    // A shard registered in its bucket (origin=shard, the bucket's time) whose legacy row is older: the copy keeps the
    // registration's origin and takes the earlier time (MIN).
    const [dual] = names("dualcopy", 1);
    const db = bucketOf(dual!, N);
    expect(await bucket(db).dirRegister({ ...L, b: db, shard: dual! })).toMatchObject({ ok: true });
    const at = 1_700_000_000_000;
    await oldCodeWrites([...valid, astral, dual!, ...INVALID].map((shard, k) => ({ shard, at: at + k })));
    // N = 32 with a cap of 4 RPCs per call (the real cap is 32 at N = 4096): the same splitting, at a size a test runs.
    dirTest.copyBatch = 100;
    dirTest.copyRpcs = 4;
    // Count dirImport per call on the host; evict global:main every third call (it keeps nothing between calls).
    const perCall: number[] = [];
    const proto = LegacyCatalog.prototype as unknown as { copy(this: LegacyInner, a: CopyArgs): Promise<CopyAnswer> };
    const realCopy = proto.copy;
    proto.copy = async function (this: LegacyInner, a: CopyArgs) {
      const host = this.host;
      const real = host.bucket;
      let c = 0;
      host.bucket = (b) => {
        const s = real(b);
        return { dirImport: (x) => (c++, s.dirImport(x)), dirWipe: (x) => s.dirWipe(x) };
      };
      try {
        return await realCopy.call(this, a);
      } finally {
        host.bucket = real;
        perCall.push(c);
      }
    };
    let answers: Awaited<ReturnType<typeof copyAll>>;
    try {
      answers = await copyAll(from, async (n) => {
        if (n % 3 === 2) await evictDurableObject(gm());
      });
    } finally {
      proto.copy = realCopy;
    }
    expect(perCall.filter((c) => c > 0).length).toBeGreaterThan(5); // several calls per batch
    expect(Math.max(...perCall)).toBeGreaterThan(0);
    expect(Math.max(...perCall)).toBeLessThanOrEqual(4);
    // A batch that did not fit one call was resumed by bucket (`done`) within its `end`.
    expect(answers.some((r) => r.next?.done !== undefined && r.next.end !== undefined)).toBe(true);
    for (const s of valid) expect(await bucketRow(s), s).toMatchObject({ shard: s, origin: "legacy", malformed: false });
    // DO SQLite keeps the lone surrogate as WTF-8 bytes (read as text: three U+FFFD); the copy reads the bytes, so the
    // bucket gets the canonical name (one U+FFFD), in the bucket of the name the shard itself uses, flagged malformed.
    expect(String((await rowsOf(gm(), "SELECT shard FROM _ember_shard_directory WHERE kind = 'astral'"))[0]?.shard)).toBe("astral:a���b");
    expect(await bucketRow(astral)).toMatchObject({ shard: "astral:a�b", origin: "legacy", malformed: true });
    // The registered row kept origin=shard (dirImport never overwrites a registration) and took the legacy time.
    expect(await bucketRow(dual!)).toMatchObject({ origin: "shard", registeredAt: at + valid.length + 1 });
    // What the catalog cannot hold is returned with its rowid and time, once per complete batch, and stored nowhere.
    const returned = answers.flatMap((r) => r.quarantined);
    expect(returned.map((q) => q.shard).sort()).toEqual([...INVALID].sort());
    expect(returned.every((q: QuarantinedRow) => q.rowId > from && q.registeredAt >= at)).toBe(true);
    expect(answers.reduce((n, r) => n + r.copied, 0)).toBe(valid.length + 2);
    expect(await gmDirState()).toEqual(["dir_root_do_id"]); // the root's identity (§4.5 rule 1), no catalog state
    expect(await maxRowid()).toBeGreaterThan(from);
  });

  it("through the admin endpoint: the same answer; a malformed body is 400, another layout's copy is refused by the buckets", async () => {
    const from = await maxRowid();
    const [one] = names("viaadmin", 1);
    await oldCodeWrites([{ shard: one!, at: 7 }]);
    const res = await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify({ copy: true, ...START, after: from }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Extract<CopyAnswer, { ok: true }> & { ok: true };
    expect(body).toMatchObject({ ok: true, copied: 1, quarantined: [], next: { after: expect.any(Number) } });
    expect(await bucketRow(one!)).toMatchObject({ origin: "legacy", registeredAt: 7 });
    const done = (await (await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify({ copy: true, ...START, after: body.next!.after }) })).json()) as Record<string, unknown>;
    expect(done).toEqual({ ok: true, next: null, copied: 0, quarantined: [] });
    for (const bad of [{ copy: true, ...START }, { copy: true, ...START, after: -1 }, { copy: true, ...START, after: 0, end: 0 }, { copy: true, ...START, after: 0, done: 1 }, { copy: true, ...START, after: 0, end: 5, done: N }, { copy: true, ...START, after: 1.5 }, { copy: true, ...START, after: 0, end: -1 }, { copy: true, ...START, after: -9, end: -2 }, { copy: true, ...START, after: 0, end: 5, done: -1 }]) {
      expect((await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify(bad) })).status, JSON.stringify(bad)).toBe(400);
    }
    // A copy on a layout the root does not hold: the bucket's refusal, nothing imported.
    const [other] = names("otherlayout", 1);
    const from2 = await maxRowid();
    await oldCodeWrites([{ shard: other!, at: 8 }]);
    expect(await gm().dirCopy({ n: N, incarnation: "another", after: from2 })).toMatchObject({ ok: false, code: "bad_request", message: expect.stringMatching(/dirImport to bucket/) });
    expect(await bucketRow(other!)).toBeNull();
  });

  it("a call that fails after its first bucket group is repeated from the same arguments: nothing is imported twice", async () => {
    const from = await maxRowid();
    // Old code's tail spread over several buckets, one batch.
    const rows = names("resume", 12);
    await oldCodeWrites(rows.map((shard) => ({ shard, at: 3 })));
    const buckets = [...new Set(rows.map((r) => bucketOf(r, N)))].sort((a, b) => a - b);
    expect(buckets.length).toBeGreaterThan(2);
    const second = buckets[1]!;
    let failed = false;
    const proto = LegacyCatalog.prototype as unknown as { copy(this: LegacyInner, a: CopyArgs): Promise<CopyAnswer> };
    const realCopy = proto.copy;
    proto.copy = async function (this: LegacyInner, a: CopyArgs) {
      const host = this.host;
      const real = host.bucket;
      host.bucket = (b) => {
        const s = real(b);
        return {
          dirWipe: (x) => s.dirWipe(x),
          dirImport: async (x) => {
            if (!failed && b === second) {
              failed = true;
              throw new Error("bucket unreachable mid-batch");
            }
            return s.dirImport(x);
          },
        };
      };
      try {
        return await realCopy.call(this, a);
      } finally {
        host.bucket = real;
      }
    };
    try {
      expect(await gm().dirCopy({ ...START, after: from }).then(() => null, (e: unknown) => String(e))).toMatch(/unreachable mid-batch/);
      // The first group is in its bucket already; the rest is not.
      expect(await bucketRow(rows.find((r) => bucketOf(r, N) === buckets[0])!)).toMatchObject({ origin: "legacy" });
      expect(await bucketRow(rows.find((r) => bucketOf(r, N) === second)!)).toBeNull();
      const answers = await copyAll(from);
      // `copied` counts the rows a call sent: the repeated call sends every group again (the `MIN` upsert inserts nothing
      // twice, which the bucket counts below check).
      expect(answers[0]!.copied).toBe(rows.length);
    } finally {
      proto.copy = realCopy;
    }
    expect(failed).toBe(true);
    for (const r of rows) expect(await bucketRow(r), r).toMatchObject({ origin: "legacy", registeredAt: 3 });
    const imported = await Promise.all(buckets.map(async (b) => Number((await rowsOf(bucket(b), "SELECT COUNT(*) AS n FROM _ember_dir_shards WHERE kind = 'resume'"))[0]!.n)));
    expect(imported.reduce((a, b) => a + b, 0)).toBe(rows.length);
  });

  it("a resumed batch (`end`, `done`) imports only the bucket groups above `done`", async () => {
    const from = await maxRowid();
    const rows = names("partial", 12);
    await oldCodeWrites(rows.map((shard) => ({ shard, at: 4 })));
    const end = await maxRowid();
    const buckets = [...new Set(rows.map((r) => bucketOf(r, N)))].sort((a, b) => a - b);
    const done = buckets[1]!;
    const r = await gm().dirCopy({ ...START, after: from, end, done });
    expect(r).toMatchObject({ ok: true, next: { after: end } });
    for (const s of rows) {
      if (bucketOf(s, N) > done) expect(await bucketRow(s), s).toMatchObject({ origin: "legacy", registeredAt: 4 });
      else expect(await bucketRow(s), s).toBeNull();
    }
  });
});
