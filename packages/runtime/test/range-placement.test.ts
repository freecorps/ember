import { defineSchema, defineShard, defineTable, makeIdMicros, mutationGeneric, rangeArguments, seededRandom, sha256Hex, v } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { FixedRanges } from "../src/range-fixed.ts";
import { rangeStaticMutations } from "../src/range-mutation.ts";
import { rangeMutationPlan } from "../src/range-placement.ts";

const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
  notes: defineTable({ org: v.string() }).shard("org", "org"),
} });
const fn = "notes:relate";
const variants = [false, true].map(reverse => mutationGeneric({ args: {
  pair: v.object(reverse ? { b: v.id("notes"), a: v.id("notes") } : { a: v.id("notes"), b: v.id("notes") }),
}, handler: () => null }));

it("needs both placement comparisons even when the current delivery selects the same token", () => {
  const id = (seed: number) => makeIdMicros(schema.manifest.tables.notes!.idPrefix, 1800000000000000, seededRandom(seed));
  const a = id(1), b = id(2);
  const tokens = variants.map(def => {
    const locate = rangeArguments(schema, fn, def.args, "single-v1");
    return [a, b].map(second => {
      const result = locate({ pair: { b: second, a } });
      if (!result.ok || result.token === null) throw new Error("Expected a point");
      return result.token;
    });
  });
  expect(tokens[0]![0]).toBe(tokens[1]![0]);
  expect(tokens[0]![1]).not.toBe(tokens[1]![1]);

  // Each peer can roll forward or back independently after staging. Count
  // incompatible admissions the route-token equality check would miss.
  const pins = variants.map(def => rangeMutationPlan({ schema, functions: { [fn]: def } }).placement);
  const pin = (row: number[]) => pins[tokens.indexOf(row)];
  const misses = (skip: "peer" | "disk" | "none") => {
    let count = 0;
    for (const disk of tokens) for (const worker of tokens) for (const owner of tokens) {
      if (skip !== "peer" && pin(worker) !== pin(owner)) continue;
      if (skip !== "disk" && pin(owner) !== pin(disk)) continue;
      if (worker[0] === owner[0] && (worker[1] !== disk[1] || owner[1] !== disk[1])) count++;
    }
    return count;
  };
  expect([misses("none"), misses("peer"), misses("disk")]).toEqual([0, 2, 2]);
});

it("pins static cuts, owners and placement while allowing epoch and version refreshes", () => {
  const map = { shard: "org:a", generation: 1, version: 1, entries: [
    { lo: 0, hi: 100, owner: 1, epoch: 1 }, { lo: 100, hi: 65536, owner: 2, epoch: 1 },
  ] };
  const stamp = (def = variants[0]!) =>
    rangeStaticMutations(rangeMutationPlan({ schema, functions: { [fn]: def } }), map).stamp;
  const initial = stamp();
  map.version++;
  map.entries[0]!.epoch++;
  expect(stamp()).toBe(initial);
  expect(stamp(variants[1]!)).not.toBe(initial);
  map.entries[0]!.hi++;
  map.entries[1]!.lo++;
  expect(stamp()).not.toBe(initial);
  const changed = stamp();
  map.entries[1]!.owner++;
  expect(stamp()).not.toBe(changed);
});

it("pins complete union checks and order, independently of module order and handler code", () => {
  const plan = (limit = 1, reverse = false) => {
    const a = v.object({ value: v.number().min(limit), id: v.id("notes") });
    const b = v.object({ value: v.number(), id: v.string() });
    return mutationGeneric({ args: { data: reverse ? v.union(b, a) : v.union(a, b) }, handler: () => null });
  };
  const pin = (functions: unknown) => rangeMutationPlan({ schema, functions }).placement;
  const add = mutationGeneric({ handler: () => 1 });
  const original = pin({ notes: { add, relate: plan() } });
  expect(pin({ [fn]: plan(), "notes:add": mutationGeneric({ handler: () => 2 }) })).toBe(original);
  expect(pin({ notes: { add, relate: plan(2) } })).not.toBe(original);
  expect(pin({ notes: { add, relate: plan(1, true) } })).not.toBe(original);
  expect(pin({ [fn]: plan() })).not.toBe(original);
});

it("detaches the installed edges and fields and rejects a stale manifest version on reinstall", () => {
  const local = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
    notes: defineTable({ org: v.string() }).shard("org", "org"),
    replies: defineTable({ org: v.string(), note: v.id("notes") }).shard("org", "org").within("notes", "note"),
  } });
  const edit = mutationGeneric({ args: { id: v.id("replies"), note: v.id("notes") }, handler: () => null });
  const app = { schema: local, functions: { "replies:edit": edit } };
  const plan = rangeMutationPlan(app);
  const map = { shard: "org:a", generation: 1, version: 1, entries: [{ lo: 0, hi: 65536, owner: 1, epoch: 1 }] };
  const roots = rangeMutationPlan({ schema, functions: {} });
  const stamp = (format: string, placement: string) =>
    sha256Hex(JSON.stringify([format, "org:a", 1, placement, [[0, 65536, 1]]]));
  expect(rangeStaticMutations(roots, map).stamp).toBe(stamp("fixed-roots-v1", roots.placement));
  expect(() => rangeStaticMutations(plan, map)).toThrow("Expected fixed root tables");
  expect(() => new FixedRanges(roots, map, Date.now, "groups")).toThrow("Expected fixed group tables");
  expect(new FixedRanges(plan, map, Date.now, "groups").stamp).toBe(stamp("fixed-groups-v1", plan.placement));
  expect(Reflect.deleteProperty(edit.args.fields, "id")).toBe(true);
  expect(Reflect.deleteProperty(local.manifest.tables.replies!, "within")).toBe(true);
  expect(Object.keys(plan.mutation("replies:edit")!.args.fields)).toEqual(["id", "note"]);
  expect(plan.config.schema.manifest.tables.replies!.within).toBeDefined();
  expect(Reflect.deleteProperty(plan.config.schema.manifest.tables.replies!, "within")).toBe(false);
  expect(Reflect.deleteProperty(plan.mutation("replies:edit")!.args.fields, "id")).toBe(false);
  expect(() => rangeMutationPlan(app)).toThrow("Changed range placement schema");
});
