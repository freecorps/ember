// #218's acceptance criteria 2 to 4, a bucket's wake and the size argument (docs/design/catalog.md §12's table). Criterion 1:
// directory-acceptance-boots.test.ts. The environment, the counters and the rules of a window: directory-acceptance-app.ts.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { bucketOf, DIR_PROTOCOL } from "@freecorps/ember-server";
import { dirTest } from "../src/directory.ts";
import type { Shard } from "../src/index.ts";
import { apart, awake, boot, bucket, byName, byRpc, d1Writes, DAY, db, evicted, HOUR, INC, type Inner, measure, measured, meta, N, newEnvironment, pool, resetD1Writes, root, settle, shardNames, time, write } from "./directory-acceptance-app.ts";

newEnvironment();

/** The first shard of each (kind, bucket): with them registered, both kinds are occupied in every bucket. */
const first = [...new Map(shardNames(2_000).reverse().map((s) => [`${s.split(":")[0]}/${bucketOf(s, N)}`, s])).values()].reverse();
beforeAll(async () => {
  expect(first).toHaveLength(2 * N);
  await pool(first, write);
  await settle();
});

// ------------------------------------------------------------------------------------------------ criterion 3

describe("criterion 3: the first .e2ee() mutation of a new shard costs 1 bucket RPC", () => {
  it("kind already occupied: one dirRegister at its own bucket, no singleton RPC; the same for a non-.e2ee() shard (F1)", async () => {
    for (const shard of ["team:new-e2ee", "org:new-clear"]) {
      // Its bucket's wake, should it idle out before the call, set apart (`apart`, D-88): not the mutation's cost.
      const m = apart(
        await measure(async () => {
          await write(shard);
          await settle();
        }),
      );
      expect({ shard, singleton: m.singletonCalls, root: m.root, dir: m.dir }).toEqual({ shard, singleton: [], root: 0, dir: [`_dir:${bucketOf(shard, N)} dirRegister`] });
      expect((await meta(shard, "dir_registered")).dir_registered).not.toBeNull();
    }
  });
});

// ------------------------------------------------------------------------------------------------ criterion 2

describe("criterion 2: a registered shard booted daily for 30 simulated days makes 0 directory RPCs; exactly 1 after a bump", () => {
  it("30 daily boots (evicted, a request, its alarm): nothing; a bump of its bucket's generation: exactly one dirRegister, at dir_rereg_at; 30 more days: nothing", async () => {
    const shard = first[0]!;
    const b = bucketOf(shard, N);
    const day = async () => {
      time.now += DAY;
      await evicted(byName(shard));
      await boot(shard);
      await runDurableObjectAlarm(byName(shard));
    };
    // Each window settles what it touched, and its bucket's wake, should it idle out before a call, is set apart
    // (`apart`, D-88): a boot's re-assertion, not the shard's.
    const thirty = apart(
      await measure(async () => {
        for (let d = 0; d < 30; d++) await day();
        await settle();
      }),
    );
    expect({ singleton: thirty.singletonCalls, root: thirty.root, dir: thirty.dir }).toEqual({ singleton: [], root: 0, dir: [] });
    // The bump (§4.3): `EMBER_DIR_GEN` raises its bucket's generation, W = 1 h. Its next boot picks dir_rereg_at.
    dirTest.gen = JSON.stringify({ b: { [b]: [1, 3600] } });
    const bumped = await measure(async () => {
      await day();
      const at = Number((await meta(shard, "dir_rereg_at")).dir_rereg_at);
      expect(at).toBeGreaterThanOrEqual(time.now);
      expect(at).toBeLessThan(time.now + HOUR);
      // A short life: evicted before it, then only its alarm runs at the persisted time.
      await evicted(byName(shard));
      time.now = at;
      await runDurableObjectAlarm(byName(shard));
      for (let d = 0; d < 30; d++) await day();
      await settle();
    });
    const bumpedApart = apart(bumped);
    expect({ singleton: bumpedApart.singletonCalls, root: bumpedApart.root, dir: bumpedApart.dir }).toEqual({ singleton: [], root: 0, dir: [`_dir:${b} dirRegister`] });
    expect(await meta(shard, "dir_gen", "dir_rereg_at")).toEqual({ dir_gen: "1", dir_rereg_at: null });
  });
});

