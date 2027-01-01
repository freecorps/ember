// A split handler must never turn a SQL refusal into a successful answer, even inside a savepoint.
import { afterEach, expect, test } from "vitest";
import { answerCopy, createEngine, defineProjection, defineSchema, defineTable, makeFunctionReference, mutationGeneric as mutation, NestedQueryMemo,
  queryGeneric as query, v, type MutationCtx } from "../src/index.ts";
import { RANGE_ENGINE } from "../src/range-sql.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const tables = { notes: defineTable({ text: v.string() }) };
const privateSql = { tables: ["ledger"], ddl: ["CREATE TABLE IF NOT EXISTS ledger (n INTEGER)"] };
const read = makeFunctionReference<"query">("t:read");
const inner = makeFunctionReference<"mutation">("t:inner");
const put = makeFunctionReference<"mutation">("t:put");
const catchIt = (f: () => unknown) => {
  try { f(); } catch (e) {
    // An application can alter the object it caught.
    Object.assign(e as object, { code: "ignored", message: "ignored", data: {} });
  }
};
const close: Array<() => void> = [];
afterEach(() => { for (const f of close.splice(0)) f(); });

function fixture(split = true, ledger = true) {
  const driver = createNodeSqliteDriver();
  close.push(() => driver.close());
  const schema = defineSchema({ tables, ...(ledger ? { privateSql } : {}) });
  let entered = 0;
  const functions = { t: {
    read: query({ handler: (ctx) => ctx.db.sql`SELECT text FROM notes` }),
    values: query({ handler: () => new Proxy({ amount: 42n, bytes: new Uint8Array([42]) }, {}) }),
    deferredRead: query({ handler: (ctx) => ({
      get n() { catchIt(() => ctx.db.sql.id("notes")); return 7; },
    }) }),
    deferredWrite: mutation({ handler: (ctx) => {
      ctx.db.insert("notes", { text: "before" });
      return { get n() { catchIt(() => ctx.db.sql`SELECT text FROM notes`); return 7; } };
    } }),
    typed: query({ handler: (ctx) => {
      catchIt(() => ctx.db.sql(v.object({ text: v.string() }))`SELECT text FROM notes`);
      return "caught";
    } }),
    via: query({ handler: (ctx) => ctx.runQuery(read, {}) }),
    gated: query({
      authorize: (ctx) => catchIt(() => ctx.db.sql`SELECT text FROM notes`),
      handler: () => "allowed",
    }),
    inner: mutation({ handler: (ctx) => ctx.sql.exec("INSERT INTO ledger VALUES (1)") }),
    conditional: mutation({ handler: (ctx) => {
      if (ctx.random() > 0.73) catchIt(() => ctx.sql.exec("SELECT 1"));
      ctx.db.insert("notes", { text: "conditional" });
    } }),
    put: mutation({ handler: (ctx) => ctx.db.insert("notes", { text: "saved" }) }),
    attempt: mutation({
      args: { how: v.string() },
      handler: (ctx, { how }) => {
        ctx.db.insert("notes", { text: "before" });
        ctx.scheduler.runAfter(1, put, {});
        catchIt(() => {
          switch (how) {
            case "tag": return ctx.db.sql`SELECT text FROM notes`;
            case "private": return ctx.sql.exec("INSERT INTO ledger VALUES (1)");
            case "savepoint": return ctx.sql.transaction(() => { entered++; });
            case "query": return ctx.runQuery(read, {});
            case "mutation": return ctx.runMutation(inner, {});
            case "trigger": return ctx.db.insert("notes", { text: "trigger" });
            case "invalid": return ctx.db.sql`DELETE FROM notes`;
          }
        });
        return ctx.db.insert("notes", { text: "after" });
      },
    }),
  } };
  const options = {
    schema, driver, functions, random: () => 0, ...(split ? { [RANGE_ENGINE]: true as const } : {}),
    triggers: { notes: (ctx: MutationCtx, change: { newDoc: { text: string } | null }) => {
      if (change.newDoc?.text === "trigger") ctx.sql.exec("INSERT INTO ledger VALUES (2)");
    } },
  };
  const engine = createEngine(options);
  engine.migrate();
  const rows = () => driver.exec("SELECT text FROM notes ORDER BY text").rows.map((row) => row.text);
  const ledgers = () => driver.exec("SELECT name FROM sqlite_master WHERE name = 'ledger'").rows.length;
  return { engine, rows, ledgers, entered: () => entered, driver };
}

const refusal = (operation: string) => expect.objectContaining({ code: "SplitSql", data: { operation } });

test.each([
  ["tag", "ctx.db.sql"], ["invalid", "ctx.db.sql"], ["private", "ctx.sql.exec"],
  ["savepoint", "ctx.sql.transaction"], ["query", "ctx.db.sql"], ["mutation", "ctx.sql.exec"], ["trigger", "ctx.sql.exec"],
])("caught %s refuses the entire item and leaves other batch items alone", (how, operation) => {
  const { engine, rows, entered } = fixture();
  expect(() => engine.runMutation("t:attempt", { how })).toThrow(refusal(operation));
  expect(rows()).toEqual([]);
  const good = { name: "t:put", args: {}, ctx: { identity: null } };
  const bad = { ...good, name: "t:attempt", args: { how } };
  const results = engine.commitMutationBatch([good, bad, good], (r) => r);
  expect(results).toMatchObject([
    { ok: true, scheduled: [] }, { ok: false, error: { code: "SplitSql", data: { operation } } }, { ok: true, scheduled: [] },
  ]);
  expect(rows()).toEqual(["saved", "saved"]);
  expect(entered()).toBe(0);
});

