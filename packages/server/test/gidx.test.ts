// Global indexes, the state of both sides (docs/design/routing.md §3.3 to §3.8, src/gidx.ts): each rule by itself, then
// random histories of the real code against the invariants of §4. The exhaustive model of the protocol is
// packages/runtime/test/gidx-model.
import { encodeKey } from "@freecorps/ember-values";
import { afterEach, describe, expect, test } from "vitest";
import { GIDX_BATCH, GIDX_BYTES, GIDX_SWEEP_MS, GidxBucket, gidxBucketOf, gidxDigests, gidxKey, gidxKeyOf, gidxLane, type Doc, type GidxCall, type GidxMessage } from "../src/index.ts";
import { BY_K, BY_N_K, digest, INDEXES, World, type Sent, type Snapshot } from "./gidx-world.ts";

let world: World | undefined;
const open = (...a: ConstructorParameters<typeof World>) => (world = new World(...a));
afterEach(() => {
  world?.close();
  world = undefined;
});

const keyOf = (index: string, ...values: unknown[]) => ({ key: gidxKeyOf(values), dk: digest(index, gidxKeyOf(values)) });
const look = (w: World, index: string, values: unknown[], o: { build?: number; check?: string; cursor?: string | null } = {}) => {
  const { key, dk } = keyOf(index, ...values);
  const { work: _work, ...r } = w.bucket(gidxBucketOf(index, key, w.n)).lookup({ index, dk, build: w.builds.get(index)!, check: "secret", ...o });
  return r;
};
const shape = (calls: GidxCall[]) => calls.map((c) => [c.kind, c.pairs.length, c.more]);

describe("keys", () => {
  test("a missing field has no key, null does; the bucket and the digest are pinned", async () => {
    const doc = (d: object) => d as Doc;
    expect(gidxKey(["n", "k"], doc({ n: null }))).toBeNull();
    expect(gidxKey(["n", "k"], doc({ n: null, k: "a" }))).toEqual(encodeKey([null, "a"]));
    expect(gidxKey(["a.b"], doc({ a: { b: 1 } }))).toEqual(encodeKey([1]));
    // Never change these: entries already stored depend on them.
    const id = "00112233445566aa";
    const key = encodeKey(["google", "a@b.example"]);
    expect([16, 32, 4096].map((n) => gidxBucketOf(id, key, n))).toMatchInlineSnapshot(`
      [
        6,
        6,
        3046,
      ]
    `);
    const d = await gidxDigests("0123456789abcdef0123456789abcdef");
    expect([[...(await d.of(id, key))].map((x) => x.toString(16).padStart(2, "0")).join(""), d.check]).toMatchInlineSnapshot(`
      [
        "6de3cf480f3810d649acc8a5ccd2640a",
        "8db2d1b0951dc77fac5a2f7bf54f30d0",
      ]
    `);
    expect((await gidxDigests("another")).check).not.toBe(d.check);
  });

  test("a lone surrogate is the character SQLite keeps for it, in the change, in the row and in the lookup", () => {
    const w = open(2, 1);
    const [s] = w.shards as [World["shards"][0]];
    const [id] = s.insert({ k: "a\ud800", n: 1 }) as [string];
    w.drain();
    w.build();
    expect(look(w, BY_K, ["a\ud800"])).toEqual({ claimants: [{ shard: s.name, ids: [id], more: false }], cursor: null, complete: true });
    s.run("del", { id });
    w.drain();
    expect(w.valid(BY_K)).toEqual([]);
  });
});

