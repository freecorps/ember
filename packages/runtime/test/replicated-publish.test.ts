// The replicated tables' publisher (#220 slice 1, docs/design/replicated-snapshots.md §4–§5, §16 "Unit"): the module
// over a plain DO's SQLite with the real engine as `global:main`, and a fake R2 whose etags are the body's MD5 and whose
// conditional PUTs are evaluated when they land (so one can be held in flight across a simulated restore). A restore
// copies every table back from a checkpoint, `sqlite_sequence` included, and starts a new `Publisher` (a new
// incarnation). The note asks for these on Node's `node:sqlite`; this package's tests run on workerd's SQLite instead
// (replicated.test.ts does the same for the push path). The Shard's wiring, under the test flag, is
// replicated-publish-shard.test.ts; the flag off, replicated-publish-inert.test.ts.
import { runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineShard, defineTable, replicatedSnapshot, v, type RowChange } from "@freecorps/ember-server";
import { describe, expect, it, vi } from "vitest";
import { BROADCAST_LOG, currentSeq, logReplicated, replicatedSet } from "../src/replicated.ts";
import { parse, stringify } from "../src/wire.ts";
import {
  CapCounter,
  decodeObject,
  encodeLine,
  encodeObject,
  GROUP_MAX_BYTES,
  GROUP_MAX_ROWS,
  HEAD_KEY,
  headKeys,
  MAX_DELTAS,
  OBJECTS_TABLE,
  Publisher,
  REPAIR_EVERY_MS,
  replicatedGroups,
  utf8Length,
  type Head,
  type TurnResult,
} from "../src/replicated-publish.ts";

import { box, functions, schema, world, type World } from "./replicated-fixtures.ts";

/** One turn; it must succeed. */
async function turn(p: Publisher) {
  const r = await p.turn();
  expect(p.lastError).toBeNull();
  return r;
}

/** The rows a target applying `group` up to the head would hold, from the objects alone (snapshot, then deltas). */
async function replay(w: World, g: string): Promise<{ seq: number; rows: Map<string, Record<string, unknown>> }> {
  const e = w.bucket.head_().groups[g]!;
  const rows = new Map<string, Record<string, unknown>>();
  for (const c of e.snap.chunks) for (const l of await w.bucket.lines(c.key, c.sha256)) rows.set(`${l.t}/${l.id}`, l.doc!);
  let seq = e.snap.seq;
  for (const d of e.deltas) {
    expect(d.from).toBe(seq); // the chain never has a hole (D-r5)
    for (const l of await w.bucket.lines(d.key, d.sha256)) {
      expect(l.s).toBeGreaterThan(d.from);
      expect(l.s).toBeLessThanOrEqual(d.to);
      if (l.op === "delete") rows.delete(`${l.t}/${l.id}`);
      else rows.set(`${l.t}/${l.id}`, l.doc!);
    }
    seq = d.to;
  }
  expect(seq).toBe(e.seq);
  return { seq, rows };
}

/** What the source holds now for a group's tables: every row and its document, as the wire carries it. */
function truth(w: World, g: string): Map<string, Record<string, unknown>> {
  const def = replicatedGroups(schema.manifest).find((x) => x.g === g)!;
  const out = new Map<string, Record<string, unknown>>();
  for (const t of def.tables) {
    const m = schema.manifest.tables[t]!;
    for (const r of replicatedSnapshot((q, ...p) => w.sql(q, ...p), { tables: { [t]: m } }, m.replicated?.to?.[0] ?? "*")) {
      out.set(`${t}/${r.id}`, parse(stringify(r.doc)) as Record<string, unknown>);
    }
  }
  return out;
}
/** The group a shard of `kind` applies: the one naming it, else `"*"` (a kind no `to` names). */
const gOf = (kind: string) => {
  const groups = replicatedGroups(schema.manifest);
  return (groups.find((g) => g.kinds.includes(kind)) ?? groups.find((g) => g.kinds.includes("*")))!.g;
};

const inBox = (f: (w: World) => Promise<void>) => runInDurableObject(box(), async (_i, state) => f(await world(state.storage)));

describe("set groups (D-r5)", () => {
  it("kinds that receive the same tables share a group; `*` is every kind no `to` names", () => {
    const s = defineSchema({
      tables: {
        all: defineTable({ x: v.number() }).replicated(),
        orgOnly: defineTable({ x: v.number() }).replicated({ to: ["org"] }),
        orgTeam: defineTable({ x: v.number() }).replicated({ to: ["org", "team"] }),
        teamToo: defineTable({ x: v.number() }).replicated({ to: ["team"] }),
        xy: defineTable({ x: v.number() }).replicated({ to: ["x", "y"] }),
        plain: defineTable({ x: v.number() }),
      },
      shards: Object.fromEntries(["org", "team", "x", "y", "room"].map((k) => [k, defineShard({ key: v.string() })])),
    });
    const groups = replicatedGroups(s.manifest).map((g) => ({ kinds: g.kinds, tables: g.tables }));
    expect(groups).toEqual([
      { kinds: ["org"], tables: ["all", "orgOnly", "orgTeam"] },
      { kinds: ["team"], tables: ["all", "orgTeam", "teamToo"] },
      { kinds: ["x", "y"], tables: ["all", "xy"] },
      { kinds: ["*"], tables: ["all"] },
    ]);
    // The key is the hash of the group's tables' manifests: another `to` on one table changes the groups it is in.
    const g1 = replicatedGroups(s.manifest);
    expect(new Set(g1.map((g) => g.g)).size).toBe(4);
    const s2 = defineSchema({ tables: { ...s.tables, orgOnly: defineTable({ x: v.number(), y: v.optional(v.string()) }).replicated({ to: ["org"] }) }, shards: s.shards });
    const g2 = replicatedGroups(s2.manifest);
    expect(g2.find((g) => g.kinds.includes("org"))!.g).not.toBe(g1.find((g) => g.kinds.includes("org"))!.g);
    expect(g2.find((g) => g.kinds.includes("team"))!.g).toBe(g1.find((g) => g.kinds.includes("team"))!.g);
    expect(replicatedGroups(defineSchema({ tables: { plain: defineTable({ x: v.number() }) } }).manifest)).toEqual([]);
  });
});

