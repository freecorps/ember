import { afterEach, expect, test } from "vitest";
import { defineSchema, defineShard, defineTable, fromAuth, makeFunctionReference, makeIdMicros,
  mutationGeneric as mutation, queryGeneric as query, v, type GenericId, type MutationCtx } from "../src/index.ts";
import { groupToken } from "../src/groups.ts";
import { rootRangeEngine } from "../src/range-storage.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const now = () => 1_800_000_000_000;
const org = "a", shard = "org:a";
const id = (n: number) => makeIdMicros("item", now() * 1000, () => n) as GenericId<"items">;
const [local, remote] = [id(0.25), id(0.75)].sort((a, b) => groupToken(a) - groupToken(b)) as [GenericId<"items">, GenericId<"items">];
const interval = { lo: 0, hi: groupToken(remote), draws: 256 };
const fields = { org, n: 0 };
const shards = { org: defineShard({ key: v.string() }) };
const items = defineTable({ org: v.string(), n: v.number() }, { idPrefix: "item" })
  .shard("org", "org").index("by_n", ["n"]).aggregate("total", { by: [], count: true });
const schema = defineSchema({ shards, tables: { items } });
const nested = makeFunctionReference<"mutation">("t:nested");
const ignore = (run: () => unknown) => {
  try { run(); } catch (e) { (e as Error).message = "caught"; }
};
const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0)) close(); });

function fixture(bounds = interval) {
  const driver = createNodeSqliteDriver();
  clean.push(driver.close);
  const functions = { t: {
    nested: mutation({ handler: ({ db }) => db.delete(remote) }),
    inc: mutation({ handler: ({ db }) => db.increment(local, "n", 1) }),
    caught: mutation({ handler: ctx => {
      ctx.db.increment(local, "n", 1);
      ignore(() => ctx.runMutation(nested, {}));
      return "claimed";
    } }),
  } };
  const options = { driver, schema, functions, now, random: () => 0.25,
    triggers: { items: (ctx: MutationCtx, change: { newDoc: { n: number } | null }) => {
      if (change.newDoc?.n === 42) ignore(() => ctx.db.get(remote));
    } } };
  const e = rootRangeEngine(options, shard, "create", bounds);
  const write = (fn: (ctx: MutationCtx) => unknown) => e.runMutation(mutation({ handler: ctx => fn(ctx) as never }), {}).value;
  const rows = () => driver.exec("SELECT _id, n FROM items").rows;
  return { e, write, rows, driver, options };
}

test("a local miss and a remote point at the exclusive boundary differ before SQLite, including by_id", () => {
  const { e, write, options, driver } = fixture();
  const get = (key: typeof local) => e.runQuery(query({ handler: ({ db }) => db.get(key) })).value;
  expect(get(local)).toBeNull();
  const statements = driver.statements;
  expect(() => get(remote)).toThrow(/nonlocal id/);
  expect(driver.statements).toBe(statements);
  write(({ db }) => db.insert("items", fields, { id: local }));
  expect(get(local)).toMatchObject({ _id: local });
  const byId = (key: typeof local) => e.runQuery(query({ handler: ({ db }) =>
    db.query("items").withIndex("by_id", q => q.eq("_id", key)).unique() })).value;
  expect(byId(local)).toMatchObject({ _id: local });
  expect(() => byId(remote)).toThrow(/nonlocal id/);
  expect(() => rootRangeEngine(options, shard, "open")).toThrow(/does not match/);
  expect(() => rootRangeEngine(options, shard, "open", { ...interval, hi: interval.hi + 1 })).toThrow(/does not match/);
  expect(rootRangeEngine(options, shard, "open", interval).runMutation("t:inc").value).toBe(1);
});

test.each(["get", "insert", "patch", "replace", "increment", "delete", "scan", "aggregate", "storage", "scheduler", "trigger", "answer"])(
  "a caught %s refusal invalidates the whole mutation", how => {
    const { write, rows } = fixture();
    expect(() => write(ctx => {
      const { db } = ctx;
      db.insert("items", fields, { id: local });
      ignore(() => {
        switch (how) {
          case "get": return db.get(remote);
          case "insert": return db.insert("items", fields, { id: remote });
          case "patch": return db.patch(remote, { n: 1 });
          case "replace": return db.replace(remote, fields);
          case "increment": return db.increment(remote, "n", 1);
          case "delete": return db.delete(remote);
          case "scan": return db.query("items").withIndex("by_n").collect();
          case "aggregate": return db.aggregate("items", "total" as never);
          case "storage": return ctx.storage.getMetadata("f");
          case "scheduler": return ctx.scheduler.list();
          case "trigger": return db.patch(local, { n: 42 });
        }
      });
      db.increment(local, "n", 1);
      if (how === "answer") return { get n() { ignore(() => db.get(remote)); return 1; } };
      return 1;
    })).toThrow(/Static range refused/);
    expect(rows()).toEqual([]);
  });

