// A target that cannot apply what `global:main` publishes (#812, src/pull-failures.ts): what it keeps over a restart, how long a switch that
// failed waits, and the object an operator reads. The shard and the admin endpoint: replicated-pull-shard.test.ts.
import { describe, expect, it } from "vitest";
import type { ReplicaPull, ReplicatedGroup, SqlDriver } from "@freecorps/ember-server";
import { failingTargets, FAILING_LISTED, MARK_EVERY_MS, PULL_FAIL_AFTER_RESTORE, PullFailures, READS_BEFORE_MARK, SWITCH_WAIT_MAX_MS, type FailingTarget } from "../src/pull-failures.ts";
import { encodeLine, encodeObject, HEAD_KEY, type Head, type Lineage, type ReplicaBucket } from "../src/replicated-publish.ts";
import { HeadSource, Puller, STALENESS_MS, type PullApplyOutcome } from "../src/replicated-pull.ts";
import { schema } from "./replicated-fixtures.ts";

const SHARD = "org:t";
const refuse = async (): Promise<PullApplyOutcome> => ({ ok: false, error: { code: "ValidationError", message: "a refused row" } });

/** One shard over what outlives its instances: its meta (`kept` in memory, `disk` once synced) and the bucket. */
async function target() {
  let clock = 5_000_000;
  const objects = new Map<string, string | Uint8Array>();
  const bytes = (v: string | Uint8Array) => (typeof v === "string" ? new TextEncoder().encode(v) : v);
  const s = {
    code: "v1",
    memory: null as string | null,
    disk: null as string | null,
    writes: 0,
    puts: 0,
    deletes: 0,
    /** R2 fails: every read, or every write. */
    noReads: false,
    noWrites: false,
    /** The copy (null: none), what the applier says in place of applying, and the pulls that it got. */
    held: null as { tl: Lineage; seq: number } | null,
    apply: null as ((p: ReplicaPull) => Promise<PullApplyOutcome>) | null,
    calls: 0,
    reports: [] as string[],
    objects,
    puller: null as unknown as Puller,
    /** The object an operator reads. */
    told: (): FailingTarget | null => {
      const keys = [...objects.keys()].filter((k) => k.startsWith("rep/v1/failed/"));
      expect(keys.length).toBeLessThan(2);
      return keys[0] ? (JSON.parse(objects.get(keys[0]) as string) as FailingTarget) : null;
    },
    tick: (ms: number) => void (clock += ms),
    now: () => clock,
    /** A new instance. `killed`: what was not synced is lost. */
    restart(killed = false) {
      if (killed) s.memory = s.disk;
      const failures = new PullFailures({
        shard: SHARD,
        code: s.code,
        bucket,
        read: () => s.memory,
        write: (v) => void (s.writes++, (s.memory = v)),
        sync: async () => void (s.disk = s.memory),
      });
      const heads = new HeadSource(bucket);
      s.puller = new Puller({
        heads: () => heads,
        db: { exec: () => ({ rows: s.held ? [{ source: "global:main", seq: s.held.seq, snapshot: null }, { source: "pull", snapshot: JSON.stringify({ tl: s.held.tl, g: "g" }) }] : [] }) } as unknown as Pick<SqlDriver, "exec">,
        group: { g: "g", set: "g", kinds: ["org"], tables: ["rates"] } as unknown as ReplicatedGroup,
        apply: async (p) => {
          s.calls++;
          if (s.apply) return s.apply(p);
          s.held = { tl: p.tl, seq: p.rows.at(-1)?.seq ?? p.snapshot!.seq };
          return { ok: true, value: { seq: s.held.seq, applied: 1, skipped: 0 } };
        },
        keepAlive: () => {},
        report: (e) => void s.reports.push((e as Error).message),
        failures: () => failures,
        now: () => clock,
      });
    },
    async publish(seq: number, nonce = "a") {
      const { body, sha256 } = await encodeObject(encodeLine({ t: "rates", id: "r1", op: "upsert", doc: { _id: "r1", seq } }));
      const key = `snap-${seq}-${nonce}`;
      objects.set(key, body);
      const head: Head = { v: 1, tl: [1, nonce], seq, at: 0, put: "p", layout: "pull", groups: { g: { set: "g", kinds: ["org"], seq, base: seq, snap: { seq, rows: 1, chunks: [{ key, bytes: body.length, sha256 }] }, deltas: [], retainFrom: seq, older: [] } } };
      objects.set(HEAD_KEY, JSON.stringify(head));
      return key;
    },
    /** One delta past the published snapshot. */
    async delta(from: number, to: number) {
      const { body, sha256 } = await encodeObject(encodeLine({ t: "rates", id: "r1", op: "upsert", s: to, doc: { _id: "r1", seq: to } }));
      objects.set(`delta-${to}`, body);
      const head = JSON.parse(objects.get(HEAD_KEY) as string) as Head;
      Object.assign(head.groups.g!, { seq: to, deltas: [{ from, to, at: 0, key: `delta-${to}`, bytes: body.length, sha256 }] });
      objects.set(HEAD_KEY, JSON.stringify(head));
    },
    /** `ms` with a request every second: when the applier was called. */
    async requests(ms: number): Promise<number[]> {
      const at: number[] = [];
      for (let t = 0; t < ms; t += 1_000) {
        const { calls } = s;
        if (clock >= s.puller.dueAt()) await s.puller.check();
        if (s.calls > calls) at.push(t);
        clock += 1_000;
      }
      return at;
    },
  };
  const bucket: ReplicaBucket = {
    get: async (k) => {
      if (s.noReads) throw new Error("r2: 503");
      const v = objects.get(k);
      return v === undefined ? null : { etag: "e", text: async () => new TextDecoder().decode(bytes(v)), arrayBuffer: async () => bytes(v).slice().buffer as ArrayBuffer };
    },
    head: async () => null,
    put: async (k, v) => {
      s.puts++;
      if (s.noWrites) throw new Error("r2: 503");
      objects.set(k, v);
      return { etag: "e" };
    },
    delete: async (k) => {
      s.deletes++;
      if (s.noWrites) throw new Error("r2: 503");
      for (const x of [k].flat()) objects.delete(x);
    },
  };
  await s.publish(1);
  s.restart();
  return s;
}

