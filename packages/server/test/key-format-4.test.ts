// Compact format 4 (storage.ts `v4`, docs/design/key-format-4.md): index keys stored without `_creationTime` and `_id`. The same writes and
// reads on a format 3 shard, whose columns hold the whole key, are the oracle: same documents, cursors and read sets. `SEED=n` starts the
// walks there, `WALKS=n` sets how many.
import { bytesToBase64, compareBytes, concatBytes, decodeKey, elementsEnd, encodeKey, keySuccessor, prefixEnd } from "@freecorps/ember-values";
import { describe, expect, test } from "vitest";
import { createEngine, defineSchema, defineShard, defineTable, makeConvexId, makeIdMicros, mutationGeneric, queryGeneric, v } from "../src/index.ts";
import { FINE, IMPORT_TIME_END, rowidOf, timeOf } from "../src/storage.ts";
import { sqlScan, type ScannedRow } from "../src/query.ts";
import { seededRandom } from "../src/ids.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

type Row = Record<string, any>;
const [SEED, WALKS] = [Number(process.env.SEED ?? 1), Number(process.env.WALKS ?? 25)];

const fields = { s: v.string(), n: v.number(), x: v.optional(v.any()), o: v.optional(v.object({ deep: v.optional(v.union(v.string(), v.number(), v.null())) })), i: v.optional(v.int64()), b: v.optional(v.bytes()) };
const table = () => defineTable(fields);
const PLAIN: Record<string, string[]> = { by_s: ["s"], by_n_s: ["n", "s"], by_x: ["x"], by_deep: ["o.deep", "n"], by_i: ["i"], by_b: ["b"], sparse_x: ["x", "s"], by_time_s: ["_creationTime", "s"] };
const schema = defineSchema({
  tables: {
    t: table()
      .index("by_s", ["s"])
      .index("by_n_s", ["n", "s"])
      .index("by_x", ["x"])
      .index("by_deep", ["o.deep", "n"])
      .index("by_i", ["i"])
      .index("by_b", ["b"])
      .index("sparse_x", ["x", "s"], { sparse: true })
      .index("by_time_s", ["_creationTime", "s"]),
  },
});

/** The same in a shard `org:a`, whose key the indexes led by `org` leave out (`_s_*`), and `by_org` whole. */
const ORG = "a";
const OWN: Record<string, string[]> = { by_org: ["org"], by_org_s: ["org", "s"], by_org_n_s: ["org", "n", "s"], by_org_x: ["org", "x"], by_org_deep: ["org", "o.deep"], sparse_org_x: ["org", "x", "n"], sparse_org: ["org"], by_org_time_s: ["org", "_creationTime", "s"], by_s_org: ["s", "org"], by_n_s: ["n", "s"] };
const ownTable = () =>
  defineTable({ ...fields, org: v.string() })
    .shard("org", "org")
    .index("by_org", ["org"])
    .index("by_org_s", ["org", "s"])
    .index("by_org_n_s", ["org", "n", "s"])
    .index("by_org_x", ["org", "x"])
    .index("by_org_deep", ["org", "o.deep"])
    .index("sparse_org_x", ["org", "x", "n"], { sparse: true })
    .index("sparse_org", ["org"], { sparse: true })
    .index("by_org_time_s", ["org", "_creationTime", "s"])
    .index("by_s_org", ["s", "org"])
    .index("by_n_s", ["n", "s"]);
const org = defineShard({ key: v.string() });
const ownSchema = defineSchema({ shards: { org }, tables: { t: ownTable() } });

type Op = ["eq" | "gt" | "gte" | "lt" | "lte", string, unknown];
type Spec = { index: string; range: Op[]; desc: boolean; filter?: number; page?: { numItems: number; cursor: string | null; endCursor?: string }; take?: number };
const read = queryGeneric({
  args: { spec: v.any() },
  handler: (ctx, a) => {
    const spec = a.spec as Spec;
    let q = (ctx.db as any).query("t").withIndex(spec.index, (b: any) => spec.range.reduce((r, [op, f, x]) => r[op](f, x), b)).order(spec.desc ? "desc" : "asc");
    if (spec.filter !== undefined) q = q.filter((f: any) => f.gte(f.field("n"), spec.filter));
    return spec.page ? q.paginate(spec.page) : spec.take === undefined ? q.collect() : q.take(spec.take);
  },
});
const write = mutationGeneric({
  args: { ops: v.any() },
  handler: (ctx, a) => {
    const ops = a.ops as Array<{ insert?: Row; id?: string; patch?: [string, Row]; replace?: [string, Row]; delete?: string }>;
    const db = ctx.db as any;
    return ops.map((o) => (o.insert ? db.insert("t", o.insert, ...(o.id ? [{ id: o.id }] : [])) : o.patch ? db.patch(...o.patch) : o.replace ? db.replace(...o.replace) : db.delete(o.delete)));
  },
});

function shard(compactFormat: 2 | 3 | 4, seed: number, now = 1_700_000_000_000, own = false, name: () => string | null = () => `org:${ORG}`) {
  const driver = createNodeSqliteDriver();
  const clock = { now };
  const engine = createEngine({ schema: own ? ownSchema : schema, functions: { t: { read, write } }, driver, compactFormat, ...(own ? { shardName: name } : {}), now: () => clock.now, random: seededRandom(seed) });
  engine.migrate();
  return { driver, engine, clock, step: undefined as (() => void) | undefined };
}
type Shard = ReturnType<typeof shard>;
/** An import in an app that asks for format 3 since: its tables are in classic storage. */
const classicImport = (s: Shard) => {
  (s.engine as any).compactFormat = 3;
  s.engine.importer.begin({ tables: ["t"] });
};
const outcome = (fn: () => unknown): unknown => {
  try {
    return fn();
  } catch (e) {
    return { error: (e as { code?: string }).code ?? String(e) };
  }
};

/** Few of each, so that groups of equal keys are larger than a page, and one that is a prefix of another. */
const STRINGS = ["", "a", "a", "a", "ab", "a\0", "a\0b", "\0", "é", "\ud800", "z"];
const NUMBERS = [0, -0, 1, 1, 1, -1, NaN, Infinity, -Infinity, 1.5, Number.MAX_VALUE, Number.MIN_VALUE];
const ANY: unknown[] = [undefined, null, 1, 1, 1n, -(2n ** 63n), true, false, "a", "a\0", new Uint8Array([0, 255]), [], ["a"], ["a", 1], {}, { k: "a" }, { k: [1, { z: null }] }, NaN];

