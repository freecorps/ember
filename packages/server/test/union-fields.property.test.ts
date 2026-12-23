// Property test of fields with several types (#245, docs/design/union-tables.md): over random types per variant and
// random documents, judged by an oracle written from the variants' definitions,
// - a write is accepted exactly when its variant takes each value, and every document reads back as written;
// - an index on such a field returns the documents of any range in the order of `compareValues`, and its key decodes
//   to the value;
// - a file's refcount is the number of references the documents' own variants have to it;
// - a change of the types either keeps every document and refcount as they were, or is refused; and it is not refused
//   when the change only adds a variant that keeps each field's storage.

import { describe, expect, test } from "vitest";
import { columnSpecFor, compareValues, decodeKey, encodeKey, type GenericValidator, type ObjectShape } from "@freecorps/ember-values";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { createEngine, defineSchema, defineTable, FileStore, mutationGeneric, v, type SchemaDefinition } from "../src/index.ts";
import { collectFiles, fileRefsMayDiffer } from "../src/files.ts";
import { addFile, prng } from "./fixtures.ts";

type Ids = { user: string; team: string; files: string[] };
type Kind = {
  validator: GenericValidator;
  values: (ids: Ids) => unknown[];
  /** Whether a value (one of any kind's `values`) is of this type. */
  fits: (x: unknown, ids: Ids) => boolean;
  /** Its strings are text (never a file reference), file references, or either (a storage id is then a reference). */
  strings?: "text" | "file" | "either";
  files?: (x: any) => string[];
  /** As `strings`, for what it holds inside: `text`, or a union whose count another union of the same objects changes. */
  inside?: "text" | "pairs" | "pairsBoth";
};
const isFile = (x: unknown): x is string => typeof x === "string" && x.startsWith("_storage_");
const PAIRS = [
  v.object({ k: v.literal("a"), p: v.file(), q: v.string() }),
  v.object({ k: v.literal("b"), p: v.string(), q: v.file() }),
  v.object({ k: v.literal("c"), p: v.file(), q: v.file() }),
] as unknown as [GenericValidator, GenericValidator, GenericValidator];
const pairs = ({ files: [f, g] }: Ids) => [
  { k: "a", p: f, q: f },
  { k: "a", p: f, q: "7" },
  { k: "a", p: f, q: g },
  { k: "b", p: "7", q: g },
  { k: "b", p: f, q: f },
  { k: "c", p: f, q: f },
  { k: "c", p: f, q: g },
];
const isPair = (x: unknown, ks: string) => isObject(x) && Object.keys(x).join() === "k,p,q" && ks.includes(String(x.k)) && (x.k === "b" || isFile(x.p)) && (x.k === "a" || isFile(x.q));
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x) && !(x instanceof Uint8Array);
const KINDS: Record<string, Kind> = {
  string: { validator: v.string(), values: (i) => ["", "7", "a\u0000b", "é", "\u{1F600}", i.files[0]], fits: (x) => typeof x === "string", strings: "text" },
  number: { validator: v.number(), values: () => [7, -0, 0, 1.5, Number.NaN, Number.NEGATIVE_INFINITY, 2 ** 53], fits: (x) => typeof x === "number" },
  int64: { validator: v.int64(), values: () => [7n, -1n, 2n ** 63n - 1n], fits: (x) => typeof x === "bigint" },
  boolean: { validator: v.boolean(), values: () => [true, false], fits: (x) => typeof x === "boolean" },
  null: { validator: v.null(), values: () => [null], fits: (x) => x === null },
  bytes: { validator: v.bytes(), values: () => [new Uint8Array(0), Uint8Array.of(0, 255)], fits: (x) => x instanceof Uint8Array },
  user: { validator: v.id("users"), values: (i) => [i.user], fits: (x, i) => x === i.user, strings: "text" },
  team: { validator: v.id("teams"), values: (i) => [i.team], fits: (x, i) => x === i.team, strings: "text" },
  numbers: { validator: v.array(v.number()), values: () => [[], [7], [7, 1]], fits: (x) => Array.isArray(x) && x.every((y) => typeof y === "number") },
  int64s: { validator: v.array(v.int64()), values: () => [[], [7n]], fits: (x) => Array.isArray(x) && x.every((y) => typeof y === "bigint") },
  object: { validator: v.object({ n: v.number() }), values: () => [{ n: 7 }], fits: (x) => isObject(x) && Object.keys(x).join() === "n" && typeof x.n === "number" },
  objectText: { validator: v.object({ n: v.string() }), values: () => [{ n: "7" }], fits: (x) => isObject(x) && Object.keys(x).join() === "n" && typeof x.n === "string" },
  file: { validator: v.file(), values: (i) => i.files, fits: (x) => typeof x === "string", strings: "file", files: (x) => [x] },
  textOrFile: { validator: v.union(v.string(), v.file()), values: (i) => ["7", ...i.files], fits: (x) => typeof x === "string", strings: "either", files: (x) => (x.startsWith("_storage_") ? [x] : []) },
  fileIn: { validator: v.object({ f: v.file() }), values: (i) => i.files.map((f) => ({ f })), fits: (x) => isObject(x) && Object.keys(x).join() === "f" && typeof x.f === "string", files: (x) => [x.f] },
  textIn: { validator: v.object({ f: v.string() }), values: (i) => ["7", ...i.files].map((f) => ({ f })), fits: (x) => isObject(x) && Object.keys(x).join() === "f" && typeof x.f === "string", inside: "text" },
  // Its text is never a reference, and it holds what every other kind does.
  any: { validator: v.any(), values: (i) => [7, 7n, "7", i.files[0], { f: i.files[1] }, { p: i.files[0], q: i.files[1] }], fits: () => true, strings: "text", inside: "text" },
  // Two members that count one position each, and a third one that counts both.
  pairs: { validator: v.union(PAIRS[0]!, PAIRS[1]!), values: (i) => pairs(i).slice(0, 5), fits: (x) => isPair(x, "ab"), files: (x) => [...new Set([x.p, x.q])].filter(isFile), inside: "pairs" },
  pairsBoth: { validator: v.union(...PAIRS), values: pairs, fits: (x) => isPair(x, "abc"), files: (x) => [x.p, x.q].filter(isFile), inside: "pairsBoth" },
};
KINDS.textOrFileIn = { validator: v.object({ f: v.union(v.string(), v.file()) }), values: KINDS.textIn!.values, fits: KINDS.textIn!.fits, files: (x) => [x.f].filter(isFile) };
/** Types that take each other's values and read other references in them: a random pair is seldom one of these. */
const NEAR: Record<string, readonly string[]> = {
  string: ["textOrFile", "any"],
  textOrFile: ["string", "any", "file"],
  file: ["textOrFile", "any"],
  textIn: ["textOrFileIn", "any"],
  textOrFileIn: ["textIn", "any", "fileIn"],
  fileIn: ["textOrFileIn", "any"],
  any: ["textOrFileIn", "textOrFile"],
  pairs: ["pairsBoth", "any"],
  pairsBoth: ["pairs", "any"],
};
const NAMES = ["a", "b"] as const;
/** One variant: a kind per field (or none: the variant lacks it), and whether it is optional. */
type Variant = Partial<Record<(typeof NAMES)[number], { kind: string; optional: boolean }>>;
type Written = { variant: number; fields: Record<string, unknown> };

