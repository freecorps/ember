import { afterEach, describe, expect, test } from "vitest";
import { createEngine, defineSchema, defineTable, defineTriggers, mutationGeneric, queryGeneric, v, type EmberError } from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

// #518: a ctx used after its function ended (an async handler's code after `await`, a timer). Its transaction is over:
// what it wrote would be stored by itself, with no version and no change record.

const schema = defineSchema({
  tables: {
    notes: defineTable({ text: v.string(), image: v.optional(v.file()) }).index("by_text", ["text"]),
    log: defineTable({ text: v.string() }),
  },
  privateSql: { tables: ["ledger"], ddl: ["create table if not exists ledger (k text primary key)"] },
});

type Late = (ctx: any, id: string) => unknown;
/** What each late call answered, in order. */
let answers: string[] = [];
let leaked: any;
afterEach(() => {
  answers = [];
  leaked = undefined;
});
const attempt = (fn: () => unknown) => {
  try {
    fn();
    answers.push("accepted");
  } catch (e) {
    answers.push((e as EmberError).code ?? String(e));
  }
};
let late: Late = () => undefined;
const insert = (ctx: any, text: string) => ctx.db.insert("notes", { text });

const functions = {
  t: {
    seed: mutationGeneric({ handler: (ctx: any) => insert(ctx, "seed") }),
    texts: queryGeneric({ handler: (ctx: any) => ctx.db.query("notes").collect().map((d: any) => d.text) }),
    job: mutationGeneric({ handler: (ctx: any) => void insert(ctx, "job") }),
    // Refused: it returns a Promise.
    refused: mutationGeneric({
      args: { id: v.optional(v.string()) },
      handler: (async (ctx: any, a: any) => {
        insert(ctx, "before");
        ctx.db.get(a.id); // in the transaction's row cache: a late `get` of it runs no SQL
        await null;
        attempt(() => late(ctx, a.id));
      }) as any,
    }),
    // Accepted, with a promise left behind.
    floating: mutationGeneric({
      args: { id: v.optional(v.string()) },
      handler: (ctx: any, a: any) => {
        insert(ctx, "kept");
        void Promise.resolve().then(() => attempt(() => late(ctx, a.id)));
      },
    }),
    throws: mutationGeneric({
      handler: (ctx: any) => {
        leaked = ctx;
        throw new Error("no");
      },
    }),
    // The callee is refused, its caller goes on.
    outer: mutationGeneric({
      args: { id: v.optional(v.string()) },
      handler: (ctx: any, a: any) => {
        insert(ctx, "outer before");
        attempt(() => ctx.runMutation("t:refused", a));
        insert(ctx, "outer after");
      },
    }),
    asyncQuery: queryGeneric({
      args: { id: v.optional(v.string()) },
      handler: (async (ctx: any, a: any) => {
        await null;
        attempt(() => late(ctx, a.id));
      }) as any,
    }),
    fires: mutationGeneric({ handler: (ctx: any) => void ctx.db.insert("log", { text: "x" }) }),
  },
};