describe("the codec (§4.2)", () => {
  it("round-trips ids, numbers, int64, bytes, `_creationTime` and deletes; a changed byte is a mismatch", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      const id = w.put("rates", { base: "EUR", rate: 0.1 + 0.2, big: 2n ** 62n, raw: new Uint8Array([0, 1, 255]) });
      const gone = w.put("rates", { base: "GBP", rate: -0 });
      w.run("w:del", { id: gone });
      await turn(p);
      // The first publish of a lineage snapshots every group.
      const e = w.bucket.head_().groups[gOf("room")]!;
      const lines = await w.bucket.lines(e.snap.chunks[0]!.key, e.snap.chunks[0]!.sha256);
      const src = w.sql(`SELECT _id FROM rates`);
      expect(lines.map((l) => l.id)).toEqual(src.map((r) => String(r._id)));
      expect(lines[0]).toMatchObject({ t: "rates", id, op: "upsert", doc: { _id: id, base: "EUR", rate: 0.1 + 0.2, big: 2n ** 62n, raw: new Uint8Array([0, 1, 255]) } });
      expect(typeof lines[0]!.doc!._creationTime).toBe("number");

      w.run("w:patch", { id, doc: { rate: Number.MAX_SAFE_INTEGER } });
      w.run("w:del", { id });
      await turn(p);
      const d = w.bucket.head_().groups[gOf("room")]!.deltas.at(-1)!;
      const dl = await w.bucket.lines(d.key, d.sha256);
      expect(dl.map((l) => [l.op, l.id])).toEqual([["upsert", id], ["delete", id]]);
      expect(dl[0]!.doc).toMatchObject({ _id: id, rate: Number.MAX_SAFE_INTEGER, big: 2n ** 62n });
      expect(dl[1]!.s).toBe(dl[0]!.s! + 1);

      const enc = await encodeObject('{"t":"rates","id":"x","op":"delete"}');
      expect(await decodeObject(enc.body, enc.sha256)).toEqual([{ t: "rates", id: "x", op: "delete" }]);
      await expect(decodeObject(enc.body, "0".repeat(64))).rejects.toThrow(/SHA-256/);
      // Object keys carry the group, the lineage, the boot id and seqs, never a kind name.
      for (const k of headKeys(w.bucket.head_())) expect(k).not.toMatch(/\/(org|user|room)\//);
    });
  });
});

describe("group versions (D-r5, M7)", () => {
  it("a group's version is its last row's seq; deltas chain from it while other groups are written", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("rates", { base: "A", rate: 1 }); // seq 1: every group
      await turn(p);
      const h1 = w.bucket.head_();
      for (const g of Object.values(h1.groups)) expect([g.seq, g.base, g.deltas]).toEqual([1, 1, []]);
      w.put("plans", { name: "pro" }); // 2: org
      w.put("perks", { name: "gold" }); // 3: user
      w.put("notes", { body: "not replicated" });
      await turn(p);
      const h2 = w.bucket.head_();
      expect(h2.seq).toBe(3);
      expect(h2.groups[gOf("org")]!.seq).toBe(2);
      expect(h2.groups[gOf("org")]!.deltas.map((d) => [d.from, d.to])).toEqual([[1, 2]]);
      expect(h2.groups[gOf("user")]!.deltas.map((d) => [d.from, d.to])).toEqual([[1, 3]]);
      // A group with no rows in the turn keeps its entry and its version (no phantom lag, seeded bug 25).
      expect(h2.groups[gOf("room")]).toEqual(h1.groups[gOf("room")]);
      w.put("perks", { name: "silver" }); // 4
      w.put("plans", { name: "max" }); // 5
      await turn(p);
      const h3 = w.bucket.head_();
      expect(h3.groups[gOf("org")]!.deltas.map((d) => [d.from, d.to])).toEqual([[1, 2], [2, 5]]);
      expect(h3.groups[gOf("user")]!.deltas.map((d) => [d.from, d.to])).toEqual([[1, 3], [3, 4]]);
      for (const kind of ["org", "user", "room"]) {
        const r = await replay(w, gOf(kind));
        expect(r.rows).toEqual(truth(w, gOf(kind)));
      }
    });
  });

  it("a turn writes at most (groups touched + 1) objects, whatever the number of targets (E1)", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("rates", { base: "A", rate: 1 });
      await turn(p);
      for (let i = 0; i < 10; i++) w.put("plans", { name: `p${i}` }); // one burst, one group
      const before = w.bucket.ops.put;
      expect(await turn(p)).toMatchObject({ puts: 2, deltas: 1, snapshots: 0, published: true });
      expect(w.bucket.ops.put - before).toBe(2);
      // Nothing new: no PUT at all.
      expect(await turn(p)).toMatchObject({ puts: 0, published: false });
    });
  });
});

