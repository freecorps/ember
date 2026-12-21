// `ctx.meta.getTransactionMetrics()` and the bytes limits (#236): each counter against a count made independently of
// the engine's accounting (the stored bytes summed by SQLite, `valueSize` for the documents written, the calls made),
// nested calls and triggers sharing the outer budget, and `TooManyBytesRead` / `TooManyBytesWritten` at the project's
// and at a function's limits.
import { valueSize } from "@freecorps/ember-values";
import { describe, expect, test } from "vitest";
import {
  DEFAULT_LIMITS,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  runLocalQuery,
  v,
  type EmberError,
  type MutationCtx,
  type QueryCtx,
  type TransactionMetrics,
} from "../src/index.ts";
import { fresh, schema, withUser } from "./fixtures.ts";

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as EmberError).code ?? (e as Error).message;
  }
  return "no error";
};

type Shard = ReturnType<typeof fresh>;

/**
 * The bytes of documents `ids` as stored, summed by SQLite over the data columns (every column but `_rowid`, the index
 * keys and the legacy flag): a TEXT its length (the fixtures' text is ASCII or in the BMP, where SQLite's character
 * count is the UTF-16 length), a BLOB its length, NULL 0, a number 8.
 */
function storedBytes(s: Shard, table: string, ids: readonly string[]): number {
  const columns = (s.sql(`PRAGMA table_info("${table}")`) as Array<{ name: string }>).map((c) => c.name).filter((c) => c !== "_rowid" && c !== "_legacy" && !c.startsWith("_k_"));
  const size = columns.map((c) => `CASE typeof("${c}") WHEN 'text' THEN length("${c}") WHEN 'blob' THEN length("${c}") WHEN 'null' THEN 0 ELSE 8 END`).join(" + ");
  let n = 0;
  for (const id of ids) n += Number((s.sql(`SELECT ${size} AS n FROM "${table}" WHERE "_id" = ?`, id)[0] as { n: number }).n);
  return n;
}

const ids = (s: Shard, where = "1", ...params: unknown[]) => (s.sql(`SELECT "_id" AS id FROM "messages" WHERE ${where} ORDER BY "_rowid"`, ...params) as Array<{ id: string }>).map((r) => r.id);

function seeded(n: number, opts: Parameters<typeof fresh>[0] = {}) {
  const s = fresh(opts);
  const author = withUser(s);
  s.tx((db) => {
    for (let i = 0; i < n; i++) db.insert("messages", { channel: i % 2 ? "odd" : "even", author, body: `message ${i} ação`, likes: i, ...(i % 5 ? {} : { meta: { edited: true, tags: ["a", "b"] } }) });
  });
  return { s, author };
}

const runQ = (s: Shard, fn: (ctx: QueryCtx) => unknown) => s.engine.runQuery(queryGeneric({ handler: fn as never }) as never);
const runM = (s: Shard, fn: (ctx: MutationCtx) => unknown) => s.engine.runMutation(mutationGeneric({ handler: fn as never }) as never);