function shard() {
  const driver = createNodeSqliteDriver();
  const triggers = defineTriggers({ log: (ctx: any) => void Promise.resolve().then(() => attempt(() => late(ctx, ""))) } as any);
  const engine = createEngine({ schema, driver, functions, triggers: triggers as any, shardName: () => "org:a" } as any);
  engine.migrate();
  const id = engine.runMutation("t:seed").value as string;
  // Every table, so that a late write of any kind shows.
  const dump = () =>
    JSON.stringify(
      driver
        .exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
        .rows.map((r) => [r.name, driver.exec(`SELECT * FROM "${String(r.name)}"`).rows]),
      (_k, x) => (x instanceof Uint8Array ? [...x] : typeof x === "bigint" ? String(x) : x),
    );
  return { engine, id, dump, texts: () => engine.runQuery("t:texts", {}).value };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

const reads: Record<string, Late> = {
  "db.get": (ctx, id) => ctx.db.get(id),
  "db.query": (ctx) => ctx.db.query("notes").collect(),
  "db.sql": (ctx) => ctx.db.sql`SELECT text FROM notes`,
  "storage.getUrl": (ctx) => ctx.storage.getUrl("file_01J9Z3ABCDEFGHJKMNPQRSTVWX"),
  "storage.getMetadata": (ctx) => ctx.storage.getMetadata("file_01J9Z3ABCDEFGHJKMNPQRSTVWX"),
  "scheduler.get": (ctx) => ctx.scheduler.get("job_1"),
  "scheduler.list": (ctx) => ctx.scheduler.list(),
  runQuery: (ctx) => ctx.runQuery("t:texts", {}),
  "blobs.url": (ctx) => ctx.blobs.url({ id: "blob_01J9Z3ABCDEFGHJKMNPQRSTVWX", size: 1 }),
};
const writes: Record<string, Late> = {
  "db.insert": (ctx) => insert(ctx, "late"),
  "db.patch": (ctx, id) => ctx.db.patch(id, { text: "late" }),
  "db.patch that changes nothing": (ctx, id) => ctx.db.patch(id, { text: "seed" }),
  "db.replace": (ctx, id) => ctx.db.replace(id, { text: "late" }),
  "db.delete": (ctx, id) => ctx.db.delete(id),
  "scheduler.runAfter": (ctx) => ctx.scheduler.runAfter(0, "t:job", {}),
  "scheduler.runAt": (ctx) => ctx.scheduler.runAt(0, "t:job", {}),
  "scheduler.cancel": (ctx) => ctx.scheduler.cancel("job_1"),
  "storage.generateUploadUrl": (ctx) => ctx.storage.generateUploadUrl(),
  "storage.delete": (ctx) => ctx.storage.delete("file_01J9Z3ABCDEFGHJKMNPQRSTVWX"),
  "sql.exec": (ctx) => ctx.sql.exec("insert into ledger (k) values ('late')"),
  "sql.transaction": (ctx) => ctx.sql.transaction(() => null),
  authCommands: (ctx) => ctx.authCommands.organization.create({ name: "late", slug: "late" }),
  runMutation: (ctx) => ctx.runMutation("t:job", {}),
  "tokens.mint": (ctx) => ctx.tokens.mint({ purpose: "late", ttlMs: 60_000 }),
};

describe("a mutation's ctx after it ended", () => {
  for (const [name, call] of Object.entries({ ...reads, ...writes })) {
    test(`${name}: refused, nothing stored`, async () => {
      late = call;
      const s = shard();
      const before = s.dump();
      expect(() => s.engine.runMutation("t:refused", { id: s.id })).toThrow(/returned a Promise/);
      await settle();
      expect(s.dump()).toBe(before);

      const r = s.engine.runMutation("t:floating", { id: s.id });
      const kept = s.dump();
      await settle();
      expect(answers).toEqual(["AsyncHandler", "AsyncHandler"]);
      expect(s.dump()).toBe(kept);
      expect(s.texts()).toEqual(["seed", "kept"]);
      expect(r.scheduled).toEqual([]);
      expect(r.cancelled).toEqual([]);
    });
  }

  test("a query built before the end reads nothing after it", async () => {
    const s = shard();
    let q: any;
    late = () => q.collect();
    s.engine.runMutation(mutationGeneric({ handler: (ctx: any) => void ((q = ctx.db.query("notes")), Promise.resolve().then(() => attempt(() => late(ctx, "")))) }) as any);
    await settle();
    expect(answers).toEqual(["AsyncHandler"]);
  });

  test("a by_id query built before the end does not answer from the row cache of a mutation that rolled back", async () => {
    const s = shard();
    let q: any;
    late = () => q.first();
    const run = mutationGeneric({
      handler: (async (ctx: any) => {
        const id = insert(ctx, "rolled back");
        expect(ctx.db.get(id).text).toBe("rolled back");
        q = ctx.db.query("notes").withIndex("by_id", (x: any) => x.eq("_id", id));
        await null;
        attempt(() => late(ctx, id));
      }) as any,
    });
    expect(() => s.engine.runMutation(run as any)).toThrow(/returned a Promise/);
    await settle();
    expect(answers).toEqual(["AsyncHandler"]);
  });

  test("the error names the function that ended: the outermost one", async () => {
    const s = shard();
    const said: string[] = [];
    late = (ctx) => {
      try {
        insert(ctx, "late");
      } catch (e) {
        said.push((e as Error).message);
      }
    };
    s.engine.runMutation("t:outer", { id: s.id });
    s.engine.runMutation("t:fires");
    await settle();
    expect(said).toEqual([expect.stringContaining("after its function, t:outer, ended"), expect.stringContaining("after its function, t:fires, ended")]);
  });

  test("an async onSuccess is refused, and its own late error is no unhandled rejection", async () => {
    const s = shard();
    const unhandled: unknown[] = [];
    const on = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", on);
    try {
      const fn = mutationGeneric.use((() => ({ onSuccess: async (c: any) => (await null, insert(c, "late")) })) as any)({ handler: (ctx: any) => void insert(ctx, "x") });
      expect(() => s.engine.runMutation(fn as any)).toThrow(/onSuccess of queries and mutations must be synchronous/);
      await settle();
      await settle();
    } finally {
      process.off("unhandledRejection", on);
    }
    expect(unhandled).toEqual([]);
    expect(s.texts()).toEqual(["seed"]);
  });

  test("a mutation that threw", () => {
    const s = shard();
    expect(() => s.engine.runMutation("t:throws")).toThrow("no");
    expect(() => insert(leaked, "late")).toThrow(/after its function, t:throws, ended/);
    expect(s.texts()).toEqual(["seed"]);
  });

  test("a nested runMutation with an async handler: its late write is refused, the caller's writes commit", async () => {
    late = writes["db.insert"]!;
    const s = shard();
    const r = s.engine.runMutation("t:outer", { id: s.id });
    await settle();
    // The callee's refusal, then its late insert.
    expect(answers).toEqual(["AsyncHandler", "AsyncHandler"]);
    expect(s.texts()).toEqual(["seed", "outer before", "outer after"]);
    expect(r.changes).toHaveLength(2);
  });

  test("a trigger's ctx", async () => {
    late = writes["db.insert"]!;
    const s = shard();
    s.engine.runMutation("t:fires");
    await settle();
    expect(answers).toEqual(["AsyncHandler"]);
    expect(s.texts()).toEqual(["seed"]);
  });

  test("each mutation of a group commit has its own: the next one is not affected", async () => {
    late = writes["db.insert"]!;
    const s = shard();
    const items = ["t:seed", "t:refused", "t:seed"].map((name) => ({ name, args: name === "t:refused" ? { id: s.id } : {}, ctx: { identity: null } }));
    const out = s.engine.commitMutationBatch(items as any, (r) => r);
    await settle();
    expect(out.map((r) => r.ok)).toEqual([true, false, true]);
    expect(new Set(answers)).toEqual(new Set(["AsyncHandler"]));
    expect(s.texts()).toEqual(["seed", "seed", "seed"]);
  });
});

describe("a query's ctx after it ended", () => {
  for (const [name, call] of Object.entries(reads)) {
    test(`${name}: refused`, async () => {
      late = call;
      const s = shard();
      expect(() => s.engine.runQuery("t:asyncQuery", { id: s.id })).toThrow(/returned a Promise/);
      await settle();
      expect(answers).toEqual(["AsyncHandler"]);
    });
  }

  test("a refused read adds nothing to the read set the run handed over", async () => {
    const s = shard();
    let q: any;
    const calls: Late[] = [(ctx, id) => ctx.db.get(id), (ctx) => ctx.db.sql`SELECT text FROM notes`, () => q.first(), (ctx) => ctx.db.query("notes").collect()];
    late = (ctx, id) => calls.forEach((c) => attempt(() => c(ctx, id)));
    const readSet: unknown[] = [];
    const run = queryGeneric({
      handler: (ctx: any) => {
        q = ctx.db.query("notes").withIndex("by_id", (x: any) => x.eq("_id", s.id));
        void Promise.resolve().then(() => late(ctx, s.id));
        return null;
      },
    });
    s.engine.runQuery(run as any, {}, undefined, { readSet: readSet as any });
    await settle();
    expect(answers).toEqual(["AsyncHandler", "AsyncHandler", "AsyncHandler", "AsyncHandler"]);
    expect(readSet).toEqual([]);
  });
});
