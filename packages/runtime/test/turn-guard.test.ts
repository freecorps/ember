// The guard against half-saved transactions (src/turn-guard.ts, docs/design/partial-writes.md §8, #493). Miniflare has no
// memory limit, but it has the platform's commit rule. The hook (src/cut-test.ts, on in this project only) stops a
// turn at its k-th write, leaves what a killed isolate leaves (transactions neither rolled back nor finished), makes the
// turn durable and aborts the object. Every kind of write turn is cut at every write; what the next boot finds must be
// a state the platform may keep. The same sweep without the guard must fail.
import { evictDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setEmberConfig } from "../src/config.ts";
import { CUT_TEST_FLAG, cutTest } from "../src/cut-test.ts";
import type { Shard } from "../src/index.ts";
import { byHand } from "./alarms.ts";
import { accept, codeOf, cutAt, deploy, filled, forget, fresh, inside, later, metaOf, mutate, past, rowsOf, stop, storeMark, type Inst, type Turn, turns, v1, v2, VEC } from "./cut-turns.ts";
import { shardStub, SOON } from "./helpers.ts";
import { config } from "./worker.ts";

/** Every cut of `t`: how many, and those whose stored state the platform's rules do not explain. */
async function sweep(t: Turn, unguarded = false): Promise<{ cuts: number; torn: number[]; apart: number[] }> {
  const torn: number[] = [];
  const apart: number[] = [];
  for (let k = 0; ; k++) {
    const c = await cutAt(t, k, unguarded);
    if (!c.cut) return { cuts: k, torn, apart };
    // Half a transaction: only the last state the turn had handed to the platform. Between two: everything so far too.
    if (c.found !== c.before && (c.inside || c.found !== c.during)) {
      torn.push(k);
      if (process.env.CUT_DEBUG || !unguarded) console.log("TORN", k, c.inside, c.found.length, c.found.split("\n").filter((l) => !c.before.includes(l)).map((l) => l.slice(0, 900)), "WANT", c.before.split("\n").filter((l) => !c.found.includes(l)).map((l) => l.slice(0, 900)));
    }
    if (t.pair && !t.pair(c.found, c.before)) apart.push(k);
    await forget(c.shard);
    if (k > 200) throw new Error("the turn never ends");
  }
}

beforeAll(() => deploy(v1));
beforeEach(() => deploy(v1));
afterAll(() => setEmberConfig(config));

it("the hook is on in this project only", () => {
  expect(CUT_TEST_FLAG).toBe(true);
});

// The real global:main, before the sweeps: every shard they cut is one more that it delivers to, and evicting it waits for those.
it("a commit that only keeps an outcome is one write, also as the first of global:main after a wake (whose arm makes the broadcast log's tables)", async () => {
  await inside("global:main", (i) => mutate(i, "global:main", "t:put", { table: "shared", doc: { v: 1 } }));
  await evictDurableObject(shardStub("global:main"));
  const out = await inside("global:main", async (i, s) => {
    for (const t of ["_ember_bcast", "_ember_bcast_targets"]) s.storage.sql.exec(`DROP TABLE IF EXISTS ${t}`);
    Object.assign(i, { bcastReady: false, lastArmed: undefined }); // no arm of this instance made them yet
    const r = await i.mutation("global:main", "t:nothing", {}, null, true, { dedupKey: "once" });
    return { ok: r.ok, guard: (i as unknown as { driver: { guardRows: { rowsWritten: number } } }).driver.guardRows.rowsWritten };
  });
  expect(out).toEqual({ ok: true, guard: 0 });
});

it("a file operation of global:main that fails after its arm keeps the broadcast log's tables, which the next arm reads", async () => {
  await inside("global:main", (i) => mutate(i, "global:main", "t:put", { table: "shared", doc: { v: 1 } }));
  const out = await inside("global:main", async (inst, s) => {
    const i = inst as unknown as { armAlarm(): void } & Inst;
    for (const t of ["_ember_bcast_log", "_ember_bcast_targets"]) s.storage.sql.exec(`DROP TABLE IF EXISTS ${t}`);
    Object.assign(i, { bcastReady: false, publisherMemo: undefined, lastArmed: undefined }); // no arm of this instance made them yet
    const real = i.armAlarm.bind(i);
    i.armAlarm = () => {
      real();
      i.armAlarm = real;
      throw new Error("after the arm");
    };
    return [await i.fileGenerateUpload("global:main", {}), await i.fileGenerateUpload("global:main", {})].map((r) => r.ok || r.message);
  });
  expect(out).toEqual(["after the arm", true]);
});

