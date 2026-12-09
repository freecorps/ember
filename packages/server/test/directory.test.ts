// The bucketed catalog's pure core (#218, docs/design/catalog.md §2, §4.1): `bucketOf` (C2), `wellFormed`, the
// `EMBER_DIR_LAYOUT` parser (unknown trailing fields ignored, so `born` and later fields parse from slice 1), and the
// protocol negotiation; the `EMBER_DIR_GEN` parser, `need(b)` and W (§4.3, slice 6a′).

import { describe, expect, test } from "vitest";
import { murmur3x86_32 } from "../src/hash.ts";
import { bucketOf, compareCodePoints, DIR_P_FLOOR, DIR_PROTOCOL, DIR_W_FLOOR_S, dirNeed, dirWindowS, isDirBuckets, negotiateDirProtocol, parseDirGen, parseDirLayout, sameDirLayout, wellFormed } from "../src/directory.ts";
import * as server from "../src/index.ts";

const UTF8 = new TextEncoder();

/** A tiny deterministic PRNG (mulberry32) for the property tests. */
function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random string mixing ASCII, 2-, 3- and 4-byte characters and lone surrogates. */
function randomString(r: () => number, max = 24): string {
  const len = Math.floor(r() * max);
  let s = "";
  for (let i = 0; i < len; i++) {
    const k = r();
    if (k < 0.4) s += String.fromCharCode(0x20 + Math.floor(r() * 95));
    else if (k < 0.55) s += String.fromCharCode(0x80 + Math.floor(r() * 0x780));
    else if (k < 0.7) s += String.fromCharCode(0x800 + Math.floor(r() * 0xd000));
    else if (k < 0.85) s += String.fromCodePoint(0x10000 + Math.floor(r() * 0xfffff));
    else s += String.fromCharCode(0xd800 + Math.floor(r() * 0x800)); // a lone surrogate (or half of an accidental pair)
  }
  return s;
}

/** The ES2024 reference, where the engine has it. */
const toWellFormed = (s: string): string => (s as unknown as { toWellFormed(): string }).toWellFormed();

describe("bucketOf (C2)", () => {
  // Each value is stableHash (pinned against SMHasher's C reference in hash.test.ts) mod n: e.g. "user:alice" hashes to
  // 0x5975a766, so 6 at N = 16 and 32, 0x66 = 102 at 256 and 0x766 = 1894 at 4096.
  const VECTORS: Array<[string, [number, number, number, number]]> = [
    ["user:alice", [6, 6, 102, 1894]],
    ["org:acme", [10, 26, 58, 826]],
    ["global:main", [11, 11, 75, 2635]],
    ["ação:joão", [11, 11, 107, 3179]],
    ["org:日本", [2, 18, 50, 2098]],
    ["org:🔥", [7, 23, 215, 471]],
    ["x:\ud800y", [3, 19, 179, 1203]], // a lone surrogate routes as U+FFFD
    ["org:a", [5, 5, 197, 2501]],
    ["org2:z", [1, 17, 113, 1137]],
  ];

  test.each(VECTORS)("%j at N = 16, 32, 256, 4096", (key, want) => {
    expect([16, 32, 256, 4096].map((n) => bucketOf(key, n))).toEqual(want);
  });

  test("equals murmur3_x86_32(utf8(toWellFormed(key)), 0) mod n, for random keys and every N", () => {
    const r = rng(218);
    for (let i = 0; i < 2000; i++) {
      const key = randomString(r);
      const h = murmur3x86_32(UTF8.encode(toWellFormed(key)), 0);
      for (const n of [1, 16, 32, 64, 256, 1024, 4096]) expect(bucketOf(key, n)).toBe(h % n);
    }
  });

  test("a key and its toWellFormed() land in the same bucket (the catalog stores the canonical key, §2)", () => {
    expect(bucketOf("org:\udc00x", 32)).toBe(bucketOf("org:\ufffdx", 32));
  });

  test("refuses an n that is not an integer >= 1", () => {
    for (const n of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => bucketOf("a:b", n)).toThrow(RangeError);
  });

  test("is exported from @freecorps/ember-server", () => {
    expect(server.bucketOf).toBe(bucketOf);
    expect(server.parseDirLayout).toBe(parseDirLayout);
    expect(server.isDirIncarnation("inc-1")).toBe(true);
    expect(server.isDirIncarnation("a:b")).toBe(false);
    expect(server.isDirIncarnation("a b")).toBe(false);
    expect(server.isDirIncarnation("x".repeat(129))).toBe(false);
  });
});

