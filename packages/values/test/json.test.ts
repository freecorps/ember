import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64, encodeJson, encodeJsonStable, encodeOrSay, fromJSONValue, parseValue, stringifyValue, toJSONValue, unencodable } from "../src/json.ts";

/** The two-pass definitions the fast paths must match byte for byte. */
const refStringify = (x: unknown) => JSON.stringify(toJSONValue(x));
const refParse = (s: string) => fromJSONValue(JSON.parse(s));

const sparse = [1, , 3]; // eslint-disable-line no-sparse-arrays
const nullProto = Object.assign(Object.create(null), { a: 1, b: [true, null] });

const corpus: unknown[] = [
  null, true, false, 0, 1, -1, 1.5, 2 ** 53, -(2 ** 60), "", "x", "$int64", 'quote "$x"', "ünïcödé 🔥", "\u0000\u001f",
  [], [1, "a", null, [2, [3]]], sparse, [undefined, 1], { a: undefined, b: 1 },
  { n: 1, sentAt: 2, body: "x".repeat(64) }, { nested: { deep: { deeper: [1, { z: "y" }] } } }, { 10: "a", 2: "b", z: 1, a: 2 },
  nullProto, { _id: "it_01", _creationTime: 1.5, flags: { read: false } },
  // tagged values: the slow path
  10n, -0, NaN, Infinity, -Infinity, new Uint8Array([1, 2, 255]), { a: 1n }, [1, -0], { b: { c: new Uint8Array([]) } },
  [{ x: NaN }], { list: [1, 2, { big: 2n ** 70n }] },
  // not plain: JSON.stringify would differ from toJSONValue
  new Date(0), { d: new Date(0) }, { toJSON: () => 1 } as unknown, new Map([[1, 2]]), new (class K { a = 1 })(),
  Object.assign([1, 2], { toJSON: () => "x" }), { list: Object.assign([3], { toJSON: () => 0 }) },
  // a "__proto__" own key (as JSON.parse makes it), on the fast path and with a tag (slow path)
  JSON.parse('{"__proto__":{"x":1},"a":2}'), { ...JSON.parse('{"__proto__":{"y":1}}'), n: 1n },
];