describe("the data a half-saved transaction left is accepted (src/accept.ts)", () => {
  const OPEN = "INSERT INTO _ember_guard(one, open) VALUES (1, 1) ON CONFLICT(one) DO UPDATE SET open = 1";
  /** The documents, and what the shard says of them through each thing it computes from them. */
  const agree = (shard: string) =>
    inside(shard, (_i, s) => {
      const all = (q: string) => s.storage.sql.exec(q).toArray();
      const docs = all("SELECT _rowid AS r, body, room FROM docs ORDER BY _rowid");
      const rooms = new Map<string, number>();
      for (const d of docs) rooms.set(String(d.room), (rooms.get(String(d.room)) ?? 0) + 1);
      const counted = all("SELECT count(*) AS groups, coalesce(sum(\"count\"), 0) AS n FROM docs__rooms WHERE \"count\" > 0")[0];
      const found = all("SELECT rowid AS r FROM docs__search WHERE docs__search MATCH 'text OR busy OR second OR never' ORDER BY rowid").map((x) => x.r);
      return { docs: docs.length, wanted: { counted: { groups: rooms.size, n: docs.length }, found: docs.map((d) => d.r) }, got: { counted, found } };
    });

  it("after a group of mutations stopped at any of its writes, everything computed from the documents agrees with them again", async () => {
    const t = turns["a group of mutations"]!;
    let apart = 0;
    for (let k = 0; ; k++) {
      const c = await cutAt(t, k, true);
      cutTest.unguarded = false; // the runtime that accepts has its guard
      if (!c.cut) break;
      if (!c.inside) continue;
      const before = await agree(c.shard);
      if (JSON.stringify(before.wanted) !== JSON.stringify(before.got)) apart++;
      const documents = await inside(c.shard, (_i, s) => s.storage.sql.exec("SELECT * FROM docs").toArray());
      await stop(c.shard);
      expect(await codeOf(c.shard)).toBe("PartialWrite");
      expect(await accept(c.shard)).toMatchObject({ ok: true });
      await filled(c.shard);
      const after = await agree(c.shard);
      expect(after.got, `stopped at write ${k}`).toEqual(after.wanted);
      expect(await inside(c.shard, (_i, s) => s.storage.sql.exec("SELECT * FROM docs").toArray())).toEqual(documents);
      await forget(c.shard);
    }
    expect(apart, "some cut leaves an aggregate that does not agree").toBeGreaterThan(0);
  }, 120_000);

  it("stopped at any of its own writes, the shard stays stopped with its documents, and accepting again ends the same", async () => {
    const turn: Turn = {
      setup: async (i, s, shard) => {
        for (const n of [1, 2]) await mutate(i, shard, "t:add", { room: "a", n });
        await mutate(i, shard, "t:put", { table: "vecs", doc: { vec: VEC } });
        s.storage.sql.exec(OPEN);
        storeMark(s.storage);
        await s.storage.sync();
        await i.boot();
      },
      run: (i, _s, shard) => (i as unknown as Shard).acceptPartialWrite(shard, "ada"),
    };
    let cuts = 0;
    for (let k = 0; ; k++) {
      const c = await cutAt(turn, k);
      if (!c.cut) break;
      cuts++;
      expect(await codeOf(c.shard), `stopped at write ${k}`).toBe("PartialWrite");
      expect(rowsOf(c.found, "docs")).toEqual(rowsOf(c.before, "docs"));
      expect(await accept(c.shard)).toMatchObject({ ok: true, value: { staged: [{ table: "docs", index: "search" }, { table: "docs", index: "rooms" }, { table: "vecs", index: "by_vec" }].map((x) => expect.objectContaining(x) as object) } });
      await filled(c.shard);
      const after = await agree(c.shard);
      expect(after.got).toEqual(after.wanted);
      expect(after.docs).toBe(2);
      await forget(c.shard);
    }
    expect(cuts).toBeGreaterThan(10);
  }, 120_000);

  it("in global:main, every shard that copies its replicated tables is sent them again", async () => {
    await inside("global:main", (i) => mutate(i, "global:main", "t:put", { table: "shared", doc: { v: 1 } }));
    const target = fresh("copy");
    await inside(target, (i) => mutate(i, target, "t:nothing").then(() => i.registerInCatalog(true)));
    const snapshots = () => inside("global:main", (_i, s) => s.storage.sql.exec("SELECT target, snapshot FROM _ember_bcast_targets").toArray());
    await expect.poll(async () => (await snapshots()).some((r) => r.target === target), SOON).toBe(true);
    await inside("global:main", (_i, s) => void s.storage.sql.exec("UPDATE _ember_bcast_targets SET snapshot = 0, dead = 1"));
    await stop("global:main");
    // Looked at before its alarm restarts it.
    await byHand(shardStub("global:main"), async () => {
      const r = await shardStub("global:main").acceptPartialWrite("global:main", "ada");
      expect(r).toMatchObject({ ok: true });
      expect((await snapshots()).find((x) => x.target === target)).toMatchObject({ snapshot: 1 });
    });
    await accept("global:main");
    expect(await codeOf("global:main")).toBeNull();
  });
});