describe("compareCodePoints (#218 slice 3, catalog §6.1: SQLite BINARY over UTF-8)", () => {
  /** The reference: the strings' UTF-8 bytes, compared as SQLite's BINARY collation does. */
  const enc = new TextEncoder();
  const bytes = (a: string, b: string) => {
    const x = enc.encode(a);
    const y = enc.encode(b);
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
    return x.length - y.length;
  };
  const sign = (n: number) => Math.sign(n);

  test("orders U+E000..U+FFFF below astral characters, where UTF-16 code units put them above", () => {
    expect(compareCodePoints("\uFF5E", "\u{1F600}")).toBeLessThan(0);
    expect("\uFF5E" < "\u{1F600}").toBe(false);
    expect(compareCodePoints("\uE000", "\uD7FF")).toBeGreaterThan(0);
    expect(compareCodePoints("\u{10000}", "\u{10FFFF}")).toBeLessThan(0);
    expect(compareCodePoints("a", "ab")).toBeLessThan(0);
    expect(compareCodePoints("org2:z", "org:a")).toBeLessThan(0);
    expect(compareCodePoints("x", "x")).toBe(0);
  });

  test("agrees with the UTF-8 byte order on random well-formed strings (BMP, U+E000..U+FFFF, astral)", () => {
    const pool = [0x30, 0x3a, 0x41, 0x7a, 0xe9, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xf8ff, 0xff5e, 0xffff, 0x10000, 0x1f600, 0x10ffff];
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000);
    const str = () => String.fromCodePoint(...Array.from({ length: Math.floor(rand() * 5) }, () => pool[Math.floor(rand() * pool.length)]!));
    for (let i = 0; i < 20_000; i++) {
      const a = str();
      const b = str();
      expect(sign(compareCodePoints(a, b)), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`).toBe(sign(bytes(a, b)));
    }
  });

  test("on ill-formed strings, agrees with SQLite once canonicalized: callers compare `wellFormed` keys (catalog §2)", () => {
    // TextEncoder (like the SQLite binding) turns a lone surrogate into U+FFFD; the catalog stores and compares the
    // canonical key, so compareCodePoints is only ever asked about well-formed strings.
    const units = [0x41, 0xe9, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xfffd, 0xffff];
    let seed = 11;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000);
    const str = () => String.fromCharCode(...Array.from({ length: Math.floor(rand() * 5) }, () => units[Math.floor(rand() * units.length)]!));
    for (let i = 0; i < 20_000; i++) {
      const a = str();
      const b = str();
      expect(sign(compareCodePoints(wellFormed(a), wellFormed(b))), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`).toBe(sign(bytes(a, b)));
    }
  });
});

describe("wellFormed", () => {
  test("matches String.prototype.toWellFormed on random strings", () => {
    const r = rng(7);
    for (let i = 0; i < 5000; i++) {
      const s = randomString(r);
      expect(wellFormed(s)).toBe(toWellFormed(s));
    }
  });

  test("returns the same string when nothing changes", () => {
    const s = "org:日本🔥";
    expect(wellFormed(s)).toBe(s);
    expect(wellFormed("\ud800")).toBe("\ufffd");
    expect(wellFormed("a\udc00\ud800b\ud83d")).toBe("a\ufffd\ufffdb\ufffd");
  });
});

describe("isDirBuckets", () => {
  test("a power of two in 16..4096", () => {
    for (let n = 16; n <= 4096; n *= 2) expect(isDirBuckets(n)).toBe(true);
    for (const n of [0, 1, 8, 24, 48, 8192, 32.5, "32", null]) expect(isDirBuckets(n)).toBe(false);
  });
});

