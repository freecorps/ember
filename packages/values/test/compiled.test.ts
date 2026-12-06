// Compiled validators (map #12): `validate` decides with a predicate compiled once per Shape and builds the issue with
// the interpreter only on failure. The fuzz checks the predicate never disagrees with the interpreter.
import { describe, expect, test } from "vitest";
import { v, validate, type Shape } from "../src/index.ts";
import { validateCompiled, validateInterpreted } from "../src/validate.ts";

function prng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

function randomShape(r: () => number, depth = 0): Shape {
  const leaves: Array<() => Shape> = [
    () => v.string().shape,
    () => v.string().min(2).max(4).shape,
    () => v.string().email().shape,
    () => v.string().regex(/^a+$/).shape,
    () => v.number().shape,
    () => v.number().int().min(0).max(10).shape,
    () => v.int64().shape,
    () => v.boolean().shape,
    () => v.null().shape,
    () => v.bytes().shape,
    () => v.any().shape,
    () => v.id("users").shape,
    () => v.literal("x").shape,
    () => v.literal(3).shape,
  ];
  if (depth > 2 || r() < 0.4) return leaves[Math.floor(r() * leaves.length)]!();
  const k = r();
  if (k < 0.3) {
    const fields: Record<string, { shape: Shape; optional: boolean }> = {};
    for (let i = 0; i < 1 + Math.floor(r() * 3); i++) fields[`f${i}`] = { shape: randomShape(r, depth + 1), optional: r() < 0.3 };
    return { kind: "object", fields };
  }
  if (k < 0.55) return { kind: "array", item: randomShape(r, depth + 1), ...(r() < 0.3 ? { checks: { minItems: 1, maxItems: 2 } } : {}) };
  if (k < 0.75) return { kind: "record", value: randomShape(r, depth + 1) };
  return { kind: "union", members: [randomShape(r, depth + 1), randomShape(r, depth + 1)] };
}

function randomValue(r: () => number, depth = 0): unknown {
  const leaves = [
    () => "a",
    () => "aaa",
    () => "ab",
    () => "x",
    () => "a@b.co",
    () => "users_1",
    () => "😀😀",
    () => 3,
    () => 2.5,
    () => -1,
    () => 11,
    () => NaN,
    () => 5n,
    () => 2n ** 64n,
    () => true,
    () => null,
    () => undefined,
    () => new Uint8Array([1]),
    () => new Date(0),
  ];
  if (depth > 3 || r() < 0.5) return leaves[Math.floor(r() * leaves.length)]!();
  if (r() < 0.5) return Array.from({ length: Math.floor(r() * 3) }, () => randomValue(r, depth + 1));
  const o: Record<string, unknown> = {};
  for (let i = 0; i < Math.floor(r() * 4); i++) o[r() < 0.15 ? "$bad" : r() < 0.2 ? "extra" : `f${Math.floor(r() * 3)}`] = randomValue(r, depth + 1);
  return o;
}

const sameResult = (a: ReturnType<typeof validate>, b: ReturnType<typeof validate>): boolean =>
  a.ok === b.ok && (a.ok || (!b.ok && a.path === b.path && a.message === b.message));

describe("compiled validators", () => {
  test("agree with the interpreter on random shapes and values (ok, path and message)", () => {
    const r = prng(1);
    const tableOfId = (id: string) => (id.startsWith("users_") ? "users" : undefined);
    let failures = 0;
    for (let i = 0; i < 4000; i++) {
      const shape = randomShape(r);
      for (let j = 0; j < 8; j++) {
        const value = randomValue(r);
        for (const opts of [{}, { tableOfId }]) {
          const want = validateInterpreted(shape, value, opts);
          const got = validate(shape, value, opts);
          if (!sameResult(got, want)) expect(got).toEqual(want);
          if (!want.ok) failures++;
        }
      }
    }
    // Both outcomes were exercised.
    expect(failures).toBeGreaterThan(1000);
    expect(failures).toBeLessThan(4000 * 8 * 2 - 1000);
  });

  test("a document shape: valid values allocate no issue; the issue of an invalid one is the interpreter's", () => {
    const doc = v.object({ _id: v.id("users"), name: v.string().min(1), tags: v.array(v.string()), n: v.optional(v.number().int()) }).shape;
    expect(validate(doc, { _id: "users_1", name: "a", tags: ["x"] })).toEqual({ ok: true });
    const bad = { _id: "users_1", name: "a", tags: ["x", 2] };
    expect(validate(doc, bad)).toEqual(validateInterpreted(doc, bad));
    expect(validate(doc, bad)).toMatchObject({ ok: false, path: "tags[1]" });
  });
});

