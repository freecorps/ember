import { afterEach, expect, test } from "vitest";
import { defineSchema, defineShard, defineTable, makeIdMicros, mutationGeneric, v, type GenericId, type MutationCtx } from "../src/index.ts";
import { RangeCache } from "../src/range-cache.ts";
import { RangePointReader } from "../src/range-point.ts";
import { groupToken } from "../src/groups.ts";
import { childPlacement } from "../src/range-groups.ts";
import { initialLocator, makeRangeChild } from "../src/range-ids.ts";
import { rootRangeEngine } from "../src/range-storage.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const now = () => 1_800_000_000_000;
const root = (n: number) => makeIdMicros("orgs", now() * 1000, () => n) as GenericId<"parents">;
const a = root(0.25), b = root(0.75);
const first = groupToken(a), second = groupToken(b);
const child = makeRangeChild("item", now() * 1000, () => 0.5, second) as GenericId<"items">;
const data = { org: "a" };
const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0)) close(); });

function fixture(onDelete: "none" | "cascade" | "restrict" = "none") {
  const driver = createNodeSqliteDriver();
  clean.push(driver.close);
  const schema = defineSchema({
    shards: { org: defineShard({ key: v.string() }) },
    tables: {
      parents: defineTable({ org: v.string() }, { idPrefix: "orgs" }).shard("org", "org"),
      items: defineTable({ org: v.string(), parent: v.id("parents") }, { idPrefix: "item" })
        .shard("org", "org").within("parents", "parent", { onDelete }),
      parts: defineTable({ org: v.string(), item: v.id("items"), n: v.number() })
        .shard("org", "org").index("by_item_n", ["item", "n"]).within("items", "item"),
      details: defineTable({ org: v.string(), part: v.id("parts") }).shard("org", "org").within("parts", "part"),
    },
  });
  const open = (mode: "create" | "open") => rootRangeEngine({ schema, driver, now }, "org:a", mode);
  let e = open("create");
  const run = <T>(fn: (db: MutationCtx["db"]) => T, limits: { documentsRead?: number } = {}) =>
    e.runMutation(mutationGeneric({ limits, handler: ctx => fn(ctx.db) as never }), {}).value as T;
  const probe = (token: number, source: "locator" | "hint" | "forward") => childPlacement(driver, "items", child, token, source);
  const check = (token: number) => {
    for (const table of ["items", "parts", "details"]) {
      expect(driver.exec(`SELECT DISTINCT _token FROM ${table}`).rows, table).toEqual([{ _token: token }]);
    }
  };
  run(db => {
    db.insert("parents", data, { id: a });
    db.insert("parents", data, { id: b });
    db.insert("items", { ...data, parent: a }, { id: child });
  });
  return { driver, run, probe, check, reopen: () => { e = open("open"); } };
}

test("an optimistic id forwards across restarts and deletes, then becomes direct again", () => {
  const { run, probe, reopen } = fixture();
  expect(first).not.toBe(second);
  const forwarded = { kind: "forward", token: first };
  expect(probe(second, "locator")).toEqual(forwarded);
  expect(probe(first, "forward")).toEqual({ kind: "found", value: child });
  expect(() => run(db => db.insert("items", { ...data, parent: b }, { id: child }))).toThrow(/already exists/);
  run(db => db.delete(child));
  reopen();
  expect(probe(second, "locator")).toEqual(forwarded);
  expect(probe(first, "hint").kind).toBe("unknown");
  expect(probe(first, "forward").kind).toBe("deleted");
  run(db => db.insert("items", { ...data, parent: b }, { id: child }));
  reopen();
  expect(probe(first, "forward").kind).toBe("unknown");
  expect(probe(second, "locator")).toEqual({ kind: "found", value: child });
  run(db => db.delete(child));
  expect(probe(second, "locator").kind).toBe("missing");
});

test("generated children use the stored token, including under a surviving orphan", () => {
  const { run, driver, reopen } = fixture();
  run(db => {
    const direct = db.insert("items", { ...data, parent: b });
    expect(initialLocator(direct, "child")).toBe(second);
    const built = db.insert("items", () => ({ ...data, parent: b }));
    const home = initialLocator(built, "child");
    expect(childPlacement(driver, "items", built, home, "locator")).toEqual(home === second ?
      { kind: "found", value: built } : { kind: "forward", token: second });
    db.delete(a);
  });
  reopen();
  const part = run(db => db.insert("parts", { ...data, item: child, n: 1 }));
  expect(initialLocator(part, "child")).toBe(first);
  expect(driver.exec("SELECT _token FROM parts").rows).toEqual([{ _token: first }]);
});