describe("parseDirLayout (EMBER_DIR_LAYOUT)", () => {
  test("absent means the global layout", () => {
    expect(parseDirLayout(undefined)).toBeNull();
    expect(parseDirLayout(null)).toBeNull();
    expect(parseDirLayout("")).toBeNull();
  });

  test("reads n, incarnation and born", () => {
    expect(parseDirLayout("buckets:32:inc-1")).toEqual({ layout: { layout: "buckets", n: 32, incarnation: "inc-1", born: false } });
    expect(parseDirLayout("buckets:256:01J9:born")).toEqual({ layout: { layout: "buckets", n: 256, incarnation: "01J9", born: true } });
    expect(parseDirLayout("buckets:32:dev:born")).toEqual({ layout: { layout: "buckets", n: 32, incarnation: "dev", born: true } });
  });

  test("still reads a secret an older CLI wrote, with the spread in the fourth place (#218 R): the spread is ignored", () => {
    expect(parseDirLayout("buckets:32:inc-1:86400")).toEqual({ layout: { layout: "buckets", n: 32, incarnation: "inc-1", born: false } });
    expect(parseDirLayout("buckets:256:01J9:86400:born")).toEqual({ layout: { layout: "buckets", n: 256, incarnation: "01J9", born: true } });
    expect(parseDirLayout("buckets:32:dev:86400:born")).toEqual({ layout: { layout: "buckets", n: 32, incarnation: "dev", born: true } });
  });

  test("reads only 86400 as an old spread: any other number in the fourth place is a field of its own (#348 N3)", () => {
    // Every CLI that wrote a spread wrote DIR_SPREAD_S = 86400; a later release's numeric field there is not swallowed.
    expect(parseDirLayout("buckets:256:01J9:311040:born")).toEqual({ layout: { layout: "buckets", n: 256, incarnation: "01J9", born: false } });
    expect(parseDirLayout("buckets:32:dev:1")).toEqual({ layout: { layout: "buckets", n: 32, incarnation: "dev", born: false } });
    expect(parseDirLayout("buckets:32:dev:7:born")).toEqual({ layout: { layout: "buckets", n: 32, incarnation: "dev", born: false } });
  });

  test("ignores unknown trailing fields, and any value other than born where born may stand", () => {
    const base = { layout: "buckets", n: 64, incarnation: "i" };
    expect(parseDirLayout("buckets:64:i:born:x=1:y")).toEqual({ layout: { ...base, born: true } });
    expect(parseDirLayout("buckets:64:i:86400:born:x=1:y")).toEqual({ layout: { ...base, born: true } });
    expect(parseDirLayout("buckets:64:i:later")).toEqual({ layout: { ...base, born: false } });
    expect(parseDirLayout("buckets:64:i:86400:later")).toEqual({ layout: { ...base, born: false } });
    expect(parseDirLayout("buckets:64:i::born")).toEqual({ layout: { ...base, born: false } });
    expect(parseDirLayout("buckets:64:i:86400::born")).toEqual({ layout: { ...base, born: false } });
    // Not a spread an older CLI wrote (zero, signed, fractional, a leading zero): an unknown field, so not `born` either.
    for (const odd of ["0", "-5", "1.5", "086400"]) expect(parseDirLayout(`buckets:64:i:${odd}:born`), odd).toEqual({ layout: { ...base, born: false } });
  });

  test("property: any trailing fields after a valid prefix leave the record unchanged, with or without an old spread", () => {
    const r = rng(42);
    for (let i = 0; i < 2000; i++) {
      const n = 2 ** (4 + Math.floor(r() * 9));
      const inc = `i${Math.floor(r() * 1e9).toString(36)}`;
      const spread = r() < 0.5 ? ["86400"] : [];
      const born = r() < 0.5;
      // Whitespace is refused anywhere (below), so the random trailing fields carry none.
      const extra = Array.from({ length: Math.floor(r() * 4) }, () => randomString(r, 8).replaceAll(":", ";").replace(/\s/g, "_"));
      if (!born && (extra[0] === "born" || extra[0] === "86400")) extra[0] = "x";
      const raw = [`buckets:${n}:${inc}`, ...spread, ...(born ? ["born"] : []), ...extra].join(":");
      expect(parseDirLayout(raw)).toEqual({ layout: { layout: "buckets", n, incarnation: inc, born } });
    }
  });

  test("refuses a malformed secret instead of reading it as global", () => {
    for (const raw of [
      "buckets",
      "buckets:32",
      "global:32:inc",
      "global:32:inc:86400",
      "buckets:24:inc", // not a power of two
      "buckets:8:inc:86400", // below 16
      "buckets:8192:inc", // above 4096
      "buckets:032x:inc:86400",
      "buckets:32:", // empty incarnation
      "buckets:32::86400",
      "buckets:32:in c", // a space
      `buckets:32:${"x".repeat(129)}`,
      // Canonical decimals only (a hand-edited secret), and no whitespace in any field (#218 review).
      "buckets:032:inc",
      "buckets:032:inc:86400",
      "buckets:32:inc\n",
      "buckets:32:inc:86400\n",
      "buckets:32:inc:born\n",
      "buckets:32:inc:86400:born\n",
      "buckets:32:inc:born:x y",
      " buckets:32:inc",
      " ",
    ]) {
      expect(parseDirLayout(raw), raw).toHaveProperty("error");
    }
    expect(parseDirLayout(32)).toHaveProperty("error");
  });

  test("property: random strings never throw and never parse unless they start with a valid prefix", () => {
    const r = rng(99);
    for (let i = 0; i < 5000; i++) {
      const raw = randomString(r, 40);
      const got = parseDirLayout(raw);
      if (got && "layout" in got) expect(raw.startsWith("buckets:") && !/\s/.test(raw)).toBe(true);
    }
  });

  test("sameDirLayout compares N and the incarnation only", () => {
    const a = { layout: "buckets" as const, n: 32, incarnation: "a" };
    expect(sameDirLayout(a, { ...a })).toBe(true);
    expect(sameDirLayout(a, { ...a, n: 64 })).toBe(false);
    expect(sameDirLayout(a, { ...a, incarnation: "b" })).toBe(false);
  });
});