const schemaOf = (variants: Array<{ tag: number; variant: Variant }>): SchemaDefinition<any, any> => {
  const of = variants.map(({ tag, variant }) => {
    const props: Record<string, GenericValidator> = { kind: v.literal(`v${tag}`) };
    for (const [n, f] of Object.entries(variant)) props[n] = f.optional ? v.optional(KINDS[f.kind]!.validator) : KINDS[f.kind]!.validator;
    return v.object(props);
  });
  return defineSchema({
    tables: {
      users: defineTable({ name: v.string() }),
      teams: defineTable({ name: v.string() }),
      t: (defineTable(v.union(...(of as unknown as [GenericValidator, ...GenericValidator[]])) as any) as any).index("by_a", ["a"]),
    },
  });
};
/** A `v.file()` in one variant and text at the same place in another: the one combination `defineSchema` refuses. */
const conflicts = (variants: readonly Variant[]) =>
  NAMES.some((n) => {
    const s = variants.map((x) => x[n] && KINDS[x[n]!.kind]!.strings);
    const inside = variants.map((x) => x[n] && KINDS[x[n]!.kind]!.inside);
    const holdsFiles = variants.some((x) => x[n] && KINDS[x[n]!.kind]!.files && !KINDS[x[n]!.kind]!.strings);
    return (
      ((s.includes("file") || s.includes("either")) && s.includes("text")) ||
      (inside.includes("text") && holdsFiles) ||
      // Both unions in one field: the merged one counts the first's values as the second does (not refused).
      (inside.includes("pairs") && inside.includes("pairsBoth"))
    );
  });