// --------------------------------------------------------------------------------------- a wake's re-assertion

describe("a bucket's wake (D-87): exactly one re-assertion per boot holding pairs, none without a boot", () => {
  it("4 buckets holding pairs evicted then woken: 4 boots, 4 root.dirOccupy, one per bucket, each in its own `_dir.reassert` point; the same 4 again: one per boot, none otherwise", async () => {
    const bs = [0, 9, 17, 31];
    const woken = await measure(async () => {
      for (const b of bs) await evicted(bucket(b)); // one that idled out already is left evicted
      for (const b of bs) await awake(b);
    });
    expect({ singleton: woken.singletonCalls, root: woken.root, global: woken.global, dir: byRpc(woken.dir), boots: [...woken.boots].sort(), reasserts: [...woken.reasserts].sort() }).toEqual({
      singleton: bs.map(() => "root.dirOccupy"),
      root: bs.length,
      global: 0,
      dir: { "_dir:root dirOccupy": bs.length, "bucket reassert": bs.length },
      boots: bs.map((b) => `_dir:${b} held`).sort(),
      reasserts: bs.map((b) => `_dir:${b} 1`).sort(),
    });
    // Asked again: a bucket still running makes nothing; one that idled out since boots, and that boot re-asserts once
    // (`apart` ties each point to a boot, D-88). Nothing else either way.
    const again = apart(
      await measure(async () => {
        for (const b of bs) await awake(b);
      }),
    );
    expect({ singleton: again.singletonCalls, root: again.root, dir: again.dir }).toEqual({ singleton: [], root: 0, dir: [] });
  });
});

// ------------------------------------------------------------------------------------------------ criterion 4
// Counted: every INSERT and UPDATE on the registry's `shards` and `shard_buckets` (the per-shard and aggregate rows the
// criterion is about). Not counted: the root's one `environments.root_do_id` write (once per root identity, not per
// hour) and DELETEs (the runtime issues none on these tables); the bound holds with them (review A on #390, N2).

describe("criterion 4: D1 writes per hour ≤ N + kinds, independent of the shard count", () => {
  /** One hour: every shard writes and ticks, the clock moves 1 h, the touched buckets' and the root's alarms run. */
  async function hour(shards: readonly string[]): Promise<{ perShard: number; aggregates: number; sentinels: number }> {
    await resetD1Writes();
    await pool(shards, write);
    await pool(shards, (s) => runInDurableObject(byName(s), (i: Shard) => (i as unknown as Inner).maintenance()));
    time.now += HOUR;
    for (const b of new Set(shards.map((s) => bucketOf(s, N)))) await runDurableObjectAlarm(bucket(b));
    await runDurableObjectAlarm(root());
    const w = await d1Writes();
    const shardsRows = w.filter((x) => x.tbl === "shards");
    return { perShard: shardsRows.filter((x) => !x.name.includes(" ")).length, sentinels: shardsRows.filter((x) => x.name.includes(" ")).length, aggregates: w.filter((x) => x.tbl === "shard_buckets").length };
  }

  it("at 100 and at 2,000 active shards (two new kinds each): 0 per-shard rows, ≤ 1 aggregate per bucket, ≤ 1 sentinel per kind, every hour", { timeout: 600_000 }, async ({ task }) => {
    // Settle what the tests above left dirty (their aggregates), so each hour below counts only its own writes.
    time.now += HOUR;
    for (let b = 0; b < N; b++) await runDurableObjectAlarm(bucket(b));
    const out: Record<number, Array<{ perShard: number; aggregates: number; sentinels: number }>> = {};
    for (const [count, kinds] of [[100, ["hca", "hcb"]], [2_000, ["hcc", "hcd"]]] as const) {
      const shards = Array.from({ length: count }, (_, i) => `${kinds[i % 2]}:s${i}`);
      out[count] = [await hour(shards), await hour(shards)];
      const touched = new Set(shards.map((s) => bucketOf(s, N))).size;
      // The mechanism ran: the first hour wrote each touched bucket's aggregate.
      expect(out[count]![0]!.aggregates).toBe(touched);
      for (const h of out[count]!) {
        expect(h.perShard).toBe(0);
        expect(h.aggregates).toBeLessThanOrEqual(N);
        expect(h.aggregates + h.sentinels).toBeLessThanOrEqual(N + kinds.length);
      }
      expect(out[count]!.reduce((a, h) => a + h.sentinels, 0)).toBeLessThanOrEqual(kinds.length);
    }
    measured(task, `criterion 4: D1 writes per hour ${JSON.stringify(out)}`);
  });
});

