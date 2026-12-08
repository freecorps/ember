// The replicated tables' publisher (#220 slice 1, docs/design/replicated-snapshots.md §4–§5, §16 "Unit"): the module
// over a plain DO's SQLite with the real engine as `global:main`, and a fake R2 whose etags are the body's MD5 and whose
// conditional PUTs are evaluated when they land (so one can be held in flight across a simulated restore). A restore
// copies every table back from a checkpoint, `sqlite_sequence` included, and starts a new `Publisher` (a new
// incarnation). The note asks for these on Node's `node:sqlite`; this package's tests run on workerd's SQLite instead
// (replicated.test.ts does the same for the push path). The Shard's wiring, under the test flag, is
// replicated-publish-shard.test.ts; the flag off, replicated-publish-inert.test.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineShard, defineTable, mutationGeneric, v, type RowChange } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { DoSqlDriver } from "../src/index.ts";
import { BROADCAST_LOG, currentSeq, ensureBroadcastTables, logReplicated, replicatedSet } from "../src/replicated.ts";
import {
  CapCounter,
  decodeObject,
  encodeObject,
  GROUP_MAX_ROWS,
  HEAD_KEY,
  headKeys,
  MAX_DELTAS,
  OBJECTS_TABLE,
  Publisher,
  REPAIR_EVERY_MS,
  replicatedGroups,
  type Head,
  type ObjectLine,
  type ReplicaBucket,
} from "../src/replicated-publish.ts";

const box = () => env.OUTBOX.get(env.OUTBOX.idFromName(`publish-${crypto.randomUUID()}`));

