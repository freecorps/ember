// A handler may change what it was given: its `args`, and a document it has written. What the engine or its caller uses
// again must not be that object: a batch that runs again, a memo's key, a subscription, the changes of the commit.
import { describe, expect, test } from "vitest";
import { createEngine, defineSchema, defineTable, defineTriggers, localSchema, makeFunctionReference, mutationGeneric, NestedQueryMemo, overlayReader, queryGeneric, runLocalMutation, runLocalQuery, v, type AuthCtx, type IdentityTrack, type LocalReader, type MutationBatchResult } from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const LIST = { xs: v.array(v.string()) };
const ANON = { identity: null } as AuthCtx;
const engineOf = () => {
  const e = createEngine({
    schema: defineSchema({ rows: defineTable({ of: v.string(), tags: v.optional(v.array(v.string())), box: v.optional(v.object({ in: v.array(v.string()) })), bytes: v.optional(v.bytes()) }).index("by_of", ["of"]) }),
    functions: {
      "m:drain": mutationGeneric({ args: LIST, handler: (ctx: any, a: { xs: string[] }) => { let n = 0; while (a.xs.length) n += ctx.db.insert("rows", { of: a.xs.pop()! }) ? 1 : 0; return n; } }),
      "m:fail": mutationGeneric({ args: LIST, handler: (_, a) => { a.xs.length = 0; throw new Error("no"); } }),
      "m:read": queryGeneric({ args: LIST, handler: (ctx: any, a: { xs: string[] }) => { const out: string[] = []; while (a.xs.length) out.push(...ctx.db.query("rows").withIndex("by_of", (q: any) => q.eq("of", a.xs.pop()!)).collect().map((r: { of: string }) => r.of)); return out; } }),
      "m:gated": queryGeneric({ args: LIST, authorize: (_, a) => void a.xs.pop(), handler: (_, a) => a.xs.splice(0) }),
      "m:nested": queryGeneric({ args: LIST, handler: (ctx, a) => ctx.runQuery(makeFunctionReference<"query">("m:read"), a) }),
      "m:late": mutationGeneric({
        args: { how: v.string() },
        handler: (ctx: any, { how }: { how: string }) => {
          const tags = ["a"], box = { in: ["a"] }, bytes = new Uint8Array([1]);
          const doc = { of: "x", tags, box, bytes };
          const id = how === "insert" ? ctx.db.insert("rows", doc) : how === "built" ? ctx.db.insert("rows", () => doc) : ctx.db.insert("rows", { of: "x" });
          if (how === "patch") ctx.db.patch(id, { tags, box, bytes });
          if (how === "replace") ctx.db.replace(id, doc);
          tags.push("late");
          box.in.push("late");
          bytes[0] = 9;
          return id;
        },
      }),
    },
    driver: createNodeSqliteDriver(),
  });
  e.migrate();
  return e;
};
const rows = (e: ReturnType<typeof engineOf>) => (e.runQuery(queryGeneric({ handler: (ctx: any) => ctx.db.query("rows").collect() }) as never).value as Array<{ of: string }>).map((r) => r.of).sort();

describe("a batch that runs again", () => {
  const items = () => [["m:drain", ["a", "b"]], ["m:fail", ["z"]], ["m:drain", ["c"]]].map(([name, xs]) => ({ name: name as string, args: { xs: [...(xs as string[])] }, ctx: ANON }));
  const answers = (rs: MutationBatchResult[]) => rs.map((r) => (r.ok ? [r.value, r.changes.length] : r.error.message));
  test("commitMutationBatch: each item runs with the arguments it was called with", () => {
    const e = engineOf();
    const batch = items();
    expect(answers(e.commitMutationBatch(batch, (r) => r))).toEqual([[2, 2], "no", [1, 1]]);
    expect(rows(e)).toEqual(["a", "b", "c"]);
    // (Nor are the caller's changed: the shard may run each item again, alone.)
    expect(batch).toEqual(items());
  });
  test("a batch of one: who gave it uses it after", () => {
    const e = engineOf();
    const args = { xs: ["a"] };
    expect(answers(e.runMutationBatch([{ name: "m:drain", args, ctx: ANON }]))).toEqual([[1, 1]]);
    expect(answers(e.commitMutationBatch([{ name: "m:drain", args, ctx: ANON }], (r) => r))).toEqual([[1, 1]]);
    expect(answers(e.runMutationBatch([{ name: "m:fail", args, ctx: ANON }]))).toEqual(["no"]);
    expect(args).toEqual({ xs: ["a"] });
  });
  test("runMutationBatch", () => {
    const e = engineOf();
    expect(answers(e.runMutationBatch(items()))).toEqual([[2, 2], "no", [1, 1]]);
    expect(rows(e)).toEqual(["a", "b", "c"]);
  });
});