test("a nested refusal survives savepoint rollback and stays isolated from both batch neighbours", () => {
  const { e, write, rows } = fixture();
  write(({ db }) => db.insert("items", fields, { id: local }));
  const good = { name: "t:inc", args: {}, ctx: { identity: null } };
  const bad = { ...good, name: "t:caught" };
  expect(e.commitMutationBatch([good, bad, good], r => r)).toMatchObject([{ ok: true }, { ok: false }, { ok: true }]);
  expect(rows()).toEqual([{ _id: local, n: 2 }]);
});

test("generated roots fit the interval and a caught draw exhaustion rolls back earlier writes", () => {
  const ordinary = fixture();
  const ids = ordinary.write(({ db }) => Array.from({ length: 16 }, () => db.insert("items", fields))) as string[];
  expect(ids).toHaveLength(16);
  for (const key of ids) expect(groupToken(key)).toBeLessThan(interval.hi);
  const { write, rows } = fixture({ lo: 0, hi: 65536, draws: 1 });
  expect(() => write(({ db }) => {
    db.insert("items", fields);
    ignore(() => db.insert("items", fields));
  })).toThrow(/draw budget/);
  expect(rows()).toEqual([]);
});

test("a static point layout cannot open the single-owner forwarding path", () => {
  const { options } = fixture();
  const parts = defineTable({ org: v.string(), parent: v.id("items") }).shard("org", "org").within("items", "parent");
  const nestedSchema = defineSchema({ shards, tables: { items, parts } });
  for (const bounds of [interval, { lo: 0, hi: 65536, draws: 8 }])
    expect(() => rootRangeEngine({ ...options, schema: nestedSchema }, shard, "open", bounds)).toThrow(/child placement/);
});

test.each(["patch", "replace"] as const)("a %s getter cannot swap a different id into the selected rowid", op => {
  const { write, rows } = fixture({ lo: 0, hi: 65536, draws: 8 });
  write(({ db }) => {
    db.insert("items", fields, { id: local });
    const value = { org, get n() {
      db.delete(local);
      db.insert("items", fields, { id: remote });
      return 9;
    } };
    expect(() => db[op](local, value)).toThrow(/reentrant/i);
  });
  expect(rows()).toEqual([{ _id: local, n: 0 }]);
});

test("middleware can extend a point context while its services remain unavailable", () => {
  const { e, write, rows } = fixture();
  write(({ db }) => db.insert("items", fields, { id: local }));
  const extend = () => ({ ctx: { key: local } });
  const read = query.use(extend)({ handler: ({ db, key }) => db.get(key) });
  expect(e.runQuery(read).value).toMatchObject({ _id: local });
  const change = mutation.use(extend)({ handler: ({ db, key }) => db.increment(key, "n", 1) });
  expect(e.runMutation(change).value).toBe(1);
  const blocked = mutation.use(extend)({ handler: ({ db, key, scheduler }) => {
    db.increment(key, "n", 1);
    ignore(() => scheduler.list());
  } });
  expect(() => e.runMutation(blocked)).toThrow(/refused service/);
  expect(rows()).toEqual([{ _id: local, n: 1 }]);
});

test("physical occupancy cannot grant operator access to the logical tenant", () => {
  const { e, write } = fixture();
  const read = query({ shard: { org: fromAuth("org", { operator: "platformOperator" }) }, handler: () => 1 });
  const exp = now() / 1000 + 120;
  const identity = { subject: "support", claims: { org: "b", platformOperator: true }, exp, iat: exp - 180 };
  expect(() => e.runQuery(read, {}, { identity })).toThrow(/caller/);
  write(({ db }) => db.insert("items", fields, { id: local }));
  expect(() => e.runQuery(read, {}, { identity })).toThrow(/caller/);
  expect(e.runQuery(read, {}, { identity: { ...identity, claims: { org } } }).value).toBe(1);
});