describe("ctx.meta.getTransactionMetrics()", () => {
  test("Convex's fields (plus rowsRead, rowsWritten), synchronous, each { used, remaining } against the effective limits", () => {
    const { s } = seeded(4);
    const m = runQ(s, (ctx) => ctx.meta.getTransactionMetrics()).value as TransactionMetrics;
    expect(Object.keys(m)).toEqual(["bytesRead", "bytesWritten", "databaseQueries", "documentsRead", "documentsWritten", "functionsScheduled", "scheduledFunctionArgsBytes", "rowsRead", "rowsWritten"]);
    expect(m.bytesRead).toEqual({ used: 0, remaining: DEFAULT_LIMITS.bytesRead });
    expect(m.bytesWritten).toEqual({ used: 0, remaining: DEFAULT_LIMITS.bytesWritten });
    expect(m.documentsRead).toEqual({ used: 0, remaining: DEFAULT_LIMITS.documentsRead });
    // What Ember does not limit has a defined remaining, never reached.
    for (const k of ["databaseQueries", "documentsWritten", "functionsScheduled", "scheduledFunctionArgsBytes"] as const) expect(m[k]).toEqual({ used: 0, remaining: Infinity });
    // A function's own limits are its effective limits.
    const tight = queryGeneric({ limits: { bytesRead: 1000, documentsRead: 50 }, handler: (ctx: QueryCtx) => ctx.meta.getTransactionMetrics() });
    const t = s.engine.runQuery(tight as never).value as TransactionMetrics;
    expect(t.bytesRead.remaining).toBe(1000);
    expect(t.documentsRead.remaining).toBe(50);
  });

  test("read mid-function: used grows and remaining shrinks as the function reads; a fresh object each call", () => {
    const { s } = seeded(6);
    const [first, second] = ids(s);
    const out = runQ(s, (ctx) => {
      const before = ctx.meta.getTransactionMetrics();
      ctx.db.get(first as never);
      const after = ctx.meta.getTransactionMetrics();
      ctx.db.get(second as never);
      return { before, after, again: ctx.meta.getTransactionMetrics(), same: before === after };
    }).value as { before: TransactionMetrics; after: TransactionMetrics; again: TransactionMetrics; same: boolean };
    const one = storedBytes(s, "messages", [first!]);
    expect(out.before.bytesRead.used).toBe(0);
    expect(out.after.bytesRead).toEqual({ used: one, remaining: DEFAULT_LIMITS.bytesRead - one });
    expect(out.again.bytesRead.used).toBe(one + storedBytes(s, "messages", [second!]));
    expect(out.again.databaseQueries.used).toBe(2);
    expect(out.again.documentsRead.used).toBe(2);
    expect(out.same).toBe(false);
  });
});