describe("a query", () => {
  const seeded = () => {
    const e = engineOf();
    e.runMutation("m:drain", { xs: ["a", "b"] });
    return e;
  };
  test("its result is in the memo under the arguments it was called with", () => {
    const e = seeded();
    const nested = new NestedQueryMemo();
    const run = (name: string, xs: string[]) => {
      const identity: IdentityTrack = { read: false };
      return e.runQuery(name, { xs }, ANON, { identity, touched: new Set(), nested }).value;
    };
    // (The engine keeps top-level results of the functions that queries call.)
    expect(run("m:nested", ["b"])).toEqual(["b"]);
    expect(run("m:read", ["a", "b"])).toEqual(["b", "a"]);
    expect(run("m:nested", [])).toEqual([]);
    const { hits } = nested;
    expect(run("m:nested", ["a", "b"])).toEqual(["b", "a"]);
    expect(nested.hits).toBe(hits + 1);
  });
  test("runs again over the same arguments, as a subscription does, and gives the same", () => {
    const e = seeded();
    const args = { xs: ["a", "b"] };
    for (let i = 0; i < 2; i++) expect(e.runQuery("m:read", args).value).toEqual(["b", "a"]);
    expect(args).toEqual({ xs: ["a", "b"] });
  });
  test("`authorize` and the handler each have their own, in one run and in two phases", () => {
    const e = seeded();
    const args = { xs: ["a", "b"] };
    expect(e.runQuery("m:gated", args).value).toEqual(["a", "b"]);
    e.runQuery("m:gated", args, ANON, { phase: "authorize" });
    expect(e.runQuery("m:gated", args, ANON, { phase: "handler" }).value).toEqual(["a", "b"]);
  });
});

describe("the changes of a commit are what was written", () => {
  test.each(["insert", "built", "patch", "replace"])("%s: not what the handler does with its object after", (how) => {
    const e = engineOf();
    const { changes, value } = e.runMutation("m:late", { how });
    const written = { of: "x", tags: ["a"], box: { in: ["a"] }, bytes: new Uint8Array([1]) };
    expect(changes).toHaveLength(1);
    expect(changes[0]!.after).toMatchObject(written);
    const stored = e.runQuery(queryGeneric({ handler: (ctx: any) => ctx.db.get(value as string) }) as never).value;
    expect(stored).toEqual(changes[0]!.after);
  });
});

describe("a patch of an encrypted document", () => {
  const sealed = defineTable({ box: v.string(), body: v.string() }).e2ee({ mode: "required", scope: { kind: "mailbox", field: "box" }, fields: ["body"] });
  const env = (n: number) => ({ __e2ee: 1, alg: "aes-256-gcm", scope: "mailbox:b1", epoch: 0, wk: new Uint8Array(80).fill(1), wkm: "scope-aes-gcm", iv: new Uint8Array(12).fill(2), ct: new Uint8Array(40).fill(n), kc: new Uint8Array(32).fill(4) });
  test("its envelope in the change is what was written", () => {
    const e = createEngine({ schema: defineSchema({ sealed } as never), driver: createNodeSqliteDriver(), functions: {
      "m:edit": mutationGeneric({ args: {}, handler: (ctx: any) => { const id = ctx.db.insert("sealed", { box: "b1", _e2ee: env(3) }); const _e2ee = env(5); ctx.db.patch(id, { _e2ee }); _e2ee.ct[0] = 9; _e2ee.epoch = 7; return id; } }),
    } });
    e.migrate();
    const { changes, value } = e.runMutation("m:edit", {});
    const after = changes.at(-1)!.after as unknown as { _e2ee: ReturnType<typeof env> };
    expect(after._e2ee).toEqual(env(5));
    expect(e.runQuery(queryGeneric({ handler: (ctx: any) => ctx.db.get(value as string) }) as never).value).toEqual(after);
  });
});

