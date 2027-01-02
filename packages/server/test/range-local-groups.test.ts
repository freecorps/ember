import { afterEach, expect, test } from "vitest";
import { defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type GenericId, type MutationCtx } from "../src/index.ts";
import { groupToken } from "../src/groups.ts";
import { childPlacement } from "../src/range-groups.ts";
import { initialLocator, makeRangeChild } from "../src/range-ids.ts";
import { rangeRefusal } from "../src/range-refusal.ts";
import { rootRangeEngine } from "../src/range-storage.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const now = () => 1_800_000_000_000;
const width = 16384;
const data = { org: "a" };
const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    parents: defineTable({ org: v.string() }).shard("org", "org"),
    items: defineTable({ org: v.string(), parent: v.id("parents") }, { idPrefix: "item" })
      .shard("org", "org").within("parents", "parent", { onDelete: "none" }),
    parts: defineTable({ org: v.string(), item: v.id("items") })
      .shard("org", "org").within("items", "item", { onDelete: "cascade" }),
  },
});
const supplied = (token: number, slot = 0) =>
  makeRangeChild("item", now() * 1000 + slot, () => 0.5, token) as GenericId<"items">;
const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0)) close(); });

function fixture(lo: number) {
  const driver = createNodeSqliteDriver();
  clean.push(driver.close);
  const options = { schema, driver, now, random: () => 0.25 };
  const bounds = { lo, hi: lo + width, draws: 128, groups: true } as const;
  let engine = rootRangeEngine(options, "org:a", "create", bounds);
  const reopen = () => { engine = rootRangeEngine(options, "org:a", "open", bounds); };
  const run = <T>(fn: (db: MutationCtx["db"]) => T) =>
    engine.runMutation(mutationGeneric({ handler: ctx => fn(ctx.db) as never }), {}).value as T;
  const get = (id: GenericId<string>, index = false) => engine.runQuery(queryGeneric({ handler: ({ db }) =>
    index ? db.query("items").withIndex("by_id", q => q.eq("_id", id)).unique() : db.get(id) })).value;
  const parent = run(db => db.insert("parents", data));
  return { driver, options, bounds, run, get, parent, reopen };
}

test.each([0, width, 2 * width, 3 * width])("children use their locator on the interval starting at %i", lo => {
  const { run, driver, get, parent, reopen, bounds, options } = fixture(lo);
  const local = (token: number) => token >= lo && token < bounds.hi;
  const assigned = groupToken(parent);
  expect(local(assigned)).toBe(true);
  const fields = { ...data, parent };
  const locator = assigned === lo ? lo + 1 : lo;
  const { native, optimistic, built } = run(db => {
    const ids = Array.from({ length: 8 }, () => db.insert("items", fields));
    for (const id of ids) expect(initialLocator(id, "child")).toBe(assigned);
    const native = ids.find(id => !local(groupToken(id)))!;
    expect(native).toBeDefined();
    expect(db.get(native)).toMatchObject(fields);
    const optimistic = supplied(locator);
    expect(db.get(optimistic)).toBeNull();
    expect(db.insert("items", fields, { id: optimistic })).toBe(optimistic);
    expect(db.get(optimistic)).toMatchObject(fields);
    const part = db.insert("parts", { ...data, item: optimistic });
    expect(initialLocator(part, "child")).toBe(assigned);
    let seen = "";
    const built = db.insert("items", (id: string) => {
      seen = id;
      expect(local(initialLocator(id, "child"))).toBe(true);
      return fields;
    });
    expect(built).toBe(seen);
    return { native, optimistic, built };
  });
  expect(() => rootRangeEngine(options, "org:a", "open")).toThrow(/does not match/);
  expect(() => rootRangeEngine(options, "org:a", "open", { ...bounds, hi: bounds.hi - 1 })).toThrow(/does not match/);
  reopen();
  expect(driver.exec("SELECT DISTINCT _token FROM items").rows).toEqual([{ _token: assigned }]);
  for (const id of [native, optimistic, built]) {
    expect(get(id)).toMatchObject({ _id: id, parent });
    expect(get(id, true)).toMatchObject({ _id: id, parent });
  }
  expect(childPlacement(driver, "items", optimistic, locator, "locator"))
    .toEqual({ kind: "forward", token: assigned });
});

