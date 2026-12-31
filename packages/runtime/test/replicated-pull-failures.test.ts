// A target that cannot apply what `global:main` publishes (#812, src/pull-failures.ts): what it keeps over a restart, how long a switch that
// failed waits, and the object an operator reads. The shard and the admin endpoint: replicated-pull-shard.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { isReplicaKey, type ReplicaPull, type ReplicatedGroup, type SqlDriver } from "@freecorps/ember-server";
import { FAILED_KEEP_MS, failingTargets, FAILING_LISTED, MARK_EVERY_MS, PULL_FAIL_AFTER_RESTORE, PullFailures, READS_BEFORE_MARK, SWITCH_WAIT_MAX_MS, sweepFailed, type FailingTarget } from "../src/pull-failures.ts";
import { encodeLine, encodeObject, HEAD_KEY, type Head, type Lineage, type ReplicaBucket } from "../src/replicated-publish.ts";
import { HeadSource, Puller, STALENESS_MS, type PullApplyOutcome } from "../src/replicated-pull.ts";
import { schema } from "./replicated-fixtures.ts";

const SHARD = "org:t";
const refusal = (code: string, message: string, kind?: "app") => async (): Promise<PullApplyOutcome> => ({ ok: false, error: { code, message, ...(kind ? { kind } : {}) } });
const refuse = refusal("ValidationError", "a refused row");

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
    /** A key written that `ember destroy` does not know as the runtime's (server replica-keys.ts), and would keep the bucket for. */
    strange: null as string | null,
    /** A write of the bucket waits for this first. */
    onPut: null as (() => Promise<void>) | null,
    /** The decoded size that an object seems to have. */
    size: null as number | null,
    failures: null as unknown as PullFailures,
    /** The copy (null: none), what the applier says in place of applying, and the pulls that it got. */
    held: null as { tl: Lineage; seq: number } | null,
    apply: null as ((p: ReplicaPull) => Promise<PullApplyOutcome>) | null,
    calls: 0,
    reports: [] as string[],
    /** Those of `reports` that say that the applier refused. */
    refusals: 0,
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
      const failures = (s.failures = new PullFailures({
        shard: SHARD,
        code: s.code,
        bucket,
        read: () => s.memory,
        write: (v) => void (s.writes++, (s.memory = v)),
        sync: async () => void (s.disk = s.memory),
      }));
      const heads = new HeadSource(bucket);
      const { object } = heads;
      heads.object = async (...a) => {
        const o = await object.apply(heads, a);
        return o && { ...o, bytes: s.size ?? o.bytes };
      };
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
        report: (e, applier) => void (s.reports.push((e as Error).message), (s.refusals += Number(applier))),
        failures: () => failures,
        now: () => clock,
      });
    },
    /** `objects`: of a snapshot written again (another key, the same lineage and seq). */
    async publish(seq: number, nonce = "a", again = "") {
      const { body, sha256 } = await encodeObject(encodeLine({ t: "rates", id: "r1", op: "upsert", doc: { _id: "r1", seq } }));
      const key = `snap-${seq}-${nonce}${again}`;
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
      await s.onPut?.();
      if (s.noWrites) throw new Error("r2: 503");
      s.strange ??= isReplicaKey(k) ? null : k;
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

afterEach(() => void vi.useRealTimers());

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

  it("the wait outlives the instance; a new snapshot (the same seq included), a delta, another lineage and another version of the code end it", async () => {
    for (const end of ["snapshot", "repaired", "delta", "lineage", "code"] as const) {
      const s = await target();
      s.apply = refuse;
      await s.requests(600_000);
      const { calls } = s;
      s.restart();
      await s.requests(60_000);
      expect(s.calls, end).toBe(calls);
      s.apply = null;
      if (end === "snapshot") await s.publish(2);
      if (end === "repaired") await s.publish(1, "a", "-again");
      if (end === "delta") await s.delta(1, 2);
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
    // Deltas do not end its wait: an app that goes on writing would have it killed each time.
    const { calls } = s;
    await s.delta(1, 2);
    await s.requests(60_000);
    expect(s.calls).toBe(calls);
    // A snapshot written again does, at its seq too (the repair of a lost object).
    s.apply = null;
    await s.publish(1, "a", "-again");
    await s.requests(STALENESS_MS + 1_000);
    expect(s.calls).toBe(calls + 1);
    // All is as if nothing had been.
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

  it("deltas go on coming to a snapshot that is refused: each is tried, and the wait of the last one is as long as the failures in a row say", async () => {
    const s = await target();
    s.apply = refuse;
    for (let seq = 2; seq < 12; seq++) {
      await s.requests(30_000);
      await s.delta(1, seq);
    }
    const { calls } = s;
    await s.requests(STALENESS_MS + 1_000);
    expect(s.calls).toBe(calls + 1);
    await s.requests(600_000);
    expect(s.calls).toBe(calls + 1);
  });

  it("a shard that cannot commit yet (the catalog's gate) refuses nothing: it waits for no switch, however long that lasts", async () => {
    const s = await target();
    s.apply = refusal("Unavailable", "org:t is not registered in the shard catalog yet");
    await s.requests(34 * 60_000);
    expect(s.told()).toMatchObject({ error: { code: "Unavailable" }, nextAt: null });
    expect([s.reports.length, s.refusals]).toEqual([1, 0]);
    s.apply = null;
    await s.requests(STALENESS_MS + 1_000);
    expect([s.held?.seq, s.told(), s.memory]).toEqual([1, null, null]);
    // An app's own error of that name is one.
    await s.publish(2, "b");
    s.apply = refusal("Unavailable", "says a trigger", "app");
    s.tick(STALENESS_MS);
    await s.puller.check();
    expect(s.refusals).toBe(1);
    expect(s.told()!.nextAt).toBe(s.now() + 1_000);
  });

  it("a read that fails between two refusals leaves the wait, the count and the text of the refusal", async () => {
    const s = await target();
    s.apply = refuse;
    await s.requests(4_000); // (three tries: the next is 4 s after the third)
    expect(s.calls).toBe(3);
    const body = s.objects.get("snap-1-a")!;
    s.objects.delete("snap-1-a");
    s.tick(MARK_EVERY_MS);
    for (let n = 0; n <= READS_BEFORE_MARK; n++) {
      await s.puller.check();
      s.tick(s.puller.dueAt() - s.now());
    }
    s.noReads = true;
    await s.requests(2 * MARK_EVERY_MS);
    s.noReads = false;
    s.tick(60_000); // (the isolate's own backoff of a head that cannot be read)
    expect(s.told()).toMatchObject({ failures: 3, error: { code: "ValidationError" }, wants: { seq: 1 } });
    expect(JSON.parse(s.memory!)).toMatchObject({ failures: 3, error: { code: "ValidationError" } });
    s.objects.set("snap-1-a", body);
    await s.puller.check();
    expect(s.calls).toBe(4);
    // The fourth failure: 8 s.
    expect(await s.requests(9_000)).toEqual([8_000]);
  });

  it("failed reads are counted from the last answer of the applier on, and give way to a refusal", async () => {
    const s = await target();
    await s.puller.check();
    s.apply = refuse;
    await s.delta(1, 2);
    s.tick(STALENESS_MS);
    await s.requests(60_000);
    s.apply = null;
    await s.puller.check();
    await s.requests(STALENESS_MS);
    expect(s.told()).toBeNull();
    s.noReads = true;
    for (let n = 1; n <= READS_BEFORE_MARK; n++) {
      s.tick(Math.max(0, s.puller.dueAt() - s.now()));
      await s.puller.check();
      expect(s.told() !== null, `${n}`).toBe(n === READS_BEFORE_MARK);
    }
    const { since } = s.told()!;
    s.noReads = false;
    await s.publish(3, "b");
    s.apply = refuse;
    s.tick(MARK_EVERY_MS);
    await s.puller.check();
    expect(s.told()).toMatchObject({ since, failures: 1, error: { code: "ValidationError" } });
  });

  it("a delta refused after the snapshot went in: no wait, for the next try has no switch", async () => {
    const s = await target();
    await s.delta(1, 2);
    s.size = 20 * 1024 * 1024; // (the snapshot in a call of its own)
    s.apply = async (p) => {
      if (!p.snapshot) return refuse();
      s.held = { tl: p.tl, seq: p.snapshot.seq };
      return { ok: true, value: { seq: 1, applied: 1, skipped: 0 } };
    };
    await s.puller.check();
    expect(s.calls).toBe(2);
    expect(s.told()).toMatchObject({ held: { seq: 1 }, wants: { seq: 2 }, nextAt: null });
    expect(await s.requests(4_000)).toEqual([1_000, 3_000]);
  });

  it("the text of an error that is not the runtime's own stays in the shard, and a long one is cut", async () => {
    const told = async (apply: () => Promise<PullApplyOutcome>) => {
      const s = await target();
      s.apply = apply;
      await s.puller.check();
      expect(s.memory).not.toContain("private");
      return s.told()!.error;
    };
    const none = "the error is not the runtime's own: its text is in the shard's log";
    expect(await told(refusal("Error", "private"))).toEqual({ code: "Error", message: none });
    expect(await told(refusal("ValidationError", "private", "app"))).toEqual({ code: "ValidationError", message: none });
    expect(await told(refusal("ValidationError", "x".repeat(2_000)))).toEqual({ code: "ValidationError", message: "x".repeat(500) });
  });

  it("the clock set back: a time to come holds neither a switch nor the object back", async () => {
    const s = await target();
    s.apply = refuse;
    await s.requests(600_000);
    const { puts } = s;
    s.tick(-4_000_000);
    s.restart();
    const { calls } = s;
    await s.puller.check();
    expect([s.calls, s.puts > puts]).toEqual([calls + 1, true]);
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

  it("the object dies while the write is under way: the next instance deletes twice as well", async () => {
    const s = await target();
    s.apply = refuse;
    const writing = new Promise<void>((r) => (s.onPut = () => (r(), new Promise(() => {}))));
    void s.puller.check();
    await writing;
    s.disk = s.memory; // (what a request leaves behind is on disk before it goes out)
    s.onPut = s.apply = null;
    s.restart(true);
    s.tick(1_000);
    await s.puller.check();
    expect([s.held?.seq, s.deletes]).toEqual([1, 1]);
    s.tick(STALENESS_MS);
    await s.puller.check();
    expect([s.deletes, s.memory]).toEqual([2, null]);
  });

  it("a write that had its answer is deleted once", async () => {
    const s = await target();
    s.apply = refuse;
    await s.puller.check();
    expect([s.puts, s.strange]).toEqual([1, null]);
    s.apply = null;
    s.tick(1_000);
    await s.puller.check();
    expect([s.told(), s.deletes, s.memory]).toEqual([null, 1, null]);
  });

  it("a bucket that never answers holds a check for 5 s", async () => {
    const s = await target();
    s.apply = refuse;
    s.onPut = () => new Promise(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let over = false;
    const check = s.puller.check().then(() => (over = true));
    while (!s.puts) await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await check;
  });

  it("the deletion failed, and another switch begins: the object is still deleted once that one is in", async () => {
    const s = await target();
    s.apply = refuse;
    await s.puller.check();
    s.apply = null;
    s.noWrites = true;
    s.tick(1_000);
    await s.puller.check();
    expect(s.told()).not.toBeNull();
    await s.publish(1, "b");
    s.noWrites = false;
    s.tick(STALENESS_MS);
    await s.puller.check();
    expect([s.held?.tl[1], s.told(), s.memory]).toEqual(["b", null, null]);
  });

  it("a restore under an instance that lives: what it remembers does not count", async () => {
    const s = await target();
    s.apply = refuse;
    await s.puller.check();
    s.apply = null;
    s.tick(1_000);
    await s.puller.check();
    // The object of before the restore, and what the restore writes.
    s.objects.set("rep/v1/failed/org/old.json", "{}");
    s.memory = PULL_FAIL_AFTER_RESTORE;
    s.failures.reread();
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
  const NOW = 100 * FAILED_KEEP_MS;
  /** A bucket's lists, reads and deletions, over objects of `n` failing shards of each kind, `age` old. */
  const bucket = (kinds: Record<string, number>, age = (_i: number) => 0) => {
    const calls = { list: 0, get: 0 };
    let keys = Object.entries(kinds).flatMap(([kind, n]) => Array.from({ length: n }, (_, i) => `rep/v1/failed/${kind}/${String(i).padStart(5, "0")}.json`));
    const at = new Map(keys.map((k, i) => [k, new Date(NOW - age(i))]));
    const b = {
      list: async ({ prefix, limit = 1_000, delimiter, cursor = "" }: { prefix: string; limit?: number; delimiter?: string; cursor?: string }) => {
        calls.list++;
        const of = keys.filter((k) => k.startsWith(prefix) && k > cursor);
        if (delimiter) return { objects: [], truncated: false, delimitedPrefixes: [...new Set(of.map((k) => prefix + k.slice(prefix.length).split("/")[0] + "/"))] };
        const page = of.slice(0, limit);
        return { objects: page.map((key) => ({ key, uploaded: at.get(key)! })), truncated: of.length > limit, cursor: page.at(-1), delimitedPrefixes: [] };
      },
      get: async (k: string) => (calls.get++, { json: async () => ({ shard: k, error: { code: "E", message: "" }, since: 9_999 - Number(k.slice(-10, -5)) }) }),
      delete: async (gone: string[]) => {
        expect(gone.length).toBeLessThanOrEqual(1_000);
        keys = keys.filter((k) => !gone.includes(k));
      },
    };
    return { calls, keys: () => keys, b: b as unknown as R2Bucket };
  };
  const manifest = schema.manifest;

  it("one list of the kinds, one of each that receives, and at most 50 reads, whatever the number of failing shards; the oldest failure first", async () => {
    const few = bucket({ org: 3 });
    expect(await failingTargets(few.b, manifest)).toMatchObject({ count: 3, more: false, shards: [{ since: 9_997 }, { since: 9_998 }, { since: 9_999 }] });
    const many = bucket({ org: 2_500 });
    const r = await failingTargets(many.b, manifest);
    expect(r).toMatchObject({ count: 1_000, more: true });
    expect("shards" in r && r.shards).toHaveLength(FAILING_LISTED);
    expect(many.calls).toEqual({ list: 2, get: FAILING_LISTED });
  });

  it("a shard of a kind that receives no replicated table any more is not counted; a bucket that does not answer is said", async () => {
    expect(await failingTargets(bucket({ org: 3 }).b, { tables: {} })).toEqual({ count: 0, more: false, shards: [] });
    // Nor does it hide the others, whatever their number (`global` receives none, and comes first).
    expect(await failingTargets(bucket({ global: 2_500, org: 2 }).b, manifest)).toMatchObject({ count: 2, more: false, shards: [{}, {}] });
    const broken = { list: async () => Promise.reject(new Error("r2: 503")) } as unknown as R2Bucket;
    expect(await failingTargets(broken, manifest)).toEqual({ error: "r2: 503" });
  });

  it("a kind with many failing shards does not hide another one's", async () => {
    const r = await failingTargets(bucket({ org: 200, user: 2 }).b, manifest);
    expect("shards" in r && r.shards.filter((x) => x.shard.includes("/user/"))).toHaveLength(2);
  });

  it("an object that cannot be read hides no other: it is counted", async () => {
    const { b } = bucket({ org: 4 });
    const get = b.get.bind(b) as (k: string) => Promise<unknown>;
    const bad: Record<string, () => Promise<unknown>> = {
      "00000": async () => Promise.reject(new Error("r2: 503")),
      "00001": async () => ({ json: async () => JSON.parse("{") as unknown }),
      "00002": async () => ({ json: async () => ({}) }),
    };
    (b as unknown as { get: typeof get }).get = (k) => (bad[k.slice(-10, -5)] ?? (() => get(k)))();
    expect(await failingTargets(b, manifest)).toMatchObject({ count: 4, more: false, shards: [{ since: 9_996 }] });
  });

  it("the hourly sweep deletes what no shard wrote again for a day, on every page", async () => {
    const x = bucket({ org: 2_500 }, (i) => (i % 2 ? FAILED_KEEP_MS + 1 : FAILED_KEEP_MS));
    await sweepFailed(x.b, NOW);
    expect(x.keys()).toHaveLength(1_250);
    expect(x.calls.list).toBe(3);
  });
});