test("SQL never reaches a range's driver, including a typed tag or an authorize phase", () => {
  const { engine, driver } = fixture();
  const before = driver.statements;
  for (const name of ["t:read", "t:typed", "t:gated"])
    expect(() => engine.runQuery(name)).toThrow(refusal("ctx.db.sql"));
  expect(() => engine.runQuery("t:gated", {}, undefined, { phase: "authorize" })).toThrow(refusal("ctx.db.sql"));
  expect(driver.statements).toBe(before);
});

test("an unsplit nested answer cannot hide a SQL call on a range", () => {
  const memo = new NestedQueryMemo();
  const options = { nested: memo, identity: { read: false } };
  const plain = fixture(false);
  expect(plain.engine.runQuery("t:via", {}, undefined, options).value).toEqual([]);
  expect(memo.entries.size).toBe(1);
  expect(() => fixture().engine.runQuery("t:via", {}, undefined, options)).toThrow(refusal("ctx.db.sql"));
  expect(memo.hits).toBe(0);
});

test("range migration creates no private ledger, regardless of schema declarations", () => {
  for (const declared of [true, false]) {
    const range = fixture(true, declared);
    expect(range.ledgers()).toBe(0);
    expect(() => range.engine.runMutation("t:inner")).toThrow(refusal("ctx.sql.exec"));
  }
  const plain = fixture(false);
  expect(plain.ledgers()).toBe(1);
  plain.engine.runMutation("t:inner");
  expect(plain.driver.exec("SELECT n FROM ledger").rows).toEqual([{ n: 1 }]);
  expect(() => fixture(false, false).engine.runMutation("t:inner")).toThrow(expect.objectContaining({ code: "PrivateSql" }));
});

test("a projection cannot substitute a value after a caught SQL refusal", () => {
  const { engine } = fixture();
  const projection = defineProjection("summary", {
    from: ["notes"], shard: "org", version: 1, value: v.object({ count: v.number() }), orderBy: [],
    map: ({ db }) => {
      catchIt(() => db.sql`SELECT count(*) FROM notes`);
      return { count: 0 };
    },
  });
  expect(() => engine.runProjection(projection)).toThrow(refusal("ctx.db.sql"));
});

test("the harness cannot keep a range ctx past admission", () => {
  const opts = { lateCtx: () => true };
  expect(fixture().engine.runMutation("t:put", {}, undefined, opts).lateChanges).toBeUndefined();
  expect(fixture(false).engine.runMutation("t:put", {}, undefined, opts).lateChanges).toBeTypeOf("function");
});

test("reading an answer cannot defer SQL until after a mutation's last check", async () => {
  const { engine, rows, driver } = fixture();
  const answer = (v: unknown) => answerCopy(v).value;
  expect(() => engine.runMutation("t:deferredWrite", {}, undefined, { answer })).toThrow(refusal("ctx.db.sql"));
  const item = { name: "t:deferredWrite", args: {}, ctx: { identity: null } };
  expect(engine.commitMutationBatch([item], (r) => r, { answer })).toMatchObject([{ ok: false, error: { code: "SplitSql" } }]);
  expect(rows()).toEqual([]);
  driver.exec("BEGIN");
  try {
    await expect(engine.runMutationHeld("t:deferredWrite")).rejects.toMatchObject({ code: "SplitSql" });
  } finally {
    driver.exec("ROLLBACK");
  }
  expect(rows()).toEqual([]);
});

test("reading a query answer cannot defer SQL until after its last check", () => {
  const { engine } = fixture();
  expect(() => engine.runQuery("t:deferredRead")).toThrow(refusal("ctx.db.sql"));
});

test("reading a projection answer cannot defer SQL until after its last check", () => {
  const { engine } = fixture();
  const projection = defineProjection("summary", {
    from: ["notes"], shard: "org", version: 1, value: v.object({ count: v.number() }), orderBy: [],
    map: ({ db }) => ({ get count() { catchIt(() => db.sql`SELECT count(*) FROM notes`); return 0; } }),
  });
  expect(() => engine.runProjection(projection)).toThrow(refusal("ctx.db.sql"));
});

test.each(["run", "commit"])("%s cannot retry a refused item with a fresh random stream", (how) => {
  const { engine, rows } = fixture();
  const good = { name: "t:put", args: {}, ctx: { identity: null } };
  // The first stream enters the SQL branch. The second would skip it.
  const items = [{ ...good, name: "t:conditional" }, good];
  const results = how === "run" ? engine.runMutationBatch(items) : engine.commitMutationBatch(items, (r) => r);
  expect(results).toMatchObject([{ ok: false, error: { code: "SplitSql" } }, { ok: true }]);
  expect(rows()).toEqual(["saved"]);
});

test("a range can still return encodable objects that structuredClone refuses", () => {
  const { engine } = fixture();
  expect(engine.runQuery("t:values").value).toEqual({ amount: 42n, bytes: new Uint8Array([42]) });
});