describe("from a commit to the bucket", () => {
  test("only a change of the key writes a pair; ten edits are one; the outbox empties", () => {
    const w = open(2, 1);
    const [s] = w.shards as [World["shards"][0]];
    const out = () => s.driver.exec("SELECT count(*) AS n FROM _ember_gidx_out").rows[0]!.n;
    const [id] = s.insert({ k: "a", n: 1 }) as [string];
    w.drain();
    expect(out()).toBe(0);
    s.run("patch", { id, f: { note: "x" } });
    expect(out()).toBe(0);
    for (let i = 0; i < 10; i++) s.run("patch", { id, f: { k: i % 2 ? "a" : "b" } });
    expect(out()).toBe(4);
    w.drain();
    for (const i of INDEXES) expect(w.valid(i.id)).toEqual(w.truth(i.id));
    s.run("patch", { id, f: { k: undefined } });
    w.drain();
    expect([out(), w.valid(BY_K), w.valid(BY_N_K)]).toEqual([0, [], []]);
  });

  test("first contact is one call that says all; a backlog goes in batches and says more until the last", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert(...Array.from({ length: GIDX_BATCH + 1 }, (_, i) => ({ k: `k${i}`, n: null })));
    const [first] = [w.send(s, BY_K, 0)!];
    expect(shape([first.call])).toEqual([["open", GIDX_BATCH, true]]);
    w.answer(first, w.receive(first));
    expect(shape(w.drain()).sort()).toEqual([["batch", 1, false], ["batch", 1, false], ["open", GIDX_BATCH, true]]);
    s.insert({ k: "one", n: 1 });
    expect(shape(w.drain())).toEqual([["batch", 1, false], ["batch", 1, false]]);
    expect(w.drain()).toEqual([]);
  });

  test("a pair that changes while its batch is under way stays; one lane has one call at a time", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    const [id] = s.insert({ k: "a", n: 1 }) as [string];
    const sent = w.send(s, BY_K, 0)!;
    expect(w.send(s, BY_K, 0)).toBeNull();
    s.run("del", { id });
    w.answer(sent, w.receive(sent));
    expect(w.valid(BY_K)).toHaveLength(1);
    w.drain();
    expect(w.valid(BY_K)).toEqual([]);
  });

  test("a call that comes late changes nothing: an older version, an older epoch, an opening that was replaced", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    const [id] = s.insert({ k: "a", n: 1 }) as [string];
    const opening = w.send(s, BY_K, 0)!;
    w.answer(opening, w.receive(opening));
    s.run("patch", { id, f: { note: "x", k: "b" } });
    const batch = w.send(s, BY_K, 0)!;
    w.answer(batch, w.receive(batch));
    s.run("del", { id });
    w.drain();
    expect([w.receive(opening), w.receive(batch), w.valid(BY_K)]).toEqual([{ ok: false, why: "behind" }, { ok: false, why: "behind" }, []]);
    w.build();
    expect([w.receive(opening), w.receive(batch), w.valid(BY_K)]).toEqual([{ ok: false, why: "held", nonce: expect.any(String) }, { ok: false, why: "behind" }, []]);
    // At the mark's own version, one that says `more` does not turn it on again.
    const lane = s.driver.exec("SELECT ep, nonce FROM _ember_gidx_lanes WHERE index_id = ?", BY_K).rows[0] as { ep: number; nonce: string };
    const same = { ...batch.msg, ...lane, v: s.version, more: true, pairs: [] } as GidxMessage;
    expect(w.bucket(0).receive(same)).toEqual({ ok: true, ep: lane.ep });
    expect(look(w, BY_K, ["a"]).complete).toBe(true);
  });

  test("a lane that failed waits alone, and says why; its retry is the same opening", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert({ k: "a", n: 1 });
    const lost = w.send(s, BY_K, 0)!;
    s.source.failed(lost.call, "Unavailable", () => 1234);
    expect(s.source.work().sort((a, b) => b.nextAt - a.nextAt)).toEqual([{ index: BY_K, b: 0, nextAt: 1234, hung: true }, { index: BY_N_K, b: 0, nextAt: 0 }]);
    const again = w.send(s, BY_K, 0)!;
    expect(again.msg).toEqual(lost.msg);
    expect([w.receive(lost), w.receive(again)]).toEqual([{ ok: true, ep: 1 }, { ok: true, ep: 1 }]);
    w.answer(again, { ok: true, ep: 1 });
    expect(s.driver.exec("SELECT attempts, next_at, last_error FROM _ember_gidx_lanes").rows).toEqual([{ attempts: 0, next_at: 0, last_error: null }]);
  });

  test("a batch and a resend's page end at 1 MiB of keys, too; a key that is longer goes alone", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    const long = (i: number, size: number) => `${i}`.padEnd(size, "x");
    const bytes = (c: GidxCall) => c.pairs.reduce((n, p) => n + p.key.length, 0);
    s.insert(...Array.from({ length: 12 }, (_, i) => ({ k: long(i, 200_000), n: 1 })), { k: long(99, GIDX_BYTES + 1), n: 1 });
    for (const resend of [false, true]) {
      if (resend) w.start(BY_K);
      const calls = w.drain().filter((c) => c.index === BY_K);
      expect(calls.map((c) => [c.pairs.length, bytes(c) <= GIDX_BYTES || c.pairs.length === 1]), String(resend)).toEqual(resend ? [[6, false], [6, false], [1, true], [0, true]] : [[5, true], [5, true], [1, true], [1, true], [1, true]]);
      expect(calls.every((c) => bytes(c) < 3 * GIDX_BYTES)).toBe(true);
      for (const i of INDEXES) expect(w.valid(i.id)).toEqual(w.truth(i.id));
    }
  });

  test("a call ends at 1 MiB of rows read: short keys of rows that have long ones now, from the outbox and from a resend's page", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    const ids = s.insert(...Array.from({ length: 12 }, (_, i) => ({ k: `k${i}`, n: 1 })));
    const grow = (to: string, some = ids) => {
      for (const id of some) s.run("patch", { id, f: { k: `z${id}${to}`.padEnd(300_000, "x") } });
    };
    grow("a");
    const first = w.send(s, BY_K, 0)!;
    // By key, so the short ones first: 4 pairs of 4 rows, which have 300 kB each now.
    expect([first.call.pairs.length, first.call.more]).toEqual([4, true]);
    w.answer(first, w.receive(first));
    w.drain();
    expect(w.valid(BY_K)).toEqual(w.truth(BY_K));
    for (const id of ids) s.run("patch", { id, f: { k: id } });
    w.drain();
    w.start(BY_K);
    expect(s.source.resend()).toBe(true);
    // Only the rows of the first pairs: those of the rest are in no outbox, so the page alone brings them.
    grow("b", ids.slice(0, 4));
    const page = w.send(s, BY_K, 0)!;
    expect(page.call.pairs.map((p) => p.present)).toEqual([false, false, false, false]);
    w.answer(page, w.receive(page));
    // The rest of the page is still to be sent, and the resend is not over before.
    expect([s.source.resend(), s.source.builds().get(BY_K)]).toEqual([false, 1]);
    w.drain();
    expect([w.valid(BY_K), s.source.builds().get(BY_K)]).toEqual([w.truth(BY_K), 2]);
  });

  test("a resend of one bucket ends its page at 1 MiB of keys read, those of other buckets included", () => {
    const w = open(2, 1);
    const [s] = w.shards as [World["shards"][0]];
    const keys = Array.from({ length: 200 }, (_, i) => `${i}`.padEnd(200_000, "x"));
    const other = keys.filter((k) => gidxBucketOf(BY_K, gidxKeyOf([k]), 2) === 1).slice(0, 15);
    const mine = ["a", "b", "c", "d", "e", "f"].find((k) => gidxBucketOf(BY_K, gidxKeyOf([k]), 2) === 0)!;
    s.insert(...other.map((k) => ({ k, n: null })), { k: mine, n: null });
    w.drain();
    s.driver.exec("UPDATE _ember_gidx_lanes SET owed = 1 WHERE index_id = ? AND b = 0", BY_K);
    // 15 keys of the other bucket are 3 MB: two pages without a pair, and the third has the only one.
    expect(World.until(() => s.source.resend())).toBe(3);
    w.drain();
    for (const i of INDEXES) expect(w.valid(i.id)).toEqual(w.truth(i.id));
  });

  test("`work` ends at its limit, those to be opened first, and leaves out what is in flight", () => {
    const w = open(16, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert(...Array.from({ length: 200 }, (_, i) => ({ k: `k${i}`, n: i })));
    expect(s.source.work()).toHaveLength(32);
    expect(s.source.work(5)).toHaveLength(5);
    const five = s.source.work(5).map((x) => w.send(s, x.index, x.b)!);
    const next = s.source.work(5);
    expect([next.length, next.filter((x) => five.some((f) => f.call.index === x.index && f.call.b === x.b))]).toEqual([5, []]);
    for (const f of five) s.source.failed(f.call, "Unavailable", () => 60_000);
    // Those that failed are counted apart, and come last, the soonest first.
    expect(s.source.work(100, 0)).toHaveLength(27);
    expect(s.source.work(4, 2).map((x) => x.nextAt)).toEqual([0, 0, 0, 0, 60_000, 60_000]);
    s.source.failed(w.send(s, five[4]!.call.index, five[4]!.call.b)!.call, "Unavailable", () => 5000);
    expect(s.source.work(0, 1)).toEqual([{ index: five[4]!.call.index, b: five[4]!.call.b, nextAt: 5000, hung: true }]);
    // A bucket that refused has answered: its lane comes first, and not among those that got no answer.
    s.source.failed(w.send(s, five[3]!.call.index, five[3]!.call.b)!.call, "DirectoryBusy", () => 9000, true);
    expect(s.source.work(2, 1).map((x) => [x.nextAt, x.hung])).toEqual([[9000, undefined], [0, undefined], [0, undefined], [5000, true]]);
    expect(s.source.work(0, 1).map((x) => x.nextAt)).toEqual([5000]);
    // Those of the caller's list come after the refused ones and before all others, as many as there are slots of both kinds, and are not among the hung ones.
    const [cut, soonest] = [new Set([0, 1].map((i) => gidxLane(five[i]!.call.index, five[i]!.call.b))), gidxLane(five[4]!.call.index, five[4]!.call.b)];
    expect(s.source.work(2, 1, cut).map((x) => [x.nextAt, x.hung, x.cut])).toEqual([[9000, undefined, undefined], [60_000, true, true], [60_000, true, true], [0, undefined, undefined], [0, undefined, undefined], [5000, true, undefined]]);
    expect(s.source.work(1, 2, cut).map((x) => x.nextAt)).toEqual([9000, 60_000, 60_000, 0, 5000, 60_000]);
    expect(s.source.work(1, 0, cut).map((x) => x.nextAt)).toEqual([9000, 60_000, 0]);
    expect(s.source.work(1, 0, new Set([soonest, ...cut])).map((x) => x.nextAt)).toEqual([9000, 5000, 0]);
    expect(s.source.work(0, 9, cut).map((x) => x.cut)).toEqual([true, true, undefined, undefined]);
    // One without a failure, or that a bucket refused, is what it was.
    const ok = s.source.work(100, 0).filter((x) => !x.nextAt).map((x) => gidxLane(x.index, x.b));
    expect(s.source.work(100, 0, new Set([...ok, gidxLane(five[3]!.call.index, five[3]!.call.b)]))).toEqual(s.source.work(100, 0));
  });

  test("a refusal that comes late makes its lane a refused one, unless the lane went on", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert({ k: "a", n: 1 });
    const { index, b } = s.source.work()[0]!;
    const lane = () => s.driver.exec("SELECT attempts, next_at, hung, last_error FROM _ember_gidx_lanes WHERE index_id = ? AND b = ?", index, b).rows;
    const { call } = w.send(s, index, b)!;
    s.source.failed(call, "no answer", () => 5000);
    expect(s.source.refusedLate(index, b, "busy", 3000)).toBe(true);
    expect(lane()).toEqual([{ attempts: 1, next_at: 5000, hung: 0, last_error: "busy" }]);
    // It is no hung one any more: nothing to say twice.
    expect(s.source.refusedLate(index, b, "busy", 9000)).toBe(false);
    s.source.failed(w.send(s, index, b)!.call, "no answer", () => 6000);
    expect([s.source.refusedLate(index, b, "busy", 9000), lane()]).toEqual([true, [{ attempts: 2, next_at: 9000, hung: 0, last_error: "busy" }]]);
    s.source.failed(w.send(s, index, b)!.call, "no answer", () => 7000);
    const next = w.send(s, index, b)!;
    expect(s.source.refusedLate(index, b, "busy", 9000)).toBe(false);
    w.answer(next, w.receive(next));
    expect(s.source.refusedLate(index, b, "busy", 9000)).toBe(false);
  });

  test("a lane that failed and has nothing left to say is no work: its page went with a restart, and the row is gone", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert({ k: "a", n: 1 });
    w.drain();
    s.driver.exec("UPDATE _ember_gidx_lanes SET attempts = 3, next_at = 7 WHERE index_id = ?", BY_K);
    expect(s.source.work()).toEqual([]);
    s.driver.exec("UPDATE _ember_gidx_lanes SET more = 1 WHERE index_id = ?", BY_K);
    expect(s.source.work()).toEqual([{ index: BY_K, b: 0, nextAt: 7 }]);
    s.driver.exec("UPDATE _ember_gidx_lanes SET owed = 1 WHERE index_id = ?", BY_K);
    expect(s.source.work()).toEqual([]);
  });

  test("the answer to a call from before the resend's page does not count for the page", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert({ k: "old", n: 1 });
    w.drain();
    w.empty(0);
    s.insert({ k: "new", n: 1 });
    const unknown = w.send(s, BY_K, 0)!;
    w.answer(unknown, w.receive(unknown));
    const under = w.send(s, BY_K, 0)!;
    expect(s.source.resend()).toBe(true);
    w.answer(under, w.receive(under));
    w.drain();
    expect(w.valid(BY_K)).toEqual(w.truth(BY_K));
  });
});