const plain = (d: Record<string, unknown>) => {
  const { _id, _creationTime, ...rest } = d;
  return rest;
};
const key = (x: unknown) => encodeKey([x]).join();
const storageOf = (d: ObjectShape, n: string) => {
  const f = d.fields[n];
  const c = f && columnSpecFor(f);
  return !f ? "none" : c ? `${c.cls}:${c.nullable}` : "json";
};

function world(seed: number) {
  const r = prng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const variant = (): Variant => {
    const x: Variant = {};
    for (const n of NAMES) if (n === "a" ? r() < 0.9 : r() < 0.6) x[n] = { kind: pick(Object.keys(KINDS)), optional: r() < 0.25 };
    // `by_a` names the field, so some variant has it: the first one's is never left out.
    x.a ??= { kind: "number", optional: true };
    return x;
  };
  const variants = (n: number): Variant[] => {
    for (;;) {
      const xs = Array.from({ length: n }, variant);
      if (!conflicts(xs)) return xs;
    }
  };
  const driver = createNodeSqliteDriver();
  const open = (s: SchemaDefinition<any, any>) => createEngine({ schema: s, driver, storage: { shard: () => "org:a", signer: null } });
  const store = FileStore.ofDriver(driver, { shard: () => "org:a" });
  return { r, pick, variant, variants, driver, open, store };
}
type World = ReturnType<typeof world>;
const mutate = <T,>(e: ReturnType<World["open"]>, f: (db: any) => T): T => e.runMutation(mutationGeneric((ctx) => f(ctx.db) as any) as any).value as T;

/** Inserts random documents, right and wrong ones, checking each verdict; returns those stored, in order. */
function fill(w: World, e: ReturnType<World["open"]>, vs: Variant[], ids: Ids, n: number): Written[] {
  const stored: Written[] = [];
  for (let i = 0; i < n; i++) {
    const variant = Math.floor(w.r() * vs.length);
    const fields: Record<string, unknown> = {};
    let ok = true;
    for (const [name, f] of Object.entries(vs[variant]!)) {
      if (f.optional && w.r() < 0.5) continue;
      // Mostly a value of its own type, sometimes one of another variant's.
      const other = w.r() < 0.15 ? w.pick(vs)[name as "a"]?.kind : undefined;
      const x = w.pick(KINDS[other ?? f.kind]!.values(ids));
      fields[name] = x;
      ok &&= KINDS[f.kind]!.fits(x, ids);
    }
    let got = true;
    try {
      mutate(e, (db) => db.insert("t", { kind: `v${variant}`, ...fields }));
    } catch (err) {
      expect((err as { code?: string }).code).toBe("ValidationError");
      got = false;
    }
    expect({ fields, variant: vs[variant], got }).toEqual({ fields, variant: vs[variant], got: ok });
    if (ok) stored.push({ variant, fields });
  }
  return stored;
}
const refsOf = (vs: Variant[], docs: Written[], file: string): number =>
  docs.reduce((n, d) => n + Object.entries(d.fields).reduce((k, [name, x]) => k + (KINDS[vs[d.variant]![name as "a"]!.kind]!.files?.(x) ?? []).filter((f) => f === file).length, 0), 0);
const docsOf = (docs: Written[]) => docs.map((d) => ({ kind: `v${d.variant}`, ...d.fields }));
const seedIds = (w: World, e: ReturnType<World["open"]>): Ids => ({
  user: mutate(e, (db) => db.insert("users", { name: "u" })),
  team: mutate(e, (db) => db.insert("teams", { name: "t" })),
  files: [addFile(w.driver, 1), addFile(w.driver, 2)],
});

