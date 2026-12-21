// Due indexes, schema side (docs/design/due-indexes.md §2, §7, §13 slice 1): `.index(...).due(...)` checks in
// `defineSchema`, the manifest entry outside `IndexSpec`, the binding key, the component rewrite and the planner.
import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  componentBuilders,
  composeApp,
  createEngine,
  defineApp,
  defineComponent,
  defineSchema,
  defineTable,
  dueArgs,
  dueBinding,
  internalMutationGeneric,
  makeFunctionReference,
  mutationGeneric,
  unsafeRef,
  v,
  type SchemaDefinition,
} from "../src/index.ts";

const ref = (name: string) => unsafeRef<"mutation">(name);
const sessions = () => defineTable({ userId: v.string(), expiresAt: v.optional(v.number()), label: v.string() });
const tasks = () =>
  defineTable({ state: v.union(v.literal("queued"), v.literal("leased"), v.literal("done")), leaseExpiresAt: v.union(v.number(), v.null()), n: v.int64() });
const fails = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return "no error";
};

describe(".due() in defineSchema", () => {
  test("the manifest entry: defaults filled, absent fields left out, the binding keyed by table, index and hash", () => {
    const s = defineSchema({
      tables: {
        sessions: sessions().index("by_expiresAt", ["expiresAt"]).due("expiresAt", ref("sessions:expire")),
        tasks: tasks()
          .index("by_state_lease", ["state", "leaseExpiresAt"])
          .due("leaseExpiresAt", ref("tasks:reclaim"), { where: { state: "leased" }, batch: 50, maxAttempts: 3, coalesceMs: 60_000, after: 5 }),
        messages: defineTable({ body: v.string() }).index("by_created", ["_creationTime"]).due("_creationTime", ref("messages:purge"), { after: 90 * 86_400_000 }),
      },
    });
    const t = s.manifest.tables;
    expect(t.sessions!.due).toEqual([{ index: "by_expiresAt", field: "expiresAt", batch: 100, fn: "sessions:expire", binding: dueBinding("sessions", "by_expiresAt", ["expiresAt"], "expiresAt", undefined, 0) }]);
    expect(t.sessions!.due![0]!.binding).toMatch(/^sessions\.by_expiresAt#[0-9a-f]{8}$/);
    expect(t.tasks!.due).toEqual([
      {
        index: "by_state_lease",
        field: "leaseExpiresAt",
        where: { state: "leased" },
        after: 5,
        batch: 50,
        maxAttempts: 3,
        coalesceMs: 60_000,
        fn: "tasks:reclaim",
        binding: dueBinding("tasks", "by_state_lease", ["state", "leaseExpiresAt"], "leaseExpiresAt", { state: "leased" }, 5),
      },
    ]);
    expect(t.messages!.due![0]).toMatchObject({ field: "_creationTime", after: 90 * 86_400_000 });
    // Outside the index specs: the index is the same as without `.due()`.
    expect(t.tasks!.indexes).toEqual(defineSchema({ tables: { tasks: tasks().index("by_state_lease", ["state", "leaseExpiresAt"]) } }).manifest.tables.tasks!.indexes);
  });

  test("a schema without .due() has no `due` key, so its hash is the one it had before (pinned)", () => {
    const s = defineSchema({ tables: { sessions: sessions().index("by_expiresAt", ["expiresAt"]) } });
    expect("due" in s.manifest.tables.sessions!).toBe(false);
    // Computed on main before due indexes existed (a4ce8fb0).
    expect(s.manifest.hash).toBe(PINNED_HASH);
  });

  test("the version changes with any binding change; the binding key only with what `due` means", () => {
    const at = (options?: object, fn = "sessions:expire", fields: string[] = ["expiresAt"]) =>
      defineSchema({ tables: { sessions: (sessions().index("by_expiresAt", fields as ["expiresAt"]) as any).due("expiresAt", ref(fn), options) } }).manifest;
    const base = at();
    const plain = defineSchema({ tables: { sessions: sessions().index("by_expiresAt", ["expiresAt"]) } }).manifest;
    expect(base.version).not.toBe(plain.version);
    for (const m of [at({ batch: 10 }), at({ maxAttempts: 2 }), at({ coalesceMs: 5 }), at(undefined, "sessions:other")]) {
      expect(m.version).not.toBe(base.version);
      expect(m.tables.sessions!.due![0]!.binding).toBe(base.tables.sessions!.due![0]!.binding);
    }
    // The index's fields too (an index change is a rebuild; the binding follows it).
    for (const m of [at({ after: 1 }), at(undefined, "sessions:expire", ["expiresAt", "label"])]) {
      expect(m.tables.sessions!.due![0]!.binding).not.toBe(base.tables.sessions!.due![0]!.binding);
    }
    // The due field (same index, same where prefix length 0 → 1): `_creationTime` instead of expiresAt.
    const byField = defineSchema({ tables: { sessions: sessions().index("by_expiresAt", ["expiresAt"]).due("_creationTime", ref("sessions:expire"), { where: { expiresAt: 1 } }) } }).manifest;
    expect(byField.tables.sessions!.due![0]!.binding).not.toBe(base.tables.sessions!.due![0]!.binding);
    // The where value is part of it.
    const w = (state: string) =>
      defineSchema({ tables: { tasks: tasks().index("i", ["state", "leaseExpiresAt"]).due("leaseExpiresAt", ref("tasks:r"), { where: { state: state as "leased" } }) } }).manifest.tables.tasks!.due![0]!.binding;
    expect(w("leased")).not.toBe(w("queued"));
  });

  test("several due indexes per table, one binding per index, and .due() only right after .index()", () => {
    const s = defineSchema({
      tables: { sessions: sessions().index("a", ["expiresAt"]).due("expiresAt", ref("m:a")).index("b", ["label", "expiresAt"]).due("expiresAt", ref("m:b"), { where: { label: "x" } }) },
    });
    expect(s.manifest.tables.sessions!.due!.map((d) => d.index)).toEqual(["a", "b"]);
    const t = sessions().index("a", ["expiresAt"]) as any;
    t.due("expiresAt", ref("m:a"));
    expect(fails(() => t.due("expiresAt", ref("m:a")))).toMatch(/only callable on the value \.index\(\) returns/);
    expect(fails(() => (sessions() as any).due("expiresAt", ref("m:a")))).toMatch(/only callable/);
    expect(fails(() => (sessions().index("a", ["expiresAt"]).aggregate("n", { by: [] }) as any).due("expiresAt", ref("m:a")))).toMatch(/only callable/);
    expect(fails(() => (sessions().index("a", ["expiresAt"]).shard("x", "userId") as any).due("expiresAt", ref("m:a")))).toMatch(/only callable/);
    // A kept reference binds its own index, whatever later `.index()` calls declared (no shared "last index").
    const table = sessions();
    const a = table.index("a", ["expiresAt"]);
    const b = table.index("b", ["label", "expiresAt"]);
    a.due("expiresAt", ref("m:a"));
    b.due("expiresAt", ref("m:b"), { where: { label: "x" } });
    expect(fails(() => (a as any).due("expiresAt", ref("m:a")))).toMatch(/only callable/);
    const kept = defineSchema({ tables: { sessions: table } }).manifest.tables.sessions!.due!;
    expect(kept.map((d) => [d.index, d.fn])).toEqual([["a", "m:a"], ["b", "m:b"]]);
    // With an aggregate declared in between, too.
    const withAggregate = sessions();
    const c = withAggregate.index("c", ["expiresAt"]);
    withAggregate.aggregate("n", { by: [] });
    c.due("expiresAt", ref("m:c"));
    expect(defineSchema({ tables: { sessions: withAggregate } }).manifest.tables.sessions!.due!.map((d) => [d.index, d.fn])).toEqual([["c", "m:c"]]);
  });

  test("the due field: a number field of the index at the where prefix's end, optional or nullable", () => {
    const schemaOf = (table: () => any) => () => defineSchema({ tables: { t: table() } });
    expect(fails(schemaOf(() => (sessions().index("i", ["expiresAt"]) as any).due("userId", ref("m:f"))))).toMatch(/Table t: index i: \.due\(\): userId is not a field of the index/);
    expect(fails(schemaOf(() => (sessions().index("i", ["label", "expiresAt"]) as any).due("label", ref("m:f"))))).toMatch(/the due field label must be v\.number\(\)/);
    expect(fails(schemaOf(() => (tasks().index("i", ["n"]) as any).due("n", ref("m:f"))))).toMatch(/the due field n must be v\.number\(\)/);
    // A number field after the first, without where: refused.
    expect(fails(schemaOf(() => (sessions().index("i", ["label", "expiresAt"]) as any).due("expiresAt", ref("m:f"))))).toMatch(/where must give every index field before expiresAt \(missing label\)/);
    // `_creationTime` after the declared fields: every one of them in where.
    expect(fails(schemaOf(() => (sessions().index("i", ["label"]) as any).due("_creationTime", ref("m:f"))))).toMatch(/missing label/);
    expect(fails(schemaOf(() => (sessions().index("i", ["label"]) as any).due("_creationTime", ref("m:f"), { where: { label: "a" } })))).toBe("no error");
    // Fields after the due field are allowed (they only order ties).
    expect(fails(schemaOf(() => (sessions().index("i", ["expiresAt", "label"]) as any).due("expiresAt", ref("m:f"))))).toBe("no error");
  });

  test("where: exactly the prefix, valid values of those fields", () => {
    const t = (where: unknown) => () => defineSchema({ tables: { t: tasks().index("i", ["state", "leaseExpiresAt"]).due("leaseExpiresAt", ref("m:f"), { where } as never) } });
    expect(fails(t({ state: "leased" }))).toBe("no error");
    expect(fails(t({ state: "nope" }))).toMatch(/where\.state is not a valid value of that field/);
    expect(fails(t({ state: "leased", n: 1 }))).toMatch(/where names n, which is not an index field before leaseExpiresAt/);
    expect(fails(t({ state: undefined }))).toMatch(/where\.state is not a valid value/);
    expect(fails(t([]))).toMatch(/where must be an object/);
    expect(fails(t(null))).toMatch(/where must be an object/);
    // `_creationTime` listed before the due field takes a number (the types allow it too).
    const ct = (value: unknown) => () =>
      defineSchema({ tables: { t: (sessions().index("i", ["_creationTime", "expiresAt"]) as any).due("expiresAt", ref("m:f"), { where: { _creationTime: value } }) } });
    expect(fails(ct(5))).toBe("no error");
    expect(fails(ct("5"))).toMatch(/where\._creationTime is not a valid value/);
    // An int64 prefix is stored as tagged JSON.
    const s = defineSchema({ tables: { t: tasks().index("i", ["n", "leaseExpiresAt"]).due("leaseExpiresAt", ref("m:f"), { where: { n: 3n } }) } });
    expect(s.manifest.tables.t!.due![0]!.where).toEqual({ n: { $int64: "3" } });
  });

  test("options and the handler reference", () => {
    const t = (options: unknown, fn: unknown = ref("m:f")) => () => defineSchema({ tables: { t: (sessions().index("i", ["expiresAt"]) as any).due("expiresAt", fn, options) } });
    for (const [o, msg] of [
      [{ batch: 0 }, /batch must be an integer 1\.\.1000/],
      [{ batch: 1001 }, /batch must be an integer 1\.\.1000/],
      [{ batch: 1.5 }, /batch must be an integer/],
      [{ maxAttempts: 0 }, /maxAttempts must be an integer 1\.\.100/],
      [{ maxAttempts: 101 }, /maxAttempts must be an integer 1\.\.100/],
      [{ coalesceMs: -1 }, /coalesceMs must be an integer 0\.\.3600000/],
      [{ coalesceMs: 3_600_001 }, /coalesceMs must be an integer 0\.\.3600000/],
      [{ after: -1 }, /after must be a finite number of milliseconds >= 0/],
      [{ after: Infinity }, /after must be a finite/],
      [{ every: 1 }, /unknown option every/],
      // `null` is refused like any other non-value, never read as "not given".
      [{ after: null }, /after must be a finite number/],
      [{ batch: null }, /batch must be an integer/],
      [{ maxAttempts: null }, /maxAttempts must be an integer/],
      [{ coalesceMs: null }, /coalesceMs must be an integer/],
      [null, /options must be an object/],
    ] as const) {
      expect(fails(t(o))).toMatch(msg);
    }
    expect(fails(t({ batch: 1000, maxAttempts: 100, coalesceMs: 3_600_000, after: 0 }))).toBe("no error");
    expect(fails(t(undefined, "sessions:expire"))).toMatch(/fn must be a function reference/);
    expect(fails(t(undefined, { name: "x" }))).toMatch(/fn must be a function reference/);
    expect(fails(t(undefined, makeFunctionReference("&handle")))).toMatch(/fn must name a function/);
    expect(fails(t(undefined, makeFunctionReference("@c/lib:f")))).toBe("no error");
  });

  test(".replicated() tables are refused; .e2ee() tables only on clear fields", () => {
    expect(fails(() => defineSchema({ tables: { t: sessions().index("i", ["expiresAt"]).due("expiresAt", ref("m:f")).replicated() } }))).toMatch(/a \.replicated\(\) table cannot have due indexes/);
    const sealed = (encrypt: string[], index: string[], field: string, where?: object) => () =>
      defineSchema({
        tables: {
          t: defineTable({ due: v.optional(v.number()), secretDue: v.optional(v.number()), kind: v.string(), body: v.string() })
            .e2ee({ mode: "optional", scope: "user", fields: encrypt as ["body"] })
            .index("i", index as ["due"])
            .due(field as "due", ref("m:f"), (where ? { where } : undefined) as never),
        },
      });
    expect(fails(sealed(["body"], ["due"], "due"))).toBe("no error");
    expect(fails(sealed(["body"], ["kind", "due"], "due", { kind: "a" }))).toBe("no error");
    expect(fails(sealed(["secretDue"], ["secretDue"], "secretDue"))).toMatch(/secretDue is encrypted by \.e2ee\(\)/);
    expect(fails(sealed(["kind"], ["kind", "due"], "due", { kind: "a" }))).toMatch(/kind is encrypted by \.e2ee\(\)/);
    // The envelope and the blind-index columns are never a due or where field.
    const blind = (index: string[], field: string, where?: object) => () =>
      defineSchema({
        tables: {
          t: (
            defineTable({ due: v.optional(v.number()), kind: v.string(), body: v.string() })
              .e2ee({ mode: "optional", scope: "user", fields: ["body"], blindIndexes: { body: { field: "body" } } })
              .index("i", index as ["due"]) as any
          ).due(field, ref("m:f"), where ? { where } : undefined),
        },
      });
    expect(fails(blind(["_bi_body", "due"], "due", { _bi_body: "A".repeat(22) }))).toMatch(/_bi_body cannot be a due or where field/);
    expect(fails(blind(["_bi_body"], "_bi_body"))).toMatch(/_bi_body cannot be a due or where field/);
    expect(fails(blind(["_e2ee", "due"], "due", { _e2ee: {} }))).toMatch(/_e2ee/);
  });

  test("union tables (#245): the merged document's number field, and a where on the discriminator", () => {
    const events = () =>
      defineTable(
        v.union(
          v.object({ kind: v.literal("reminder"), at: v.optional(v.number()), text: v.string() }),
          v.object({ kind: v.literal("lease"), at: v.optional(v.number()), holder: v.string() }),
        ),
      );
    const s = defineSchema({
      tables: { events: events().index("by_kind_at", ["kind", "at"]).due("at", ref("events:fire"), { where: { kind: "lease" } }) },
    });
    expect(s.manifest.tables.events!.due).toEqual([
      { index: "by_kind_at", field: "at", where: { kind: "lease" }, batch: 100, fn: "events:fire", binding: dueBinding("events", "by_kind_at", ["kind", "at"], "at", { kind: "lease" }, 0) },
    ]);
    expect(fails(() => defineSchema({ tables: { events: (events().index("i", ["kind", "at"]) as any).due("at", ref("m:f"), { where: { kind: "other" } }) } }))).toMatch(
      /where\.kind is not a valid value/,
    );
    expect(fails(() => defineSchema({ tables: { events: (events().index("i", ["text"]) as any).due("text", ref("m:f")) } }))).toMatch(/the due field text must be v\.number\(\)/);
  });
});

describe("dueArgs", () => {
  test("{ ids: v.array(v.id(table)), now: v.number() }", () => {
    const a = dueArgs("sessions");
    expect(a.ids.shape).toEqual({ kind: "array", item: { kind: "id", table: "sessions" } });
    expect(a.now.shape).toEqual({ kind: "number" });
  });
});

describe("components (composeApp)", () => {
  const leaseSchema = defineSchema({
    tables: { leases: defineTable({ until: v.optional(v.number()) }).index("by_until", ["until"]).due("until", unsafeRef<"mutation">("lib:expire"), { batch: 10 }) },
  });
  const lb = componentBuilders<typeof leaseSchema, {}>();
  const component = (fn = "lib:expire") =>
    defineComponent({
      name: "leases",
      schema: fn === "lib:expire" ? leaseSchema : defineSchema({ tables: { leases: defineTable({ until: v.optional(v.number()) }).index("by_until", ["until"]).due("until", unsafeRef<"mutation">(fn)) } }),
      functions: { lib: { expire: lb.internalMutation({ args: dueArgs("leases"), handler: (ctx, { ids }) => ids.forEach((id) => ctx.db.delete(id)) }) } },
    });
  const appSchema = defineSchema({ tables: { notes: defineTable({ text: v.string() }) } });

  test("fn becomes the install's, the binding takes the physical table, per install", () => {
    const c = composeApp({ schema: appSchema, app: defineApp().use(component(), { name: "a" }).use(component(), { name: "b" }) });
    const t = c.schema.manifest.tables;
    expect(t["a$leases"]!.due).toEqual([{ index: "by_until", field: "until", batch: 10, fn: "@a/lib:expire", binding: dueBinding("a$leases", "by_until", ["until"], "until", undefined, 0) }]);
    expect(t["b$leases"]!.due![0]).toMatchObject({ fn: "@b/lib:expire", binding: expect.stringMatching(/^b\$leases\.by_until#/) });
    expect(t["a$leases"]!.due![0]!.binding.split("#")[1]).toBe(t["b$leases"]!.due![0]!.binding.split("#")[1]);
    expect(c.functions["@a/lib:expire"]).toBeDefined();
  });

  test("a handler that is not the component's own function is refused", () => {
    expect(fails(() => composeApp({ schema: appSchema, app: defineApp().use(component("lib:nope"), { name: "a" }) }))).toMatch(
      /Component a: table leases: index by_until: \.due\(\) runs lib:nope, which is not one of its functions/,
    );
    expect(fails(() => composeApp({ schema: appSchema, app: defineApp().use(component("@other/lib:x"), { name: "a" }) }))).toMatch(/not one of its functions/);
  });

  test("an install cannot omit a due index (its binding would vanish with it)", () => {
    const omitting = defineComponent({
      name: "leases",
      schema: leaseSchema,
      omitIndexes: () => ["leases.by_until"],
      functions: { lib: { expire: lb.internalMutation({ args: dueArgs("leases"), handler: () => {} }) } },
    });
    expect(fails(() => composeApp({ schema: appSchema, app: defineApp().use(omitting, { name: "a" }) }))).toMatch(
      /Component a: table leases: index by_until: \.due\(\) runs on it, so the install cannot omit it \(omitIndexes\)/,
    );
  });

  test("nested components: the inner install's own function and physical table", () => {
    const outerSchema = defineSchema({ tables: { items: defineTable({ name: v.string() }) } });
    const outer = defineComponent({ name: "outer", schema: outerSchema, functions: {} }).use(component(), { name: "inner" });
    const c = composeApp({ schema: appSchema, app: defineApp().use(outer, { name: "o" }) });
    expect(c.schema.manifest.tables["o$inner$leases"]!.due).toEqual([
      { index: "by_until", field: "until", batch: 10, fn: "@o/@inner/lib:expire", binding: dueBinding("o$inner$leases", "by_until", ["until"], "until", undefined, 0) },
    ]);
    expect(c.functions["@o/@inner/lib:expire"]).toBeDefined();
  });
});

describe("the planner ignores `due` (no DDL)", () => {
  const driver = () => createNodeSqliteDriver();
  const open = (d: ReturnType<typeof driver>, schema: SchemaDefinition<any, any>) => createEngine({ schema, driver: d });
  const plain = defineSchema({ tables: { sessions: sessions().index("by_expiresAt", ["expiresAt"]) } });
  const bound = (batch: number, after = 0) =>
    defineSchema({ tables: { sessions: sessions().index("by_expiresAt", ["expiresAt"]).due("expiresAt", ref("sessions:expire"), { batch, after }) } });

  test("adding, changing and removing a binding on a table with data plans no step and keeps the index", () => {
    const d = driver();
    open(d, plain).migrate();
    open(d, plain).runMutation(mutationGeneric((ctx) => ctx.db.insert("sessions", { userId: "u", expiresAt: 5, label: "x" })) as never);
    const ddl = () => d.exec("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '_ember%' ORDER BY name").rows;
    const before = ddl();
    for (const next of [bound(100), bound(10), bound(10, 1000), plain]) {
      expect(open(d, next).planMigration().steps).toEqual([]);
      const r = open(d, next).migrate();
      expect(r.steps).toEqual([]);
      expect(r.toVersion).toBe(next.manifest.version);
      expect(ddl()).toEqual(before);
    }
    expect(d.exec("SELECT COUNT(*) AS n FROM sessions").rows[0]).toEqual({ n: 1 });
  });

  test("dueArgs makes an internalMutation's args", () => {
    const fn = internalMutationGeneric({ args: dueArgs("sessions"), handler: (ctx: any, { ids }: { ids: string[] }) => ids.forEach((id) => ctx.db.delete(id)) });
    expect((fn as unknown as { visibility: string }).visibility).toBe("internal");
  });
});

const PINNED_HASH = "84222f931db28ca08ae8877125f32dee85123a2373fb95d12b41ed123f75ae96";