describe("a broken history", () => {
  test("a restore to before the first contact: what the buckets have of the undone rows is void", () => {
    const w = open(4, 1);
    const [s] = w.shards as [World["shards"][0]];
    const before = s.snapshot();
    s.insert(...Array.from({ length: 12 }, (_, i) => ({ k: `k${i}`, n: i })));
    w.drain();
    expect(w.valid(BY_K)).toHaveLength(12);
    for (const seen of [true, false]) {
      s.restore(before, { seen });
      expect(s.source.toReopen(), String(seen)).toEqual([0, 1, 2, 3]);
      s.insert({ k: "after", n: 0 });
      w.drain();
      for (const i of INDEXES) expect(w.valid(i.id)).toEqual(w.truth(i.id));
    }
  });

  test("a restore to before the shard had the index opens them all too, although no state is left", () => {
    const w = open(2, 1);
    const [s] = w.shards as [World["shards"][0]];
    const bare = { version: 0, tables: [] } satisfies Snapshot;
    s.insert({ k: "a", n: 1 });
    w.drain();
    s.restore(bare);
    s.driver.transaction(() => s.source.migrated([BY_K, BY_N_K], s.epoch));
    expect(s.source.toReopen()).toEqual([0, 1]);
    // The table is empty, and still the shard is not done with any build before the buckets heard.
    expect([...s.source.builds().values()]).toEqual([0, 0]);
    w.drain();
    expect([w.valid(BY_K), w.valid(BY_N_K)]).toEqual([[], []]);
  });

  test("a first opening that comes after a restore is refused, in every bucket", () => {
    const w = open(2, 1);
    const [s] = w.shards as [World["shards"][0]];
    const before = s.snapshot();
    s.insert(...Array.from({ length: 8 }, (_, i) => ({ k: `k${i}`, n: 1 })));
    const late = [0, 1].map((b) => w.send(s, BY_K, b)!);
    s.restore(before);
    w.drain();
    for (const x of late) expect(w.receive(x)).toEqual({ ok: false, why: "held", nonce: expect.any(String) });
    expect(w.valid(BY_K)).toEqual([]);
    // Also in a bucket that lost its data since: the next build opens every lane the shard has.
    w.empty(0);
    w.build();
    expect(w.receive(late[0]!)).toMatchObject({ ok: false, why: "held" });
    expect(look(w, BY_K, ["k0"])).toEqual({ claimants: [], cursor: null, complete: true });
  });

  test("the rule runs once, and a restart goes on with the resend where it was", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert(...Array.from({ length: 3 * GIDX_BATCH }, () => ({ k: "same", n: null })));
    w.drain();
    s.restore(s.snapshot());
    s.source.reopen(0);
    const opened: string[] = [];
    const pages = World.until(() => {
      if (!s.source.resend()) return false;
      for (const x of s.source.work()) {
        const sent = w.send(s, x.index, x.b);
        if (sent?.call.kind === "open") opened.push(x.index);
        if (sent) w.answer(sent, w.receive(sent));
      }
      expect(s.source.checkEpoch(s.epoch)).toBe(false);
      s.boot();
      return true;
    });
    // 1,500 rows are three full pages and an empty one, for each index. The first is read twice: the bucket named the
    // nonce it holds, and the shard started again before it could use it.
    expect(pages).toBe(9);
    // Opened once in the bucket, not once more by the resend's start.
    expect(opened.sort()).toEqual([BY_K, BY_K, BY_N_K, BY_N_K].sort());
    w.drain();
    expect(w.valid(BY_K)).toEqual(w.truth(BY_K));
  });

  test("an import's steps take the state along: no resend", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert({ k: "a", n: 1 });
    w.drain();
    s.source.carry(s.epoch, "imported");
    s.epoch = "imported";
    s.boot();
    expect([s.source.toReopen(), s.source.work(), s.source.resend()]).toEqual([[], [], false]);
    // A resend in progress goes on, too.
    w.builds.set(BY_K, 2);
    s.boot();
    expect(s.source.resend()).toBe(true);
    s.source.carry(s.epoch, "again");
    s.epoch = "again";
    s.boot();
    expect(s.driver.exec("SELECT index_id FROM _ember_gidx_job").rows).toEqual([{ index_id: BY_K }]);
    w.drain();
    expect(s.source.builds().get(BY_K)).toBe(2);
  });
});