describe("the boot check and the fence (§5.1, D-r3)", () => {
  it("absent head → new lineage; same lineage at or below intent → kept and re-stamped; a head above intent → new lineage", async () => {
    await inBox(async (w) => {
      const p1 = w.publisher();
      await p1.bootCheck();
      const h0 = w.bucket.head_();
      expect(h0).toMatchObject({ v: 1, seq: 0, groups: {} });
      expect(h0.tl[0]).toBe(1);
      w.put("rates", { base: "A", rate: 1 });
      await turn(p1);
      const h1 = w.bucket.head_();
      expect(h1.tl).toEqual(h0.tl);

      // A new incarnation with the same database: same lineage, head rewritten with a fresh stamp (a new etag).
      const etag = w.bucket.objects.get(HEAD_KEY)!.etag;
      const p2 = w.publisher();
      await p2.bootCheck();
      const h2 = w.bucket.head_();
      expect(h2.tl).toEqual(h1.tl);
      expect({ ...h2, put: "" }).toEqual({ ...h1, put: "" });
      expect(h2.put).not.toBe(h1.put);
      expect(w.bucket.objects.get(HEAD_KEY)!.etag).not.toBe(etag);

      // Restored to before the last publish's intent: the head is from a future this database lacks → new lineage.
      const cp = w.checkpoint();
      w.put("rates", { base: "B", rate: 2 });
      await turn(p2);
      w.restore(cp);
      const p3 = w.publisher();
      await p3.bootCheck();
      const h3 = w.bucket.head_();
      expect(h3.tl[0]).toBe(h2.tl[0] + 1);
      expect(h3.groups).toEqual({});
      expect(w.sql(`SELECT v FROM _ember_bcast_meta WHERE k = 'pub_intent'`)).toEqual([{ v: "0" }]);

      // Another lineage in R2 (a different pub_tl) → new lineage above both.
      w.driver.exec(`UPDATE _ember_bcast_meta SET v = ? WHERE k = 'pub_tl'`, JSON.stringify([9, "other"]));
      const p4 = w.publisher();
      await p4.bootCheck();
      expect(w.bucket.head_().tl[0]).toBe(10);
    });
  });

  it("restored to after the last publish: nothing changes for targets (same lineage, same groups)", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("rates", { base: "A", rate: 1 });
      await turn(p);
      const cp = w.checkpoint();
      const h = w.bucket.head_();
      w.restore(cp);
      const p2 = w.publisher();
      await turn(p2);
      expect({ ...w.bucket.head_(), put: "", at: 0 }).toEqual({ ...h, put: "", at: 0 });
    });
  });

  it("a head PUT held in flight across a restore fails its CAS after the fence (B2, seeded bug 20)", async () => {
    await inBox(async (w) => {
      const p1 = w.publisher();
      w.put("rates", { base: "A", rate: 1 });
      await turn(p1);
      const cp = w.checkpoint();
      w.put("rates", { base: "zombie", rate: 1 });
      let land: (() => Promise<{ etag: string } | null>) | null = null;
      let landed: ((r: { etag: string } | null) => void) | null = null;
      w.bucket.holdHead = (l) => {
        land = l;
        return new Promise((res) => (landed = res));
      };
      const zombie = p1.turn();
      for (let i = 0; i < 50 && !land; i++) await new Promise((r) => setTimeout(r, 1));
      expect(land).not.toBeNull();

      // PITR: the database goes back; the new incarnation's boot check keeps the lineage (head seq 1 ≤ intent 1) and
      // fences: it rewrites the head it read, byte for byte but for its stamp. Only then does the zombie's PUT land.
      w.restore(cp);
      const p2 = w.publisher();
      await p2.bootCheck();
      const fenced = w.bucket.head_();
      const landing = await land!();
      landed!(landing);
      await zombie;
      // Without the fence (bug 20), or with a fence whose body equals the head it read (bug 21: R2's etag is the MD5),
      // the zombie's CAS would pass here.
      expect(landing).toBeNull();
      expect(p1.lastError).toMatch(/CAS failed/);
      expect(w.bucket.head_()).toEqual(fenced);
      w.put("rates", { base: "B", rate: 2 }); // the same seq the zombie published "zombie" under
      await turn(p2);
      // R2 names the restored database's rows only.
      const r = await replay(w, gOf("room"));
      expect([...r.rows.values()].map((d) => d.base).sort()).toEqual(["A", "B"]);
    });
  });

  it("a zombie PUT that lands before the boot check makes the restored database start a new lineage", async () => {
    await inBox(async (w) => {
      const p1 = w.publisher();
      w.put("rates", { base: "A", rate: 1 });
      await turn(p1);
      const cp = w.checkpoint();
      const tl = w.bucket.head_().tl;
      w.put("rates", { base: "zombie", rate: 1 });
      await turn(p1); // landed: the head names seq 2
      w.restore(cp); // intent back to 1
      w.put("rates", { base: "B", rate: 2 });
      await turn(w.publisher());
      const h = w.bucket.head_();
      expect(h.tl[0]).toBe(tl[0] + 1);
      const r = await replay(w, gOf("room"));
      expect([...r.rows.values()].map((d) => d.base).sort()).toEqual(["A", "B"]);
    });
  });
});

describe("intent before every PUT (I-r2)", () => {
  it("a crash between the intent and the head PUT: the next incarnation keeps the lineage and publishes", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("rates", { base: "A", rate: 1 });
      await turn(p);
      const tl = w.bucket.head_().tl;
      w.put("rates", { base: "B", rate: 2 });
      const crash = new Publisher({ bucket: w.bucket, db: w.driver, manifest: () => schema.manifest, now: w.now, graceMs: 0, beforeHeadPut: async () => Promise.reject(new Error("crash")) });
      await crash.turn();
      expect(crash.lastError).toBe("crash");
      expect(w.sql(`SELECT v FROM _ember_bcast_meta WHERE k = 'pub_intent'`)).toEqual([{ v: "2" }]);
      expect(w.bucket.head_().seq).toBe(1);
      const p2 = w.publisher();
      await turn(p2);
      expect(w.bucket.head_()).toMatchObject({ tl, seq: 2 });
      // The objects the crashed turn wrote are not named: unreferenced, then collected (grace 0 here).
      const named = headKeys(w.bucket.head_());
      expect([...w.bucket.objects.keys()].filter((k) => k !== HEAD_KEY && !named.has(k))).toEqual([]);
    });
  });

  it("a turn that fails before its head PUT, in the same incarnation: its objects are unreferenced by the next head and collected", async () => {
    await inBox(async (w) => {
      let fail = false;
      const p = new Publisher({ bucket: w.bucket, db: w.driver, manifest: () => schema.manifest, now: w.now, graceMs: 0, beforeHeadPut: async () => (fail ? Promise.reject(new Error("before the head")) : undefined) });
      p.commitLayout();
      w.put("rates", { base: "A", rate: 1 });
      await turn(p);
      w.put("rates", { base: "B", rate: 2 });
      fail = true;
      await p.turn();
      expect(p.lastError).toBe("before the head");
      const stray = [...w.bucket.objects.keys()].filter((k) => k !== HEAD_KEY && !headKeys(w.bucket.head_()).has(k));
      expect(stray).toHaveLength(3); // this turn's delta per group, never named
      // The next turn writes other keys (a later cut); no boot check runs in between.
      fail = false;
      w.put("rates", { base: "C", rate: 3 });
      expect(await turn(p)).toMatchObject({ published: true, collected: 3 }); // grace 0: collected in the same turn
      for (const k of stray) expect(w.bucket.objects.has(k)).toBe(false);
      expect(new Set(w.sql(`SELECT key FROM ${OBJECTS_TABLE}`).map((r) => String(r.key)))).toEqual(headKeys(w.bucket.head_()));
    });
  });

  it("a head PUT that landed but whose answer was lost: the check finds its own stamp and keeps the lineage (review m2)", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("rates", { base: "A", rate: 1 });
      await turn(p);
      const tl = w.bucket.head_().tl;
      w.put("rates", { base: "B", rate: 2 });
      w.bucket.loseHeadAck = true;
      await p.turn();
      expect(p.lastError).toMatch(/lost/);
      expect(p.isBooted).toBe(false);
      // The head names seq 2 > the intent of the last fence (1), but carries the stamp of the PUT in doubt: its own.
      await turn(p);
      expect(w.bucket.head_()).toMatchObject({ tl, seq: 2 });
      const r = await replay(w, gOf("room"));
      expect([...r.rows.values()].map((d) => d.base).sort()).toEqual(["A", "B"]);
    });
  });

  it("an R2 error on a head PUT that did not land: retried with backoff in the same lineage (review m2)", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("rates", { base: "A", rate: 1 });
      await turn(p);
      w.put("rates", { base: "B", rate: 1 });
      await turn(p); // published since the fence: its head is above the fence's intent
      const tl = w.bucket.head_().tl;
      w.put("rates", { base: "C", rate: 1 });
      w.bucket.throwHead = true;
      await p.turn();
      expect(p.lastError).toMatch(/500/);
      expect(w.bucket.head_().seq).toBe(2);
      w.tick(1_000); // the backoff
      await turn(p);
      expect(w.bucket.head_()).toMatchObject({ tl, seq: 3 });
      const r = await replay(w, gOf("room"));
      expect([...r.rows.values()].map((d) => d.base).sort()).toEqual(["A", "B", "C"]);
    });
  });
});