describe("each counter against an independent count", () => {
  test("reads by id: one query per db.get, the stored bytes of each document found, a missing id reads nothing", () => {
    const { s } = seeded(5);
    const [a, b] = ids(s);
    const missing = a!.replace(/.$/, (c) => (c === "a" ? "b" : "a"));
    const u = runQ(s, (ctx) => [ctx.db.get(a as never), ctx.db.get(b as never), ctx.db.get(a as never), ctx.db.get(missing as never)]).usage!;
    expect(u).toMatchObject({ databaseQueries: 4, documentsRead: 3, bytesRead: 2 * storedBytes(s, "messages", [a!]) + storedBytes(s, "messages", [b!]) });
    // In a mutation (rows kept in the read cache: the second get reads the cache) the same.
    const m = runM(s, (ctx) => [ctx.db.get(a as never), ctx.db.get(a as never)]).usage!;
    expect(m).toMatchObject({ databaseQueries: 2, documentsRead: 2, bytesRead: 2 * storedBytes(s, "messages", [a!]), documentsWritten: 0, bytesWritten: 0 });
  });

  test("index scans: the bytes of the documents returned, one query per db.query", () => {
    const { s } = seeded(20);
    const odd = ids(s, `"channel" = 'odd'`);
    const u = runQ(s, (ctx) => ctx.db.query("messages").withIndex("by_channel", (q) => q.eq("channel", "odd")).collect()).usage!;
    expect(u).toMatchObject({ databaseQueries: 1, documentsRead: 10, bytesRead: storedBytes(s, "messages", odd) });
    const take = runQ(s, (ctx) => [ctx.db.query("messages").take(3), ctx.db.query("messages").order("desc").first()]).usage!;
    const all = ids(s);
    expect(take).toMatchObject({ databaseQueries: 2, documentsRead: 4, bytesRead: storedBytes(s, "messages", [...all.slice(0, 3), all.at(-1)!]) });
    const page = runQ(s, (ctx) => ctx.db.query("messages").withIndex("by_channel", (q) => q.eq("channel", "even")).paginate({ numItems: 4, cursor: null })).usage!;
    // paginate reads one document past its page (to know whether it is done): it is read, so it counts.
    expect(page).toMatchObject({ databaseQueries: 1, documentsRead: 5, bytesRead: storedBytes(s, "messages", ids(s, `"channel" = 'even'`).slice(0, 5)) });
  });

  test("filter scans: documentsRead counts every row scanned, bytesRead the documents the .filter() keeps, pushed to SQLite or not", () => {
    for (const filterPushdown of [true, false]) {
      const { s } = seeded(20, { filterPushdown });
      const kept = ids(s, `"likes" >= 15`);
      const q = (ctx: QueryCtx) => ctx.db.query("messages").filter((f) => f.gte(f.field("likes"), 15)).collect();
      expect(runQ(s, q).usage, `pushdown ${filterPushdown}`).toMatchObject({ databaseQueries: 1, documentsRead: 20, bytesRead: storedBytes(s, "messages", kept) });
      // The same in a mutation (object rows, a read cache).
      expect(runM(s, q as never).usage, `pushdown ${filterPushdown}`).toMatchObject({ databaseQueries: 1, documentsRead: 20, bytesRead: storedBytes(s, "messages", kept) });
      const both = runQ(s, (ctx) => ctx.db.query("messages").withIndex("by_channel", (i) => i.eq("channel", "odd")).filter((f) => f.lt(f.field("likes"), 7)).collect()).usage!;
      expect(both).toMatchObject({ documentsRead: 10, bytesRead: storedBytes(s, "messages", ids(s, `"channel" = 'odd' AND "likes" < 7`)) });
    }
  });

  test("search: one query, the bytes of the documents it returns", () => {
    const { s } = seeded(12);
    const r = runQ(s, (ctx: any) => ctx.db.query("messages").withSearchIndex("search_body", (q: any) => q.search("body", "message").eq("channel", "odd")).collect());
    const got = (r.value as Array<{ _id: string }>).map((d) => d._id);
    expect(got.length).toBe(6);
    expect(r.usage).toMatchObject({ databaseQueries: 1, documentsRead: 6, bytesRead: storedBytes(s, "messages", got) });
  });

  test("db.sql: one query per statement, the bytes of the rows it returns", () => {
    const { s } = seeded(8);
    const rows = s.sql(`SELECT "channel", "likes", "body" FROM "messages" WHERE "likes" > 2`) as Array<{ channel: string; likes: number; body: string }>;
    const expected = rows.reduce((n, r) => n + r.channel.length + 8 + r.body.length, 0);
    const u = runQ(s, (ctx) => [ctx.db.sql`SELECT channel, likes, body FROM messages WHERE likes > ${2}`, ctx.db.sql`SELECT count(*) AS n FROM messages`]).usage!;
    expect(u).toMatchObject({ databaseQueries: 2, documentsRead: 0, bytesRead: expected + 8 });
  });

  test("writes: documents and their encoded size (insert, patch, replace, delete); a write that changes nothing is none", () => {
    const { s, author } = seeded(2);
    const [a, b] = ids(s);
    const one = { channel: "c", author, body: "new body", likes: 1 };
    const two = { channel: "c", author, body: "x".repeat(300), likes: 2, meta: { edited: false, tags: ["t"] } };
    const r = runM(s, (ctx) => {
      ctx.db.insert("messages", one as never);
      const id = ctx.db.insert("messages", two as never);
      ctx.db.patch(a as never, { likes: 99 });
      ctx.db.patch(a as never, { likes: 99 }); // no change: no write
      ctx.db.replace(id, { ...two, body: "short" } as never);
      ctx.db.delete(b as never);
      return ctx.meta.getTransactionMetrics();
    });
    const patched = { ...(s.run((db) => db.get(a as never)).value as Record<string, unknown>) };
    delete patched._id;
    delete patched._creationTime;
    const expected = valueSize(one) + valueSize(two) + valueSize(patched) + valueSize({ ...two, body: "short" });
    expect(r.usage).toMatchObject({ documentsWritten: 5, bytesWritten: expected, databaseQueries: 0 });
    const m = r.value as TransactionMetrics;
    expect(m.documentsWritten.used).toBe(5);
    expect(m.bytesWritten).toEqual({ used: expected, remaining: DEFAULT_LIMITS.bytesWritten - expected });
    // A write's own read of its document counts as a document read (and its bytes), not as a query.
    expect(r.usage!.documentsRead).toBe(4);
  });

  test("db.increment: one document read and written", () => {
    const { s } = seeded(1);
    const [a] = ids(s);
    const before = storedBytes(s, "messages", [a!]);
    const u = runM(s, (ctx) => ctx.db.increment(a as never, "likes", 1)).usage!;
    const after = { ...(s.run((db) => db.get(a as never)).value as Record<string, unknown>) };
    delete after._id;
    delete after._creationTime;
    expect(u).toMatchObject({ databaseQueries: 0, documentsRead: 1, bytesRead: before, documentsWritten: 1, bytesWritten: valueSize(after) });
  });

  test("scheduler.runAfter/runAt: each call, and the encoded size of its arguments", () => {
    const work = mutationGeneric({ args: { n: v.number(), note: v.optional(v.string()) }, handler: () => null });
    const s = fresh({ functions: { "jobs:work": work } });
    const ref = makeFunctionReference<"mutation">("jobs:work");
    const a1 = { n: 1 };
    const a2 = { n: 2, note: "hello there" };
    const r = runM(s, (ctx) => {
      ctx.scheduler.runAfter(0, ref, a1);
      const id = ctx.scheduler.runAt(Date.now() + 1000, ref, a2);
      ctx.scheduler.cancel(id); // cancelled later in the same mutation: still scheduled once
      return ctx.meta.getTransactionMetrics();
    });
    expect(r.usage).toMatchObject({ functionsScheduled: 2, scheduledFunctionArgsBytes: valueSize(a1) + valueSize(a2) });
    expect((r.value as TransactionMetrics).functionsScheduled).toEqual({ used: 2, remaining: Infinity });
  });

  test("triggers spend the mutation's budget: their reads and writes count", () => {
    let seen: TransactionMetrics | undefined;
    const s = fresh({
      triggers: {
        messages: (ctx: MutationCtx, change: { id: string; operation: string }) => {
          if (change.operation !== "insert") return;
          ctx.db.get(change.id as never);
          ctx.db.insert("users", { name: "audit", email: `${change.id}@x`, admin: false });
          seen = ctx.meta.getTransactionMetrics();
        },
      },
    });
    const user = withUser(s);
    const doc = { channel: "c", author: user, body: "hello", likes: 0 };
    const r = runM(s, (ctx) => {
      ctx.db.insert("messages", doc as never);
      return ctx.meta.getTransactionMetrics();
    });
    const [id] = ids(s);
    const audit = (s.sql(`SELECT "name", "email", "admin" FROM "users" WHERE "name" = 'audit'`)[0] as { name: string; email: string; admin: number });
    const written = valueSize(doc) + valueSize({ name: audit.name, email: audit.email, admin: !!audit.admin });
    expect(r.usage).toMatchObject({ documentsWritten: 2, bytesWritten: written, databaseQueries: 1, documentsRead: 1, bytesRead: storedBytes(s, "messages", [id!]) });
    // The trigger and the handler see one transaction.
    expect(seen!.documentsWritten.used).toBe(2);
    expect((r.value as TransactionMetrics).bytesWritten.used).toBe(written);
  });

  test("nested runQuery / runMutation share the outer budget (and see it)", () => {
    const inner = queryGeneric({ handler: (ctx: QueryCtx) => ({ docs: ctx.db.query("messages").collect().length, m: ctx.meta.getTransactionMetrics() }) });
    const write = mutationGeneric({
      args: { author: v.string() },
      handler: (ctx: MutationCtx, { author }: { author: string }) => {
        ctx.db.insert("messages", { channel: "n", author, body: "nested", likes: 1 } as never);
        return ctx.meta.getTransactionMetrics();
      },
    });
    const s = fresh({ functions: { "n:inner": inner, "n:write": write } });
    const author = withUser(s);
    s.tx((db) => {
      for (let i = 0; i < 3; i++) db.insert("messages", { channel: "x", author, body: `b${i}`, likes: i } as never);
    });
    const all = ids(s);
    const outerQ = queryGeneric({
      handler: (ctx: QueryCtx) => {
        ctx.db.get(all[0] as never);
        const r = ctx.runQuery(makeFunctionReference<"query">("n:inner")) as { docs: number; m: TransactionMetrics };
        return { inner: r.m, outer: ctx.meta.getTransactionMetrics() };
      },
    });
    const q = s.engine.runQuery(outerQ as never);
    const out = q.value as { inner: TransactionMetrics; outer: TransactionMetrics };
    const one = storedBytes(s, "messages", [all[0]!]);
    // The nested query saw the outer call's db.get already spent.
    expect(out.inner.databaseQueries.used).toBe(2);
    expect(out.inner.bytesRead.used).toBe(one + storedBytes(s, "messages", all));
    expect(out.outer).toEqual(out.inner);
    expect(q.usage).toMatchObject({ databaseQueries: 2, documentsRead: 4, bytesRead: one + storedBytes(s, "messages", all) });

    const outerM = mutationGeneric({
      handler: (ctx: MutationCtx) => {
        ctx.db.insert("messages", { channel: "o", author, body: "outer", likes: 0 } as never);
        const nested = ctx.runMutation(makeFunctionReference<"mutation">("n:write"), { author }) as TransactionMetrics;
        return { nested, outer: ctx.meta.getTransactionMetrics() };
      },
    });
    const m = s.engine.runMutation(outerM as never);
    const v2 = m.value as { nested: TransactionMetrics; outer: TransactionMetrics };
    const bytes = valueSize({ channel: "o", author, body: "outer", likes: 0 }) + valueSize({ channel: "n", author, body: "nested", likes: 1 });
    expect(v2.nested.documentsWritten.used).toBe(2);
    expect(v2.nested.bytesWritten.used).toBe(bytes);
    expect(m.usage).toMatchObject({ documentsWritten: 2, bytesWritten: bytes });
  });
});