describe("builds, removal and erasure", () => {
  test("complete needs `ready` for the build, the same secret, and no source that says more", () => {
    const w = open(1, 2);
    const [s] = w.shards as [World["shards"][0]];
    expect(look(w, BY_K, ["a"])).toEqual({ claimants: [], cursor: null, complete: false });
    s.insert({ k: "a", n: 1 });
    w.drain();
    expect(look(w, BY_K, ["a"])).toMatchObject({ claimants: [{ shard: "t:0", more: false }], complete: false });
    w.build();
    expect(look(w, BY_K, ["a"]).complete).toBe(true);
    expect(look(w, BY_K, ["a"], { check: "other" }).complete).toBe(false);
    expect(look(w, BY_K, ["a"], { build: 3 }).complete).toBe(false);
    // A resend that is owed says so in the next call.
    w.builds.set(BY_K, 3);
    s.boot();
    s.insert({ k: "z", n: 1 });
    const sent = w.send(s, BY_K, 0)!;
    w.answer(sent, w.receive(sent));
    expect([sent.call.more, look(w, BY_K, ["a"], { build: 2 }).complete]).toEqual([true, false]);
    w.drain();
    expect(look(w, BY_K, ["a"], { build: 2 }).complete).toBe(true);
  });

  test("a source from before the index was removed does not hold `complete` back once it is void", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert(...Array.from({ length: GIDX_BATCH + 1 }, () => ({ k: "a", n: 1 })));
    const first = w.send(s, BY_K, 0)!;
    w.answer(first, w.receive(first));
    expect(first.call.more).toBe(true);
    // The index goes, the rows go, and it comes back before the bucket dropped it.
    s.driver.exec("DELETE FROM rows");
    s.driver.transaction(() => s.source.migrated([BY_K, BY_N_K], s.epoch));
    w.build();
    expect(look(w, BY_K, ["a"])).toEqual({ claimants: [], cursor: null, complete: true });
  });

  test("a shard is not done with a build while a lane is still to be opened", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    const [id] = s.insert({ k: "a", n: 1 }) as [string];
    w.drain();
    s.run("del", { id });
    w.drain();
    for (const i of INDEXES) w.builds.set(i.id, 2);
    s.boot();
    // No row is left, so each resend is over at once; the bucket has not heard of the build yet.
    World.until(() => s.source.resend());
    expect([...s.source.builds().values()]).toEqual([0, 0]);
    w.drain();
    expect([...s.source.builds().values()]).toEqual([2, 2]);
  });

  test("an opening that replaces a nonce is refused by a bucket that holds none", () => {
    const w = open(1, 1);
    const opening = { kind: "open", check: "secret", shard: "t:9", index: BY_K, build: 1, nonce: "x", v: 1, more: false, pairs: [] } as const;
    expect(w.bucket(0).receive({ ...opening, pairs: [], was: "gone" })).toEqual({ ok: false, why: "held", nonce: null });
    expect(w.bucket(0).receive({ ...opening, pairs: [], was: null })).toEqual({ ok: true, ep: 1 });
  });

  test("an index that the env gives no build waits: nothing is sent, and no lookup is complete", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert(...Array.from({ length: GIDX_BATCH + 1 }, (_, i) => ({ k: `k${i}`, n: 1 })));
    w.builds.set(BY_K, 2);
    s.boot();
    expect(s.source.resend()).toBe(true);
    // The version before it does not send the index, and its resend in progress does not hold back the other index's.
    w.builds.set(BY_K, 0);
    w.builds.set(BY_N_K, 2);
    s.boot();
    expect(w.send(s, BY_K, 0)).toBeNull();
    const of = (calls: GidxCall[]) => new Set(calls.map((c) => c.index));
    expect([of(w.drain()), s.source.builds().get(BY_K)]).toEqual([new Set([BY_N_K]), 1]);
    expect(s.source.builds().get(BY_N_K)).toBe(2);
    expect(look(w, BY_K, ["k0"]).complete).toBe(false);
    w.build();
    expect([w.valid(BY_K), look(w, BY_K, ["k0"]).complete, look(w, BY_K, ["k0"], { build: 0 }).complete]).toEqual([w.truth(BY_K), true, false]);
  });

  test("`ready` is refused after the bucket lost its data or it was taken back; a source that was not heard since is void", () => {
    const w = open(1, 2);
    const [s, idle] = w.shards as [World["shards"][0], World["shards"][0]];
    for (const x of w.shards) x.insert({ k: "a", n: 1 });
    w.drain();
    const { inc } = w.bucket(0).announce(BY_K, 2, "secret");
    expect(w.bucket(0).withdraw(BY_K, 3)).toBe(true);
    expect(w.bucket(0).ready(BY_K, 2, inc, "secret")).toBe(false);
    const { inc: again } = w.bucket(0).announce(BY_K, 2, "secret");
    // `idle` did not call since: the CLI says it is done, with no row here.
    s.insert({ k: "b", n: 1 });
    w.drain([s]);
    expect(w.bucket(0).ready(BY_K, 2, again, "secret")).toBe(true);
    expect(look(w, BY_K, ["a"]).claimants.map((c) => c.shard)).toEqual([s.name]);
    expect(idle.docs()).toHaveLength(1);
    w.empty(0);
    expect(w.bucket(0).ready(BY_K, 2, again, "secret")).toBe(false);
  });

  test("`ready` is refused for a build that the bucket never heard of: no source of it can have that number", () => {
    const w = open(1, 1);
    w.shards[0]!.insert({ k: "a", n: 1 });
    w.drain();
    const { inc } = w.bucket(0).announce(BY_K, 7, "secret");
    expect(w.bucket(0).ready(BY_K, 900, inc, "secret")).toBe(false);
    expect(look(w, BY_K, ["a"]).claimants).toHaveLength(1);
    expect(look(w, BY_K, ["a"], { build: 900 })).toMatchObject({ complete: false });
    expect(w.bucket(0).ready(BY_K, 7, inc, "secret")).toBe(true);
  });

  test("a withdrawal that comes after a later build leaves its `ready`; one that is sent again changes nothing more", () => {
    const w = open(1, 1);
    w.shards[0]!.insert({ k: "a", n: 1 });
    w.build();
    const removal = w.builds.get(BY_K)! + 1;
    expect(w.bucket(0).withdraw(BY_K, removal)).toBe(true);
    expect(look(w, BY_K, ["a"]).complete).toBe(false);
    w.removed.set(BY_K, removal);
    w.build();
    expect(look(w, BY_K, ["a"]).complete).toBe(true);
    // The deploy that removed the index slept past its lock, and wakes now.
    expect(w.bucket(0).withdraw(BY_K, removal)).toBe(false);
    expect(look(w, BY_K, ["a"]).complete).toBe(true);
    w.bucket(0).remove(BY_K, w.builds.get(BY_K)! + 1);
    expect(w.bucket(0).withdraw(BY_K, w.builds.get(BY_K)! + 1)).toBe(true);
  });

  test("a removed index is gone at once and deleted in pages, sources too; the other one keeps its own", () => {
    const w = open(1, 3);
    for (const s of w.shards) s.insert(...Array.from({ length: 2 }, (_, i) => ({ k: `k${i}`, n: 1 })));
    w.drain();
    w.build();
    const count = (t: string) => Number(w.buckets[0]!.driver.exec(`SELECT count(*) AS n FROM _ember_gidx${t}`).rows[0]!.n);
    expect([w.bucket(0).drop(4), w.bucket(0).remove(BY_K, 3)]).toEqual([false, true]);
    expect(look(w, BY_K, ["k0"])).toEqual({ claimants: [], cursor: null, complete: false });
    const left: number[][] = [];
    World.until(() => w.bucket(0).drop(4) && left.push([count(""), count("_sources"), count("_indexes")]));
    expect(left).toEqual([[8, 6, 3], [6, 6, 3], [6, 3, 3], [6, 3, 2]]);
    expect([w.valid(BY_N_K), look(w, BY_N_K, [1, "k0"]).complete]).toEqual([w.truth(BY_N_K), true]);
  });

  test("`work` does what is owed and says when it is over: a removal, then a sweep, which starts again at once if a shard was forgotten behind it", () => {
    const w = open(1, 2);
    const [s, other] = w.shards as [World["shards"][0], World["shards"][0]];
    for (const x of w.shards) x.insert(...Array.from({ length: 4 }, (_, i) => ({ k: `k${i}`, n: 1 })));
    w.drain();
    w.build();
    const { driver } = w.buckets[0]!;
    let owed = 0;
    const bucket = new GidxBucket(driver, () => `w${w.nonces++}`, () => owed++);
    const count = (t: string) => Number(driver.exec(`SELECT count(*) AS n FROM ${t}`).rows[0]!.n);
    w.sweep(0, 100);
    expect([bucket.nextAt(), bucket.work(3), count("_ember_gidx")]).toEqual([null, null, 16]);
    bucket.forget(s.name);
    expect([owed, bucket.nextAt(), bucket.work(3)]).toEqual([1, 0, 0]);
    // Behind the pass, which has begun: another one follows, and `owed` is not called for it.
    bucket.forget(other.name);
    bucket.remove(BY_N_K, 9);
    const turns = World.until(() => bucket.work(3) === 0);
    expect([owed, turns < 20, count("_ember_gidx"), count("_ember_gidx_sources"), count("_ember_gidx_indexes")]).toEqual([2, true, 0, 0, 2]);
    expect([bucket.nextAt(), bucket.erasing(), count("_ember_gidx_sweep")]).toEqual([null, false, 0]);
  });

  /** A bucket and `n` shards with 5 entries each, which open their lane anew with `reopen`, as after a new build. */
  function crowd(n: number) {
    const w = open(1, 0);
    const { driver } = w.buckets[0]!;
    let read = 0;
    const counting = { exec: (sql: string, ...p: never[]) => (/FROM _ember_gidx e/.test(sql) ? ((r) => ((read += r.rows.length), r))(driver.exec(sql, ...p)) : driver.exec(sql, ...p)), transaction: driver.transaction.bind(driver) } as typeof driver;
    const bucket: GidxBucket = new GidxBucket(counting, () => `i${w.nonces++}`, undefined, () => w.now);
    const call = (i: number, epoch: number) =>
      bucket.receive({ kind: "open", shard: `o:${i}`, check: "secret", index: BY_K, build: epoch, was: epoch > 1 ? `x${i}/${epoch - 1}` : null, nonce: `x${i}/${epoch}`, v: 1, more: false, pairs: Array.from({ length: 5 }, (_, x) => ({ dk: digest(BY_K, gidxKeyOf([`${i}/${x}`])), id: `r${i}/${x}/${epoch}`, present: true })) });
    for (let i = 0; i < n; i++) expect(call(i, 1)).toMatchObject({ ok: true });
    const count = (t = "", where = "1") => Number(driver.exec(`SELECT count(*) AS n FROM _ember_gidx${t} WHERE ${where}`).rows[0]!.n);
    return { w, bucket, call, count, read: () => read, alarm: () => ((at) => at !== null && at <= w.now && bucket.work(100) !== null)(bucket.nextAt()) };
  }

  test("shards that open their lanes anew one after another share a pass per wait: not one each", () => {
    const n = 400;
    const { w, bucket, call, count, read, alarm } = crowd(n);
    expect(bucket.nextAt()).toBeNull();
    // One a second, and as many turns of the alarm as are due in it.
    for (let i = 0; i < n; i++) {
      call(i, 2);
      w.now += 1000;
      World.until(alarm);
    }
    const arrivals = n * 1000;
    w.now += GIDX_SWEEP_MS;
    World.until(alarm);
    w.now += GIDX_SWEEP_MS;
    World.until(alarm);
    // Each pass reads what is there: at most the entries of both builds.
    expect(read() / (n * 10)).toBeLessThanOrEqual(Math.ceil(arrivals / GIDX_SWEEP_MS) + 1);
    expect([count(), count("", "id LIKE '%/1'"), bucket.nextAt()]).toEqual([n * 5, 0, null]);
  });

  test("a pass that waits: later deliveries do not postpone it, a restart keeps it, and what an operator asks brings it forward", () => {
    const { w, bucket, call, count } = crowd(4);
    call(0, 2);
    expect([bucket.nextAt(), bucket.work(100), count()]).toEqual([GIDX_SWEEP_MS, GIDX_SWEEP_MS, 25]);
    w.now = 1000;
    call(1, 2);
    // The object starts again: the time is stored.
    const after = new GidxBucket(w.buckets[0]!.driver, () => "z", undefined, () => w.now);
    expect([after.nextAt(), after.erasing()]).toEqual([GIDX_SWEEP_MS, false]);
    after.forget("o:3");
    expect([after.nextAt(), after.erasing(), after.work(100), after.erasing(), count()]).toEqual([0, true, null, false, 15]);
    // `ready`, for what the shards that did not come left (here `o:2`), and a removal: the same.
    call(0, 3);
    expect(after.nextAt()).toBe(1000 + GIDX_SWEEP_MS);
    after.ready(BY_K, 2, after.announce(BY_K, 2, "secret").inc, "secret");
    expect([after.nextAt(), after.work(100), count()]).toEqual([0, null, 10]);
    call(1, 3);
    after.remove(BY_K, 3);
    expect([after.nextAt(), World.until(() => after.work(100) === 0), after.nextAt(), count()]).toEqual([0, 2, 1000 + GIDX_SWEEP_MS, 0]);
  });

  test("what comes behind a running pass: a delivery's waits after it, and a forgotten shard's is at once", () => {
    const { w, bucket, call, count } = crowd(4);
    bucket.forget("o:0");
    expect(bucket.work(4)).toBe(0);
    call(1, 2);
    expect([World.until(() => bucket.work(4) === 0) > 1, bucket.nextAt(), count("_sources")]).toEqual([true, GIDX_SWEEP_MS, 3]);
    w.now = GIDX_SWEEP_MS;
    expect(bucket.work(4)).toBe(0);
    call(2, 2);
    bucket.forget("o:3");
    call(1, 3);
    World.until(() => bucket.work(4) === 0);
    expect([bucket.nextAt(), bucket.erasing(), count("_sources"), count()]).toEqual([null, false, 2, 10]);
  });

  test("shards forgotten by the thousand: their number is not in what each turn stores, and a turn deletes at most its limit of names", () => {
    const n = 1500;
    const { bucket, count } = crowd(n);
    for (let i = 0; i < n; i++) bucket.forget(`o:${i}`);
    const longest: number[] = [];
    const names = [n];
    World.until(() => {
      const at = bucket.work(100);
      longest.push(count("_sweep") && Number(count("_sweep", "length(cursor) > 200")));
      names.push(count("_sources"));
      return at === 0;
    }, 200);
    expect([Math.max(...longest), Math.max(...names.slice(1).map((x, i) => names[i]! - x)), names.at(-1), count()]).toEqual([0, 100, 0, 0]);
  });

  test("a shard forgotten behind the pass keeps its name until the next one has seen all its entries", () => {
    const { bucket, count } = crowd(6);
    bucket.forget("o:5");
    // The pass is at its last entries when the others are forgotten.
    for (let i = 0; i < 6; i++) bucket.work(4);
    for (let i = 0; i < 5; i++) bucket.forget(`o:${i}`);
    const orphans = () => count("", "src NOT IN (SELECT src FROM _ember_gidx_sources)");
    const seen: number[] = [];
    World.until(() => (bucket.work(4), seen.push(orphans()), bucket.nextAt() === 0));
    expect([Math.max(...seen), count(), count("_sources"), bucket.erasing()]).toEqual([0, 0, 0, false]);
  });

  test("a sweep is owed when an epoch ends that left entries, and when a build leaves a source behind", () => {
    const w = open(1, 2);
    const [s, idle] = w.shards as [World["shards"][0], World["shards"][0]];
    for (const x of w.shards) x.insert({ k: "a", n: 1 });
    w.drain();
    const left = (x: World["shards"][0]) => Number(w.buckets[0]!.driver.exec("SELECT count(*) AS n FROM _ember_gidx e JOIN _ember_gidx_sources s ON s.src = e.src WHERE s.shard = ?", x.name).rows[0]!.n);
    const sweep = () => {
      const waits = w.bucket(0).nextAt();
      w.sweep(0, 100);
      return waits === null ? null : waits - w.now;
    };
    expect(sweep()).toBeNull();
    const before = s.snapshot();
    s.insert({ k: "b", n: 1 });
    w.drain();
    s.restore(before);
    w.drain();
    expect([left(s), sweep(), left(s)]).toEqual([4, 0, 2]);
    // `idle` said nothing in this build, and the CLI was told it is done.
    const { inc } = w.bucket(0).announce(BY_K, 2, "secret");
    s.insert({ k: "c", n: 1 });
    w.drain([s]);
    w.bucket(0).ready(BY_K, 2, inc, "secret");
    expect([left(idle), sweep(), left(idle)]).toEqual([2, -w.now, 1]);
  });

  test("two deploys at once: a build that is numbered before a removal is not `ready` after it, and one numbered later stays", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert({ k: "a", n: 1 });
    w.drain();
    const first = w.start(BY_K);
    w.drain();
    // The other deploy's removal has the number 3, and the pages of its drop go on during the walk's end.
    expect(w.bucket(0).remove(BY_K, 3)).toBe(true);
    expect(w.bucket(0).drop(1)).toBe(true);
    expect([w.bucket(0).ready(BY_K, first.build, first.incs[0]!, "secret"), look(w, BY_K, ["a"]).complete]).toEqual([false, false]);
    // What the first build's shards still send is refused, and a build must have a number after the removal's.
    s.insert({ k: "b", n: 1 });
    const late = w.send(s, BY_K, 0)!;
    expect([w.receive(late), w.bucket(0).announce(BY_K, 3, "secret").least]).toEqual([{ ok: false, why: "old" }, 4]);
    s.source.failed(late.call, "old", () => 0);
    w.removed.set(BY_K, 3);
    w.build();
    expect(w.bucket(0).remove(BY_K, 3)).toBe(false);
    World.until(() => w.bucket(0).drop(1));
    expect([w.valid(BY_K), look(w, BY_K, ["a"]).complete]).toEqual([w.truth(BY_K), true]);
  });

  test("a registry that went back learns the highest number from a bucket", () => {
    const w = open(1, 1);
    w.bucket(0).announce(BY_K, 7, "secret");
    expect([w.bucket(0).announce(BY_K, 5, "secret").least, w.bucket(0).announce(BY_K, 8, "secret").least, w.bucket(0).announce(BY_K, 9, "secret", 10).least]).toEqual([7, 8, 10]);
  });

  test("nothing from before a removal counts once the index is back, also in a bucket that lost its data", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    const [id] = s.insert({ k: "a", n: 1 }) as [string];
    const opening = w.send(s, BY_K, 0)!;
    w.answer(opening, w.receive(opening));
    s.run("patch", { id, f: { note: "x", k: "b" } });
    const batch = w.send(s, BY_K, 0)!;
    w.answer(batch, w.receive(batch));
    for (const wiped of [false, true]) {
      // The version without the index: no pair is written, and the last row goes. Then the index is back.
      w.bucket(0).withdraw(BY_K, w.builds.get(BY_K)! + 1);
      s.driver.exec("DELETE FROM rows");
      s.driver.transaction(() => s.source.migrated([BY_K], s.epoch));
      w.removed.set(BY_K, w.builds.get(BY_K)! + 1);
      if (wiped) w.empty(0);
      w.build();
      expect([w.receive(opening), w.receive(batch)]).toEqual([{ ok: false, why: "old" }, { ok: false, why: "old" }]);
      expect(look(w, BY_K, ["a"])).toEqual({ claimants: [], cursor: null, complete: true });
      expect(look(w, BY_K, ["b"])).toEqual({ claimants: [], cursor: null, complete: true });
    }
  });

  test("a version from before the removal, put back: its calls are refused, and its lookups are not complete", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert({ k: "a", n: 1 });
    w.drain();
    w.build();
    const before = w.builds.get(BY_K)!;
    w.bucket(0).withdraw(BY_K, before + 1);
    w.bucket(0).remove(BY_K, before + 1);
    w.removed.set(BY_K, before + 1);
    s.driver.transaction(() => s.source.migrated([BY_K], s.epoch));
    w.build();
    const now = w.builds.get(BY_K)!;
    w.builds.set(BY_K, before);
    s.boot();
    s.insert({ k: "b", n: 1 });
    expect(w.receive(w.send(s, BY_K, 0)!)).toEqual({ ok: false, why: "old" });
    expect(look(w, BY_K, ["b"])).toEqual({ claimants: [], cursor: null, complete: false });
    w.builds.set(BY_K, now);
    s.boot();
    w.drain();
    expect(look(w, BY_K, ["b"])).toMatchObject({ claimants: [{ shard: s.name }], complete: true });
  });

  test("a bucket's resend that a version holding the index back cut off is owed again", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert({ k: "a", n: 1 });
    w.drain();
    w.build();
    const build = w.builds.get(BY_K)!;
    w.empty(0);
    s.insert({ k: "b", n: 1 });
    const unknown = w.send(s, BY_K, 0)!;
    w.answer(unknown, w.receive(unknown));
    expect(s.source.resend()).toBe(true);
    w.builds.set(BY_K, 0);
    s.boot();
    s.source.resend();
    w.builds.set(BY_K, build);
    s.boot();
    w.drain();
    expect(w.valid(BY_K)).toEqual(w.truth(BY_K));
  });

  // The model has it too: its seeded bug `held-back-resent`.
  test("a lane that is owed a resend waits while its index is held back: nothing is started for it, over and over", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    // More than a page, and no key in it: nothing to wait for between two pages.
    s.insert(...Array.from({ length: 501 }, () => ({ n: 1 })), { k: "a", n: 1 });
    w.drain();
    s.driver.exec("UPDATE _ember_gidx_lanes SET owed = 1 WHERE index_id = ?", BY_K);
    const build = w.builds.get(BY_K)!;
    w.builds.set(BY_K, 0);
    s.boot();
    expect([s.source.owesStep(), World.until(() => s.source.resend())]).toEqual([false, 0]);
    w.builds.set(BY_K, build);
    s.boot();
    expect([s.source.owesStep(), World.until(() => s.source.resend())]).toEqual([true, 2]);
    w.drain();
    expect([s.source.owesStep(), w.valid(BY_K)]).toEqual([false, w.truth(BY_K)]);
  });

  test("a resend starts over when the tables were rewritten: a row's number may be another one", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    // No key: a page waits for no answer, and its end is stored at once.
    s.insert(...Array.from({ length: 501 }, () => ({ n: 1 })));
    w.drain();
    for (const rewind of [false, true]) {
      w.start(BY_K);
      expect(s.source.resend()).toBe(true);
      if (rewind) s.source.rewind();
      expect(World.until(() => s.source.resend()), String(rewind)).toBe(rewind ? 2 : 1);
    }
  });

  test("an index that comes back starts anew in the shard: its lanes are gone, and it is not done while it has rows", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert({ k: "a", n: 1 });
    w.drain();
    const lanes = () => s.driver.exec("SELECT index_id FROM _ember_gidx_lanes").rows.map((r) => r.index_id);
    expect(lanes().sort()).toEqual([BY_K, BY_N_K].sort());
    s.driver.transaction(() => s.source.migrated([BY_K], s.epoch));
    expect([lanes(), s.source.builds().get(BY_K), s.source.builds().get(BY_N_K)]).toEqual([[BY_N_K], 0, 1]);
    w.empty(0);
    w.drain();
    expect(w.valid(BY_K)).toEqual(w.truth(BY_K));
  });

  test("two buckets that lost their data are each resent", () => {
    const w = open(2, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert(...Array.from({ length: 12 }, (_, i) => ({ k: `k${i}`, n: i })));
    w.drain();
    for (const b of [0, 1]) w.empty(b);
    // One change in each finds it out, before the first resend starts.
    s.insert(...Array.from({ length: 12 }, (_, i) => ({ k: `l${i}`, n: i })));
    for (const x of s.source.work()) {
      const sent = w.send(s, x.index, x.b)!;
      w.answer(sent, w.receive(sent));
    }
    expect(s.driver.exec("SELECT sum(owed) AS n FROM _ember_gidx_lanes").rows[0]!.n).toBe(4);
    w.drain();
    for (const i of INDEXES) expect(w.valid(i.id)).toEqual(w.truth(i.id));
  });

  test("a forgotten shard is void at once, and the sweep takes its entries and its name; if it writes again it sends all", () => {
    const w = open(1, 2);
    const [s, other] = w.shards as [World["shards"][0], World["shards"][0]];
    for (const x of w.shards) x.insert(...Array.from({ length: 4 }, (_, i) => ({ k: `k${i}`, n: 1 })));
    w.drain();
    w.build();
    const known = () => [s.name, other.name, "t:none"].map((x) => w.bucket(0).known(x));
    expect(known()).toEqual([true, true, false]);
    expect([w.bucket(0).forget(s.name), w.bucket(0).forget("t:none")]).toEqual([true, false]);
    // Before the sweep as well.
    expect(known()).toEqual([false, true, false]);
    expect(w.valid(BY_K)).toEqual(w.truth(BY_K, [other]));
    const count = (t: string) => Number(w.buckets[0]!.driver.exec(`SELECT count(*) AS n FROM ${t}`).rows[0]!.n);
    expect([w.sweep(0, 3), count("_ember_gidx"), count("_ember_gidx_sources")]).toEqual([6, 8, 2]);
    s.insert({ k: "back", n: 1 });
    w.drain();
    expect(known()).toEqual([true, true, false]);
    for (const i of INDEXES) expect(w.valid(i.id)).toEqual(w.truth(i.id));
    // The same, when it writes before the sweep.
    w.bucket(0).forget(s.name);
    s.insert({ k: "again", n: 1 });
    w.drain();
    for (const i of INDEXES) expect(w.valid(i.id)).toEqual(w.truth(i.id));
  });

  test("a sweep that ends after the shard wrote again leaves its source", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert(...Array.from({ length: 4 }, (_, i) => ({ k: `k${i}`, n: 1 })));
    w.drain();
    w.build();
    w.bucket(0).forget(s.name);
    w.bucket(0).work(1);
    s.insert({ k: "again", n: 1 });
    w.drain();
    w.sweep(0, 1);
    for (const i of INDEXES) expect(w.valid(i.id)).toEqual(w.truth(i.id));
    expect(look(w, BY_K, ["again"])).toMatchObject({ claimants: [{ shard: s.name }], complete: true });
  });

  test("a first opening that comes after `forget` and its sweep does not pass for the lane", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert({ k: "a", n: 1 });
    const opening = w.send(s, BY_K, 0)!;
    w.answer(opening, w.receive(opening));
    s.insert({ k: "b", n: 1 });
    w.drain();
    for (const i of INDEXES) expect(w.bucket(0).ready(i.id, 1, w.bucket(0).announce(i.id, 1, "secret").inc, "secret")).toBe(true);
    w.bucket(0).forget(s.name);
    w.sweep(0, 10);
    expect(w.receive(opening).ok).toBe(true);
    // With the lane's own nonce and epoch in the bucket, this one would be accepted, and `b` would be missing for good.
    s.insert({ k: "c", n: 1 });
    w.drain();
    expect([w.valid(BY_K), look(w, BY_K, ["b"]).complete]).toEqual([w.truth(BY_K), true]);
  });

  test("a lookup has one claimant per shard with 5 ids, and pages of 100 shards; a page may be empty and go on", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    s.insert(...Array.from({ length: 7 }, () => ({ k: "a", n: 1 })));
    w.drain();
    const send = (shard: string, more = false) => w.bucket(0).receive({ kind: "open", shard, check: "secret", index: BY_K, build: 1, was: null, nonce: `x${shard}`, v: 1, more, pairs: [{ dk: keyOf(BY_K, "a").dk, id: `rows_${shard}`, present: true }] });
    for (let i = 0; i < 205; i++) send(`o:${i}`);
    // The first 150 of them stop counting.
    for (let i = 0; i < 150; i++) w.bucket(0).forget(`o:${i}`);
    const pages = [look(w, BY_K, ["a"])];
    World.until(() => pages.at(-1)!.cursor && pages.push(look(w, BY_K, ["a"], { cursor: pages.at(-1)!.cursor })));
    expect(pages.map((p) => p.claimants.length)).toEqual([1, 49, 6]);
    expect(pages[0]!.claimants[0]).toMatchObject({ shard: s.name, more: true });
    expect(pages[0]!.claimants[0]!.ids).toHaveLength(5);
    expect(() => look(w, BY_K, ["a"], { cursor: "x" })).toThrow(/not a cursor/);
  });

  test("a cursor is of one key: with another one, or made up, it passes over nobody", () => {
    const w = open(1, 1);
    const claim = (shard: string, k: string) => w.bucket(0).receive({ kind: "open", shard, check: "secret", index: BY_K, build: 1, was: null, nonce: `x${shard}`, v: 1, more: false, pairs: [{ dk: keyOf(BY_K, k).dk, id: `rows_${shard}`, present: true }] });
    claim("o:first", "b");
    for (let i = 0; i < 101; i++) claim(`o:${i}`, "a");
    const { cursor } = look(w, BY_K, ["a"]);
    expect(look(w, BY_K, ["a"], { cursor }).claimants).toHaveLength(1);
    const [inc] = cursor!.split(":");
    for (const other of [cursor, `${inc}:999999`, `${inc}:999999:000000000000`]) expect(() => look(w, BY_K, ["b"], { cursor: other! }), other!).toThrow(/not a cursor/);
  });

  test("what comes under another secret than the build's is refused, not lost: the shard keeps it until the secret is back", () => {
    const w = open(1, 1);
    const [s] = w.shards as [World["shards"][0]];
    w.build();
    s.insert({ k: "a", n: 1 });
    const sent = w.send(s, BY_K, 0)!;
    // The secret was changed by hand: other digests, and another check value.
    const other = { ...sent, msg: { ...sent.msg, check: "other", pairs: sent.msg.pairs.map((p) => ({ ...p, dk: p.dk.map((x) => x ^ 1) })) } };
    const reply = w.receive(other);
    expect(reply).toEqual({ ok: false, why: "secret" });
    w.answer(sent, reply);
    expect([w.valid(BY_K), s.source.lag(BY_K)]).toMatchObject([[], { waiting: 1, failing: 1, lastError: "secret" }]);
    w.drain();
    expect(look(w, BY_K, ["a"])).toMatchObject({ claimants: [{ shard: s.name }], complete: true });
  });

  test("a build has one secret: the same build with another one, or a later one, is not complete until every shard sent its rows again", () => {
    const w = open(1, 1);
    const b = w.bucket(0);
    const first = b.announce(BY_K, 5, "secret");
    expect(b.announce(BY_K, 5, "secret")).toEqual(first);
    expect([b.ready(BY_K, 5, first.inc, "other"), b.ready(BY_K, 5, first.inc, "secret")]).toEqual([false, true]);
    const complete = (build: number, check: string) => look(w, BY_K, ["a"], { build, check }).complete;
    expect([complete(5, "secret"), complete(5, "other")]).toEqual([true, false]);
    const again = b.announce(BY_K, 5, "other");
    expect([again.inc === first.inc, b.ready(BY_K, 5, first.inc, "other"), complete(5, "secret"), complete(5, "other")]).toEqual([false, false, false, false]);
    expect(b.ready(BY_K, 5, again.inc, "other")).toBe(true);
    const later = b.announce(BY_K, 6, "secret");
    expect([complete(5, "other"), complete(5, "secret"), b.ready(BY_K, 6, later.inc, "secret"), complete(6, "secret")]).toEqual([false, false, true, true]);
  });

  test("a cursor from before the bucket lost its data starts again, and its page is not complete", () => {
    const w = open(1, 1);
    const claim = () => {
      for (let i = 0; i < 120; i++) w.bucket(0).receive({ kind: "open", shard: `o:${i}`, check: "secret", index: BY_K, build: 1, was: null, nonce: `x${i}`, v: 1, more: false, pairs: [{ dk: keyOf(BY_K, "a").dk, id: `rows_${i}`, present: true }] });
      w.bucket(0).ready(BY_K, 1, w.bucket(0).announce(BY_K, 1, "secret").inc, "secret");
    };
    claim();
    const first = look(w, BY_K, ["a"]);
    expect(first).toMatchObject({ complete: true, cursor: expect.any(String) });
    w.empty(0);
    claim();
    // The sources have other numbers now: from the old one on, a claimant could be missing.
    const again = look(w, BY_K, ["a"], { cursor: first.cursor });
    expect([again.claimants.length, again.complete]).toEqual([100, false]);
    expect(look(w, BY_K, ["a"], { cursor: again.cursor })).toMatchObject({ complete: true, cursor: null });
  });
});