test("a generated insert after a caught scan cannot lend its error to another call", () => {
  const { run, driver, parent } = fixture(0);
  const failure = (attempt: () => void) => {
    try { attempt(); } catch (e) { return e; }
    throw new Error("Expected a refusal");
  };
  let saved: unknown;
  const final = failure(() => run(db => {
    failure(() => db.query("parents").first());
    saved = failure(() => db.insert("parents", data));
  }));
  expect(saved).toBeInstanceOf(Error);
  expect((saved as Error).message).toBe("Static range refused scan");
  expect(final).not.toBe(saved);
  expect(rangeRefusal(final)).toEqual({ code: "RangeCoordinatorRequired", operation: "scan" });
  const later = failure(() => run(() => { throw saved; }));
  expect(later).toBe(saved);
  expect(rangeRefusal(later)).toBeUndefined();
  expect(driver.exec("SELECT _id FROM parents").rows).toEqual([{ _id: parent }]);
});

test("placement spends the SQLite row budget even on a document cache hit", () => {
  const { run, parent, options, bounds } = fixture(0);
  const id = supplied(groupToken(parent) === 0 ? 1 : 0);
  run(db => db.insert("items", { ...data, parent }, { id }));
  const engine = rootRangeEngine(options, "org:a", "open", bounds);
  // The Node driver counts returned rows. The token, forward and document each return one.
  const query = engine.runQuery(queryGeneric({ handler: ({ db }) => db.get(id) }), {});
  expect(query.usage).toMatchObject({ rowsRead: 3, documentsRead: 1 });
  const twice = (rowsRead: number) => engine.runMutation(mutationGeneric({
    limits: { rowsRead, documentsRead: 2 },
    handler: ({ db }) => {
      db.get(id);
      return db.get(id);
    },
  }), {});
  // The second get reuses the document, but checks both placement rows again.
  expect(twice(5).usage).toMatchObject({ rowsRead: 5, documentsRead: 2 });
  expect(() => twice(4)).toThrow(/Too many rows read/);
});

test("a remote locator refuses even a miss or supplied id whose root hash is local", () => {
  const { run, get, parent, driver } = fixture(0);
  const remote = Array.from({ length: 64 }, (_, i) => supplied(width, i)).find(id => groupToken(id) < width)!;
  expect(remote).toBeDefined();
  expect(get(supplied(width - 1))).toBeNull();
  for (const index of [false, true]) expect(() => get(remote, index)).toThrow(/Static range refused/);
  const refused = {
    get: (db: MutationCtx["db"]) => db.get(remote),
    insert: (db: MutationCtx["db"]) => db.insert("items", { ...data, parent }, { id: remote }),
    parent: (db: MutationCtx["db"]) => db.insert("parts", { ...data, item: remote }),
    delete: (db: MutationCtx["db"]) => db.delete(remote),
  };
  for (const [name, attempt] of Object.entries(refused)) {
    let caught: unknown;
    expect(() => run(db => {
      db.insert("items", { ...data, parent }, { id: supplied(1) });
      try { attempt(db); } catch (error) { caught = error; }
    }), name).toThrow(/Static range refused/);
    expect(String(caught), name).toMatch(/Static range refused/);
    expect(driver.exec("SELECT _id FROM items").rows).toEqual([]);
    expect(driver.exec("SELECT id FROM _ember_range_forwards").rows).toEqual([]);
  }
});

