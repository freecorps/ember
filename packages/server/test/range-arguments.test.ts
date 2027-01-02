import { expect, test } from "vitest";
import { composeApp, defineApp, defineComponent, defineSchema, defineShard, defineTable, makeConvexId, makeIdMicros,
  mutationGeneric, seededRandom, v, type GenericId } from "../src/index.ts";
import { groupToken } from "../src/groups.ts";
import { makeRangeChild } from "../src/range-ids.ts";
import { rangeArguments, rangeQueryPoint, rangeRootArguments } from "../src/range-arguments.ts";

const schema = defineSchema({ tables: {
  orders: defineTable({ n: v.number() }, { idPrefix: "order_item" }),
  lines: defineTable({ order: v.id("orders") }, { idPrefix: "ln" }).within("orders", "order"),
} });
const time = 1798761967123999;
const order = makeIdMicros("order_item", time, seededRandom(11));
const line = makeRangeChild("ln", time, seededRandom(12), 0);
const other = makeRangeChild("ln", time, seededRandom(13), 65535);
const request = { shard: "org:a", identity: "person", clientId: "web", mid: "42" };
const first = { ok: true, token: 0, point: { table: "lines", id: line } };
const root = { ok: true, token: groupToken(order), point: { table: "orders", id: order } };

test("declaration order wins across reordered retries and token zero beats a mutation home", () => {
  const fn = mutationGeneric({ args: { z: v.id("lines"), a: v.id("orders") }, handler: () => null });
  const select = rangeArguments(schema, "t:put", fn.args);
  expect(select({ a: order, z: line }, request)).toEqual(first);
  expect(select({ z: line, a: order }, { ...request, mid: "43" })).toEqual(first);
  expect(select({ z: other, a: order })).toEqual({ ok: true, token: 65535, point: { table: "lines", id: other } });
});

test("validate the entire request before selecting a point or the mutation home", () => {
  const select = rangeArguments(schema, "t:put", mutationGeneric({
    args: { order: v.id("orders"), line: v.optional(v.id("lines")) }, handler: () => null,
  }).args);
  expect(select({ order })).toEqual(root);
  for (const bad of [{ order: line }, { order: "bad" }, { order, line: order }, { order, extra: line }, {}, null])
    expect(select(bad, request)).toMatchObject({ ok: false });
});

test("only supplied ids matter, including when the handler would see a default", () => {
  const select = rangeArguments(schema, "t:put", mutationGeneric({
    args: { defaulted: v.id("lines").default(other as GenericId<"lines">), text: v.string(), value: v.any(), order: v.optional(v.id("orders")) },
    handler: () => null,
  }).args);
  const plain = { text: line, value: { id: line } };
  expect(select(plain)).toEqual({ ok: true, point: null, token: null });
  expect(select(plain, request)).toEqual({ ok: true, point: null, token: 29164 });
  expect(select(plain, { ...request, mid: '"42"' })).toEqual({ ok: true, point: null, token: 39492 });
  expect(select({ ...plain, order }, request)).toEqual(root);
  expect(select({ ...plain, order, defaulted: line }, request)).toEqual(first);
});

test("arrays follow position and record keys sort as UTF-16 even for numeric strings", () => {
  const select = rangeArguments(schema, "t:put", mutationGeneric({
    args: { group: v.array(v.nullable(v.object({ by: v.record(v.id("lines")) }))), order: v.id("orders") },
    handler: () => null,
  }).args);
  for (const by of [{ z: other, a: line }, { a: line, z: other }, { "2": other, "10": line }, { "\ue000": other, "🌲": line }])
    expect(select({ order, group: [null, { by: {} }, { by }, { by: { a: other } }] })).toEqual(first);
  expect(select({ group: [], order })).toEqual(root);
});

test("a union chooses the first whole match, never an id from a failed or shadowed branch", () => {
  const select = rangeArguments(schema, "t:put", mutationGeneric({
    args: {
      choice: v.union(v.object({ id: v.id("lines"), count: v.number() }), v.object({ id: v.string(), count: v.string() })),
      shadow: v.union(v.string(), v.id("lines")),
      fallback: v.id("orders"),
    }, handler: () => null,
  }).args);
  expect(select({ choice: { id: line, count: 1 }, shadow: other, fallback: order })).toEqual(first);
  expect(select({ choice: { id: line, count: "1" }, shadow: other, fallback: order })).toEqual(root);
});