/** Mulberry32. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe("random histories", () => {
  /**
   * One history. After every step, §4's invariant 4: with `complete`, every row's key has a valid entry, unless its pair
   * still waits in the shard, or the shard's history broke and the bucket has not heard. At the end, invariants 2 and 7.
   */
  function run(seed: number): void {
    const w = open(2, 2);
    const rnd = random(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const doc = () => ({ k: pick([undefined, "a", "b", "c"]), n: pick([null, 1]) });
    const [flying, old]: [Sent[], Sent[]] = [[], []];
    const snapshots = new Map<World["shards"][0], Snapshot[]>(w.shards.map((s) => [s, [s.snapshot()]]));
    /** What was told to forget a shard, until the shard writes there again and its history counts as broken. */
    const forgotten = new Set<string>();
    /** Each may make a shard's next call find its lane gone; nothing else may. */
    let faults = 0;
    let restores = 0;
    /** Buckets that have not heard yet that a shard's history broke. */
    const unheard = new Map(w.shards.map((s) => [s, new Set<string>()]));
    let walk: { id: string; build: number; incs: string[] } | undefined;
    const settle = (s: World["shards"][0]) => {
      const closed = s.source.toReopen();
      for (const k of unheard.get(s)!) {
        const [id, b] = k.split("/") as [string, string];
        const lane = s.driver.exec("SELECT ep FROM _ember_gidx_lanes WHERE index_id = ? AND b = ?", id, Number(b)).rows[0];
        if (!closed.includes(Number(b)) && lane?.ep !== 0) unheard.get(s)!.delete(k);
      }
    };
    const breakHistory = (s: World["shards"][0]) => {
      for (const k of forgotten) if (k.startsWith(`${s.name}/`)) forgotten.delete(k);
      for (const i of INDEXES) for (let b = 0; b < w.n; b++) unheard.get(s)!.add(`${i.id}/${b}`);
    };
    const ops: Array<[number, () => void]> = [
      [6, () => pick(w.shards).insert(doc())],
      [6, () => {
        const s = pick(w.shards);
        const d = pick(s.docs());
        if (d && rnd() < 0.3) s.run("del", { id: d._id });
        else if (d) s.run("patch", { id: d._id, f: doc() });
      }],
      [12, () => {
        const s = pick(w.shards);
        for (const b of s.source.toReopen()) if (rnd() < 0.5) s.source.reopen(b);
        s.driver.transaction(() => s.source.resend());
        const x = pick(s.source.work());
        const sent = x && w.send(s, x.index, x.b);
        if (sent) flying.push(sent);
      }],
      [12, () => {
        const sent = flying.splice(Math.floor(rnd() * flying.length), 1)[0];
        if (!sent) return;
        old.push(sent);
        const lost = rnd();
        const reply = lost < 0.15 ? undefined : w.receive(sent);
        // Not received, or received and the answer lost: the shard cannot tell.
        if (!reply || lost < 0.3) sent.shard.source.failed(sent.call, "Unavailable", () => 0);
        else {
          const { epoch } = sent.shard;
          w.answer(sent, reply);
          if (!reply.ok && reply.why === "behind" && sent.shard.source.toReopen().length === w.n && epoch === sent.shard.epoch) breakHistory(sent.shard);
        }
      }],
      [4, () => {
        const late = pick(old);
        if (late) w.receive(late);
      }],
      [2, () => pick(w.shards).boot()],
      [1, () => {
        const s = pick(w.shards);
        snapshots.get(s)!.push(s.snapshot());
      }],
      [1, () => {
        const s = pick(w.shards);
        breakHistory(s);
        restores++;
        s.restore(pick(snapshots.get(s)!), { seen: rnd() < 0.5 });
      }],
      [1, () => {
        w.empty(pick([0, 1]));
        faults++;
      }],
      [1, () => {
        const [s, b] = [pick(w.shards), pick([0, 1])];
        if (!w.bucket(b).forget(s.name)) return;
        faults++;
        for (const i of INDEXES) forgotten.add(`${s.name}/${i.id}/${b}`);
      }],
      [1, () => {
        walk = w.start(pick(INDEXES).id);
      }],
      [4, () => {
        if (!walk || w.shards.some((s) => s.source.builds().get(walk!.id)! < walk!.build)) return;
        walk.incs.forEach((inc, b) => w.bucket(b).ready(walk!.id, walk!.build, inc, "secret"));
        walk = undefined;
      }],
      [1, () => {
        const b = pick([0, 1]);
        if (rnd() < 0.5) w.now += GIDX_SWEEP_MS;
        while (w.bucket(b).work(2) === 0 && rnd() < 0.8);
      }],
    ];
    const total = ops.reduce((n, [weight]) => n + weight, 0);
    for (let step = 0; step < 120; step++) {
      let at = rnd() * total;
      ops.find(([weight]) => (at -= weight) < 0)![1]();
      for (const s of w.shards) settle(s);
      for (const i of INDEXES) {
        const valid = new Set(w.valid(i.id));
        for (const s of w.shards) {
          for (const d of s.docs()) {
            const key = gidxKey(i.fields, d);
            if (!key) continue;
            const b = gidxBucketOf(i.id, key, w.n);
            if (valid.has(`${s.name} ${[...digest(i.id, key)].map((x) => x.toString(16).padStart(2, "0")).join("")} ${d._id as string}`)) continue;
            if (!w.bucket(b).lookup({ index: i.id, dk: digest(i.id, key), build: 1, check: "secret" }).complete) continue;
            const waits = s.driver.exec("SELECT 1 AS x FROM _ember_gidx_out WHERE b = ? AND index_id = ? AND key = ? AND id = ?", b, i.id, key, d._id as string).rows.length > 0;
            if (!waits && !unheard.get(s)!.has(`${i.id}/${b}`) && !forgotten.has(`${s.name}/${i.id}/${b}`)) throw new Error(`seed ${seed}, step ${step}: complete, and ${s.name}'s ${d._id as string} is missing from ${i.name}`);
          }
        }
      }
    }
    for (const s of flying) s.shard.source.failed(s.call, "Unavailable", () => 0);
    w.build();
    w.build();
    for (const s of old) w.receive(s);
    // The rule never runs because of itself: at most once in each shard per fault, and in each index and bucket.
    expect(w.shards.reduce((n, s) => n + s.breaks, 0) - restores, `seed ${seed}`).toBeLessThanOrEqual(faults * INDEXES.length * w.shards.length);
    for (const i of INDEXES) {
      expect(w.valid(i.id), `seed ${seed}`).toEqual(w.truth(i.id));
      expect(look(w, i.id, i.id === BY_K ? ["a"] : [1, "a"]).complete, `seed ${seed}`).toBe(true);
    }
    // Nothing void is left once the passes that are owed have run, nor a name that was to go.
    for (let b = 0; b < w.n; b++) {
      w.sweep(b, 5);
      const count = (sql: string) => Number(w.buckets[b]!.driver.exec(sql).rows[0]!.n);
      const stored = count("SELECT count(*) AS n FROM _ember_gidx");
      const valid = count("SELECT count(*) AS n FROM _ember_gidx e JOIN _ember_gidx_sources s ON s.src = e.src JOIN _ember_gidx_indexes i ON i.ix = e.ix WHERE e.ep >= s.floor AND s.build >= i.ready");
      expect([w.bucket(b).erasing(), stored - valid], `seed ${seed}`).toEqual([false, 0]);
    }
    w.close();
    world = undefined;
  }
  test.each([0, 1, 2, 3, 4])("complete never hides a row; once all is sent, the entries are the rows' keys (%i)", { timeout: 60_000 }, (part) => {
    for (let n = 1; n <= 30; n++) run(30 * part + n);
  });
});