describe("compiled predicates agree with the interpreter both ways", () => {
  const agree = (shape: Shape, value: unknown, opts = {}) => {
    const want = validateInterpreted(shape, value, opts);
    const compiledOk = validateCompiled(shape, value, opts);
    if (compiledOk !== want.ok) expect({ value, ok: compiledOk }).toEqual({ value, ok: want.ok });
    const got = validate(shape, value, opts);
    if (!sameResult(got, want)) expect(got).toEqual(want);
  };

  test("random shapes and values", () => {
    const r = prng(5);
    const tableOfId = (id: string) => (id.startsWith("users_") ? "users" : undefined);
    for (let i = 0; i < 3000; i++) {
      const shape = randomShape(r);
      for (let j = 0; j < 8; j++) {
        const value = randomValue(r);
        agree(shape, value);
        agree(shape, value, { tableOfId });
      }
    }
  });

  test("literal-discriminated unions (dispatch by the literal)", () => {
    const u = v.union(
      v.object({ type: v.literal("a"), x: v.number() }),
      v.object({ type: v.literal("b"), x: v.string() }),
      v.object({ type: v.literal(0), z: v.optional(v.boolean()) }),
      v.object({ type: v.literal(5n), w: v.null() }),
      v.object({ type: v.literal(true) }),
    ).shape;
    const values: unknown[] = [
      { type: "a", x: 1 },
      { type: "a", x: "s" },
      { type: "b", x: "s" },
      { type: "b", x: 1 },
      { type: 0 },
      { type: -0 },
      { type: 0, z: true },
      { type: 0, z: 1 },
      { type: 5n, w: null },
      { type: 5, w: null },
      { type: true },
      { type: "true" },
      { type: "c", x: 1 },
      { x: 1 },
      { type: undefined, x: 1 },
      { type: "a", x: 1, extra: 2 },
      Object.assign(Object.create(null), { type: "a", x: 2 }),
      "a",
      null,
      [{ type: "a", x: 1 }],
      new Date(0),
    ];
    for (const x of values) agree(u, x);
    // Same messages and paths as before (the interpreter reports).
    expect(validate(u, { type: "b", x: 1 })).toEqual(validateInterpreted(u, { type: "b", x: 1 }));
    expect(validate(u, { type: "c" })).toMatchObject({ ok: false });
  });

  test("unions that cannot dispatch: a shared literal, an optional or missing tag, a non-object member", () => {
    const shapes: Shape[] = [
      v.union(v.object({ t: v.literal("a"), x: v.number() }), v.object({ t: v.literal("a"), y: v.number() })).shape,
      v.union(v.object({ t: v.literal("a"), x: v.number() }), v.object({ t: v.optional(v.literal("b")) })).shape,
      v.union(v.object({ t: v.literal("a") }), v.object({ u: v.literal("b") })).shape,
      v.union(v.object({ t: v.literal("a") }), v.string()).shape,
      v.union(v.object({ constructor: v.literal("a") }), v.object({ constructor: v.literal("b") })).shape,
    ];
    const values: unknown[] = [{ t: "a", x: 1 }, { t: "a", y: 1 }, { t: "b" }, {}, { u: "b" }, "s", { constructor: "a" }, { constructor: "b" }, { t: "a" }];
    for (const s of shapes) for (const x of values) agree(s, x);
  });

  test("objects: extra and undefined fields, prototype-named fields, __proto__ data", () => {
    const shapes: Shape[] = [
      v.object({ a: v.number(), b: v.optional(v.string()) }).shape,
      v.object({ constructor: v.optional(v.string()) }).shape,
      v.object({ toString: v.string() }).shape,
      v.object({}).shape,
    ];
    const proto = JSON.parse('{"__proto__": 1, "a": 1}');
    const values: unknown[] = [
      { a: 1 },
      { a: 1, b: "x" },
      { a: 1, b: undefined },
      { a: undefined },
      { b: "x" },
      { a: 1, c: 2 },
      { a: 1, c: undefined },
      { a: 1, toString: 3 },
      { a: 1, constructor: 3 },
      { constructor: "x" },
      { toString: "x" },
      {},
      proto,
      Object.create(null),
    ];
    for (const s of shapes) for (const x of values) agree(s, x);
  });

  test("string refinements: lengths in code points, formats, patterns with g/y flags", () => {
    const shapes: Shape[] = [
      v.string().min(2).max(3).shape,
      v.string().email().shape,
      v.string().url().shape,
      v.string().uuid().shape,
      v.string().regex(/a/g).shape,
      { kind: "string", checks: { pattern: "a", flags: "y" } },
      v.string().min(1).regex(/^x/).shape,
    ];
    const values = ["", "a", "ab", "😀", "😀😀", "😀😀😀😀", "\ud800\ud800", "a@b.co", "a@b", "http://x.dev", "ftp://x", "nope", "123e4567-e89b-12d3-a456-426614174000", "aa", "ba", "xa", 3];
    for (const s of shapes) for (let i = 0; i < 2; i++) for (const x of values) agree(s, x);
    expect(validate(v.string().max(2).shape, "😀😀😀")).toEqual({ ok: false, path: "$", message: "Expected at most 2 characters, got 3" });
    expect(validate(v.string().min(1).shape, "")).toEqual({ ok: false, path: "$", message: "Must not be empty" });
  });
});