test("each trigger of a write has its own copy of the change", () => {
  const seen: unknown[] = [];
  const spoil = (_: unknown, c: any) => { seen.push(structuredClone(c)); (c.newDoc ?? c.oldDoc).tags.length = 0; if (c.oldDoc) c.oldDoc.of = "spoiled"; c.operation = "none"; };
  const e = createEngine({ schema: defineSchema({ rows: defineTable({ of: v.string(), tags: v.array(v.string()) }) }), triggers: defineTriggers({ rows: [spoil, spoil, spoil] } as never) as never, driver: createNodeSqliteDriver(), functions: {
    "m:go": mutationGeneric({ args: {}, handler: (ctx: any) => { const id = ctx.db.insert("rows", { of: "x", tags: ["a"] }); ctx.db.patch(id, { of: "y" }); ctx.db.delete(id); return id; } }),
    "m:keep": mutationGeneric({ args: {}, handler: (ctx: any) => { const id = ctx.db.insert("rows", { of: "x", tags: ["a"] }); ctx.db.patch(id, { of: "y" }); return id; } }),
  } });
  e.migrate();
  const { value: id } = e.runMutation("m:go", {});
  const doc = (of: string) => ({ _id: id, _creationTime: expect.any(Number), of, tags: ["a"] });
  const wrote = [{ id, operation: "insert", oldDoc: null, newDoc: doc("x") }, { id, operation: "update", oldDoc: doc("x"), newDoc: doc("y") }, { id, operation: "delete", oldDoc: doc("y"), newDoc: null }];
  expect(seen).toEqual(wrote.flatMap((c) => [c, c, c]));
  // (Nor is what the change log and the subscriptions get what a trigger made of its copy.)
  const kept = e.runMutation("m:keep", {});
  expect(kept.changes.map((c) => [c.before, c.after])).toEqual([[null, { ...doc("y"), _id: kept.value }]]);
});

describe("on a replica (local runs)", () => {
  const rowsSchema = defineSchema({ rows: defineTable({ of: v.string(), tags: v.array(v.string()) }) });
  const empty = { get: () => null, scan: () => [] } as unknown as LocalReader;
  const local = { schema: localSchema(rowsSchema.manifest), reader: overlayReader(empty, localSchema(rowsSchema.manifest)) };

  test("a mutation and a query run again over the same arguments, and what was written stays as it was", () => {
    const args = { xs: ["a", "b"] };
    const add = mutationGeneric({ args: LIST, handler: (ctx: any, a: { xs: string[] }) => { const tags = ["t"]; while (a.xs.length) ctx.db.insert("rows", { of: a.xs.pop()!, tags }); tags.push("late"); } });
    const first = queryGeneric({ args: LIST, handler: (_, a) => a.xs.splice(0) });
    for (let i = 0; i < 2; i++) {
      const { changes } = runLocalMutation(add, args, { ...local, now: 1_000, seed: i });
      expect(changes.map((c) => [c.after!.of, c.after!.tags])).toEqual([["b", ["t"]], ["a", ["t"]]]);
      expect(runLocalQuery(first, args, local).value).toEqual(["a", "b"]);
    }
    const gated = queryGeneric({ args: LIST, authorize: (_, a) => void a.xs.pop(), handler: (_, a) => a.xs.splice(0) });
    expect(runLocalQuery(gated, args, local).value).toEqual(["a", "b"]);
    expect(args).toEqual({ xs: ["a", "b"] });
  });

  test("what a mutation reads is its own: by id, by a query; and so are a job's arguments", () => {
    const add = mutationGeneric({
      args: {},
      handler: (ctx: any) => {
        const id = ctx.db.insert("rows", { of: "a", tags: ["a"] });
        ctx.db.get(id).tags.push("late");
        ctx.db.query("rows").first().tags.push("later");
        ctx.db.query("rows").collect()[0].of = "z";
        const job = { xs: ["a"] };
        ctx.scheduler.runAfter(0, "m:drain", job);
        ctx.scheduler.runAt(5_000, "m:drain", job);
        job.xs.length = 0;
        return ctx.db.get(id);
      },
    });
    const { value, changes, jobs } = runLocalMutation(add, {}, { ...local, reader: overlayReader(empty, localSchema(rowsSchema.manifest)), now: 1_000, seed: 1 });
    expect(value).toMatchObject({ of: "a", tags: ["a"] });
    expect(changes.map((c) => c.after)).toMatchObject([{ of: "a", tags: ["a"] }]);
    expect(jobs.map((j) => j.args)).toEqual([{ xs: ["a"] }, { xs: ["a"] }]);
  });
});