describe("bytes limits", () => {
  test("TooManyBytesRead at the project's limit; the read under it passes", () => {
    const probe = seeded(10);
    const all = ids(probe.s);
    const total = storedBytes(probe.s, "messages", all);
    const { s } = seeded(10, { limits: { bytesRead: total - 1 } });
    expect(code(() => s.run((db) => db.query("messages").collect()))).toBe("TooManyBytesRead");
    expect(code(() => s.run((db) => db.query("messages").take(9)))).toBe("no error");
    // A mutation that read too much writes nothing.
    expect(code(() => s.tx((db) => { db.insert("users", { name: "B", email: "b@x", admin: false }); db.query("messages").collect(); }))).toBe("TooManyBytesRead");
    expect(s.run((db) => db.query("users").collect()).value).toHaveLength(1);
    // db.get and db.sql count too.
    const exact = seeded(1, { limits: { bytesRead: 10 } });
    expect(code(() => exact.s.run((db) => db.get(ids(exact.s)[0] as never)))).toBe("TooManyBytesRead");
    expect(code(() => exact.s.run((db) => db.sql`SELECT body FROM messages`))).toBe("TooManyBytesRead");
  });

  test("TooManyBytesWritten at the project's limit, before the write", () => {
    const { s, author } = seeded(0, { limits: { bytesWritten: 1000 } });
    const doc = (body: string) => ({ channel: "c", author, body, likes: 0 });
    expect(code(() => s.tx((db) => db.insert("messages", doc("x".repeat(2000)) as never)))).toBe("TooManyBytesWritten");
    const small = doc("y".repeat(50));
    expect(5 * valueSize(small)).toBeLessThan(1000);
    expect(code(() => s.tx((db) => { for (let i = 0; i < 5; i++) db.insert("messages", small as never); }))).toBe("no error");
    expect(code(() => s.tx((db) => { for (let i = 0; i < 10; i++) db.insert("messages", small as never); }))).toBe("TooManyBytesWritten");
    // Caught by the handler: the document was not written.
    const r = s.tx((db) => {
      try {
        db.insert("messages", doc("z".repeat(2000)) as never);
      } catch (e) {
        return (e as EmberError).code;
      }
      return "written";
    });
    expect(r.value).toBe("TooManyBytesWritten");
    expect(s.sql(`SELECT count(*) AS n FROM "messages" WHERE "body" LIKE 'z%'`)[0]).toEqual({ n: 0 });
  });

  test("per function: a query's bytesRead and a mutation's bytesWritten override the project's", () => {
    const { s, author } = seeded(10);
    const total = storedBytes(s, "messages", ids(s));
    const tight = queryGeneric({ limits: { bytesRead: total - 1 }, handler: (ctx: QueryCtx) => ctx.db.query("messages").collect().length });
    const wide = queryGeneric({ limits: { bytesRead: total }, handler: (ctx: QueryCtx) => ctx.db.query("messages").collect().length });
    expect(code(() => s.engine.runQuery(tight as never))).toBe("TooManyBytesRead");
    expect(s.engine.runQuery(wide as never).value).toBe(10);
    const small = mutationGeneric({ limits: { bytesWritten: 100 }, handler: (ctx: MutationCtx) => ctx.db.insert("messages", { channel: "c", author, body: "x".repeat(200), likes: 0 } as never) });
    expect(code(() => s.engine.runMutation(small as never))).toBe("TooManyBytesWritten");
    const big = mutationGeneric({ limits: { bytesWritten: 1_000_000 }, handler: (ctx: MutationCtx) => ctx.meta.getTransactionMetrics().bytesWritten.remaining });
    expect(s.engine.runMutation(big as never).value).toBe(1_000_000);
    // A query writes nothing: bytesWritten is not a query's limit.
    expect(() => queryGeneric({ limits: { bytesWritten: 10 } as never, handler: () => 1 })).toThrow(/limits.bytesWritten does not apply here/);
    // Nested calls run under the caller's limits.
    const viaNested = fresh({ limits: { bytesRead: 50 }, functions: { "w:wide": wide } });
    const nested = queryGeneric({ limits: { bytesRead: 10 }, handler: (ctx: QueryCtx) => ctx.runQuery(makeFunctionReference<"query">("w:wide")) });
    const a = withUser(viaNested);
    viaNested.tx((db) => db.insert("messages", { channel: "c", author: a, body: "a fairly long body for the limit", likes: 0 } as never));
    expect(code(() => viaNested.engine.runQuery(nested as never))).toBe("TooManyBytesRead");
  });

  test("the usage of a failed call is not returned, its error code is the limit's", () => {
    const { s } = seeded(3, { limits: { bytesRead: 1 } });
    let err: EmberError | undefined;
    try {
      s.run((db) => db.query("messages").first());
    } catch (e) {
      err = e as EmberError;
    }
    expect(err?.code).toBe("TooManyBytesRead");
    expect(err?.message).toContain("limit 1");
  });
});

describe("offline", () => {
  test("a query run on a client replica has no transaction budget: OfflineUnsupported", () => {
    const fn = queryGeneric({ handler: (ctx: QueryCtx) => ctx.meta.getTransactionMetrics() });
    const reader = { scan: () => [], get: () => null } as never;
    expect(code(() => runLocalQuery(fn as never, {}, { schema, reader }))).toBe("OfflineUnsupported");
  });
});