describe("the log-gap check (B1, seeded bug 19)", () => {
  it("a log emptied as pre-#220 code does → every group gets a snapshot in the same lineage, from the tables", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("plans", { name: "a" });
      await turn(p);
      const h1 = w.bucket.head_();
      // Pre-#220 code's GC, with no push target: the whole log goes (replicated.ts drainBroadcast).
      w.put("plans", { name: "lost-from-the-log" });
      w.put("perks", { name: "lost-too" });
      w.driver.exec(`DELETE FROM ${BROADCAST_LOG}`);
      w.put("plans", { name: "c" });
      const out = await turn(p);
      expect(out.snapshots).toBe(3);
      const h2 = w.bucket.head_();
      expect(h2.tl).toEqual(h1.tl);
      for (const kind of ["org", "user", "room"]) {
        expect(h2.groups[gOf(kind)]).toMatchObject({ deltas: [], older: [] });
        const r = await replay(w, gOf(kind));
        expect(r.rows).toEqual(truth(w, gOf(kind)));
      }
    });
  });
});

describe("the log's GC (§4.3)", () => {
  it("collects up to the head's seq, only once the incarnation's boot check is done", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("rates", { base: "A", rate: 1 });
      w.put("rates", { base: "B", rate: 1 });
      expect(w.sql(`SELECT COUNT(*) AS n FROM ${BROADCAST_LOG}`)).toEqual([{ n: 2 }]);
      await turn(p);
      expect(w.sql(`SELECT COUNT(*) AS n FROM ${BROADCAST_LOG}`)).toEqual([{ n: 0 }]);
      // A restored database holds log rows the head's seq covers in another history: nothing is collected before
      // its own boot check (a fence that fails leaves the log untouched).
      const cp = w.checkpoint();
      w.put("rates", { base: "C", rate: 1 });
      await turn(p);
      w.restore(cp);
      w.put("rates", { base: "D", rate: 1 });
      w.put("rates", { base: "E", rate: 1 });
      const p2 = w.publisher();
      w.bucket.failHead = 3; // every fence attempt's CAS fails
      await p2.turn();
      expect(p2.isBooted).toBe(false);
      expect(w.sql(`SELECT COUNT(*) AS n FROM ${BROADCAST_LOG}`)).toEqual([{ n: 2 }]);
      await turn(p2);
      expect(w.sql(`SELECT COUNT(*) AS n FROM ${BROADCAST_LOG}`)).toEqual([{ n: 0 }]);
      expect(currentSeq(w.driver)).toBe(w.bucket.head_().seq);
    });
  });
});