describe("string lengths decided from UTF-16 length (PR 3b)", () => {
  // Strings of 0..12 units mixing ASCII, BMP, surrogate pairs and lone surrogates: every count of code points between
  // ceil(L/2) and L, against every min/max around them.
  const pieces = ["a", "é", "😀", "\ud800", "\udc00", "漢"];
  const strings: string[] = [""];
  const r = prng(11);
  for (let i = 0; i < 4000; i++) {
    let s = "";
    const n = Math.floor(r() * 8);
    for (let j = 0; j < n; j++) s += pieces[Math.floor(r() * pieces.length)];
    strings.push(s);
  }
  test("min / max / both agree with [...s].length", () => {
    // Every (string, min, max) combination is still checked against the oracle; mismatches are collected and asserted
    // once, and shapes are built once. ~600k separate expect() calls and validator constructions made this test time out
    // under a full parallel run (#264).
    const grid: { min: number; minOnly: Shape; pairs: { max: number; both: Shape; maxOnly: Shape }[] }[] = [];
    for (let min = 0; min <= 9; min++) {
      const pairs: { max: number; both: Shape; maxOnly: Shape }[] = [];
      for (let max = min; max <= 13; max += 2) pairs.push({ max, both: v.string().min(min).max(max).shape, maxOnly: v.string().max(max).shape });
      grid.push({ min, minOnly: v.string().min(min).shape, pairs });
    }
    const max3 = v.string().max(3).shape;
    const mismatches: string[] = [];
    let checks = 0;
    const check = (got: boolean, want: boolean, what: string, s: string) => {
      checks++;
      if (got !== want) mismatches.push(`${what} on ${JSON.stringify(s)}: got ${got}, want ${want}`);
    };
    for (const s of strings) {
      const n = [...s].length;
      for (const { min, minOnly, pairs } of grid) {
        check(validateCompiled(minOnly, s), n >= min, `min(${min})`, s);
        for (const { max, both, maxOnly } of pairs) {
          check(validateCompiled(both, s), n >= min && n <= max, `min(${min}).max(${max})`, s);
          check(validateCompiled(maxOnly, s), n <= max, `max(${max})`, s);
        }
      }
      expect(validate(max3, s)).toEqual(validateInterpreted(max3, s));
    }
    expect(mismatches).toEqual([]);
    expect(checks).toBe(strings.length * grid.reduce((a, g) => a + 1 + 2 * g.pairs.length, 0));
  });

  test("a pattern is compiled once per validator, the same verdict on every call", () => {
    const g = v.string().regex(/a/gi).shape;
    for (let i = 0; i < 5; i++) expect(validate(g, "xA")).toEqual({ ok: true });
    for (let i = 0; i < 5; i++) expect(validateCompiled(g, "xyz")).toBe(false);
    // An invalid pattern throws when a value reaches it, as before (a union whose other branch matches never does).
    const bad: Shape = { kind: "string", checks: { pattern: "(" } };
    const u: Shape = { kind: "union", members: [v.number().shape, bad] };
    expect(validateCompiled(u, 3)).toBe(true);
    expect(() => validateCompiled(u, "x")).toThrow(SyntaxError);
  });
});