test.each(["patch", "replace", "reinsert"])("%s reassigns a subtree across index pages without rewriting ids", op => {
  const { run, driver, reopen, check } = fixture();
  const ids = run(db => Array.from({ length: 130 }, () => {
    const part = db.insert("parts", { ...data, item: child, n: 1 });
    db.insert("details", { ...data, part });
    return part;
  }));
  check(first);
  run(db => db.delete(op === "reinsert" ? child : a));
  reopen();
  expect(driver.exec("SELECT DISTINCT _token FROM details").rows).toEqual([{ _token: first }]);
  run(db => {
    const next = { ...data, parent: b };
    if (op === "reinsert") db.insert("items", next, { id: child });
    else if (op === "patch") db.patch(child, { parent: b });
    else db.replace(child, next);
    const extra = db.insert("details", { ...data, part: ids[0] });
    expect(initialLocator(extra, "child")).toBe(second);
  });
  reopen();
  check(second);
  for (const id of ids) {
    expect(childPlacement(driver, "parts", id, first, "locator")).toEqual({ kind: "forward", token: second });
    expect(childPlacement(driver, "parts", id, second, "forward")).toEqual({ kind: "found", value: id });
  }
});

test("a caught failure after a descendant write rolls back the whole reassignment", () => {
  const { run, driver, reopen, check, probe } = fixture();
  run(db => {
    const part = db.insert("parts", { ...data, item: child, n: 1 });
    db.insert("details", { ...data, part });
    db.delete(a);
  });
  driver.exec("CREATE TRIGGER cut BEFORE UPDATE OF _token ON details BEGIN SELECT RAISE(ABORT, 'cut'); END");
  run(db => {
    expect(() => db.patch(child, { parent: b })).toThrow(/cut/);
    expect(db.get(child)).toMatchObject({ parent: a });
  });
  reopen();
  check(first);
  expect(probe(second, "locator")).toEqual({ kind: "forward", token: first });
});

test("restrict keeps the forward live, cascade retains evidence of deletion", () => {
  const restricted = fixture("restrict");
  expect(() => restricted.run(db => db.delete(a))).toThrow(/cannot be deleted/);
  expect(restricted.probe(first, "forward").kind).toBe("found");
  const cascade = fixture("cascade");
  cascade.run(db => db.delete(a));
  cascade.reopen();
  expect(cascade.probe(first, "forward").kind).toBe("deleted");
});

test("a getter cannot invalidate a checked parent or replace a child under a pending write", () => {
  const { run, probe, driver } = fixture();
  run(db => {
    let calls = 0;
    db.insert("parts", { ...data, item: child, n: 3 }, {
      get id() {
        if (++calls === 2) db.delete(child);
        return undefined as never;
      },
    });
    expect(calls).toBe(1);
    db.delete(a);
    for (const op of ["patch", "replace"] as const) {
      const fields = { ...data, get parent() { db.delete(child); return b; } };
      expect(() => db[op](child, fields)).toThrow(/reentrant/i);
      expect(probe(first, "forward").kind).toBe("found");
      expect(driver.exec("SELECT _token FROM parts").rows).toEqual([{ _token: first }]);
    }
  });
});

test("a real forward warms the reader, and an old hint cannot prove a delete or hide reinsertion", async () => {
  const { run, reopen, probe } = fixture();
  const reader = new RangePointReader(new RangeCache(async shard => ({ shard, generation: 1, version: 1,
    entries: [{ lo: 0, hi: 65536, owner: 1, epoch: 1 }] }), () => 0));
  const read = async (value: string | null, path: number[]) => {
    const seen: number[] = [];
    const answer = await reader.read<string>("org:a", { table: "items", id: child, token: second }, async (route, source) => {
      seen.push(route.token);
      return { ok: true, value: probe(route.token, source) };
    });
    expect(answer).toEqual({ ok: true, value });
    expect(seen).toEqual(path);
  };
  await read(child, [second, first]);
  await read(child, [first]);
  run(db => db.delete(child));
  reopen();
  await read(null, [first, second, first]);
  run(db => db.insert("items", { ...data, parent: b }, { id: child }));
  await read(child, [second]); // the failed hint was evicted
  run(db => {
    db.delete(child);
    db.insert("items", { ...data, parent: a }, { id: child });
  });
  await read(child, [second, first]);
  run(db => {
    db.delete(child);
    db.insert("items", { ...data, parent: b }, { id: child });
  });
  await read(child, [first, second]); // no intervening read to evict it
});

test("a read limit reached on the second page rolls back the first page and its forwards", () => {
  const { run, driver, reopen, probe } = fixture();
  run(db => {
    for (let n = 0; n < 80; n++) db.insert("parts", { ...data, item: child, n });
    db.delete(a);
  });
  expect(() => run(db => db.patch(child, { parent: b }), { documentsRead: 70 })).toThrow(/Too many documents read/);
  reopen();
  expect(probe(second, "locator")).toEqual({ kind: "forward", token: first });
  expect(driver.exec("SELECT DISTINCT _token FROM parts").rows).toEqual([{ _token: first }]);
  expect(driver.exec("SELECT tbl FROM _ember_range_forwards").rows).toEqual([{ tbl: "items" }]);
});