describe("merging, compaction and retention (§4.3)", () => {
  it("past 64 deltas the oldest merge into one (last op per row, own seq); the chain still replays", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      const id = w.put("plans", { name: "v0" });
      await turn(p);
      for (let i = 1; i <= MAX_DELTAS + 1; i++) {
        w.run("w:patch", { id, doc: { name: `v${i}` } });
        await turn(p);
      }
      const e = w.bucket.head_().groups[gOf("org")]!;
      expect(e.deltas.length).toBe(MAX_DELTAS / 2 + 1);
      const merged = e.deltas[0]!;
      expect([merged.from, merged.to]).toEqual([1, 1 + MAX_DELTAS / 2 + 1]);
      const ml = await w.bucket.lines(merged.key, merged.sha256);
      expect(ml).toEqual([expect.objectContaining({ s: merged.to, id, op: "upsert", doc: expect.objectContaining({ name: `v${MAX_DELTAS / 2 + 1}` }) })]);
      const r = await replay(w, gOf("org"));
      expect(r.rows.get(`plans/${id}`)).toMatchObject({ name: `v${MAX_DELTAS + 1}` });
    });
  });

  it("deltas past half the snapshot (min 256 KiB) → a snapshot, the replaced chain kept as `older` from the old base", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("plans", { name: "small" });
      await turn(p);
      const base = w.bucket.head_().groups[gOf("org")]!.base;
      // Incompressible padding, so the stored deltas pass 256 KiB.
      const pad = () => [...crypto.getRandomValues(new Uint8Array(40_000))].map((b) => b.toString(36)).join("");
      let n = 0;
      while (!w.bucket.head_().groups[gOf("org")]!.older.length) {
        w.run("w:many", { table: "plans", n: 1, pad: pad() });
        await turn(p);
        expect(++n).toBeLessThan(40);
      }
      const e = w.bucket.head_().groups[gOf("org")]!;
      expect(e.deltas).toEqual([]);
      expect(e.retainFrom).toBe(base);
      expect(e.older[0]!.from).toBe(base);
      expect(e.older.at(-1)!.to).toBe(e.base);
      for (let i = 1; i < e.older.length; i++) expect(e.older[i]!.from).toBe(e.older[i - 1]!.to);
      const r = await replay(w, gOf("org"));
      expect(r.rows).toEqual(truth(w, gOf("org")));
    });
  });

  it("objects no head names are kept for the grace, then deleted with their ledger rows", async () => {
    await inBox(async (w) => {
      const p = w.publisher({ graceMs: 60_000 });
      w.put("rates", { base: "A", rate: 1 });
      await turn(p);
      // A gap (log emptied) re-snapshots every group: the first snapshots are no longer named.
      w.put("rates", { base: "B", rate: 1 });
      w.driver.exec(`DELETE FROM ${BROADCAST_LOG}`);
      w.put("rates", { base: "C", rate: 1 });
      await turn(p);
      const unref = w.sql(`SELECT key FROM ${OBJECTS_TABLE} WHERE unref_at IS NOT NULL`).map((r) => String(r.key));
      expect(unref).toHaveLength(3);
      for (const k of unref) expect(w.bucket.objects.has(k)).toBe(true);
      w.tick(59_999);
      await turn(p);
      for (const k of unref) expect(w.bucket.objects.has(k)).toBe(true);
      w.tick(1);
      expect(await turn(p)).toMatchObject({ collected: 3 });
      for (const k of unref) expect(w.bucket.objects.has(k)).toBe(false);
      expect(w.sql(`SELECT COUNT(*) AS n FROM ${OBJECTS_TABLE} WHERE unref_at IS NOT NULL`)).toEqual([{ n: 0 }]);
      // Everything the head names is in the ledger, unreferenced nowhere.
      expect(new Set(w.sql(`SELECT key FROM ${OBJECTS_TABLE}`).map((r) => String(r.key)))).toEqual(headKeys(w.bucket.head_()));
    });
  });
});

describe("what goes with the hourly check (#812)", () => {
  it("runs at the boot and every hour, after the publish; its failure is none of the turn's", async () => {
    await inBox(async (w) => {
      const heads: number[] = [];
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const p = w.publisher({ hourly: async () => (heads.push(w.bucket.head_().seq), Promise.reject(new Error("r2: 503"))) });
      w.put("plans", { name: "a" });
      await turn(p);
      expect(heads).toEqual([w.bucket.head_().seq]);
      w.put("plans", { name: "b" });
      await turn(p);
      expect(heads).toHaveLength(1);
      w.tick(REPAIR_EVERY_MS);
      await turn(p);
      expect(heads).toHaveLength(2);
      expect(p.lastError).toBeNull();
      expect(error.mock.calls.map((c) => String(c[0]))).toEqual(Array(2).fill("ember: replicated tables: the hourly sweep of the failing shards' objects failed"));
      error.mockRestore();
    });
  });
});

describe("repair of lost objects (§5.3, seeded bug 13)", () => {
  it("a named object R2 lost → its group's snapshot at the next hourly check, same lineage; a lost head → new lineage", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("plans", { name: "a" });
      await turn(p);
      w.put("plans", { name: "b" });
      await turn(p);
      const h1 = w.bucket.head_();
      const lost = h1.groups[gOf("org")]!.deltas[0]!.key;
      w.bucket.objects.delete(lost);
      await turn(p);
      expect(w.bucket.head_().groups[gOf("org")]!.deltas[0]!.key).toBe(lost); // not checked again before the hour
      w.tick(REPAIR_EVERY_MS);
      expect(await turn(p)).toMatchObject({ snapshots: 1 });
      const h2 = w.bucket.head_();
      expect(h2.tl).toEqual(h1.tl);
      expect(headKeys(h2).has(lost)).toBe(false);
      expect(h2.groups[gOf("user")]).toEqual(h1.groups[gOf("user")]);
      const r = await replay(w, gOf("org"));
      expect(r.rows.size).toBe(2);

      w.bucket.objects.delete(HEAD_KEY);
      await turn(w.publisher());
      expect(w.bucket.head_().tl[0]).toBe(h1.tl[0] + 1);
    });
  });
});

describe("the cap (D-r11, Q6)", () => {
  it(`a commit that grows a group past ${GROUP_MAX_ROWS} rows fails with LimitExceeded; one that does not grow it passes`, async () => {
    await inBox(async (w) => {
      const cap = new CapCounter();
      const groups = replicatedGroups(schema.manifest);
      // The counter's own commit path (the Shard's `recordCommit`): the engine's changes, their log rows, then the check,
      // in one transaction.
      const checked = (fn: string, args: unknown) => {
        const engine = createEngine({ schema, functions, driver: w.driver, shardName: () => "global:main" });
        return w.driver.transaction(() => {
          const r = engine.runMutation(fn, args);
          logReplicated(w.driver, replicatedSet(schema.manifest), r.changes as RowChange[]);
          cap.check(w.driver, schema.manifest, groups, r.changes as RowChange[]);
          return r.value;
        });
      };
      // Under the per-transaction write limit (8,192 rows): in commits of 2,000, unchecked (rows that predate the counter).
      for (let left = GROUP_MAX_ROWS - 1; left > 0; left -= 2_000) w.run("w:many", { table: "plans", n: Math.min(2_000, left) });
      checked("w:put", { table: "plans", doc: { name: "last" } }); // 20,000: at the cap (the first check counts by a scan)
      expect(() => checked("w:put", { table: "plans", doc: { name: "over" } })).toThrow(expect.objectContaining({ code: "LimitExceeded", data: expect.objectContaining({ rows: GROUP_MAX_ROWS + 1, maxRows: GROUP_MAX_ROWS }) }));
      expect(w.sql(`SELECT COUNT(*) AS n FROM plans`)).toEqual([{ n: GROUP_MAX_ROWS }]);
      // `rates` is in the org group too.
      expect(() => checked("w:put", { table: "rates", doc: { base: "X", rate: 1 } })).toThrow(expect.objectContaining({ code: "LimitExceeded" }));
      // Another group (user) is not full.
      checked("w:put", { table: "perks", doc: { name: "fine" } });
      // A delete shrinks the group: allowed, and the counter follows (one more insert fits again).
      const one = String(w.sql(`SELECT _id FROM plans LIMIT 1`)[0]!._id);
      checked("w:del", { id: one });
      checked("w:put", { table: "plans", doc: { name: "fits" } });
      expect(() => checked("w:put", { table: "plans", doc: { name: "over" } })).toThrow(expect.objectContaining({ code: "LimitExceeded" }));
    });
  });
});