// --------------------------------------------------------------------------------------- the 100M argument's sizes

describe("sizes (the 100M argument, D-87): a bucket's bytes per shard past page rounding; the registry's independent of the shard count", () => {
  it("one bucket loaded to 20,000 then 50,000 reported rows: the marginal databaseSize per row; its registry aggregate row before and after", { timeout: 600_000 }, async ({ task }) => {
    const b = 3;
    // 26-character keys (a ULID's length, §2's estimate), in bucket b only.
    const names: string[] = [];
    for (let i = 0; names.length < 50_000; i++) {
      const s = `org:01J${i.toString(32).toUpperCase().padStart(23, "0")}`;
      if (bucketOf(s, N) === b) names.push(s);
    }
    const statsLen = async () => (await db().prepare("SELECT length(stats) AS n FROM shard_buckets WHERE bucket = ?").bind(b).first<{ n: number }>())?.n ?? null;
    const flush = async () => {
      time.now += HOUR;
      await runDurableObjectAlarm(bucket(b));
    };
    await flush();
    const before = { stats: await statsLen(), rows: await runInDurableObject(bucket(b), (_i: Shard, st) => Number(st.storage.sql.exec("SELECT count(*) AS n FROM _ember_dir_shards").one().n)) };
    /** Imports `rows`, then gives every row a registration's first report (schema, size, last write, report pair). */
    const load = async (rows: readonly string[]) => {
      for (let i = 0; i < rows.length; i += 2_000) {
        const batch = rows.slice(i, i + 2_000).map((shard) => ({ shard, registeredAt: time.now }));
        expect(await bucket(b).dirImport({ p: DIR_PROTOCOL, n: N, incarnation: INC, b, rows: batch })).toMatchObject({ ok: true });
      }
      return runInDurableObject(bucket(b), (_i: Shard, st) => {
        const schema = st.storage.sql.exec("SELECT id FROM _ember_dir_schemas LIMIT 1").toArray()[0]?.id ?? 1;
        st.storage.sql.exec("UPDATE _ember_dir_shards SET schema_id = ?, db_size = 1048576 + abs(random() % 1000000000), last_write = ? - abs(random() % 86400000), reported_at = ?, report_epoch = 1, report_seq = 1 WHERE db_size IS NULL", schema, time.now, time.now);
        return { rows: Number(st.storage.sql.exec("SELECT count(*) AS n FROM _ember_dir_shards").one().n), bytes: st.storage.sql.databaseSize };
      });
    };
    const at20 = await load(names.slice(0, 20_000));
    const at50 = await load(names.slice(20_000));
    expect(at50.rows - at20.rows).toBe(30_000);
    const perRow = (at50.bytes - at20.bytes) / (at50.rows - at20.rows);
    await flush();
    const after = await statsLen();
    const rootBytes = await runInDurableObject(root(), (_i: Shard, st) => st.storage.sql.databaseSize);
    const registryRows = (await db().prepare("SELECT count(*) AS n FROM shards WHERE instr(shard, ' ') = 0").first<{ n: number }>())?.n;
    // A row with its size index costs on the order of §2's ≈ 145 B (bounded loosely: the number is what is recorded).
    expect(perRow).toBeGreaterThan(40);
    expect(perRow).toBeLessThan(400);
    // The registry: still no per-shard row; the bucket's one aggregate row grew by the digits of its counters only.
    expect(registryRows).toBe(0);
    expect(after! - before.stats!).toBeLessThanOrEqual(8);
    measured(
      task,
      `sizes: bucket ${b} at ${at20.rows} rows ${at20.bytes} B, at ${at50.rows} rows ${at50.bytes} B: ${perRow.toFixed(1)} B per row past page rounding; ` +
        `root ${rootBytes} B; registry: shard_buckets.stats ${before.stats} B at ${before.rows} rows, ${after} B at ${at50.rows} rows; per-shard D1 rows ${registryRows}`,
    );
  });
});