test("an orphan can move its subtree locally and cascade, while a remote move rolls back", () => {
  const { run, parent, driver, reopen, get } = fixture(0);
  const remote = fixture(width).parent;
  const { item, part, next } = run(db => {
    const item = db.insert("items", { ...data, parent });
    db.delete(parent);
    const part = db.insert("parts", { ...data, item });
    const next = db.insert("parents", data);
    return { item, part, next };
  });
  const before = groupToken(parent), after = groupToken(next);
  expect(before).not.toBe(after);
  expect(initialLocator(part, "child")).toBe(before);
  let caught: unknown;
  expect(() => run(db => {
    db.delete(next);
    try { db.patch(item, { parent: remote }); } catch (error) { caught = error; }
  })).toThrow(/Static range refused/);
  expect(String(caught)).toMatch(/Static range refused/);
  reopen();
  expect(get(item)).toMatchObject({ parent });
  expect(get(next)).toMatchObject(data);
  run(db => {
    expect(db.get(part)).toMatchObject({ item });
    db.patch(item, { parent: next });
    expect(db.get(part)).toMatchObject({ item });
  });
  reopen();
  expect(get(item)).toMatchObject({ parent: next });
  expect(childPlacement(driver, "parts", part, before, "locator")).toEqual({ kind: "forward", token: after });
  run(db => db.delete(item));
  reopen();
  expect(get(part)).toBeNull();
  expect(childPlacement(driver, "parts", part, after, "forward")).toEqual({ kind: "deleted" });
});

test("a contradictory forward cannot prove a miss, even for a deleted child", () => {
  const { run, parent, driver, get } = fixture(0);
  const locator = groupToken(parent) === 0 ? 1 : 0;
  const id = supplied(locator);
  run(db => db.insert("items", { ...data, parent }, { id }));
  driver.exec("UPDATE _ember_range_forwards SET deleted = 1");
  expect(() => get(id)).toThrow(/refused child placement/);
  driver.exec("UPDATE _ember_range_forwards SET deleted = 0");
  run(db => db.delete(id));
  expect(get(id)).toBeNull();
  driver.exec("UPDATE _ember_range_forwards SET assigned = ?", width);
  expect(() => get(id)).toThrow(/refused nonlocal id/);
  expect(() => run(db => db.insert("items", { ...data, parent }, { id }))).toThrow(/refused nonlocal id/);
  driver.exec("UPDATE _ember_range_forwards SET deleted = 0");
  expect(() => get(id)).toThrow(/refused child placement/);
});

test("the stored parent and all descendants must agree with local placement before reassignment", () => {
  const { run, parent, driver, get } = fixture(0);
  const { item, next } = run(db => {
    const item = db.insert("items", { ...data, parent });
    db.insert("parts", { ...data, item });
    db.delete(parent);
    return { item, next: db.insert("parents", data) };
  });
  const attach = () => run(db => db.patch(item, { parent: next }));
  for (const wrong of [(groupToken(next) + 1) % width, width]) {
    driver.exec("UPDATE parents SET _token = ?", wrong);
    expect(attach).toThrow(/refused child placement/);
    expect(get(item)).toMatchObject({ parent });
  }
  driver.exec("UPDATE parents SET _token = ?", groupToken(next));
  driver.exec("UPDATE parts SET _token = ?", width);
  expect(attach).toThrow(/refused child placement/);
  expect(get(item)).toMatchObject({ parent });
  expect(driver.exec("SELECT id FROM _ember_range_forwards").rows).toEqual([]);
});

test.each([false, true])("a generated child cannot overwrite a remote tombstone (builder %s)", builder => {
  // Two independent disks with the same deterministic stream yield the same candidate.
  const insert = ({ run, parent }: ReturnType<typeof fixture>) =>
    run(db => db.insert("items", builder ? () => ({ ...data, parent }) : { ...data, parent }));
  const id = insert(fixture(0));
  const disk = fixture(0);
  disk.driver.exec("INSERT INTO _ember_range_forwards VALUES ('items', ?, ?, 1)", id, width);
  expect(() => insert(disk)).toThrow(/refused nonlocal id/);
  expect(disk.driver.exec("SELECT id, assigned, deleted FROM _ember_range_forwards").rows)
    .toEqual([{ id, assigned: width, deleted: 1 }]);
  expect(disk.driver.exec("SELECT _id FROM items").rows).toEqual([]);
});