/** A group whose delta merging needs: 64 deltas of `plans`, then the one past them (`MAX_DELTAS`). */
async function fullChain(w: World, p: Publisher): Promise<string> {
  const id = w.put("plans", { name: "v0" });
  w.put("perks", { name: "p0" });
  await turn(p);
  for (let i = 1; i <= MAX_DELTAS; i++) {
    w.run("w:patch", { id, doc: { name: `v${i}` } });
    await turn(p);
  }
  expect(w.bucket.head_().groups[gOf("org")]!.deltas.length).toBe(MAX_DELTAS);
  return id;
}

describe("a merge input lost or corrupt (review M1)", () => {
  it("P1: a lost delta that merging needs must not stall every group's publishing until the hourly check", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      const id = w.put("plans", { name: "v0" });
      w.put("perks", { name: "p0" });
      await turn(p);
      for (let i = 1; i <= MAX_DELTAS; i++) {
        w.run("w:patch", { id, doc: { name: `v${i}` } });
        await turn(p);
      }
      expect(w.bucket.head_().groups[gOf("org")]!.deltas.length).toBe(MAX_DELTAS);
      w.bucket.objects.delete(w.bucket.head_().groups[gOf("org")]!.deltas[0]!.key);
      w.run("w:patch", { id, doc: { name: "next" } }); // the 65th delta: a merge that needs the lost one
      w.put("perks", { name: "other-group" });
      const seqBefore = w.bucket.head_().seq;
      for (let i = 0; i < 5; i++) {
        w.tick(61_000); // past any backoff, far below REPAIR_EVERY_MS
        await p.turn();
      }
      expect(p.lastError).toBeNull();
      expect(w.bucket.head_().seq).toBeGreaterThan(seqBefore);
    });
  });

  it("a corrupt delta (its SHA-256 does not match) is a loss: the other groups publish in that turn, its group is snapshotted at the next", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      const id = await fullChain(w, p);
      const bad = w.bucket.head_().groups[gOf("org")]!.deltas[3]!.key;
      w.bucket.objects.set(bad, { body: (await encodeObject('{"s":1,"t":"plans","id":"x","op":"delete"}')).body, etag: "replaced" });
      w.run("w:patch", { id, doc: { name: "next" } });
      w.put("perks", { name: "other-group" });
      const before = w.bucket.head_();
      const first = await turn(p);
      expect(first).toMatchObject({ published: true, merged: 0, snapshots: 0, deltas: 2 });
      const mid = w.bucket.head_();
      expect(mid.groups[gOf("user")]!.seq).toBeGreaterThan(before.groups[gOf("user")]!.seq);
      expect(mid.groups[gOf("org")]!.deltas.length).toBe(MAX_DELTAS + 1); // whole, not merged
      // The repair comes at once, not at the hourly check.
      expect(p.nextAt()).toBe(w.now());
      expect(await turn(p)).toMatchObject({ snapshots: 1 });
      const after = w.bucket.head_();
      expect(after.tl).toEqual(before.tl);
      expect(headKeys(after).has(bad)).toBe(false);
      expect(after.groups[gOf("org")]).toMatchObject({ deltas: [], older: [] });
      expect((await replay(w, gOf("org"))).rows).toEqual(truth(w, gOf("org")));
      expect((await replay(w, gOf("user"))).rows).toEqual(truth(w, gOf("user")));
    });
  });

  it("the hourly check finds an object replaced by one of another size (the head's `bytes`), not only a missing one", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("plans", { name: "a" });
      await turn(p);
      const chunk = w.bucket.head_().groups[gOf("org")]!.snap.chunks[0]!.key;
      w.bucket.objects.set(chunk, { body: new Uint8Array(3), etag: "truncated" });
      w.tick(REPAIR_EVERY_MS);
      expect(await turn(p)).toMatchObject({ snapshots: 1 });
      expect(headKeys(w.bucket.head_()).has(chunk)).toBe(false);
      expect((await replay(w, gOf("org"))).rows).toEqual(truth(w, gOf("org")));
    });
  });
});

describe("a snapshot turn's memory (review M2)", () => {
  /** What one table's snapshot lines weigh as the publisher holds them: UTF-8 of each line, plus its newline. */
  const weight = (w: World, t: string) => {
    const m = schema.manifest.tables[t]!;
    return replicatedSnapshot((q, ...p) => w.sql(q, ...p), { tables: { [t]: m } }, m.replicated?.to?.[0] ?? "*").reduce((n, r) => n + utf8Length(encodeLine({ t, id: String(r.id), op: "upsert", doc: r.doc })) + 1, 0);
  };

  it("reads each table once per turn, and past `turnBytes` leaves the groups still waiting to the next turn, across a restart", async () => {
    await inBox(async (w) => {
      // `rates` (no `to`) is in every group; each group alone is far below the cap.
      for (let i = 0; i < 30; i++) w.put("rates", { base: `R${i}`, rate: i });
      for (let i = 0; i < 10; i++) w.put("plans", { name: `plan ${i} ✓` }); // non-ASCII: counted in UTF-8
      for (let i = 0; i < 10; i++) w.put("perks", { name: `perk ${i}` });
      const p = w.publisher({ turnBytes: 1 });
      // A new lineage: every group needs a snapshot. Groups in order: org (rates, plans), user (rates, perks), * (rates).
      const t1: TurnResult = await turn(p);
      expect(t1).toMatchObject({ snapshots: 2, deferred: 1, tableReads: 2 });
      // The migration's verify (§11.3 step 5) waits for the deferred group's snapshot, not a mismatch (review A-m1).
      expect(await p.verify()).toEqual({ ready: false, reason: `group ${gOf("user")}'s snapshot is pending (a later turn writes it)`, lineage: w.bucket.head_().tl });
      expect(t1.heldBytes).toBe(weight(w, "rates") + weight(w, "plans"));
      expect(Object.keys(w.bucket.head_().groups).sort()).toEqual([gOf("org"), gOf("room")].sort());
      // Due at once; a restart (a new incarnation) resumes where the last turn stopped, holding no more than one turn.
      expect(p.nextAt()).toBe(w.now());
      const p2 = w.publisher({ turnBytes: 1 });
      const t2 = await turn(p2);
      expect(t2).toMatchObject({ snapshots: 1, deferred: 0, tableReads: 2 });
      expect(t2.heldBytes).toBe(weight(w, "rates") + weight(w, "perks"));
      const h = w.bucket.head_();
      expect(Object.keys(h.groups).sort()).toEqual([gOf("org"), gOf("user"), gOf("room")].sort());
      for (const kind of ["org", "user", "room"]) expect((await replay(w, gOf(kind))).rows).toEqual(truth(w, gOf(kind)));
    });
  });

  it("with the default budget, a turn snapshotting every group reads `rates` once and holds each table's rows once", async () => {
    await inBox(async (w) => {
      for (let i = 0; i < 30; i++) w.put("rates", { base: `R${i}`, rate: i });
      w.put("plans", { name: "p" });
      w.put("perks", { name: "q" });
      const t = await turn(w.publisher());
      expect(t).toMatchObject({ snapshots: 3, deferred: 0, tableReads: 3 });
      expect(t.heldBytes).toBe(weight(w, "rates") + weight(w, "plans") + weight(w, "perks"));
    });
  });
});