/** When a switch that always fails runs, of the times up to `ms`. */
const tries = (ms: number): number[] => {
  const at = [0];
  for (let wait = 1_000; at.at(-1)! + wait < ms; wait = Math.min(SWITCH_WAIT_MAX_MS, wait * 2)) at.push(at.at(-1)! + wait);
  return at;
};

describe("a target that cannot apply (#812)", () => {
  it("while all is well: a switch writes its trace and takes it away, a catch-up and a check write nothing, and nothing goes to the bucket", async () => {
    const s = await target();
    await s.puller.check();
    expect(s).toMatchObject({ calls: 1, writes: 2, memory: null });
    s.tick(STALENESS_MS);
    await s.puller.check();
    await s.delta(1, 2);
    s.tick(STALENESS_MS);
    await s.puller.check();
    expect(s.held).toEqual({ tl: [1, "a"], seq: 2 });
    expect(s).toMatchObject({ calls: 2, writes: 2, puts: 0, deletes: 0 });
  });

  it("a switch that the applier refuses waits 1 s, doubled up to an hour, and an operator sees it in one object written every 10 minutes at most", async () => {
    const s = await target();
    s.apply = refuse;
    const began = s.now();
    const ms = 5 * SWITCH_WAIT_MAX_MS;
    const at = await s.requests(ms);
    expect(at).toEqual(tries(ms));
    expect(s.puts).toBeLessThanOrEqual(ms / MARK_EVERY_MS + 1);
    const told = s.told()!;
    expect(told).toMatchObject({ shard: SHARD, error: { code: "ValidationError", message: "a refused row" }, since: began, held: null, wants: { tl: [1, "a"], seq: 1 } });
    expect(s.now() - told.at).toBeLessThanOrEqual(SWITCH_WAIT_MAX_MS + MARK_EVERY_MS);
    // Nothing is said to be fine while it waits (`import/hash?pull=1`).
    expect(await s.puller.checkNow()).toBe(false);
  });

  it("the wait outlives the instance; a new snapshot, another lineage and another version of the code end it", async () => {
    for (const end of ["snapshot", "lineage", "code"] as const) {
      const s = await target();
      s.apply = refuse;
      await s.requests(600_000);
      const { calls } = s;
      s.restart();
      await s.requests(60_000);
      expect(s.calls, end).toBe(calls);
      s.apply = null;
      if (end === "snapshot") await s.publish(2);
      if (end === "lineage") await s.publish(1, "b");
      if (end === "code") {
        s.code = "v2";
        s.restart();
      }
      await s.requests(STALENESS_MS + 1_000);
      expect(s.calls, end).toBe(calls + 1);
      // Applied: the entry is gone, and so is what the shard kept.
      expect([s.told(), s.memory], end).toEqual([null, null]);
      expect(await s.puller.checkNow()).toBe(true);
    }
  });

  it("the object killed in the switch: the trace was on disk before it; the next instance tells it, and waits longer each time", async () => {
    const s = await target();
    const at: number[] = [];
    let clock = 0;
    for (let i = 0; i < 12; i++) {
      let dead!: () => void;
      const killed = new Promise<void>((r) => (dead = r));
      s.apply = () => (dead(), new Promise(() => {}));
      // The first request after a start checks at once: it finds the wait.
      for (;;) {
        const { calls } = s;
        await Promise.race([s.puller.check(), killed]);
        if (s.calls > calls) break;
        const wait = s.puller.dueAt() - s.now();
        expect(wait).toBeGreaterThan(0);
        s.tick(wait);
        clock += wait;
      }
      at.push(clock);
      s.restart(true);
    }
    expect(at).toEqual(tries(4_096_000).slice(0, 12));
    expect(s.reports).toHaveLength(11);
    expect(s.told()).toMatchObject({ error: { code: "SwitchInterrupted" }, held: null, wants: { seq: 1 } });
    // Once it can: all is as if nothing had been.
    s.apply = null;
    await s.requests(SWITCH_WAIT_MAX_MS);
    expect([s.held?.seq, s.told(), s.memory]).toEqual([1, null, null]);
  });

  it("another version deployed in the middle of a switch is no failure", async () => {
    const s = await target();
    const killed = new Promise<void>((r) => (s.apply = () => (r(), new Promise(() => {}))));
    await Promise.race([s.puller.check(), killed]);
    s.code = "v2";
    s.apply = null;
    s.restart(true);
    await s.puller.check();
    expect(s).toMatchObject({ reports: [], puts: 0, memory: null, held: { seq: 1 } });
  });

  it("R2 that does not answer: no wait of a switch, and the shard says so from the third time in a row", async () => {
    const s = await target();
    // The head is there and the snapshot is not: a switch that began and could not read.
    const key = "snap-1-a";
    const body = s.objects.get(key)!;
    s.objects.delete(key);
    for (let n = 1; n <= READS_BEFORE_MARK; n++) {
      expect(s.told(), `before ${n}`).toBeNull();
      await s.puller.check();
      s.tick(s.puller.dueAt() - s.now());
    }
    expect(s.told()).toMatchObject({ failures: READS_BEFORE_MARK, nextAt: null, wants: { seq: 1 } });
    expect(s.calls).toBe(0);
    s.objects.set(key, body);
    await s.puller.check();
    expect([s.held?.seq, s.told(), s.memory]).toEqual([1, null, null]);
  });

  it("a delta that the applier refuses is tried as often as before, and seen", async () => {
    const s = await target();
    await s.puller.check();
    s.apply = refuse;
    await s.delta(1, 2);
    const { calls } = s;
    s.tick(STALENESS_MS);
    const at = await s.requests(120_000);
    expect(s.calls - calls).toBe(at.length);
    expect(at).toEqual([0, 1_000, 3_000, 7_000, 15_000, 31_000, 56_000, 81_000, 106_000]);
    expect(s.told()).toMatchObject({ held: { tl: [1, "a"], seq: 1 }, wants: { tl: [1, "a"], seq: 2 }, nextAt: null });
  });

  it("the bucket refuses the object, or its deletion: it is tried again, and the shard goes on", async () => {
    const s = await target();
    s.apply = refuse;
    s.noWrites = true;
    await s.puller.check();
    expect(s.told()).toBeNull();
    s.noWrites = false;
    await s.requests(MARK_EVERY_MS + SWITCH_WAIT_MAX_MS);
    expect(s.told()).not.toBeNull();
    s.noWrites = true;
    s.apply = null;
    await s.requests(SWITCH_WAIT_MAX_MS);
    expect(s.held?.seq).toBe(1);
    expect(s.told()).not.toBeNull();
    s.restart();
    s.noWrites = false;
    await s.puller.check();
    expect(s.told()).toBeNull();
    // (Twice, since a write had no answer: the next test.)
    s.tick(STALENESS_MS);
    await s.puller.check();
    expect(s.memory).toBeNull();
  });

  it("a write of the object that had no answer and lands after the deletion: the next check deletes it", async () => {
    const s = await target();
    s.apply = refuse;
    s.noWrites = true;
    await s.puller.check();
    s.noWrites = false;
    s.apply = null;
    s.tick(1_000);
    await s.puller.check();
    expect([s.held?.seq, s.told()]).toEqual([1, null]);
    s.objects.set("rep/v1/failed/org/late.json", "{}");
    const { deletes } = s;
    s.tick(STALENESS_MS);
    await s.puller.check();
    expect([s.deletes, s.memory]).toEqual([deletes + 1, null]);
  });

  it("after a restore the object is deleted, though the state that came back knew nothing of it", async () => {
    const s = await target();
    s.apply = refuse;
    await s.puller.check();
    expect(s.told()).not.toBeNull();
    s.apply = null;
    s.memory = PULL_FAIL_AFTER_RESTORE;
    s.held = { tl: [1, "a"], seq: 1 };
    s.restart();
    await s.puller.check();
    expect([s.told(), s.memory]).toEqual([null, null]);
  });
});