/** This shard's key, mostly, and others on each side of it, also one that it starts. */
const ORGS: unknown[] = [ORG, ORG, ORG, ORG, ORG, ORG, ORG, ORG, "", "a\0", "a\0b", "ab", "b", null, undefined, 1];

/** What each read of a walk gave, so that a model whose reads all fail alike is no proof. */
const seen: string[] = [];
/** Upgrades that ended while a walk was reading. */
let switches = 0;
let imports = 0;

/**
 * `upgraded`: the second shard is of an older format, or keeps the shard key, and is upgraded while the walk writes and reads. `imported`: at
 * some time an import begins, for which the first shard, that asks for format 3, takes the classic table and the second one a table that
 * counts 1/4096 ms. Ids that the engine makes are not the same in the two, so there each document has one that the walk made.
 */
function walk(seed: number, own: boolean, mode?: "upgraded" | "imported") {
  const [upgraded, imported] = [mode === "upgraded", mode === "imported"];
  const INDEXES = own ? OWN : PLAIN;
  const r = seededRandom(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  let name: string | null = `org:${ORG}`;
  const born = upgraded ? (own ? pick([2, 3, 4] as const) : pick([2, 3] as const)) : 4;
  // (Of format 4 without knowing its name: a table that keeps the shard key.)
  if (upgraded && born === 4) name = null;
  const [a, b] = [shard(3, seed, undefined, own), shard(born, seed, undefined, own, () => name)];
  name = `org:${ORG}`;
  if (upgraded) {
    // As a deploy that no longer asks for an old format.
    (b.engine as any).compactFormat = 4;
    const [mode, start] = [r(), Math.floor(r() * 80)];
    let calls = 0;
    const done = () => !b.engine.upgrade.states().length;
    b.step = () => {
      if (++calls === start || (calls > start && r() < 0.01)) b.engine.upgrade.queue();
      if (calls >= start && r() < 0.6) for (let k = mode < 0.3 ? 1 : 1 + Math.floor(r() * 6); k > 0 && !done(); k--) if (b.engine.upgrade.step({ limit: pick([1, 2, 7, 50]) }).switched) switches++;
      if (r() < 0.01) b.engine.upgrade.stop();
    };
  }
  const both = <T,>(what: (s: Shard) => T): T => {
    b.step?.();
    const [x, y] = [outcome(() => what(a)), outcome(() => what(b))];
    expect(y, `SEED=${seed}`).toEqual(x);
    return y as T;
  };
  const opt = (k: string, x: unknown): Row => (x === undefined ? {} : { [k]: x });
  const doc = (): Row => ({ ...(own ? { org: ORG } : {}), s: pick(STRINGS), n: pick(NUMBERS), ...opt("x", pick(ANY)), ...(r() < 0.7 ? { o: opt("deep", pick([undefined, null, "a", "ab", 1, NaN])) } : {}), ...opt("i", pick([undefined, 0n, -1n, 2n ** 62n])), ...opt("b", pick([undefined, new Uint8Array([]), new Uint8Array([0]), new Uint8Array([0, 255, 1])])) });
  let ids: string[] = [];
  // Every 2 µs a place for a document of the app, and between two of them three steps of an imported one.
  const [places, foreign] = [new Set<number>(), { convex: { 10001: "t" } }];
  const place = (): number => {
    for (;;) {
      const at = Math.floor(r() * 5000);
      if (places.has(at)) continue;
      places.add(at);
      return at;
    }
  };
  const came = new Map<string, Row>();
  let begun = false;
  const bring = (n: number) => {
    const docs = Array.from({ length: n }, () => {
      const old = r() < 0.3 && came.size ? pick([...came.values()]) : undefined;
      const at = r() < 0.02 ? pick([0, 1 / FINE, 0.5, IMPORT_TIME_END - 1 / FINE, 2 ** 40, 2 ** 40 + 1 / FINE]) : timeOf({ perMs: FINE }, rowidOf({ perMs: FINE }, 1_700_000_000_000 + place() * 0.002) + pick([3, 4, 5]));
      if ([...came.values()].some((d) => d._creationTime === at)) return undefined;
      const d = { ...doc(), _id: old?._id ?? makeConvexId(10001, r), _creationTime: old && r() < 0.5 ? old._creationTime : at };
      came.set(d._id, d);
      return d;
    }).filter((d) => d !== undefined);
    if (r() < 0.5) docs.sort((x, y) => x._creationTime - y._creationTime);
    expect(both((s) => s.engine.importer.documents("t", docs))).toEqual({ written: docs.length, invalid: [] });
    ids = [...new Set([...ids, ...docs.map((d) => d._id as string)])];
    if (r() < 0.5) {
      const gone = [pick(ids), pick(ids), "nope"];
      both((s) => s.engine.importer.delete("t", gone));
      ids = ids.filter((x) => !gone.includes(x));
      for (const x of gone) came.delete(x);
    }
  };
  const mutate = (n: number) => {
    if (imported && !begun && ids.length && r() < 0.3) {
      begun = true;
      expect(both((s) => s.engine.importer.begin({ foreignIds: foreign, tables: ["t"] }))).toEqual({ converted: ["t"] });
    }
    if (begun && r() < 0.6) bring(n);
    const ops = Array.from({ length: n }, () => {
      const k = r();
      if (imported && (!ids.length || k < 0.7)) return { insert: doc(), id: makeIdMicros("t", 1_700_000_000_000_000 + place() * 2, r) };
      if (!ids.length || k < 0.7) return { insert: doc() };
      const id = pick(ids);
      if (k < 0.8) return { patch: [id, r() < 0.5 ? { s: pick(STRINGS) } : { x: pick(ANY), n: pick(NUMBERS) }] };
      if (k < 0.9) return { replace: [id, doc()] };
      ids = ids.filter((x) => x !== id);
      came.delete(id);
      return { delete: id };
    });
    // Two in one µs stay apart, a gap between others.
    for (const s of [a, b]) s.clock.now += seed % 3 ? 0 : 2;
    const { value, error } = both((s) => ({ value: s.engine.runMutation("t:write", { ops }).value })) as { value: unknown[]; error?: string };
    expect(error).toBeUndefined();
    ids.push(...(value.filter((x) => typeof x === "string") as string[]));
  };
  mutate(60);
  // No write puts another key in, and one that says the same changes nothing.
  if (own) {
    const id = pick(ids);
    for (const op of [{ insert: { ...doc(), org: "b" } }, { patch: [id, { org: "a\0" }] }, { replace: [id, { ...doc(), org: "" }] }]) expect(both((s) => s.engine.runMutation("t:write", { ops: [op] }))).toEqual({ error: "WrongShard" });
    // (Of a document whose strings read back as they were: where one does not, format 3 writes the keys with `org` again from what it reads.)
    const insert = { ...doc(), s: "z" };
    const [whole] = both((s) => s.engine.runMutation("t:write", { ops: [{ insert }] }).value) as [string];
    both((s) => s.engine.runMutation("t:write", { ops: [{ patch: [whole, { org: ORG, n: 1 }] }] }).value);
  }
  const values = (f: string): readonly unknown[] => (f === "org" ? ORGS : f === "s" ? STRINGS : f === "n" ? NUMBERS : f === "o.deep" ? [undefined, null, "a", 1, NaN] : f === "i" ? [undefined, 0n, -1n] : f === "b" ? [undefined, new Uint8Array([0])] : ANY);
  const range = (index: string): Op[] => {
    const docs = both((s) => s.engine.runQuery("t:read", { spec: { index: "by_n_s", range: [], desc: false } }).value) as Row[];
    const out: Op[] = [];
    for (const f of new Set([...INDEXES[index]!, "_creationTime", "_id"])) {
      const d = pick(docs);
      const x = f === "_creationTime" ? d._creationTime + pick([0, 0, 0.0004, -0.001, 1e9]) : f === "_id" ? d._id : pick(values(f));
      if (r() < 0.6) out.push(["eq", f, x]);
      else {
        if (r() < 0.6) out.push([pick(["gt", "gte"] as const), f, x]);
        if (r() < 0.6) out.push([pick(["lt", "lte"] as const), f, f === "_creationTime" ? pick(docs)._creationTime : f === "_id" ? pick(docs)._id : pick(values(f))]);
        break;
      }
    }
    return out;
  };
  const look = (spec: Spec) => {
    const out = both((s) => {
      const q = s.engine.runQuery("t:read", { spec });
      return { value: q.value, readSet: q.readSet, documents: q.usage!.documentsRead };
    }) as { value: any; error?: string };
    seen.push(out.error ?? ((out.value.page ?? out.value).length ? "rows" : "none"));
    return out;
  };
  const cursors: string[] = [];
  for (let step = 0; step < 40; step++) {
    if (step % 4 === 0) mutate(8);
    const index = pick(Object.keys(INDEXES));
    const spec: Spec = { index, range: range(index), desc: r() < 0.5, ...(r() < 0.3 ? { filter: pick([0, 1, NaN]) } : {}) };
    if (r() < 0.3) look(r() < 0.5 ? spec : { ...spec, take: 1 + Math.floor(r() * 12) });
    else {
      const numItems = 1 + Math.floor(r() * 9);
      let cursor: string | null = null;
      for (let k = 0; k < 40; k++) {
        const { value } = look({ ...spec, page: { numItems, cursor } });
        if (!value?.page || value.isDone) break;
        cursors.push(value.continueCursor);
        // The same page again, by where it ended, and now and then a write in between.
        if (r() < 0.2) look({ ...spec, page: { numItems, cursor, endCursor: value.continueCursor } });
        if (r() < 0.1) mutate(2);
        cursor = value.continueCursor;
      }
    }
  }
  // (Now and then no import comes up.)
  if (begun) imports++;
  if (begun) expect([b.driver.exec("SELECT count(*) AS n FROM t WHERE _rowid <> _creationTime * 4096").rows, b.driver.exec("PRAGMA integrity_check").rows], `SEED=${seed}`).toEqual([[{ n: 0 }], [{ integrity_check: "ok" }]]);
  if (upgraded) {
    b.engine.upgrade.queue();
    for (let k = 0; !b.engine.upgrade.step({ limit: 20 }).done; k++) expect(k, `SEED=${seed}`).toBeLessThan(500);
    const left = b.driver.exec("SELECT name FROM sqlite_master WHERE name LIKE '\\_ember\\_up\\_%' ESCAPE '\\' OR name LIKE '\\_ember\\_old\\_%' ESCAPE '\\'").rows;
    const plan = b.engine.upgrade.plan().map((p) => [p.state, p.format, p.without]);
    expect([left, b.engine.upgrade.states(), plan, b.driver.exec("PRAGMA integrity_check").rows], `SEED=${seed}`).toEqual([[], [], [["current", 4, own ? "org" : undefined]], [{ integrity_check: "ok" }]]);
  }
  // Below the cursors, whose digest refuses most bytes that nobody made: any bounds, and every key as it is.
  const t3 = (a.engine as any).table("t");
  const t4 = (b.engine as any).table("t");
  const scan = (s: Shard, t: any, index: string, lo: Uint8Array, hi: Uint8Array, asc: boolean, limit: number, mode: boolean | "row", raw: boolean) =>
    sqlScan((q, ...p) => s.driver.exec(q, ...p).rows, t, index, lo, hi, asc, limit, mode, raw ? { raw: (q, ...p) => s.driver.exec(q, ...p).rows.map((x) => Object.values(x)) } : {}).map((x: ScannedRow) => [bytesToBase64(x.key), x.doc._id]);
  for (const index of Object.keys(INDEXES)) {
    const whole = scan(a, t3, index, new Uint8Array(0), Uint8Array.of(0xff), true, 1e6, false, false).map(([k]) => Uint8Array.from(Buffer.from(k as string, "base64")));
    const bound = (): Uint8Array => {
      if (!whole.length || r() < 0.05) return pick([new Uint8Array(0), Uint8Array.of(0xff), Uint8Array.of(0)]);
      const key = pick(whole);
      const cut = elementsEnd(key, 1 + Math.floor(r() * (INDEXES[index]!.length + 2)));
      const at = key.slice(0, cut);
      if (own && r() < 0.15) return concatBytes(encodeKey([pick(ORGS)]), pick([new Uint8Array(0), Uint8Array.of(0xff), key]));
      return pick([() => key, () => keySuccessor(key), () => at, () => prefixEnd(at), () => keySuccessor(at), () => key.slice(0, Math.floor(r() * key.length)), () => concatBytes(at, Uint8Array.of(pick([0, 1, 3, 4, 5, 7, 255]), pick([0, 255])))])();
    };
    for (let k = 0; k < 12; k++) {
      const [x, y] = [bound(), bound()];
      const [lo, hi] = compareBytes(x, y) <= 0 || r() < 0.05 ? [x, y] : [y, x];
      const args = [index, lo, hi, r() < 0.5, pick([0, 1, 2, 5, 1000]), pick([true, false, "row"] as const), r() < 0.5] as const;
      expect(scan(b, t4, ...args), `SEED=${seed} ${index} ${bytesToBase64(lo)} ${bytesToBase64(hi)} ${args.slice(3).join()}`).toEqual(scan(a, t3, ...args));
    }
  }
}

describe("format 4 against format 3", () => {
  test("random writes, ranges, pages, cursors and bounds", () => {
    for (let i = 0; i < WALKS; i++) walk(SEED + i, false);
    expect(seen.filter((x) => x === "rows").length / seen.length).toBeGreaterThan(0.4);
  }, 600_000);

  test("the same without the shard key, asked for with it and with others", () => {
    seen.length = 0;
    for (let i = 0; i < WALKS; i++) walk(SEED + i, true);
    expect(seen.filter((x) => x === "rows").length / seen.length).toBeGreaterThan(0.4);
  }, 600_000);

  test.each([["", false], [", and leaves the shard key out", true]] as const)("the same of a table that is upgraded meanwhile%s", (_, own) => {
    seen.length = 0;
    switches = 0;
    for (let i = 0; i < WALKS; i++) walk(SEED + i, own, "upgraded");
    expect(switches).toBeGreaterThan(WALKS / 3);
    expect(seen.filter((x) => x === "rows").length / seen.length).toBeGreaterThan(0.4);
  }, 600_000);

  test.each([["", false], [", without the shard key", true]] as const)("the same of a table that an import writes to, against classic storage%s", (_, own) => {
    seen.length = 0;
    imports = 0;
    for (let i = 0; i < WALKS; i++) walk(SEED + i, own, "imported");
    expect(imports).toBeGreaterThan(WALKS * 0.8);
    expect(seen.filter((x) => x === "rows").length / seen.length).toBeGreaterThan(0.4);
  }, 600_000);

  test("a cursor made on one goes on in the other", () => {
    const [a, b] = [shard(3, 1), shard(4, 1)];
    const ops = Array.from({ length: 30 }, (_, i) => ({ insert: { s: i % 10 ? "a" : "b", n: 1 } }));
    for (const s of [a, b]) s.engine.runMutation("t:write", { ops });
    for (const desc of [false, true]) {
      let cursor: string | null = null;
      const got: string[] = [];
      for (let k = 0; ; k++) {
        const p: any = (k % 2 ? a : b).engine.runQuery("t:read", { spec: { index: "by_s", range: [], desc, page: { numItems: 4, cursor } } }).value;
        got.push(...p.page.map((d: Row) => d._id));
        if (p.isDone) break;
        cursor = p.continueCursor;
      }
      expect(got).toEqual((a.engine.runQuery("t:read", { spec: { index: "by_s", range: [], desc } }).value as Row[]).map((d) => d._id));
    }
  });
});

describe("what format 4 reads", () => {
  /** 3,000 documents with one key, and some around them. */
  const grouped = (format: 3 | 4) => {
    const s = shard(format, 2);
    s.engine.runMutation("t:write", { ops: [..."ac"].map((x) => ({ insert: { s: x, n: 0 } })) });
    for (let k = 0; k < 6; k++) s.engine.runMutation("t:write", { ops: Array.from({ length: 500 }, () => ({ insert: { s: "b", n: 1 } })) });
    return s;
  };

  test("a page reads at most the rows of its cursors more than format 3, also in the middle of a group of equal keys, in both directions", () => {
    const own = (format: 3 | 4) => {
      const s = shard(format, 2);
      s.engine.runMutation("t:write", { ops: Array.from({ length: 300 }, (_, i) => ({ insert: { s: String(i + 100), n: i } })) });
      return s;
    };
    for (const make of [grouped, own]) {
      const [a, b] = [make(3), make(4)];
      const both = (spec: Spec) => {
        const [x, y] = [a, b].map((s) => s.engine.runQuery("t:read", { spec }));
        expect(y!.value).toEqual(x!.value);
        return { value: y!.value as { continueCursor: string }, more: y!.usage!.rowsRead - x!.usage!.rowsRead };
      };
      for (const desc of [false, true]) {
        let cursor: string | null = null;
        for (let k = 0; k < 5; k++) {
          const page: Spec["page"] = { numItems: 40, cursor };
          const next = both({ index: "by_s", range: [], desc, page });
          expect(next.more).toBeLessThanOrEqual(cursor === null ? 0 : 1);
          // The same page pinned, as a list that is on screen asks for it again.
          expect(both({ index: "by_s", range: [], desc, page: { ...page, endCursor: next.value.continueCursor } }).more).toBeLessThanOrEqual(cursor === null ? 1 : 2);
          cursor = next.value.continueCursor;
        }
      }
    }
  });

  test("one statement for each read, which seeks in the index by its key and `_rowid`, and sorts nothing", () => {
    const s = grouped(4);
    const asked: string[] = [];
    const exec = s.driver.exec.bind(s.driver);
    s.driver.exec = (q: string, ...p: any[]) => {
      if (q.includes("INDEXED BY")) asked.push(q);
      return exec(q, ...p);
    };
    const read = (spec: Spec): any => {
      asked.length = 0;
      const { value } = s.engine.runQuery("t:read", { spec });
      expect(asked).toHaveLength(1);
      const plan = (exec(`EXPLAIN QUERY PLAN ${asked[0]!}`, ...Array.from({ length: asked[0]!.split("?").length - 1 }, () => null)).rows as Array<{ detail: string }>).map((x) => x.detail);
      expect(plan).toEqual([expect.stringMatching(/^SEARCH t USING INDEX t__\w+ \((_t_\w+>\?|\(_t_\w+,rowid\)>\(\?,\?\)) AND (_t_\w+<\?|\(_t_\w+,rowid\)<\(\?,\?\))\)$/)]);
      // The pair, for each bound that says which `_rowid`.
      expect(asked[0]!.split("COLLATE BINARY").length - 1).toBe(plan[0]!.split("rowid").length - 1);
      pairs.add(plan[0]!.split("rowid").length - 1);
      return value;
    };
    const pairs = new Set<number>();
    const ct = (read({ index: "by_s", range: [["eq", "s", "b"]], desc: false, take: 1 }) as Row[])[0]!._creationTime;
    for (const desc of [false, true]) {
      const p = read({ index: "by_s", range: [], desc, page: { numItems: 5, cursor: null } });
      const n = read({ index: "by_s", range: [], desc, page: { numItems: 5, cursor: p.continueCursor } });
      read({ index: "by_s", range: [], desc, page: { numItems: 5, cursor: p.continueCursor, endCursor: n.continueCursor } });
      read({ index: "by_s", range: [["eq", "s", "b"], ["gt", "_creationTime", ct], ["lt", "_creationTime", ct + 1]], desc, take: 5 });
      for (const index of Object.keys(PLAIN)) read({ index, range: [], desc, take: 1 });
    }
    expect([...pairs].sort()).toEqual([0, 1, 2]);
  });

  test("a range on `_creationTime` from NaN has no row, and does not read its group to know", () => {
    const s = grouped(4);
    let asked = 0;
    const exec = s.driver.exec.bind(s.driver);
    s.driver.exec = (q: string, ...p: any[]) => (q.includes("_rowid") && asked++, exec(q, ...p));
    for (const index of ["by_s", "by_creation_time"]) {
      for (const op of ["gt", "gte", "eq"] as const) {
        for (const desc of [false, true]) {
          asked = 0;
          const range: Op[] = [...(index === "by_s" ? [["eq", "s", "b"] as Op] : []), [op, "_creationTime", NaN]];
          expect(s.engine.runQuery("t:read", { spec: { index, range, desc, take: 1 } }).value).toEqual([]);
          expect(asked, `${index} ${op}`).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  // From 2^42 ms on, the `_creationTime` made of a `_rowid` can round to the µs next to it.
  test("a bound on `_creationTime` finds its row at any date that a clock can say", () => {
    for (const now of [-5_000, 0, 1_700_000_000_000, 2 ** 41 - 1, 2 ** 41, 4_450_000_000_000]) {
      for (const format of [3, 4] as const) {
        const s = shard(format, 3, now);
        s.engine.runMutation("t:write", { ops: Array.from({ length: 40 }, () => ({ insert: { s: "a", n: 1 } })) });
        const all = s.engine.runQuery("t:read", { spec: { index: "by_s", range: [["eq", "s", "a"]], desc: false } }).value as Row[];
        expect(all).toHaveLength(40);
        for (const d of all) {
          for (const [index, range] of [["by_s", [["eq", "s", "a"]]], ["by_creation_time", []]] as const) {
            const got = s.engine.runQuery("t:read", { spec: { index, range: [...range, ["eq", "_creationTime", d._creationTime]], desc: false } }).value as Row[];
            expect(got.map((x) => x._id), `format ${format}, ${index}, ${d._creationTime}`).toEqual(all.filter((x) => x._creationTime === d._creationTime).map((x) => x._id));
          }
        }
        // One row at a time, so that the rows next to a bound can fill a whole statement.
        for (const desc of [false, true]) {
          const [got, cursors]: [string[], Set<string | null>] = [[], new Set()];
          for (let cursor: string | null = null; !cursors.has(cursor); ) {
            cursors.add(cursor);
            const p = s.engine.runQuery("t:read", { spec: { index: "by_s", range: [["eq", "s", "a"]], desc, page: { numItems: 1, cursor } } }).value as { page: Row[]; isDone: boolean; continueCursor: string };
            got.push(...p.page.map((x) => x._id));
            if (p.isDone) break;
            cursor = p.continueCursor;
          }
          expect(got, `format ${format}, from ${now}`).toEqual((desc ? all.toReversed() : all).map((x) => x._id));
        }
      }
    }
  });
});

describe("which tables are of format 4", () => {
  const engine = (driver: ReturnType<typeof createNodeSqliteDriver>, t: any, compactFormat?: 3 | 4) => {
    const e = createEngine({ schema: defineSchema({ tables: { t } }), driver, ...(compactFormat ? { compactFormat } : {}) });
    e.migrate();
    while (!e.backfillStep(100).done);
    return e;
  };
  const columns = (d: ReturnType<typeof createNodeSqliteDriver>) => (d.exec(`SELECT name FROM pragma_table_info('t') WHERE name GLOB '_[a-z]_*'`).rows as Array<{ name: string }>).map((x) => x.name);
  const marker = (d: ReturnType<typeof createNodeSqliteDriver>) => d.exec(`SELECT value FROM _ember_meta WHERE key = 'storage'`).rows[0]?.value;
  const plain = () => defineTable({ s: v.string() });

  test("a new one; an index that is added takes the form of the others, and a deploy never moves a table", () => {
    const old = createNodeSqliteDriver();
    engine(old, plain().index("by_s", ["s"]), 3);
    engine(old, plain().index("by_s", ["s"]).index("two", ["s", "s2" as "s"].slice(0, 1) as ["s"]));
    expect([columns(old), marker(old)]).toEqual([["_k_by_s", "_k_two"], "3"]);
    const now = createNodeSqliteDriver();
    engine(now, plain().index("by_s", ["s"]));
    engine(now, plain().index("by_s", ["s"]).index("two", ["s"]), 3);
    expect([columns(now), marker(now)]).toEqual([["_t_by_s", "_t_two"], "4"]);
  });

  test("the first index of a table without any is of the new format, and the marker comes with it: an older runtime may use the shard until then", () => {
    const d = createNodeSqliteDriver();
    const e = engine(d, plain());
    e.runMutation(mutationGeneric({ handler: (ctx) => [1, 2].map((x) => (ctx.db as any).insert("t", { s: `${x}` })) }) as any);
    expect(marker(d)).toBe("3");
    const pinned = createNodeSqliteDriver();
    engine(pinned, plain());
    engine(pinned, plain().index("by_s", ["s"]), 3);
    expect([columns(pinned), marker(pinned)]).toEqual([["_k_by_s"], "3"]);
    const after = engine(d, plain().index("by_s", ["s"]));
    expect([columns(d), marker(d)]).toEqual([["_t_by_s"], "4"]);
    expect((after.runQuery(queryGeneric({ handler: (ctx) => (ctx.db as any).query("t").withIndex("by_s", (q: any) => q.eq("s", "2")).collect() }) as any).value as Row[]).map((x) => x.s)).toEqual(["2"]);
  });

  // What a `.shard()` table's keys leave out (`_s_*`), and when.
  describe("without the shard key", () => {
    type Opts = { shard?: string | null; bornAs?: string; format?: 3; key?: any; valid?: boolean; kind?: string };
    const org = (key: any) => defineShard({ key });
    const notes = (key: any = v.string()) => defineTable({ org: key, s: v.string() });
    const open = (d: ReturnType<typeof createNodeSqliteDriver>, t: any, { shard = "org:a", bornAs, format, key = v.string(), valid = true, kind = "org" }: Opts = {}) => {
      const e = createEngine({ schema: defineSchema({ shards: { [kind]: org(key) } as any, tables: { t }, schemaValidation: valid }), driver: d, shardName: () => shard, ...(bornAs ? { bornAs } : {}), ...(format ? { compactFormat: format } : {}), now: () => 1_700_000_000_000 + clock++ });
      const report = e.migrate();
      const staged = report.staged.map((x) => x.index);
      while (!e.backfillStep(1).done);
      return { engine: e, staged, steps: report.steps.map((x) => x.op), tx: (fn: (db: any) => unknown) => e.runMutation(mutationGeneric({ handler: (ctx) => fn(ctx.db) }) as any).value as any, all: (index: string, org: unknown = "a") => (e.runQuery(queryGeneric({ handler: (ctx) => (ctx.db as any).query("t").withIndex(index, (q: any) => q.eq("org", org)).collect() }) as any).value as Row[]).map((x) => [x.org, x.s]) };
    };
    let clock = 0;
    const forms = (d: ReturnType<typeof createNodeSqliteDriver>) => [
      ...(d.exec(`SELECT name FROM pragma_table_xinfo('t') WHERE name GLOB '_[a-z]*_*'`).rows as Array<{ name: string }>).map((x) => x.name),
      ...(d.exec(`SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name`).rows as Array<{ name: string }>).map((x) => x.name).filter((x) => x.startsWith("t__")),
    ];
    const both = (t: any) => t.index("by_org", ["org"]).index("by_org_s", ["org", "s"]).index("by_s", ["s"]);
    const SHORT = ["_s_by_org_s", "_t_by_s", "_own_org", "t__by_org_s", "t__by_s"];
    const WHOLE = ["_t_by_org", "_t_by_org_s", "_t_by_s", "t__by_org", "t__by_org_s", "t__by_s"];
    const made = (t: any, o?: Opts) => {
      const d = createNodeSqliteDriver();
      open(d, t, o);
      return forms(d);
    };

    test("a new table in a shard of its kind; an index on that key alone is the primary key", () => {
      const d = createNodeSqliteDriver();
      open(d, both(notes().shard("org", "org")));
      expect([forms(d), marker(d)]).toEqual([SHORT, "4"]);
      // The name of the object is enough: a new shard makes its tables before its first request says it.
      expect(made(both(notes().shard("org", "org")), { shard: null, bornAs: "org:a" })).toEqual(SHORT);
      for (const key of [v.id("t"), v.literal("a"), v.union(v.literal("a"), v.literal("b"))]) expect(made(both(notes(key).shard("org", "org")), { key })).toEqual(SHORT);
    });

    test("not where a row may hold something else, or read back as something else", () => {
      const t = (key?: any) => both(notes(key).shard("org", "org"));
      expect(made(both(notes()))).toEqual(WHOLE);
      for (const shard of [null, "user:a", "global:main", "org", "orgs:a", "org:a\0", "org:\ud800"]) expect(made(t(), { shard }), String(shard)).toEqual(WHOLE);
      for (const key of [v.number(), v.int64(), v.union(v.string(), v.number()), v.union(v.literal("a"), v.literal(1))]) expect(made(t(key), { key })).toEqual(WHOLE);
      expect(made(t(), { format: 3 }).filter((c) => /^_[^k]_|^_own/.test(c))).toEqual([]);
    });

    test("every write holds the very key, also without schema validation", () => {
      const d = createNodeSqliteDriver();
      const { tx, all } = open(d, both(notes().shard("org", "org")), { shard: "org:5", valid: false });
      const id = tx((db) => db.insert("t", { org: "5", s: "x" }));
      for (const org of [5, 5n, "a", null, undefined, ["5"]]) {
        expect(outcome(() => tx((db) => db.insert("t", { org, s: "x" }))), String(org)).toEqual({ error: "WrongShard" });
        expect(outcome(() => tx((db) => db.patch(id, { org }))), String(org)).toEqual({ error: "WrongShard" });
      }
      expect(() => tx((db) => db.insert("t", { org: 5, s: "x" }))).toThrow('t.org must be the string "5" in every row of this shard');
      expect([all("by_org", "5"), all("by_org", 5), all("by_org_s", "5")]).toEqual([[["5", "x"]], [], [["5", "x"]]]);
    });

    test("an index that is added leaves it out too, and one on the key alone has nothing to build", () => {
      const d = createNodeSqliteDriver();
      const sharded = () => notes().shard("org", "org");
      const e = open(d, sharded());
      expect([forms(d), marker(d)]).toEqual([["_own_org"], "4"]);
      e.tx((db) => ["y", "x"].forEach((s) => db.insert("t", { org: "a", s })));
      const one = open(d, sharded().index("by_org", ["org"]));
      expect([one.staged, one.all("by_org")]).toEqual([[], [["a", "y"], ["a", "x"]]]);
      // (The shard's own word on its name may be missing at a later start, and the format asked for another.)
      const more = open(d, both(sharded()), { shard: null, format: 3 });
      expect([more.staged, more.all("by_org_s"), forms(d)]).toEqual([["by_org_s", "by_s"], [["a", "x"], ["a", "y"]], ["_own_org", "_s_by_org_s", "_t_by_s", "t__by_org_s", "t__by_s"]]);
      // Dropped again, all of them.
      expect(open(d, sharded()).steps).toEqual(["dropIndex", "dropIndex"]);
      expect(forms(d)).toEqual(["_own_org"]);
    });

    test("a schema by which rows may hold another key puts it back in every index led by it, and only then takes one", () => {
      const next: Array<[string, any, Opts]> = [
        ["no .shard()", both(notes()), {}],
        ["another kind", both(notes().shard("team", "org")), { kind: "team" }],
      ];
      for (const [what, t, o] of next) {
        const d = createNodeSqliteDriver();
        const was = open(d, both(notes().shard("org", "org")));
        was.tx((db) => ["y", "x"].forEach((s) => db.insert("t", { org: "a", s })));
        const now = open(d, t, o);
        expect(now.staged, what).toEqual(["by_org", "by_org_s"]);
        expect(now.steps, what).toContain("keepShardKey");
        expect(forms(d).toSorted(), what).toEqual(WHOLE.toSorted());
        expect([now.all("by_org"), now.all("by_org_s")], what).toEqual([[["a", "y"], ["a", "x"]], [["a", "x"], ["a", "y"]]]);
        if (what === "no .shard()") now.tx((db) => db.insert("t", { org: "b", s: "z" })), expect(now.all("by_org_s", "b")).toEqual([["b", "z"]]);
        // And back: the table stays as it is, for a row may be of another shard.
        open(d, both(notes().shard("org", "org")));
        expect(forms(d).toSorted(), what).toEqual(WHOLE.toSorted());
      }
      // A wider type, which a table with rows takes where the key is in an object.
      const nested = (key: any) => defineTable({ o: v.object({ org: key }), s: v.string() }).shard("org", "o.org" as never).index("by_org", ["o.org"] as never).index("by_org_s", ["o.org", "s"] as never);
      const d = createNodeSqliteDriver();
      open(d, nested(v.string())).tx((db) => db.insert("t", { o: { org: "a" }, s: "x" }));
      expect(forms(d)).toEqual(["_s_by_org_s", "_own_o.org", "t__by_org_s"]);
      const wide = v.union(v.string(), v.number());
      expect(open(d, nested(wide), { key: wide }).staged).toEqual(["by_org", "by_org_s"]);
      expect(forms(d).toSorted()).toEqual(["_t_by_org", "_t_by_org_s", "t__by_org", "t__by_org_s"]);
      // Over many rows it stays out, and only the shard's own string is taken.
      const many = createNodeSqliteDriver();
      open(many, nested(v.string())).tx((db) => db.insert("t", { o: { org: "a" }, s: "x" }));
      many.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000) INSERT INTO t (_rowid, _id, _creationTime, _json, s, _s_by_org_s) SELECT i, 'x' || i, i / 1000.0, '{"o":{"org":"a"}}', '', x'0700' FROM n`);
      const e = open(many, nested(wide), { key: wide });
      expect([e.steps, forms(many)]).toEqual([["noop", "noop"], ["_s_by_org_s", "_own_o.org", "t__by_org_s"]]);
      for (const x of [1, "b"]) expect(outcome(() => e.tx((db) => db.insert("t", { o: { org: x }, s: "z" })))).toEqual({ error: "WrongShard" });
    }, 60_000);

    /** 100,000 rows more, of one other key. */
    const MANY = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000) INSERT INTO t (_rowid, _id, _creationTime, org, s, _s_by_org_s, _t_by_s) SELECT i, 'x' || i, i / 1000.0, 'a', '', x'0700', x'0700' FROM n`;
    test("a table of many rows keeps it out, and refuses another key, instead of being rewritten when the shard starts", () => {
      const d = createNodeSqliteDriver();
      open(d, both(notes().shard("org", "org"))).tx((db) => ["y", "x"].forEach((s) => db.insert("t", { org: "a", s })));
      d.exec(MANY);
      const now = open(d, both(notes()).index("by_n", ["org", "s"]));
      expect([now.steps, forms(d)]).toEqual([["noop", "createIndex"], ["_s_by_org_s", "_t_by_s", "_own_org", "_s_by_n", "t__by_n", "t__by_org_s", "t__by_s"]]);
      expect(outcome(() => now.tx((db) => db.insert("t", { org: "b", s: "z" })))).toEqual({ error: "WrongShard" });
      expect(now.tx((db) => db.query("t").withIndex("by_org_s", (q: any) => q.eq("org", "a").eq("s", "x")).collect()).map((x: Row) => x.s)).toEqual(["x"]);
      // By every schema that would let another key in, on every write.
      const refused = (e: ReturnType<typeof open>, insert: Row, change: Row) => {
        expect(e.steps).toContain("noop");
        expect(forms(d)).toContain("_own_org");
        const id = e.tx((db) => db.query("t").withIndex("by_s", (q: any) => q.eq("s", "x")).first())._id;
        for (const write of [(db: any) => db.insert("t", insert), (db: any) => db.patch(id, change), (db: any) => db.replace(id, insert)]) expect(outcome(() => e.tx(write))).toEqual({ error: "WrongShard" });
        expect(e.all("by_org_s", "b")).toEqual([]);
      };
      refused(open(d, both(notes())), { org: "b", s: "z" }, { org: "b" });
      refused(open(d, both(notes().shard("team", "org")), { kind: "team" }), { org: "b", s: "z" }, { org: "b" });
      const other = open(d, both(notes().shard("org", "s")));
      refused(other, { org: "b", s: "a" }, { org: "b", s: "a" });
      // The key that is left out does not excuse the schema's own rule.
      expect(outcome(() => other.tx((db) => db.insert("t", { org: "a", s: "b" })))).toEqual({ error: "WrongShard" });
      other.tx((db) => db.insert("t", { org: "a", s: "a" }));
      refused(open(d, both(notes()), { valid: false }), { org: 1, s: "z" }, { org: null });
      // With no index left that leaves it out, there is nothing to make again.
      const none = open(d, notes(v.optional(v.string())).index("by_s", ["s"]));
      expect([none.steps.includes("keepShardKey"), forms(d)]).toEqual([true, ["_t_by_s", "t__by_s"]]);
      expect(none.tx((db) => db.insert("t", { s: "z" }))).toMatch(/^t_/);
    }, 60_000);

    test("a table of many rows whose only index with it changes its fields takes another key, and so does one that is upgraded", () => {
      const d = createNodeSqliteDriver();
      open(d, both(notes().shard("org", "org"))).tx((db) => db.insert("t", { org: "a", s: "x" }));
      d.exec(MANY);
      const copy = createNodeSqliteDriver();
      open(copy, both(notes().shard("org", "org"))).tx((db) => db.insert("t", { org: "a", s: "x" }));
      copy.exec(MANY);
      // (An index of the same name: what it stored goes, whatever it is.)
      const changed = open(d, defineTable({ org: v.string(), s: v.string(), n: v.optional(v.number()) }).index("by_s", ["s"]).index("by_org_s", ["org", "n"]));
      expect([changed.steps.includes("keepShardKey"), changed.staged]).toEqual([true, ["by_org_s"]]);
      expect(changed.tx((db) => db.insert("t", { org: "b", s: "z" }))).toMatch(/^t_/);
      const kept = open(copy, both(notes()));
      expect(kept.steps).toEqual(["noop"]);
      kept.engine.upgrade.queue();
      while (!kept.engine.upgrade.step({ limit: 20_000 }).done);
      expect(kept.tx((db) => db.insert("t", { org: "b", s: "z" }))).toMatch(/^t_/);
      expect([kept.all("by_org_s", "b"), forms(copy).includes("_own_org")]).toEqual([[["b", "z"]], false]);
    }, 60_000);

    test("a table that had many rows, and has few, has it put back", () => {
      const d = createNodeSqliteDriver();
      open(d, both(notes().shard("org", "org"))).tx((db) => ["y", "x"].forEach((s) => db.insert("t", { org: "a", s })));
      d.exec(MANY);
      expect(open(d, both(notes())).steps).toEqual(["noop"]);
      d.exec("DELETE FROM t WHERE _rowid <= 100000");
      // (The next deploy that changes the schema.)
      const later = open(d, both(notes()).index("by_n", ["s", "org"]));
      expect(later.steps).toContain("keepShardKey");
      expect(later.all("by_org_s")).toEqual([["a", "x"], ["a", "y"]]);
    }, 60_000);

    test("not in a table that has no column left for it, new or grown", () => {
      const wide = (indexes: number) => {
        let t = defineTable({ org: v.string(), ...Object.fromEntries(Array.from({ length: 63 }, (_, i) => [`f${i}`, v.optional(v.number())])) } as any).shard("org", "org" as never) as any;
        for (let i = 0; i < indexes; i++) t = t.index(`i${i}`, ["org", `f${i}`]);
        return t;
      };
      const count = (d: ReturnType<typeof createNodeSqliteDriver>) => Number(d.exec("SELECT count(*) AS n FROM pragma_table_xinfo('t')").rows[0]!.n);
      const d = createNodeSqliteDriver();
      const one = open(d, wide(3));
      one.tx((db) => db.insert("t", { org: "a", f0: 1 }));
      expect(forms(d)).toContain("_own_org");
      const base = count(d) - 3;
      const most = 100 - base;
      expect(open(d, wide(most)).steps).not.toContain("keepShardKey");
      expect([count(d), forms(d).includes("_own_org")]).toEqual([100, true]);
      const full = open(d, wide(most + 1));
      expect([full.steps.includes("keepShardKey"), count(d), forms(d).includes("_own_org")]).toEqual([true, 100, false]);
      expect(full.tx((db) => db.query("t").withIndex(`i${most}`, (q: any) => q.eq("org", "a")).collect())).toHaveLength(1);
      const fresh = createNodeSqliteDriver();
      open(fresh, wide(most + 1));
      expect([count(fresh), forms(fresh).includes("_own_org")]).toEqual([100, false]);
    });

    test("an empty table that is made again leaves it out as a new one does", () => {
      const d = createNodeSqliteDriver();
      open(d, both(notes().shard("org", "org")));
      expect(open(d, both(defineTable({ org: v.string(), s: v.number() }).shard("org", "org"))).steps).toEqual(["rebuildTable"]);
      expect(forms(d)).toEqual(SHORT);
    });

    test("of a migration that puts it back, what is saved halfway has no index that is ready and not filled", () => {
      const from = both(notes().shard("org", "org"));
      const to = defineSchema({ shards: { org: org(v.string()) }, tables: { t: both(notes()) } });
      let cuts = 0;
      for (let at = 1; ; at++) {
        const d = createNodeSqliteDriver();
        open(d, from).tx((db) => ["y", "x"].forEach((s) => db.insert("t", { org: "a", s })));
        // The first `at` writes stay, as if the object had stopped there.
        let [writes, cut] = [0, false];
        const half = { ...d, exec: (q: string, ...p: any[]) => { if (!/^\s*(SELECT|PRAGMA)/i.test(q) && writes++ >= at) { cut = true; throw new Error("cut"); } return d.exec(q, ...p); }, transaction: (f: () => unknown) => f() } as typeof d;
        const start = (driver: typeof d) => createEngine({ schema: to, driver, shardName: () => "org:a" }).migrate();
        try { start(half); } catch (e) { if (!cut) throw e; }
        if (!cut) break;
        cuts++;
        const e = open(d, both(notes()));
        expect([e.all("by_org"), e.all("by_org_s")], `cut at ${at}`).toEqual([[["a", "y"], ["a", "x"]], [["a", "x"], ["a", "y"]]]);
      }
      expect(cuts).toBeGreaterThan(8);
    });

    test("an import takes one back to classic storage with every key whole", () => {
      const keys = (format: 3 | 4) => {
        const s = shard(format, 5, undefined, true);
        s.engine.runMutation("t:write", { ops: STRINGS.map((x, i) => ({ insert: { org: ORG, s: x, n: i, ...(i % 2 ? { x: ANY[i] ?? null } : {}) } })) });
        classicImport(s);
        const names = (s.driver.exec(`SELECT name FROM pragma_table_xinfo('t') WHERE name GLOB '_[a-z]*_*' ORDER BY name`).rows as Array<{ name: string }>).map((c) => c.name);
        expect(names).toEqual(["by_creation_time", ...Object.keys(OWN)].map((i) => `_k_${i}`).sort());
        return s.driver.exec(`SELECT _id, ${names.map((c) => `"${c}", typeof("${c}") AS "is ${c}"`).join(", ")} FROM t ORDER BY _rowid`).rows;
      };
      expect(keys(4)).toEqual(keys(3));
    });
  });

  test("an import takes one back to classic storage with every key whole, also those that the document no longer gives", () => {
    const [a, b] = [shard(3, 5), shard(4, 5)];
    const ops = [...STRINGS.map((s, i) => ({ insert: { s, n: i, ...(i % 2 ? { x: ANY[i] ?? null } : {}) } }))];
    const keys = (s: Shard) => {
      s.engine.runMutation("t:write", { ops });
      classicImport(s);
      const names = (s.driver.exec(`SELECT name FROM pragma_table_info('t') WHERE name GLOB '_k_*' ORDER BY name`).rows as Array<{ name: string }>).map((c) => c.name);
      return s.driver.exec(`SELECT _id, ${names.map((c) => `"${c}", typeof("${c}") AS "is ${c}"`).join(", ")} FROM t ORDER BY _rowid`).rows;
    };
    const got = keys(b);
    expect(got).toEqual(keys(a));
    // (The half of a pair, which the column gives back as U+FFFD.)
    expect(decodeKey(got[STRINGS.indexOf("\ud800")]!._k_by_s as Uint8Array)[0]).toBe("\ud800");
  });
});

describe("elementsEnd", () => {
  test("is where the elements end, and -1 when they do not", () => {
    for (const x of [...ANY, ...STRINGS, ...NUMBERS, { a: { b: ["\0", { c: 1 }] }, d: 2 }]) {
      const [one, rest] = [encodeKey([x]), encodeKey([5, "t"])];
      const all = concatBytes(one, rest);
      expect(elementsEnd(all, 1)).toBe(one.length);
      expect(elementsEnd(all, 3)).toBe(all.length);
      expect(elementsEnd(all, 4)).toBe(-1);
      // (Cut within an escaped NUL, what is left reads as a whole string.)
      for (let n = 0; n < one.length; n++) if (one[n] !== 0xff) expect(elementsEnd(one.slice(0, n), 1)).toBe(-1);
    }
    expect(elementsEnd(Uint8Array.of(0xff), 1)).toBe(-1);
    expect(elementsEnd(new Uint8Array(0), 0)).toBe(0);
  });
});