describe("stringifyValue (one pass when nothing needs a tag)", () => {
  it("matches JSON.stringify(toJSONValue(x)) on every value", () => {
    for (const x of corpus) {
      let ref: string | Error;
      try {
        ref = refStringify(x);
      } catch (e) {
        ref = e as Error;
      }
      if (ref instanceof Error) expect(() => stringifyValue(x)).toThrow();
      else expect(stringifyValue(x)).toBe(ref);
    }
    expect(stringifyValue(undefined)).toBe("null");
  });

  it("still rejects what toJSONValue rejects", () => {
    expect(() => stringifyValue({ f: () => 1 })).toThrow(/Cannot convert function/);
    expect(() => stringifyValue([Symbol("s")])).toThrow(/Cannot convert symbol/);
  });

  it("refuses the built-ins that JSON would lose, and says which one and where", () => {
    const when = new Date(0);
    const cases: Array<[unknown, string]> = [
      [when, "Cannot convert Date to JSON: give its getTime() or toISOString()"],
      [{ at: when }, "Cannot convert Date to JSON (at at): give its getTime() or toISOString()"],
      [{ a: [1, { b: new Map([[1, 2]]) }] }, "Cannot convert Map to JSON (at a[1].b): give Object.fromEntries(map) or [...map]"],
      [[[new Set([1])]], "Cannot convert Set to JSON (at [0][0]): give [...set]"],
      [{ file: new ArrayBuffer(2) }, "Cannot convert ArrayBuffer to JSON (at file): give new Uint8Array(buffer)"],
      [{ x: Int8Array.of(1) }, "Cannot convert Int8Array to JSON (at x)"],
      [{ x: new DataView(new ArrayBuffer(1)) }, "Cannot convert DataView to JSON (at x)"],
      [{ x: /a/ }, "Cannot convert RegExp to JSON (at x)"],
      [{ x: Promise.resolve(1) }, "Cannot convert Promise to JSON (at x)"],
      [{ x: new Error("no") }, "Cannot convert Error to JSON (at x)"],
      [{ x: new (class Day extends Date {})(0) }, "Cannot convert Date to JSON (at x): give its getTime() or toISOString()"],
      [{ x: [() => 1] }, "Cannot convert function to JSON (at x[0])"],
      // (Beside what needs a tag, which is another walk.)
      [{ n: 1n, x: { y: when } }, "Cannot convert Date to JSON (at x.y): give its getTime() or toISOString()"],
    ];
    for (const [x, message] of cases) {
      for (const encode of [encodeJson, encodeJsonStable, toJSONValue]) {
        expect(() => encode(x)).toThrow(new Error(/^Cannot convert \w+ to JSON/.exec(message)![0]));
        expect(() => encodeOrSay<unknown>(encode, x)).toThrow(new Error(message));
      }
      expect(unencodable(x)).toBe(message);
    }
    expect(unencodable({ a: [when] }, "args")).toBe("Cannot convert Date to JSON (at args.a[0]): give its getTime() or toISOString()");
  });

  it("an object of an app's class is its own fields, and what is a value is not refused", () => {
    class Point {
      constructor(
        readonly x: number,
        readonly y: number,
      ) {}
    }
    expect(encodeJson({ p: new Point(1, 2) })).toBe('{"p":{"x":1,"y":2}}');
    for (const x of [undefined, null, 1, "s", 1n, NaN, new Uint8Array(2), Buffer.from("a"), [], {}, Object.create(null), new Point(1, 2), { a: [{ b: undefined }] }]) expect(unencodable(x)).toBeUndefined();
  });

  it("an object with fields is them, whatever its `Symbol.toStringTag` says, unless that is a built-in of the language", () => {
    class Money {
      constructor(readonly cents: number) {}
      get [Symbol.toStringTag]() {
        return "Money";
      }
    }
    const x = { b: new Money(7), a: 1n };
    expect(unencodable(x)).toBeUndefined();
    expect([encodeJson(x), encodeJsonStable(x)]).toEqual(['{"b":{"cents":7},"a":{"$int64":"1"}}', '{"a":{"$int64":"1"},"b":{"cents":7}}']);
    // As the platform's (what R2's `head()` answers): its dates are refused with their path.
    class HeadResult {
      readonly key = "k";
      constructor(readonly uploaded: unknown) {}
      get [Symbol.toStringTag]() {
        return "HeadResult";
      }
    }
    expect(encodeJson(new HeadResult(7))).toBe('{"uploaded":7,"key":"k"}');
    expect(unencodable({ file: new HeadResult(new Date(7)) })).toBe("Cannot convert Date to JSON (at file.uploaded): give its getTime() or toISOString()");
    const lost: Array<[string, unknown]> = [["Map Iterator", new Map().keys()], ["Generator", (function* () {})()], ["AsyncGenerator", (async function* () {})()], ["WeakRef", new WeakRef({})], ["BigInt64Array", new BigInt64Array(1)], ["Uint8ClampedArray", new Uint8ClampedArray(1)], ["Error", new (class extends Error {})("no")]];
    // Its data is not in its fields, whatever it has there (a subclass's, what React writes on a promise it reads).
    lost.push(["Promise", Object.assign(Promise.resolve(1), { status: "fulfilled" })], ["Error", Object.assign(new Error("no"), { code: 1 })]);
    for (const value of [new Map(), new Set(), new Date(0), /a/]) expect(unencodable(Object.assign(value, { owner: "a" }))).toMatch(/^Cannot convert (Map|Set|Date|RegExp) to JSON/);
    for (const [name, value] of lost) {
      expect(unencodable({ value })).toBe(`Cannot convert ${name} to JSON (at value)`);
      for (const encode of [encodeJson, encodeJsonStable]) expect(() => encode({ value })).toThrow(`Cannot convert ${name} to JSON`);
    }
  });

  it("an object with a name and no field of its own is refused by that name: it would be sent as `{}`", () => {
    const upload = ": give its id, once uploaded";
    const primitive = ": give its valueOf()";
    const cases: Array<[string, unknown, string]> = [
      ["File", new File(["a"], "a.txt"), upload],
      ["Blob", new Blob(["a"]), upload],
      ["URL", new URL("https://a.test/"), ": give its href"],
      ["URLSearchParams", new URLSearchParams("a=1"), ""],
      ["Headers", new Headers({ a: "1" }), ""],
      ["FormData", new FormData(), ""],
      ["Number", new Number(1), primitive],
      ["Boolean", new Boolean(true), primitive],
      ["String", new String("ab"), primitive],
    ];
    for (const [name, value, hint] of cases) {
      expect(unencodable({ a: [value] })).toBe(`Cannot convert ${name} to JSON (at a[0])${hint}`);
      for (const encode of [encodeJson, encodeJsonStable, toJSONValue]) expect(() => encode({ a: [value] })).toThrow(new Error(`Cannot convert ${name} to JSON`));
    }
    expect(unencodable({ x: Object.assign(Object.create({ [Symbol.toStringTag]: "constructor" }), {}) })).toBe("Cannot convert constructor to JSON (at x)");
    // One that has no name either is as before: nothing tells it from an object with nothing in it.
    for (const encode of [encodeJson, encodeJsonStable]) expect(encode([new (class Marker {})(), Object.create({}), {}, []])).toBe("[{},{},{},[]]");
    expect(unencodable([new (class Marker {})(), Object.create({}), {}, [], null])).toBeUndefined();
  });

  it("a Uint8Array of another realm is refused, and says so", () => {
    const x = runInNewContext("new Uint8Array(2)") as Uint8Array;
    expect(unencodable({ x })).toBe("Cannot convert Uint8Array to JSON (at x): give one of this realm, new Uint8Array(bytes)");
    expect(encodeJson({ x: new Uint8Array(x) })).toBe('{"x":{"$bytes":"AAA="}}');
  });

  it("writes a __proto__ own key as data on both paths", () => {
    expect(stringifyValue(JSON.parse('{"__proto__":{"x":1},"a":2}'))).toBe('{"__proto__":{"x":1},"a":2}');
    const tagged = JSON.parse('{"__proto__":{"x":1}}');
    tagged.n = 1n;
    expect(stringifyValue(tagged)).toBe('{"__proto__":{"x":1},"n":{"$int64":"1"}}');
  });

  it("an array with toJSON takes the tagged path (toJSONValue ignores toJSON)", () => {
    expect(stringifyValue(Object.assign([1, 2], { toJSON: () => "x" }))).toBe("[1,2]");
  });

  it("keeps key order (integer keys first, then insertion)", () => {
    expect(stringifyValue({ b: 1, 2: 1, a: 1, 1: 1 })).toBe('{"1":1,"2":1,"b":1,"a":1}');
  });
});