describe("the list an operator reads (#812)", () => {
  /** A bucket's list and reads, over objects of `n` failing shards of a kind. */
  const bucket = (n: number, kind = "org") => {
    const calls = { list: 0, get: 0 };
    const keys = Array.from({ length: n }, (_, i) => `rep/v1/failed/${kind}/${String(i).padStart(5, "0")}.json`);
    const b = {
      list: async ({ limit }: { limit: number }) => (calls.list++, { objects: keys.slice(0, limit).map((key) => ({ key })), truncated: keys.length > limit }),
      get: async (k: string) => (calls.get++, { json: async () => ({ shard: k, since: 9_999 - Number(k.slice(-10, -5)) }) }),
    };
    return { calls, b: b as unknown as R2Bucket };
  };
  const manifest = schema.manifest;

  it("one list and at most 50 reads, whatever the number of failing shards; the oldest failure first", async () => {
    const few = bucket(3);
    expect(await failingTargets(few.b, manifest)).toMatchObject({ count: 3, more: false, shards: [{ since: 9_997 }, { since: 9_998 }, { since: 9_999 }] });
    const many = bucket(2_500);
    const r = await failingTargets(many.b, manifest);
    expect(r).toMatchObject({ count: 1_000, more: true });
    expect("shards" in r && r.shards).toHaveLength(FAILING_LISTED);
    expect(many.calls).toEqual({ list: 1, get: FAILING_LISTED });
  });

  it("a shard of a kind that receives no replicated table any more is not counted; a bucket that does not answer is said", async () => {
    expect(await failingTargets(bucket(3).b, { tables: {} })).toEqual({ count: 0, more: false, shards: [] });
    const broken = { list: async () => Promise.reject(new Error("r2: 503")) } as unknown as R2Bucket;
    expect(await failingTargets(broken, manifest)).toEqual({ error: "r2: 503" });
  });
});