describe("a turn stopped at every one of its writes", () => {
  for (const [name, t] of Object.entries(turns)) {
    it(name, async () => {
      const guarded = await sweep(t);
      expect(guarded.torn, `torn at writes ${guarded.torn}`).toEqual([]);
      expect(guarded.apart, `writes that must agree, apart at ${guarded.apart}`).toEqual([]);
      expect(guarded.cuts).toBeGreaterThan(0);
      if (t.single) return;
      const without = await sweep(t, true);
      expect(without.torn.length, "without the guard, some cut leaves half a transaction").toBeGreaterThan(0);
      if (t.pair) expect(without.apart.length, "without the guard, some cut parts the writes that must agree").toBeGreaterThan(0);
    }, 120_000);
  }
});

describe("a migration killed while it builds its new indexes itself (#503)", () => {
  it("does not build at the next start: that one opens, answers, and leaves the indexes to the alarm", async () => {
    const t = turns["a deploy's migration that builds its new indexes itself"]!;
    const next = { built: 0, staged: 0 };
    for (let k = 0; ; k++) {
      const c = await cutAt(t, k);
      if (!c.cut) break;
      if (metaOf(c.found, "schema_version") === v2.schema.manifest.version) {
        await forget(c.shard); // the migration was over
        continue;
      }
      // The mark is there from before the migration's first write: a kill anywhere in it is one in the build.
      const began = metaOf(c.found, "index_build") !== null;
      expect(began || !c.inside || !c.during.includes("_ember_indexes"), `stopped at write ${k}`).toBe(true);
      await filled(c.shard);
      const { backfillSteps } = (await shardStub(c.shard).inspect()).stats;
      expect(backfillSteps > 0, `stopped at write ${k}, ${began ? "in" : "before"} the build`).toBe(began);
      next[began ? "staged" : "built"]++;
      expect(await shardStub(c.shard).status(c.shard)).toMatchObject({ ready: true, staged: [] });
      const now = await inside(c.shard, async (i, s) => ({
        writes: (await mutate(i, c.shard, "t:add", { room: "b", n: 4 })).ok,
        mark: s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'index_build'").toArray(),
        keyless: s.storage.sql.exec('SELECT count(*) AS n FROM docs WHERE "_k_by_n" IS NULL').one().n,
      }));
      expect(now).toEqual({ writes: true, mark: [], keyless: 0 });
      await forget(c.shard);
    }
    expect(next.built).toBeGreaterThan(0);
    expect(next.staged).toBeGreaterThan(5);
  }, 120_000);
});

describe("a turn stopped in its second group", () => {
  const two: Record<string, Turn & { first: (dump: string) => boolean; second: (dump: string) => boolean }> = {
    "of mutations": {
      run: (i, _s, shard) => {
        i.cfg = { ...i.cfg, groupCommit: { maxBatch: 2 } };
        return Promise.all([1, 2, 3, 4].map((n) => mutate(i, shard, "t:add", { room: "a", n })));
      },
      first: (d) => ["text 1", "text 2"].every((b) => d.includes(`"${b}"`)),
      second: (d) => ["text 3", "text 4"].some((b) => d.includes(`"${b}"`)),
    },
    "of scheduled mutations, which had read too much for one": {
      setup: async (i, s, shard) => {
        await mutate(i, shard, "t:put", { table: "sessions", doc: { at: null, note: "x".repeat(128 * 1024) } });
        for (const n of [1, 2]) await i.enqueueJob(shard, { fn: "t:heavy", args: { n }, runAt: Date.now() + later } as never);
        past(s);
      },
      run: (i) => i.alarm(),
      // The document is there and its job is not due again.
      first: (d) => d.includes(`"heavy 1"`) && rowsOf(d, "_jobs").filter((r) => r.includes("pending")).length <= 1,
      second: (d) => d.includes(`"heavy 2"`),
    },
  };
  for (const [name, t] of Object.entries(two)) {
    it(`${name}: keeps the first`, async () => {
      let cuts = 0;
      for (let k = 0; ; k++) {
        const c = await cutAt(t, k);
        if (!c.cut) break;
        await forget(c.shard);
        if (!c.inside || !t.second(c.during)) continue;
        cuts++;
        expect(t.first(c.found), `stopped at write ${k}: the first group`).toBe(true);
        expect(t.second(c.found), `stopped at write ${k}: the second group`).toBe(false);
      }
      expect(cuts).toBeGreaterThan(2);
    }, 120_000);
  }
});