test("foreign ids keep their original hash with no imported table map on the Worker", () => {
  const id = makeConvexId(999, seededRandom(23));
  for (const table of ["orders", "lines"] as const) {
    const select = rangeArguments(schema, "t:q", mutationGeneric({ args: { id: v.id(table) }, handler: () => null }).args);
    expect(select({ id }, request)).toEqual({ ok: true, token: groupToken(id), point: { table, id } });
  }
});

test("component names resolve in their own scope even when the app has the same logical tables", () => {
  const app = defineApp().use(defineComponent({ name: "shop", schema, functions: {} }));
  const composed = composeApp({ schema, app }).schema;
  const shape = mutationGeneric({ args: { line: v.id("lines") }, handler: () => null }).args;
  const select = rangeArguments(composed, "@shop/t:q", shape);
  const id = makeRangeChild(composed.manifest.tables["shop$lines"]!.idPrefix, time, seededRandom(23), 23);
  expect(select({ line: id })).toEqual({ ok: true, token: 23, point: { table: "shop$lines", id } });
  expect(select({ line })).toMatchObject({ ok: false });
  expect(select({ line: makeConvexId(1, seededRandom(24)) })).toMatchObject({ ok: false });
  expect(rangeArguments(composed, "t:q", shape)({ line: id })).toMatchObject({ ok: false });
  expect(() => rangeArguments(composed, "@absent/t:q", shape)).toThrow("scope");
});

test("only a group installation admits a native child as the first declared point", () => {
  const placed = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
    orders: defineTable({ org: v.string() }, { idPrefix: "order_item" }).shard("org", "org"),
    lines: defineTable({ org: v.string(), order: v.id("orders") }, { idPrefix: "ln" })
      .shard("org", "org").within("orders", "order"),
  } });
  const shape = mutationGeneric({ args: {
    child: v.optional(v.id("lines")), root: v.optional(v.id("orders")), n: v.number(),
  }, handler: () => null }).args;
  const locate = rangeRootArguments(placed, "t:get", shape);
  const mutate = rangeArguments(placed, "t:write", shape, "native-roots");
  for (const mode of ["single-v1", "fixed-groups"] as const) {
    const published = rangeQueryPoint(placed, "t:get", shape, mode);
    const write = rangeArguments(placed, "t:write", shape, mode);
    const args = { n: 1, child: line, root: order };
    expect(published(args, request.shard)).toEqual({ ...first.point, token: 0 });
    expect(write(args, request)).toEqual(first);
    expect(published(args, "team:a")).toBeNull();
    expect(() => write(args, { ...request, shard: "team:a" })).toThrow("native group point");
    const foreign = { ...args, child: makeConvexId(7, seededRandom(33)) };
    expect(published(foreign, request.shard)).toBeNull();
    expect(() => write(foreign, request)).toThrow("native group point");
    expect(write({ n: 1, root: order }, request)).toEqual(root);
  }
  expect(mutate({ n: 1 }, request)).toMatchObject({ ok: true, point: null });
  expect(mutate({ n: 1, root: order }, request)).toEqual(root);
  for (const bad of [{ child: line, root: order }, { root: makeConvexId(7, seededRandom(33)) }])
    expect(() => mutate({ n: 1, ...bad }, request)).toThrow("Expected a native root point");
  expect(() => mutate({ n: 1, root: order }, { ...request, shard: "team:a" })).toThrow("Expected a native root point");
  for (const shard of ["org:a", "team:a"]) for (const child of [undefined, line])
    for (const id of [undefined, order, makeConvexId(7, seededRandom(33))]) for (const n of [0, "bad"]) {
      const args = { n, ...(id && { root: id }), ...(child && { child }) };
      const allowed = shard === "org:a" && !child && id === order && n === 0;
      expect(locate(args, shard)).toBe(allowed ? groupToken(order) : null);
    }
});