const schema = defineSchema({
  tables: {
    // Every kind; `big` and `raw` round-trip through the codec (int64, bytes).
    rates: defineTable({ base: v.string(), rate: v.number(), big: v.optional(v.int64()), raw: v.optional(v.bytes()) }).replicated(),
    plans: defineTable({ name: v.string() }).replicated({ to: ["org"] }),
    perks: defineTable({ name: v.string() }).replicated({ to: ["user"] }),
    notes: defineTable({ body: v.string() }),
  },
  shards: { org: defineShard({ key: v.string() }), user: defineShard({ key: v.string() }), room: defineShard({ key: v.string() }) },
});
type Db = { insert(t: string, d: unknown): string; patch(id: string, d: unknown): void; delete(id: string): void };
const functions = {
  "w:put": mutationGeneric({ args: { table: v.string(), doc: v.any() }, handler: (ctx, a: { table: string; doc: unknown }) => (ctx.db as unknown as Db).insert(a.table, a.doc) }),
  "w:many": mutationGeneric({ args: { table: v.string(), n: v.number(), pad: v.optional(v.string()) }, handler: (ctx, a: { table: string; n: number; pad?: string }) => {
    for (let i = 0; i < a.n; i++) (ctx.db as unknown as Db).insert(a.table, { name: `${i}${a.pad ?? ""}` });
  } }),
  "w:patch": mutationGeneric({ args: { id: v.string(), doc: v.any() }, handler: (ctx, a: { id: string; doc: unknown }) => (ctx.db as unknown as Db).patch(a.id, a.doc) }),
  "w:del": mutationGeneric({ args: { id: v.string() }, handler: (ctx, a: { id: string }) => (ctx.db as unknown as Db).delete(a.id) }),
};

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** R2 as the publisher sees it: MD5 etags, `etagMatches` / `etagDoesNotMatch` (an etag or `"*"`) evaluated when the PUT lands. */
class FakeR2 implements ReplicaBucket {
  readonly objects = new Map<string, { body: Uint8Array; etag: string }>();
  readonly ops = { put: 0, get: 0, head: 0, delete: 0 };
  /** The next head PUT is handed to this instead of landing (call `land` to apply it, CAS evaluated then). */
  holdHead: ((land: () => Promise<{ etag: string } | null>) => Promise<{ etag: string } | null>) | null = null;
  /** The next `failHead` head PUTs fail their condition without landing (another writer won). */
  failHead = 0;
  /** The next head PUT lands, then its caller gets an error (a response lost on the network). */
  loseHeadAck = false;
  async get(key: string) {
    this.ops.get++;
    const o = this.objects.get(key);
    if (!o) return null;
    return { etag: o.etag, arrayBuffer: async () => o.body.slice().buffer as ArrayBuffer, text: async () => new TextDecoder().decode(o.body) };
  }
  async head(key: string) {
    this.ops.head++;
    const o = this.objects.get(key);
    return o ? { etag: o.etag } : null;
  }
  async put(key: string, value: string | Uint8Array, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
    this.ops.put++;
    const body = typeof value === "string" ? new TextEncoder().encode(value) : value;
    const land = async () => {
      const cur = this.objects.get(key);
      const c = options?.onlyIf;
      if (c?.etagMatches !== undefined && cur?.etag !== c.etagMatches) return null;
      if (c?.etagDoesNotMatch !== undefined && cur && (c.etagDoesNotMatch === "*" || cur.etag === c.etagDoesNotMatch)) return null;
      const etag = hex(await crypto.subtle.digest("MD5", body));
      this.objects.set(key, { body, etag });
      return { etag };
    };
    if (key === HEAD_KEY && this.holdHead) {
      const h = this.holdHead;
      this.holdHead = null;
      return h(land);
    }
    if (key === HEAD_KEY && this.failHead > 0) {
      this.failHead--;
      return null;
    }
    if (key === HEAD_KEY && this.loseHeadAck) {
      this.loseHeadAck = false;
      await land();
      throw new Error("network: the head PUT's response was lost");
    }
    return land();
  }
  async delete(keys: string | string[]) {
    this.ops.delete++;
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
  head_(): Head {
    return JSON.parse(new TextDecoder().decode(this.objects.get(HEAD_KEY)!.body)) as Head;
  }
  async lines(key: string, sha: string): Promise<ObjectLine[]> {
    return decodeObject(this.objects.get(key)!.body, sha);
  }
}

type World = Awaited<ReturnType<typeof world>>;

/** `global:main` over the DO's SQLite: the engine logs like the Shard's commit; `restore` rolls every table back. */
async function world(storage: DurableObjectStorage) {
  const driver = new DoSqlDriver(storage);
  const engine = createEngine({ schema, functions, driver, shardName: () => "global:main" });
  engine.migrate();
  ensureBroadcastTables(driver);
  const tables = replicatedSet(schema.manifest);
  const bucket = new FakeR2();
  let clock = 1_000_000;
  const w = {
    driver,
    bucket,
    now: () => clock,
    tick: (ms: number) => void (clock += ms),
    run(fn: string, args: unknown): string {
      return driver.transaction(() => {
        const r = engine.runMutation(fn, args);
        logReplicated(driver, tables, r.changes as RowChange[]);
        return r.value as string;
      });
    },
    put: (table: string, doc: Record<string, unknown>) => w.run("w:put", { table, doc }),
    publisher: (o: { graceMs?: number } = {}) => new Publisher({ bucket, db: driver, manifest: () => schema.manifest, now: () => clock, graceMs: o.graceMs ?? 0 }),
    sql: (q: string, ...p: Array<string | number | null>) => driver.exec(q, ...p).rows,
    checkpoint(): Map<string, Array<Record<string, unknown>>> {
      const out = new Map<string, Array<Record<string, unknown>>>();
      for (const t of w.sql(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'`)) out.set(String(t.name), w.sql(`SELECT * FROM "${String(t.name)}"`));
      return out;
    },
    restore(cp: Map<string, Array<Record<string, unknown>>>): void {
      driver.transaction(() => {
        for (const t of w.sql(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'`)) {
          const name = String(t.name);
          driver.exec(`DELETE FROM "${name}"`);
          for (const r of cp.get(name) ?? []) {
            const cols = Object.keys(r);
            driver.exec(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...(cols.map((c) => r[c]) as Array<string | number | null>));
          }
        }
      });
    },
  };
  return w;
}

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

/** What the source holds now for a group's tables. */
function truth(w: World, g: string): Map<string, Record<string, unknown>> {
  const def = replicatedGroups(schema.manifest).find((x) => x.g === g)!;
  const out = new Map<string, Record<string, unknown>>();
  for (const t of def.tables) {
    for (const r of w.sql(`SELECT _id FROM "${t}"`)) out.set(`${t}/${String(r._id)}`, {});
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
        expect([...r.rows.keys()].sort()).toEqual([...truth(w, gOf(kind)).keys()].sort());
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

  it("a head PUT that landed but whose answer was lost: the check starts a new lineage, and nothing is lost", async () => {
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
      // The head names seq 2 > the intent of the last fence (1): conservatively a new lineage (§5.1's defence in depth).
      await turn(p);
      expect(w.bucket.head_().tl[0]).toBe(tl[0] + 1);
      const r = await replay(w, gOf("room"));
      expect([...r.rows.values()].map((d) => d.base).sort()).toEqual(["A", "B"]);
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
        expect([...r.rows.keys()].sort()).toEqual([...truth(w, gOf(kind)).keys()].sort());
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
      expect(r.rows.size).toBe(truth(w, gOf("org")).size);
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
      let version = 0;
      // The counter's own commit path: the engine's changes, then the check, in one transaction.
      const checked = (fn: string, args: unknown) => {
        const engine = createEngine({ schema, functions, driver: w.driver, shardName: () => "global:main" });
        return w.driver.transaction(() => {
          const r = engine.runMutation(fn, args);
          cap.check(w.driver, schema.manifest, groups, r.changes as RowChange[], version + 1, version);
          version++;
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
