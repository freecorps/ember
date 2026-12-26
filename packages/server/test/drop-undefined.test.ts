import { expect, it } from "vitest";
import { dropUndefined } from "../src/index.ts";

it("dropUndefined: in place, at any depth, of plain objects and lists only", () => {
  const when = Object.assign(new Date(7), { gone: undefined });
  const x = { a: undefined, b: null, list: [undefined, { c: undefined, d: 0 }], bytes: new Uint8Array(2), when, bare: Object.assign(Object.create(null) as object, { e: undefined }) };
  expect(dropUndefined(x)).toBe(x);
  expect(Object.keys(x)).toEqual(["b", "list", "bytes", "when", "bare"]);
  expect(x.list).toStrictEqual([undefined, { d: 0 }]);
  expect([Object.keys(x.bare), "gone" in when]).toEqual([[], true]);
  expect([dropUndefined(undefined), dropUndefined(1)]).toEqual([undefined, 1]);
  const knot: Record<string, unknown> = { gone: undefined };
  knot.self = knot;
  expect(Object.keys(dropUndefined(knot))).toEqual(["self"]);
});