describe("fields with several types: property", () => {
  test("every value's index key orders as compareValues and decodes to the value", () => {
    const ids: Ids = { user: "users_x", team: "teams_x", files: ["_storage_x"] };
    const all = [undefined, ...Object.values(KINDS).flatMap((k) => k.values(ids))];
    for (const x of all) {
      expect(decodeKey(encodeKey([x]))).toEqual([x]);
      for (const y of all) {
        const [a, b] = [encodeKey([x]), encodeKey([y])];
        expect(Math.sign(Buffer.compare(Buffer.from(a), Buffer.from(b))), `${String(x)} ${String(y)}`).toBe(Math.sign(compareValues(x, y)));
      }
    }
  });

  test("writes, reads, index ranges and file refcounts", () => {
    let several = 0;
    let stored = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const w = world(seed);
      const vs = w.variants(2 + Math.floor(w.r() * 3));
      const e = w.open(schemaOf(vs.map((variant, tag) => ({ tag, variant }))));
      e.migrate();
      if (new Set(vs.map((x) => x.a!.kind)).size > 1) several++;
      const ids = seedIds(w, e);
      const docs = fill(w, e, vs, ids, 16);
      stored += docs.length;
      expect((mutate(e, (db) => db.query("t").collect()) as any[]).map(plain)).toEqual(docsOf(docs));
      for (const f of ids.files) expect({ seed, refs: w.store.get(f)!.refcount }).toEqual({ seed, refs: refsOf(vs, docs, f) });

      const sorted = docsOf(docs).map((d, i) => ({ d: d as Record<string, unknown>, i }));
      sorted.sort((p, q) => compareValues(p.d.a, q.d.a) || p.i - q.i);
      const read = (range?: (q: any) => unknown) => (mutate(e, (db) => db.query("t").withIndex("by_a", range as any).collect()) as any[]).map(plain);
      expect(read()).toEqual(sorted.map((x) => x.d));
      for (let k = 0; k < 4 && docs.length; k++) {
        const at = w.pick(docs).fields.a;
        const hi = w.pick(docs).fields.a;
        const keep = (f: (x: unknown) => boolean) => sorted.filter((x) => f(x.d.a)).map((x) => x.d);
        expect(read((q) => q.eq("a", at))).toEqual(keep((x) => key(x) === key(at)));
        expect(read((q) => q.gt("a", at))).toEqual(keep((x) => compareValues(x, at) > 0));
        if (compareValues(at, hi) <= 0) expect(read((q) => q.gte("a", at).lt("a", hi))).toEqual(keep((x) => compareValues(x, at) >= 0 && compareValues(x, hi) < 0));
        // A filter reads the same values (JS, or SQLite where the field is a column).
        const filtered = (mutate(e, (db) => db.query("t").filter((q: any) => q.eq(q.field("a"), at)).collect()) as any[]).map(plain);
        expect(filtered).toEqual(docsOf(docs).filter((d) => compareValues((d as any).a, at) === 0));
      }
    }
    expect(several).toBeGreaterThan(100);
    expect(stored).toBeGreaterThan(1000);
  });

  // What lets a change skip the documents: when the types alone say "the same", every value counts the same.
  test("types said to read the same references do, over random types and their values", () => {
    const FILES = ["_storage_01ARZ3NDEKTSV4RRFFQ69G5FAV", "_storage_01ARZ3NDEKTSV4RRFFQ69G5FAW"];
    const r = prng(77);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const type = (depth: number): GenericValidator => {
      const k = pick(depth ? ["file", "file", "string", "number", "any", "object", "object", "array", "record", "union", "union"] : ["file", "file", "string", "number", "any"]);
      if (k === "object") return v.object(Object.fromEntries(["p", "q"].filter(() => r() < 0.7).map((f) => [f, r() < 0.3 ? v.optional(type(depth - 1)) : type(depth - 1)])));
      if (k === "array") return v.array(type(depth - 1));
      if (k === "record") return v.record(type(depth - 1));
      if (k === "union") return v.union(type(depth - 1), type(depth - 1), ...(r() < 0.4 ? [type(depth - 1)] : []));
      return (v as any)[k]();
    };
    // A value of the type, as a write takes it: a plain `v.file()` holds a stored file's id, never other text.
    const value = (s: any, inUnion = false): unknown => {
      switch (s.kind) {
        case "file": return inUnion && r() < 0.2 ? "text" : pick(FILES);
        case "string": return r() < 0.6 ? pick(FILES) : "text";
        case "number": return 7;
        case "any": return r() < 0.3 ? pick(FILES) : value(type(2).shape, true);
        case "array": return Array.from({ length: Math.floor(r() * 3) }, () => value(s.item, inUnion));
        case "record": return Object.fromEntries(["p", "q", "z"].filter(() => r() < 0.6).map((k) => [k, value(s.value, inUnion)]));
        case "union": return value(pick(s.members), true);
        default: return Object.fromEntries(Object.entries<any>(s.fields).filter(([, f]) => !f.optional || r() < 0.6).map(([k, f]) => [k, value(f.shape, inUnion)]));
      }
    };
    const seen = { same: 0, sameWithFiles: 0, differ: 0, differShown: 0 };
    for (let i = 0; i < 6000; i++) {
      const from = type(3).shape;
      // Mostly a relative of the first type: two unrelated ones seldom read the same references.
      const other = type(2);
      const to = pick([from, { kind: "union", members: [from, other.shape] }, { kind: "union", members: [from, ...(from.kind === "union" ? from.members.slice(1) : [])] }, other.shape] as const) as typeof from;
      const differ = fileRefsMayDiffer(from, to);
      let shown = false;
      for (let k = 0; k < 12; k++) {
        const x = value(from);
        const [a, b] = [from, to].map((s) => collectFiles(s, x).sort());
        if (!differ) expect({ from, to, x, refs: b }).toEqual({ from, to, x, refs: a });
        shown ||= a!.join() !== b!.join();
      }
      if (differ) seen.differ++, (seen.differShown += shown ? 1 : 0);
      else seen.same++, (seen.sameWithFiles += JSON.stringify(from).includes('"file"') && JSON.stringify(from) !== JSON.stringify(to) ? 1 : 0);
    }
    expect(seen.sameWithFiles).toBeGreaterThan(300);
    // Hardly ever a false alarm.
    expect(seen.differShown / seen.differ).toBeGreaterThan(0.7);
  });

  test("a change of types keeps every document and refcount, or is refused", () => {
    const seen = { kept: 0, refused: 0, addedInPlace: 0, typesChanged: 0 };
    for (let seed = 5000; seed < 6200; seed++) {
      const w = world(seed);
      const before = w.variants(1 + Math.floor(w.r() * 3));
      const old = schemaOf(before.map((variant, tag) => ({ tag, variant })));
      const e = w.open(old);
      e.migrate();
      const ids = seedIds(w, e);
      const docs = fill(w, e, before, ids, 1 + Math.floor(w.r() * 5));
      // Variants dropped, retyped and added.
      const after = before.map((variant, tag) => ({ tag, variant })).filter(() => w.r() < 0.8);
      let retyped = false;
      if (w.r() < 0.5)
        for (const x of after) {
          x.variant = { ...x.variant };
          for (const n of NAMES)
            if (x.variant[n] && w.r() < 0.5) {
              const near = w.r() < 0.8 ? NEAR[x.variant[n]!.kind] : undefined;
              x.variant[n] = { kind: w.pick(near ?? Object.keys(KINDS)), optional: x.variant[n]!.optional };
              retyped = true;
            }
        }
      const dropped = after.length < before.length;
      if (!after.length || w.r() < 0.6) after.push({ tag: before.length, variant: w.variant() });
      if (conflicts(after.map((x) => x.variant))) continue;
      const next = schemaOf(after);
      const [was, now] = [old.manifest.tables.t!.document, next.manifest.tables.t!.document];
      const refs = ids.files.map((f) => w.store.get(f)!.refcount);
      let ok = true;
      try {
        w.open(next).migrate();
      } catch (err) {
        expect((err as { code?: string }).code, (err as Error).message).toBe("MigrationRefused");
        ok = false;
      }
      // Whatever the plan did, the documents read back as written, under the schema now in force.
      const live = ok ? w.open(next) : e;
      expect({ seed, docs: (mutate(live, (db) => db.query("t").collect()) as any[]).map(plain) }).toEqual({ seed, docs: docsOf(docs) });
      expect(ids.files.map((f) => w.store.get(f)!.refcount)).toEqual(refs);
      if (ok) {
        seen.kept++;
        if (retyped) seen.typesChanged++;
        // Accepted: each document is one of the new schema's, and deleting them releases exactly what they hold.
        for (const d of docs) {
          const x = after.find((y) => y.tag === d.variant)!.variant;
          for (const [n, value] of Object.entries(d.fields)) expect(KINDS[x[n as "a"]!.kind]!.fits(value, ids)).toBe(true);
        }
        // The counts are those of the new types too. Checked before the deletes, which stop at 0 and hide one too many.
        const now = new Map(after.map((x) => [x.tag, x.variant]));
        const counted = (f: string) => refsOf(Array.from({ length: before.length + 1 }, (_, tag) => now.get(tag)!), docs, f);
        expect({ seed, refs: ids.files.map((f) => w.store.get(f)!.refcount) }).toEqual({ seed, refs: ids.files.map(counted) });
        mutate(live, (db) => db.query("t").collect().forEach((d: any) => db.delete(d._id)));
        expect(ids.files.map((f) => w.store.get(f)!.refcount)).toEqual([0, 0]);
      } else {
        seen.refused++;
        expect(docs.length).toBeGreaterThan(0);
      }
      const inPlace = NAMES.every((n) => storageOf(was, n) === "none" || storageOf(was, n) === storageOf(now, n));
      if (!dropped && !retyped && inPlace && docs.length) {
        expect({ seed, ok }).toEqual({ seed, ok: true });
        seen.addedInPlace++;
      }
    }
    expect(seen.kept).toBeGreaterThan(50);
    expect(seen.refused).toBeGreaterThan(50);
    expect(seen.addedInPlace).toBeGreaterThan(20);
    expect(seen.typesChanged).toBeGreaterThan(5);
  });
});