describe("negotiateDirProtocol", () => {
  test("both sides use the lower protocol; below the floor is refused", () => {
    expect(negotiateDirProtocol(DIR_PROTOCOL)).toBe(DIR_PROTOCOL);
    expect(negotiateDirProtocol(DIR_PROTOCOL + 5)).toBe(DIR_PROTOCOL);
    expect(negotiateDirProtocol(3, 5, 2)).toBe(3);
    expect(negotiateDirProtocol(1, 5, 2)).toBeNull();
    expect(negotiateDirProtocol(DIR_P_FLOOR - 1)).toBeNull();
    expect(negotiateDirProtocol("1")).toBeNull();
    expect(negotiateDirProtocol(undefined)).toBeNull();
  });
});

describe("EMBER_DIR_GEN (§4.3)", () => {
  const gen = (raw: unknown) => {
    const p = parseDirGen(raw);
    if (!p || !("gen" in p)) throw new Error(`not parsed: ${JSON.stringify(p)}`);
    return p.gen;
  };

  test("absent is generation 0; set but unreadable is an error (which callers read as 0)", () => {
    for (const raw of [undefined, null, ""]) expect(parseDirGen(raw)).toBeNull();
    for (const raw of ["3", "{", "[1,600]", "null", 3]) expect(parseDirGen(raw)).toHaveProperty("error");
    expect(dirNeed(null, 0)).toBe(0);
    expect(dirWindowS(null, 0)).toBe(DIR_W_FLOOR_S);
  });

  test("need(b) = max(all, b[b]); W = max(600, all.W, b[b].W)", () => {
    const g = gen(JSON.stringify({ all: [2, 900], b: { "3": [5, 600], "7": [1, 7200] } }));
    expect([dirNeed(g, 3), dirNeed(g, 7), dirNeed(g, 0)]).toEqual([5, 2, 2]);
    expect([dirWindowS(g, 3), dirWindowS(g, 7), dirWindowS(g, 0)]).toEqual([900, 7200, 900]);
    const only = gen(JSON.stringify({ b: { "4": [3, 10] } }));
    expect([dirNeed(only, 4), dirNeed(only, 5), dirWindowS(only, 4)]).toEqual([3, 0, DIR_W_FLOOR_S]);
  });

  test("bad entries and keys are ignored; unknown fields too (additive)", () => {
    const g = gen(JSON.stringify({ all: [-1, 600], b: { "01": [9, 600], "4096": [9, 600], x: [9, 600], "2": [1.5, 600], "3": [4], "5": [6, 700, "extra"] }, later: true }));
    expect(g.all).toBeNull();
    expect([...g.b]).toEqual([[5, [6, 700]]]);
  });

  test("exported from the package root", () => {
    expect(server.parseDirGen).toBe(parseDirGen);
    expect(server.dirNeed).toBe(dirNeed);
    expect(server.dirWindowS).toBe(dirWindowS);
    expect(server.DIR_W_FLOOR_S).toBe(600);
  });
});