describe("a group above the cap after a deploy (review m4)", () => {
  it("is left out of the head and reported in the status, without reading it; checked again hourly", async () => {
    await inBox(async (w) => {
      const p = w.publisher({ maxRows: 2 });
      // Rows the commit path did not check (they predate the cap, or a deploy merged tables into one group).
      for (const name of ["a", "b", "c"]) w.put("plans", { name });
      w.put("perks", { name: "fine" });
      const t = await turn(p);
      expect(t).toMatchObject({ snapshots: 2, tableReads: 2 }); // rates and perks; `plans` is counted, never read
      expect(Object.keys(w.bucket.head_().groups).sort()).toEqual([gOf("user"), gOf("room")].sort());
      expect(p.status().oversize).toEqual([{ g: gOf("org"), tables: ["rates", "plans"], rows: 3, bytes: null, maxRows: 2, maxBytes: GROUP_MAX_BYTES }]);
      // The verify reports it (r2 null, no match) instead of waiting for a snapshot no turn writes (review A-m1).
      const ver = await p.verify();
      expect(ver).toMatchObject({ ready: true, match: false });
      expect(ver.ready && ver.groups.find((g) => g.g === gOf("org"))).toMatchObject({ r2: null, match: false });
      // Back under the cap: picked up at the hourly check, not before.
      w.run("w:del", { id: String(w.sql(`SELECT _id FROM plans LIMIT 1`)[0]!._id) });
      await turn(p);
      expect(w.bucket.head_().groups[gOf("org")]).toBeUndefined();
      w.tick(REPAIR_EVERY_MS);
      expect(await turn(p)).toMatchObject({ snapshots: 1 });
      expect(p.status().oversize).toEqual([]);
      expect((await replay(w, gOf("org"))).rows).toEqual(truth(w, gOf("org")));
    });
  });
});

describe("resync all (#811)", () => {
  const written = async (w: World, p: Publisher) => {
    for (const name of ["a", "b"]) w.put("plans", { name });
    await turn(p);
    return w.bucket.head_();
  };

  it("starts one new lineage with every group whole, also when the object stops before its turn; the next writes chain from it", async () => {
    await inBox(async (w) => {
      const h1 = await written(w, w.publisher());
      expect(w.publisher().resyncAll()).toEqual([]);
      const p = w.publisher(); // another instance: only what is on disk
      await turn(p);
      const h2 = w.bucket.head_();
      expect(h2.tl[0]).toBe(h1.tl[0] + 1);
      expect([h2.seq, Object.keys(h2.groups).sort()]).toEqual([h1.seq, Object.keys(h1.groups).sort()]);
      for (const g of Object.keys(h2.groups)) expect((await replay(w, g)).rows).toEqual(truth(w, g));
      w.put("plans", { name: "c" });
      await turn(p);
      await turn(w.publisher());
      expect(w.bucket.head_().tl).toEqual(h2.tl);
      expect((await replay(w, gOf("org"))).rows).toEqual(truth(w, gOf("org")));
    });
  });

  it("one that comes while a turn waits for R2, in the boot check or before its head, is done by the next turn", async () => {
    // The first head a turn of a new instance writes is the boot check's, the second its publish's.
    for (const nth of [1, 2])
      await inBox(async (w) => {
        const h1 = await written(w, w.publisher());
        const p = w.publisher();
        let heads = 0;
        const put = w.bucket.put.bind(w.bucket);
        w.bucket.put = async (...a: Parameters<typeof put>) => {
          if (a[0] === HEAD_KEY && ++heads === nth) p.resyncAll();
          return put(...a);
        };
        w.put("plans", { name: "c" });
        await turn(p);
        expect(heads).toBe(2);
        expect(w.bucket.head_().tl).toEqual(h1.tl);
        expect(p.nextAt()).toBeLessThanOrEqual(w.now());
        await turn(p);
        expect(w.bucket.head_().tl[0]).toBe(h1.tl[0] + 1);
        expect((await replay(w, gOf("org"))).rows).toEqual(truth(w, gOf("org")));
        await turn(p);
        expect(w.bucket.head_().tl[0]).toBe(h1.tl[0] + 1);
      });
  });

  it("one at any request of a turn to R2, before it or after: one new lineage, and every group is its source's", async () => {
    let requests = 0;
    // (0: none, which counts them.)
    for (let nth = 0; nth <= requests; nth++)
      for (const after of [false, true])
        await inBox(async (w) => {
          const h1 = await written(w, w.publisher());
          const p = w.publisher();
          let n = 0;
          const b = w.bucket as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
          for (const k of ["get", "head", "put", "delete"]) {
            const f = b[k]!.bind(w.bucket);
            b[k] = async (...a) => {
              const mine = ++n === nth;
              if (mine && !after) p.resyncAll();
              const r = await f(...a);
              if (mine && after) p.resyncAll();
              return r;
            };
          }
          w.put("plans", { name: "c" });
          await turn(p);
          if (!nth) requests = n;
          for (let i = 0; i < 3; i++) await turn(p);
          const at = `request ${nth}, ${after ? "after" : "before"}`;
          expect(w.bucket.head_().tl[0], at).toBe(h1.tl[0] + (nth ? 1 : 0));
          expect(Object.keys(w.bucket.head_().groups).sort(), at).toEqual(Object.keys(h1.groups).sort());
          for (const g of Object.keys(h1.groups)) expect((await replay(w, g)).rows, at).toEqual(truth(w, g));
        });
    expect(requests).toBeGreaterThan(4);
  });

  it("a group that was above the cap and is not any more is in the new lineage at once, not at its hourly look", async () => {
    await inBox(async (w) => {
      const p = w.publisher({ maxRows: 2 });
      const ids = ["a", "b", "c"].map((name) => w.put("plans", { name }));
      await turn(p);
      expect([p.status().oversize.length > 0, w.bucket.head_().groups[gOf("org")]]).toEqual([true, undefined]);
      expect(p.resyncAll().length).toBeGreaterThan(0);
      w.run("w:del", { id: ids[0] });
      expect(p.resyncAll()).toEqual([]);
      await turn(p);
      expect(p.status().oversize).toEqual([]);
      expect((await replay(w, gOf("org"))).rows).toEqual(truth(w, gOf("org")));
    });
  });

  it("does nothing while a group is above the cap, and names its tables: its shards would get no news after it", async () => {
    await inBox(async (w) => {
      const h1 = await written(w, w.publisher());
      const p = w.publisher({ maxRows: 1 });
      expect(p.resyncAll()).toEqual([["rates", "plans"]]);
      await turn(p);
      expect(w.bucket.head_().tl).toEqual(h1.tl);
      expect(Object.keys(w.bucket.head_().groups)).toEqual(Object.keys(h1.groups));
    });
  });
});

