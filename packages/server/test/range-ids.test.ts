// Pinned #225 placement, with a bit-string oracle independent of the encoder's shifts.
import { expect, test } from "vitest";
import { groupToken } from "../src/groups.ts";
import { idMicros, makeIdMicros, parseId, seededRandom } from "../src/ids.ts";
import { drawRangeId, drawRangeRoot, initialLocator, makeRangeChild, mutationHome } from "../src/range-ids.ts";

const time = 1798761967123999;
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const bits = (id: string) => [...id.slice(-26)].map((d) => alphabet.indexOf(d).toString(2).padStart(5, "0")).join("");
const prefix = "order_line";

test("a retry has the same home across maps, with lengths in UTF-16 code units", () => {
  expect(mutationHome("org:a", "person", "web", JSON.stringify(42))).toBe(29164);
  expect(mutationHome("org:a", "person", "web", JSON.stringify("42"))).toBe(39492);
  expect(mutationHome("org:a", "", "", "m:0")).toBe(22952);
  expect(mutationHome("org:🦉", "a:b", "\0rpc", "7")).toBe(15348);
  expect(mutationHome("org:a", "b:c", "d", "e")).toBe(41429);
  expect(mutationHome("org:a", "b", "c:d", "e")).toBe(63237);
});

test("every token preserves the microsecond slot and the exact 54-bit random suffix", () => {
  const ordinary = seededRandom(23), split = seededRandom(23);
  for (let token = 0; token < 65536; token++) {
    const micros = time + token;
    const old = bits(makeIdMicros(prefix, micros, ordinary));
    const id = makeRangeChild(prefix, micros, split, token);
    const want = old.slice(0, 60) + token.toString(2).padStart(16, "0") + old.slice(76);
    if (bits(id) !== want || idMicros(id) !== micros || parseId(id)?.prefix !== prefix || initialLocator(id, "child") !== token)
      throw new Error(`token ${token} was not preserved with the prefix, time and random suffix in ${id}`);
  }
  expect(split()).toBe(ordinary());
});

test("a legacy child has a locator, even when it has no valid microsecond slot", () => {
  const old = "order_line_01MB792VGKZ7QN4377KSG99TEP";
  expect(makeIdMicros(prefix, time, seededRandom(42))).toBe(old);
  expect(initialLocator(old, "child")).toBe(48456);
  expect(initialLocator(old, "root")).toBe(4212);
  const legacy = prefix + "_" + "Z".repeat(26);
  expect(idMicros(legacy)).toBeUndefined();
  expect(initialLocator(legacy, "child")).toBe(65535);
  const child = makeRangeChild(prefix, time, seededRandom(42), 0x9235);
  expect(child).toBe("order_line_01MB792VGKZ7J8TK77KSG99TEP");
  expect(initialLocator(child, "root")).toBe(3607);
  for (const foreign of ["legacy", "line_0", old.slice(0, -1) + "I", "row_with_underscores_é"])
    expect(initialLocator(foreign, "child")).toBe(groupToken(foreign));
});

test("root allocation picks the first local id and leaves the request home alone", () => {
  const home = mutationHome("org:a", "person", "web", "42");
  const interval = { lo: 16384, hi: 32768 };
  const random = seededRandom(42);
  const ids = Array.from({ length: 64 }, () => makeIdMicros("order", time, random));
  const at = ids.findIndex((id) => interval.lo <= groupToken(id) && groupToken(id) < interval.hi);
  expect(at).toBeGreaterThan(0);
  const take = (budget: number) => drawRangeRoot("order", time, seededRandom(42), interval, budget);
  expect(take(at)).toBeNull();
  const id = ids[at]!;
  expect(take(at + 1)).toEqual({ id, token: groupToken(id), draws: at + 1 });
  expect(take(64)).toEqual(take(at + 1));
  expect(idMicros(id)).toBe(time);
  expect(groupToken(id)).not.toBe(home);
  expect(drawRangeRoot("order", time, seededRandom(42), { lo: 0, hi: 65536 }, 1)?.id).toBe(ids[0]);
});

test("a one-token owner includes lo and excludes hi, with no hidden draws on exhaustion", () => {
  let calls = 0;
  const random = () => { calls++; return 0; };
  const id = makeIdMicros("o", 0, () => 0);
  const token = groupToken(id);
  const wrong = { lo: 0, hi: token };
  expect(drawRangeRoot("o", 0, random, wrong, 0)).toBeNull();
  expect(calls).toBe(0);
  expect(drawRangeRoot("o", 0, random, wrong, 3)).toBeNull();
  expect(calls).toBe(3 * 16);
  expect(drawRangeRoot("o", 0, random, { lo: token, hi: token + 1 }, 1)).toEqual({ id, token, draws: 1 });
});

test("narrow roots keep the exact candidate, cost and next random value across byte alignments", () => {
  // Cover the four possible hash tails, a non-ASCII fallback and both sides of the threshold.
  for (const table of ["a", "ab", "abc", "a_b4", "é"]) {
    for (const width of [1, 64, 2048, 2049]) {
      for (const seed of [0, 42, 229]) {
        const micros = time + seed;
        const reference = seededRandom(seed);
        const ids = Array.from({ length: 128 }, () => makeIdMicros(table, micros, reference));
        const last = groupToken(ids[127]!);
        const lo = Math.min(last, 65536 - width);
        const hi = lo + width;
        const i = ids.findIndex(id => groupToken(id) >= lo && groupToken(id) < hi);
        if (i < 0) throw new Error("Missing reference candidate");
        for (const budget of [i, i + 1, ids.length]) {
          const actual = seededRandom(seed), expected = seededRandom(seed);
          const got = drawRangeRoot(table, micros, actual, { lo, hi }, budget);
          const id = ids[i]!;
          expect(got).toEqual(budget === i ? null : { id, token: groupToken(id), draws: i + 1 });
          for (let n = 0; n < Math.min(budget, i + 1); n++) makeIdMicros(table, micros, expected);
          expect(actual()).toBe(expected());
        }
      }
    }
  }
});

test("a narrow child retry still uses the embedded locator after the first miss", () => {
  const random = seededRandom(225);
  const id = "child_000000000100Q3WTGEXKMMKKHP";
  expect(groupToken(id)).toBe(513);
  expect(drawRangeId("child", 1000, random, { lo: 47353, hi: 47354 }, 2, "child"))
    .toEqual({ id, token: 47353, draws: 2 });
});

test("invalid placement never consumes the deterministic random stream", () => {
  const fail = () => { throw new Error("consumed a draw"); };
  for (const n of [-1, 1.5, Infinity, NaN, 2 ** 53]) {
    expect(() => makeRangeChild("o", n, fail, 0)).toThrow(RangeError);
    expect(() => makeRangeChild("o", 0, fail, n)).toThrow(RangeError);
    expect(() => drawRangeRoot("o", 0, fail, { lo: 0, hi: 1 }, n)).toThrow(RangeError);
  }
  expect(() => makeRangeChild("o", 0, fail, 65536)).toThrow(RangeError);
  for (const [lo, hi] of [[0, 0], [1, 0], [0, 65537], [-1, 3], [0, 1.1]] as const)
    expect(() => drawRangeRoot("o", 0, fail, { lo, hi }, 1)).toThrow(RangeError);
});