describe("parseValue (JSON.parse alone when the text holds no tag)", () => {
  it("matches fromJSONValue(JSON.parse(s)) on every encoded value", () => {
    for (const x of corpus) {
      let s: string;
      try {
        s = refStringify(x);
      } catch {
        continue;
      }
      expect(parseValue(s)).toEqual(refParse(s));
    }
  });

  it("decodes tags, including a key spelled with a \\u escape", () => {
    expect(parseValue('{"a":{"$int64":"5"}}')).toEqual({ a: 5n });
    expect(parseValue('{"\\u0024int64":"7"}')).toBe(7n);
    expect(Object.is(parseValue('{"$float":"-0"}'), -0)).toBe(true);
    expect(parseValue('{"b":{"$bytes":"AQI="}}')).toEqual({ b: new Uint8Array([1, 2]) });
  });

  it("treats a __proto__ key as data on both paths", () => {
    for (const s of ['{"__proto__":{"x":1}}', '{"__proto__":{"x":1},"n":{"$int64":"1"}}']) {
      const v = parseValue(s) as Record<string, unknown>;
      expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(v, "__proto__")).toBe(true);
      expect((v as { x?: number }).x).toBeUndefined();
    }
  });
});

describe("base64 and tag-free parsing (fast paths)", () => {
  it("both alphabets, with and without padding, round-trip every length; anything else is refused", () => {
    for (let n = 0; n < 40; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 97 + n * 13) & 255);
      const std = bytesToBase64(bytes);
      const url = bytesToBase64(bytes, true);
      expect(url).toBe(std.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
      expect(base64ToBytes(std)).toEqual(bytes);
      expect(base64ToBytes(url)).toEqual(bytes);
    }
    for (const bad of ["a", "ab=c", "ab c", "é===", "abcde"]) expect(() => base64ToBytes(bad), bad).toThrow(/Invalid base64/);
  });

  it("only the three tags are decoded; other $ keys, -0, lone surrogates and toJSON keep their meaning", () => {
    expect(parseValue('{"$x":1,"a":"$int64"}')).toEqual({ $x: 1, a: "$int64" });
    expect(parseValue('{"a":{"$int64":"5"}}')).toEqual({ a: 5n });
    expect(parseValue('{"a":{"\\u0024float":"-0"}}')).toEqual({ a: -0 });
    expect(Object.is((parseValue(stringifyValue({ z: -0 })) as { z: number }).z, -0)).toBe(true);
    expect(parseValue(stringifyValue({ s: "\ud800" }))).toEqual({ s: "\ud800" });
    expect(stringifyValue({ toJSON: 1 })).toBe('{"toJSON":1}');
    // A toJSON method is never called (JSON.stringify would): the value is refused as toJSONValue refuses it.
    expect(() => stringifyValue({ d: { toJSON: () => "x" } })).toThrow(/Cannot convert function/);
  });
});