describe("a group over half the cap (#809)", () => {
  it("is published, with one warning per instance that names its tables and size", async () => {
    await inBox(async (w) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const p = w.publisher({ maxRows: 4 });
        w.put("plans", { name: "a" });
        w.put("plans", { name: "b" });
        await turn(p);
        expect(warn).not.toHaveBeenCalled();
        w.put("plans", { name: "c" });
        for (let i = 0; i < 2; i++) {
          p.resyncAll();
          expect(await turn(p)).toMatchObject({ snapshots: 3 });
        }
        expect(warn.mock.calls.map(([m]) => m)).toEqual([expect.stringMatching(/the group of rates, plans holds 3 rows and \d+ bytes, over half the cap of 4 rows/)]);
      } finally {
        warn.mockRestore();
      }
    });
  });
});

describe("probes (review A)", () => {
  it("P2: a log gap of exactly one seq (min = head.seq + 2) is a gap: the snapshot holds the lost row", async () => {
    await inBox(async (w) => {
      const p = w.publisher();
      w.put("plans", { name: "a" }); // 1
      await turn(p);
      w.put("plans", { name: "lost" }); // 2
      w.put("plans", { name: "c" }); // 3
      w.driver.exec(`DELETE FROM ${BROADCAST_LOG} WHERE seq = 2`);
      await turn(p);
      const r = await replay(w, gOf("org"));
      expect([...r.rows.values()].map((d) => d.name).sort()).toEqual(["a", "c", "lost"]);
    });
  });

  it("P3: the cap counter adopts a rolled-back commit's totals when another commit reuses its version", async () => {
    await inBox(async (w) => {
      const cap = new CapCounter(3);
      const groups = replicatedGroups(schema.manifest);
      const engine = createEngine({ schema, functions, driver: w.driver, shardName: () => "global:main" });
      w.run("w:put", { table: "plans", doc: { name: "1" } });
      w.run("w:put", { table: "plans", doc: { name: "2" } });
      expect(() =>
        w.driver.transaction(() => {
          const r = engine.runMutation("w:put", { table: "plans", doc: { name: "rolled-back" } });
          cap.check(w.driver, schema.manifest, groups, r.changes as RowChange[]);
          throw new Error("something after the check failed");
        }),
      ).toThrow(/after the check/);
      expect(w.sql(`SELECT COUNT(*) AS n FROM plans`)).toEqual([{ n: 2 }]);
      w.run("w:put", { table: "notes", doc: { body: "x" } }); // takes v=1, no check
      // 2 + 1 = 3 ≤ 3 must pass (the review's head counted 4 rows here and threw LimitExceeded).
      w.driver.transaction(() => {
        const r = engine.runMutation("w:put", { table: "plans", doc: { name: "3" } });
        cap.check(w.driver, schema.manifest, groups, r.changes as RowChange[]);
      });
    });
  });

  it("P3 on the Shard's path (log rows before the check): a rolled-back commit's totals never count", async () => {
    await inBox(async (w) => {
      const cap = new CapCounter(3);
      const groups = replicatedGroups(schema.manifest);
      const tables = replicatedSet(schema.manifest);
      const engine = createEngine({ schema, functions, driver: w.driver, shardName: () => "global:main" });
      const commit = (doc: Record<string, unknown>, after?: () => void) =>
        w.driver.transaction(() => {
          const r = engine.runMutation("w:put", { table: "plans", doc });
          logReplicated(w.driver, tables, r.changes as RowChange[]);
          cap.check(w.driver, schema.manifest, groups, r.changes as RowChange[]);
          after?.();
        });
      commit({ name: "1" });
      commit({ name: "2" });
      expect(() => commit({ name: "rolled-back" }, () => { throw new Error("something after the check failed"); })).toThrow(/after the check/);
      w.run("w:put", { table: "notes", doc: { body: "x" } });
      commit({ name: "3" }); // 3 ≤ 3
      expect(() => commit({ name: "4" })).toThrow(expect.objectContaining({ code: "LimitExceeded", data: expect.objectContaining({ rows: 4 }) }));
    });
  });
});
