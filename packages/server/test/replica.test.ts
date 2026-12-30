import { describe, expect, test } from "vitest";
import {
  composeApp,
  createEngine,
  defineApp,
  defineComponent,
  defineSchema,
  defineShard,
  defineTable,
  defineTxnState,
  EmberError,
  forgetReplicas,
  internalMutationGeneric,
  makeId,
  MAX_AUTH_SHARDS,
  authReplicaSource,
  queryGeneric,
  replicaApplyFunction,
  REPLICATED_SOURCE,
  sourceFamilySql,
  sourceMatches,
  withReplicas,
  v,
  type ReplicaApplyArgs,
  type ReplicaTableSpec,
  type SchemaDefinition,
} from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const member: ReplicaTableSpec = {
  name: "auth:member",
  source: "auth",
  idType: "string",
  fields: [
    { name: "userId", type: "string", optional: false },
    { name: "role", type: "string", optional: false },
    { name: "createdAt", type: "date", optional: false },
    { name: "note", type: "string", optional: true },
  ],
  indexes: [{ name: "by_userId", fields: ["userId"] }],
};
const user: ReplicaTableSpec = { name: "auth:user", source: "auth", idType: "string", fields: [{ name: "name", type: "string", optional: false }] };

const base = defineSchema({ tables: { notes: defineTable({ text: v.string() }) } });
const schema = withReplicas(base, [member, user]);

const fns = {
  "_ember:replicaApply": replicaApplyFunction(() => schema.manifest),
  "t:roleOf": queryGeneric({
    args: { userId: v.string() },
    handler: (ctx, a: { userId: string }) => {
      const m = (ctx.db as any).query("auth:member").withIndex("by_userId", (q: any) => q.eq("userId", a.userId)).first();
      return m?.role ?? null;
    },
  }),
  "t:all": queryGeneric({ args: {}, handler: (ctx) => (ctx.db as any).query("auth:member").collect() }),
  "t:status": queryGeneric({ args: {}, handler: (ctx) => (ctx.db as any).replicaStatus("auth:member") }),
  "t:write": internalMutationGeneric({
    args: { op: v.string() },
    handler: (ctx, a: { op: string }) => {
      const db = ctx.db as any;
      if (a.op === "insert") return db.insert("auth:member", { id: "m9", userId: "u9", role: "x", createdAt: 1 });
      const m = db.query("auth:member").first();
      if (a.op === "patch") return db.patch(m._id, { role: "owner" });
      if (a.op === "delete") return db.delete(m._id);
      return db.replace(m._id, { id: m.id, userId: "u", role: "r", createdAt: 1 });
    },
  }),
};

const setup = (s = schema, driver = createNodeSqliteDriver()) => {
  const engine = createEngine({ schema: s, functions: fns, driver, now: () => 1000 });
  engine.migrate();
  const apply = (args: ReplicaApplyArgs) => engine.runMutation("_ember:replicaApply", args);
  return { engine, apply, driver };
};

const up = (seq: number, id: string, doc: Record<string, unknown>) => ({ seq, table: "auth:member", id, op: "upsert" as const, doc });
const del = (seq: number, id: string) => ({ seq, table: "auth:member", id, op: "delete" as const });

describe("replica tables", () => {
  test("manifest: replica tables with the source id indexed, schema hash changes, base untouched", () => {
    expect(schema.manifest.tables["auth:member"]!.replica).toEqual({ source: "auth" });
    expect(schema.manifest.tables["auth:member"]!.indexes.map((i) => i.name)).toEqual(["by_source_id", "by_userId"]);
    expect(schema.manifest.version).not.toBe(base.manifest.version);
    expect(withReplicas(base, [])).toBe(base);
    expect(() => withReplicas(base, [{ ...member, name: "member" }])).toThrow(/<source>:<table>/);
  });

  test("deltas apply in order, produce row changes, and are idempotent (high-water mark)", () => {
    const { engine, apply } = setup();
    const r1 = apply({ source: "auth", prev: 0, rows: [up(1, "m1", { userId: "u1", role: "member", createdAt: 5, note: null })] });
    expect(r1.value).toEqual({ seq: 1, applied: 1, skipped: 0 });
    expect(r1.changes).toHaveLength(1);
    expect(r1.changes[0]!.after).toMatchObject({ id: "m1", userId: "u1", role: "member", createdAt: 5 });
    expect(r1.changes[0]!.after).not.toHaveProperty("note");
    expect(engine.runQuery("t:roleOf", { userId: "u1" }).value).toBe("member");
    const id = (engine.runQuery("t:all").value as Array<{ _id: string }>)[0]!._id;

    // Redelivery of the same batch: no effect. A later batch updates in place (same _id) and deletes.
    expect(apply({ source: "auth", prev: 0, rows: [up(1, "m1", { userId: "u1", role: "member", createdAt: 5 })] }).value).toEqual({ seq: 1, applied: 0, skipped: 1 });
    const r2 = apply({ source: "auth", prev: 1, rows: [up(2, "m1", { userId: "u1", role: "admin", createdAt: 5 }), up(3, "m2", { userId: "u2", role: "member", createdAt: 6 })] });
    expect(r2.value).toEqual({ seq: 3, applied: 2, skipped: 0 });
    const all = engine.runQuery("t:all").value as Array<{ _id: string; id: string; role: string }>;
    expect(all.find((m) => m.id === "m1")).toMatchObject({ _id: id, role: "admin" });
    apply({ source: "auth", prev: 3, rows: [del(4, "m2"), del(5, "nope")] });
    expect((engine.runQuery("t:all").value as unknown[]).length).toBe(1);
  });

  test("a gap (the source delivered more than this shard has) asks for a resync", () => {
    const { apply } = setup();
    expect(apply({ source: "auth", prev: 7, rows: [up(8, "m1", { userId: "u1", role: "member", createdAt: 5 })] }).value).toMatchObject({ resync: true, applied: 0 });
  });

  test("writes from app code are refused with ReadOnlyTable", () => {
    const { engine, apply } = setup();
    apply({ source: "auth", prev: 0, rows: [up(1, "m1", { userId: "u1", role: "member", createdAt: 5 })] });
    for (const op of ["insert", "patch", "replace", "delete"]) {
      let err: unknown;
      try {
        engine.runMutation("t:write", { op });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(EmberError);
      expect((err as EmberError).code).toBe("ReadOnlyTable");
    }
  });

  test("a resync replaces the source's rows (pages, then end) and cuts the deltas at its seq", () => {
    const { engine, apply } = setup();
    apply({ source: "auth", prev: 0, rows: [up(1, "m1", { userId: "u1", role: "member", createdAt: 5 }), up(2, "stale", { userId: "u3", role: "member", createdAt: 5 })] });
    const before = (engine.runQuery("t:all").value as Array<{ _id: string; id: string }>).find((m) => m.id === "m1")!._id;
    apply({ source: "auth", snapshot: { id: "s1", first: true, rows: [{ table: "auth:member", id: "m1", doc: { userId: "u1", role: "owner", createdAt: 5 } }] } });
    // Deltas wait while a resync is in progress.
    expect(apply({ source: "auth", prev: 2, rows: [up(3, "m4", { userId: "u4", role: "member", createdAt: 5 })] }).value).toMatchObject({ resync: true });
    apply({ source: "auth", snapshot: { id: "s1", rows: [{ table: "auth:user", id: "u1", doc: { name: "Ana" } }, { table: "auth:member", id: "m5", doc: { userId: "u5", role: "member", createdAt: 9 } }], end: { cut: 10 } } });
    const all = engine.runQuery("t:all").value as Array<{ _id: string; id: string; role: string }>;
    expect(all.map((m) => m.id).sort()).toEqual(["m1", "m5"]);
    expect(all.find((m) => m.id === "m1")).toMatchObject({ _id: before, role: "owner" });
    // Deltas the snapshot already covers are skipped; later ones apply.
    expect(apply({ source: "auth", prev: 2, rows: [up(9, "m1", { userId: "u1", role: "old", createdAt: 5 }), up(11, "m6", { userId: "u6", role: "member", createdAt: 5 })] }).value).toEqual({ seq: 11, applied: 1, skipped: 1 });
    expect(engine.runQuery("t:roleOf", { userId: "u1" }).value).toBe("owner");
  });

  test("a resync or a batch that runs late, after a newer one, changes nothing (#597)", () => {
    const { engine, apply, driver } = setup();
    const doc = (role: string) => ({ userId: "u", role, createdAt: 1 });
    const page = (id: string, at: number, rows: string[], o: { first?: true; end?: { cut: number } } = {}) =>
      apply({ source: "auth", snapshot: { id, at, ...o, rows: rows.map((m) => ({ table: "auth:member", id: m, doc: doc(id) })) } }).value;
    const held = () => (engine.runQuery("t:all").value as Array<{ id: string; role: string }>).map((m) => `${m.id}:${m.role}`).sort();
    const stale = (at: number) => ({ seq: expect.any(Number), applied: 0, skipped: 1, stale: true, at });

    // The source gave up on `old` (at 5) and sent `new` (at 10). Then m2 was deleted, and `old` arrives.
    page("new", 10, ["m1", "m2"], { first: true, end: { cut: 1 } });
    apply({ source: "auth", prev: 1, rows: [del(2, "m2")] });
    expect(page("old", 5, ["m2"], { first: true, end: { cut: 0 } })).toEqual(stale(10));
    expect(held()).toEqual(["m1:new"]);
    // Its first page came in time, `newer` began after it, and its last page is late.
    page("half", 20, ["m1"], { first: true });
    page("newer", 21, ["m1"], { first: true });
    expect(page("half", 20, ["m2"], { end: { cut: 2 } })).toEqual(stale(21));
    page("newer", 21, ["m3"], { end: { cut: 3 } });
    expect(page("newer", 21, ["m2"], { end: { cut: 3 } }), "over already").toEqual(stale(21));
    expect(held()).toEqual(["m1:newer", "m3:newer"]);
    // A batch: what it carries is at or below the mark, so an old upsert never undoes a newer delete.
    apply({ source: "auth", prev: 3, rows: [up(4, "m4", doc("batch"))] });
    apply({ source: "auth", prev: 4, rows: [del(5, "m4")] });
    expect(apply({ source: "auth", prev: 3, rows: [up(4, "m4", doc("batch"))] }).value).toEqual({ seq: 5, applied: 0, skipped: 1 });
    expect(held()).toEqual(["m1:newer", "m3:newer"]);
    expect(engine.runQuery("t:status").value).toMatchObject({ seq: 5 });

    // Its number is nobody's source here, and outlives the marks (a half-saved transaction found: `forgetReplicas`).
    expect(driver.db.prepare(`SELECT "source" FROM "_ember_replicas"`).all()).toEqual([{ source: "auth" }]);
    forgetReplicas(driver);
    expect(page("old", 5, ["m2"], { first: true, end: { cut: 0 } })).toEqual(stale(21));

    // An Auth shard of an older version sends no `at`: applied as before, and what this shard holds stays.
    apply({ source: "auth", snapshot: { id: "plain", first: true, rows: [{ table: "auth:member", id: "m5", doc: doc("plain") }], end: { cut: 6 } } });
    expect(held()).toEqual(["m5:plain"]);
    expect(page("old", 5, ["m2"], { first: true, end: { cut: 0 } })).toEqual(stale(21));
  });

  test("a resync keeps the rows of a table with numeric source ids (serial ids)", () => {
    const serial: ReplicaTableSpec = { name: "auth:team", source: "auth", idType: "number", fields: [{ name: "name", type: "string", optional: false }] };
    const s2 = withReplicas(base, [member, user, serial]);
    const engine = createEngine({ schema: s2, functions: { ...fns, "_ember:replicaApply": replicaApplyFunction(() => s2.manifest), "t:teams": queryGeneric({ args: {}, handler: (ctx) => (ctx.db as any).query("auth:team").collect().map((d: any) => d.id) }) }, driver: createNodeSqliteDriver(), now: () => 1000 });
    engine.migrate();
    const rows = [5, 7].map((id) => ({ table: "auth:team", id, doc: { name: `t${id}` } }));
    engine.runMutation("_ember:replicaApply", { source: "auth", snapshot: { id: "s1", first: true, rows, end: { cut: 3 } } });
    expect(engine.runQuery("t:teams").value).toEqual([5, 7]);
    // A second resync without 7: only 7 goes.
    engine.runMutation("_ember:replicaApply", { source: "auth", snapshot: { id: "s2", first: true, rows: rows.slice(0, 1), end: { cut: 4 } } });
    expect(engine.runQuery("t:teams").value).toEqual([5]);
  });

  // `ember.replicate.<model>.indexes` (#238) on an environment with data: the shard's own migration is enough. The rows,
  // their `_id`s and the high-water mark stay, so the source has nothing to send again.
  test("an index added to a populated replica is backfilled in place, and changed or dropped the same way: no resync", () => {
    const driver = createNodeSqliteDriver();
    const n = 1200; // more than two backfill steps of 500
    const first = setup(schema, driver);
    first.apply({ source: "auth", prev: 0, rows: Array.from({ length: n }, (_, i) => up(i + 1, `m${i}`, { userId: `u${i % 40}`, role: i % 3 ? "member" : "admin", createdAt: i })) });
    const before = first.engine.runQuery("t:all").value as Array<{ _id: string; id: string; userId: string; role: string }>;
    const mark = first.engine.runQuery("t:status").value;
    expect(mark).toMatchObject({ state: "ready", seq: n });

    const withIndexes = (indexes: NonNullable<ReplicaTableSpec["indexes"]>) => withReplicas(base, [{ ...member, indexes: [...member.indexes!, ...indexes] }, user]);
    const byPair = queryGeneric({
      args: { userId: v.string(), role: v.string() },
      handler: (ctx, a: { userId: string; role: string }) =>
        (ctx.db as any).query("auth:member").withIndex("by_pair", (q: any) => q.eq("userId", a.userId).eq("role", a.role)).collect().map((m: any) => m.id),
    });
    const open = (s: typeof schema) => {
      const engine = createEngine({ schema: s, functions: { ...fns, "_ember:replicaApply": replicaApplyFunction(() => s.manifest), "t:pair": byPair }, driver, now: () => 1000 });
      return { engine, report: engine.migrate() };
    };
    const want = (rows: typeof before, userId: string, role: string) => rows.filter((m) => m.userId === userId && m.role === role).map((m) => m.id);

    const next = open(withIndexes([{ name: "by_pair", fields: ["userId", "role"] }]));
    expect(next.report.steps.map((s) => s.op)).toEqual(["createIndex"]);
    expect(next.report.staged).toEqual([{ table: "auth:member", index: "by_pair", kind: "db" }]);
    // Until the backfill ends the index is refused, never half read; the rows and the mark are untouched.
    expect(() => next.engine.runQuery("t:pair", { userId: "u1", role: "member" })).toThrow(/backfilling/);
    expect(next.engine.runQuery("t:all").value).toEqual(before);
    expect(next.engine.runQuery("t:status").value).toEqual(mark);
    next.engine.backfillStep(500);
    // Deltas keep arriving halfway: a row the backfill has passed, one it has not, a new one, a delete.
    const deltas = [up(n + 1, "m1", { userId: "u1", role: "owner", createdAt: 1 }), up(n + 2, "m1161", { userId: "u1", role: "owner", createdAt: 1 }), up(n + 3, "new", { userId: "u1", role: "owner", createdAt: 1 }), del(n + 4, "m41")];
    expect(next.engine.runMutation("_ember:replicaApply", { source: "auth", prev: n, rows: deltas }).value).toEqual({ seq: n + 4, applied: 4, skipped: 0 });
    while (!next.engine.backfillStep(500).done);
    const all = next.engine.runQuery("t:all").value as typeof before;
    for (const role of ["member", "admin", "owner"]) {
      expect((next.engine.runQuery("t:pair", { userId: "u1", role }).value as string[]).sort()).toEqual(want(all, "u1", role).sort());
    }
    expect(want(all, "u1", "owner").sort()).toEqual(["m1", "m1161", "new"]);
    // Same documents (their shard-local ids too).
    expect(all.find((m) => m.id === "m2")!._id).toBe(before.find((m) => m.id === "m2")!._id);

    // The same name over other fields, then none: again without losing a row or the mark.
    const changed = open(withIndexes([{ name: "by_pair", fields: ["role", "userId"] }]));
    expect(changed.report.steps.map((s) => s.op)).toEqual(["dropIndex", "createIndex"]);
    while (!changed.engine.backfillStep(500).done);
    const dropped = open(schema);
    expect(dropped.report.steps.map((s) => s.op)).toEqual(["dropIndex"]);
    expect(dropped.engine.runQuery("t:all").value).toEqual(all);
    expect(dropped.engine.runMutation("_ember:replicaApply", { source: "auth", prev: n + 4, rows: [del(n + 5, "new")] }).value).toEqual({ seq: n + 5, applied: 1, skipped: 0 });
  });

  test("an incompatible schema change empties the replica table (no refusal) and forgets the high-water mark", () => {
    const driver = createNodeSqliteDriver();
    const { apply } = setup(schema, driver);
    apply({ source: "auth", prev: 0, rows: [up(1, "m1", { userId: "u1", role: "member", createdAt: 5 })] });
    const changed = withReplicas(base, [{ ...member, fields: [...member.fields, { name: "required", type: "string", optional: false }] }, user]);
    const next = setup(changed, driver);
    expect(next.engine.runQuery("t:all").value).toEqual([]);
    expect(next.apply({ source: "auth", prev: 1, rows: [up(2, "m1", { userId: "u1", role: "member", createdAt: 5, required: "x" })] }).value).toMatchObject({ resync: true });
  });

  test("a table whose ids were integers and are text now (#765) is rebuilt and resynced, and back again", () => {
    const driver = createNodeSqliteDriver();
    const numeric = withReplicas(base, [{ ...member, idType: "number" }, user]);
    const row = (id: string | number) => ({ table: "auth:member", id, doc: { userId: "u1", role: "member", createdAt: 5 } });
    const resync = (at: number, id: string | number) => ({ source: "auth", snapshot: { id: `s${at}`, at, first: true as const, rows: [row(id)], end: { cut: at } } });
    let at = 0;
    for (const [s, id] of [[numeric, 5], [schema, "5"], [numeric, 5]] as const) {
      const { engine, apply } = setup(s, driver);
      expect(engine.runQuery("t:all").value).toEqual([]);
      if (at) expect(apply({ source: "auth", prev: at, rows: [] }).value).toMatchObject({ resync: true });
      apply(resync(++at, id));
      expect(engine.runQuery("t:all").value).toMatchObject([{ id, userId: "u1" }]);
    }
  });

  test("optional -> required with copies missing the field: rebuilt and resynced, not refused (the app's two-step rule is for app tables)", () => {
    const driver = createNodeSqliteDriver();
    const { apply } = setup(schema, driver);
    apply({ source: "auth", prev: 0, rows: [up(1, "m1", { userId: "u1", role: "member", createdAt: 5 })] });
    const required = withReplicas(base, [{ ...member, fields: member.fields.map((f) => (f.name === "note" ? { ...f, optional: false } : f)) }, user]);
    const next = setup(required, driver);
    expect(next.engine.runQuery("t:all").value).toEqual([]);
    expect(next.apply({ source: "auth", prev: 1, rows: [up(2, "m1", { userId: "u1", role: "member", createdAt: 5, note: "n" })] }).value).toMatchObject({ resync: true });
  });
});

// #217 c5b2 (docs/design/auth-sharding.md §6.5, D-95): Auth shard k > 0 delivers as `auth:<k>`, k in 1..63 only.
describe("the source family (auth, auth:<k>)", () => {
  const accepted = ["auth", "auth:1", "auth:9", "auth:10", "auth:59", "auth:60", "auth:63"];
  const refused = ["authx", "auth:", "auth:0", "auth:03", "auth:3x", "auth:-1", "auth:+3", "auth: 3", "auth:1.0", "auth:3:4", "Auth:3", "auth:1e2", "auth:64", "auth:100", "auth:99", "auth:٣"];

  test("only a canonical suffix in 1..63 (MAX_AUTH_SHARDS - 1) joins the family", () => {
    expect(MAX_AUTH_SHARDS).toBe(64);
    for (const a of accepted) expect(sourceMatches("auth", a), a).toBe(true);
    for (const r of refused) expect(sourceMatches("auth", r), r).toBe(false);
    for (let k = 1; k < MAX_AUTH_SHARDS; k++) expect(sourceMatches("auth", `auth:${k}`)).toBe(true);
    expect(sourceMatches("auth", `auth:${MAX_AUTH_SHARDS}`)).toBe(false);
  });

  test("the SQL form accepts exactly the same names (the migration's reset uses it)", () => {
    const { driver } = setup();
    const all = [...accepted, ...refused, ...Array.from({ length: 130 }, (_, k) => `auth:${k}`)];
    const ok = driver.db.prepare(`SELECT "source" FROM (SELECT value AS "source" FROM json_each(?)) WHERE ${sourceFamilySql("auth")}`).all(JSON.stringify(all)).map((r) => (r as { source: string }).source);
    expect(ok).toEqual(all.filter((a) => sourceMatches("auth", a)));
  });

  test("a member delivers into the declared source's tables and keeps its own high-water mark; a name outside the family is refused", () => {
    const { engine, apply } = setup();
    expect(apply({ source: "auth:3", prev: 0, rows: [up(1, "m1", { userId: "u1", role: "member", createdAt: 5 })] }).value).toEqual({ seq: 1, applied: 1, skipped: 0 });
    expect(engine.runQuery("t:roleOf", { userId: "u1" }).value).toBe("member");
    // `auth:3`'s seq, not `auth`'s: a delivery from `auth` starts at its own 0.
    expect(apply({ source: "auth:3", prev: 1, rows: [up(2, "m1", { userId: "u1", role: "admin", createdAt: 5 })] }).value).toEqual({ seq: 2, applied: 1, skipped: 0 });
    for (const source of ["auth:64", "auth:03", "authx", "auth:0"]) expect(() => apply({ source, prev: 0, rows: [up(1, "m2", { userId: "u2", role: "member", createdAt: 5 })] }), source).toThrow(/is not a replica table of/);
  });

  test("replicaStatus reads the member's row (the latest when several, a name outside the family never)", () => {
    const { engine, apply, driver } = setup();
    expect(engine.runQuery("t:status").value).toMatchObject({ state: "pending" });
    apply({ source: "auth:3", prev: 0, rows: [up(1, "m1", { userId: "u1", role: "member", createdAt: 5 }), up(2, "m2", { userId: "u2", role: "member", createdAt: 5 })] });
    expect(engine.runQuery("t:status").value).toEqual({ state: "ready", seq: 2, updatedAt: 1000 });
    driver.db.prepare(`INSERT INTO "_ember_replicas" VALUES ('auth:64', 99, 5000, NULL), ('auth', 7, 500, NULL)`).run();
    expect(engine.runQuery("t:status").value).toEqual({ state: "ready", seq: 2, updatedAt: 1000 });
    driver.db.prepare(`UPDATE "_ember_replicas" SET "at" = 2000 WHERE "source" = 'auth'`).run();
    expect(engine.runQuery("t:status").value).toEqual({ state: "ready", seq: 7, updatedAt: 2000 });
  });

  test("a member's resync replaces every row of the table, whichever member wrote them (why D-95's snapshot guard exists)", () => {
    const { engine, apply } = setup();
    apply({ source: "auth", prev: 0, rows: [up(1, "m1", { userId: "u1", role: "member", createdAt: 5 })] });
    apply({ source: "auth:3", snapshot: { id: "s1", first: true, rows: [{ table: "auth:member", id: "m2", doc: { userId: "u2", role: "member", createdAt: 5 } }], end: { cut: 4 } } });
    expect((engine.runQuery("t:all").value as Array<{ id: string }>).map((m) => m.id)).toEqual(["m2"]);
  });

  test("a rebuilt replica table forgets every member's high-water mark (the family's state rows), no other source's", () => {
    const driver = createNodeSqliteDriver();
    const { apply } = setup(schema, driver);
    apply({ source: "auth:3", prev: 0, rows: [up(1, "m1", { userId: "u1", role: "member", createdAt: 5 })] });
    driver.db.prepare(`INSERT INTO "_ember_replicas" VALUES ('auth:64', 9, 1, NULL), ('authx', 9, 1, NULL), ('${REPLICATED_SOURCE}', 9, 1, NULL)`).run();
    const changed = withReplicas(base, [{ ...member, fields: [...member.fields, { name: "required", type: "string", optional: false }] }, user]);
    const next = setup(changed, driver);
    expect(next.apply({ source: "auth:3", prev: 1, rows: [up(2, "m1", { userId: "u1", role: "member", createdAt: 5, required: "x" })] }).value).toMatchObject({ resync: true });
    expect(driver.db.prepare(`SELECT "source" FROM "_ember_replicas" ORDER BY 1`).all().map((r) => (r as { source: string }).source)).toEqual(["auth:64", "authx", REPLICATED_SOURCE]);
  });

  test("the SQL form takes a plain name only: a quote or a GLOB metacharacter throws, never reaches the statement", () => {
    for (const source of ["auth'", "x') OR 1=1 --", "a*", "a?", "a[1]", "auth:3", "Auth", ""]) expect(() => sourceFamilySql(source), source).toThrow(`sourceFamilySql: invalid source ${JSON.stringify(source)}`);
    expect(sourceFamilySql("auth")).toContain(`"source" = 'auth'`);
  });

  test("an Auth shard's source name: auth, auth:<k> for k in 1..63, a throw outside (never a name the applier refuses)", () => {
    expect([0, 1, 9, 63].map(authReplicaSource)).toEqual(["auth", "auth:1", "auth:9", "auth:63"]);
    for (let k = 0; k < MAX_AUTH_SHARDS; k++) expect(sourceMatches("auth", authReplicaSource(k))).toBe(true);
    for (const k of [MAX_AUTH_SHARDS, 100, -1, 1.5, Number.NaN]) expect(() => authReplicaSource(k), String(k)).toThrow(`Auth shard ${k} is outside 0..63`);
  });

  test("only auth has a family: another declared source matches itself alone, in JS and in SQL", () => {
    const { driver } = setup();
    expect(["fx", "fx:1", "fx:3", "fx:63"].filter((a) => sourceMatches("fx", a))).toEqual(["fx"]);
    const ok = driver.db.prepare(`SELECT "source" FROM (SELECT value AS "source" FROM json_each(?)) WHERE ${sourceFamilySql("fx")}`).all(JSON.stringify(["fx", "fx:1", "fx:63", "auth:1"])).map((r) => (r as { source: string }).source);
    expect(ok).toEqual(["fx"]);
  });

  test("a replica table's declared source is a plain name: the family suffix is the runtime's, never declared", () => {
    for (const source of ["auth:3", "Auth", "auth x", "", "global:main"]) expect(() => withReplicas(base, [{ ...member, source }]), source).toThrow(`invalid source ${JSON.stringify(source)}`);
  });

  test(".replicated() tables have no family: global:main:1 is refused", () => {
    const s = defineSchema({ tables: { fx: defineTable({ rate: v.number() }).replicated() }, shards: { org: defineShard({ key: v.string() }) } }) as unknown as SchemaDefinition;
    const engine = createEngine({ schema: s, functions: { "_ember:replicaApply": replicaApplyFunction(() => s.manifest) }, driver: createNodeSqliteDriver(), now: () => 1000 });
    engine.migrate();
    const id = makeId("fx", 900, () => 0.5);
    const row = { seq: 1, table: "fx", id, op: "upsert" as const, doc: { _id: id, _creationTime: 900, rate: 1 } };
    expect(() => engine.runMutation("_ember:replicaApply", { source: `${REPLICATED_SOURCE}:1`, prev: 0, rows: [row] })).toThrow(/is not a replica table of/);
    // The control: the same row from `global:main` itself applies.
    expect(engine.runMutation("_ember:replicaApply", { source: REPLICATED_SOURCE, prev: 0, rows: [row] }).value).toMatchObject({ applied: 1 });
  });
});

// `ctx.auth.user()` (contracts.md "ctx.auth.user()"): the caller's row in the shard's copy of `auth:user`, null for who
// is not in it, and an error where no copy says so.
describe("ctx.auth.user()", () => {
  const me = queryGeneric({ args: {}, handler: (ctx) => ctx.auth.user() });
  const app = {
    "_ember:replicaApply": replicaApplyFunction(() => schema.manifest),
    "t:me": me,
    "t:rename": internalMutationGeneric({ args: {}, handler: (ctx) => ctx.auth.user()?.name ?? null }),
    "t:gated": queryGeneric({ args: {}, authorize: (ctx) => void ctx.auth.user(), handler: () => "ok" }),
  };
  const as = (subject: string) => ({ identity: { subject } });
  const seeded = (shard: string) => {
    const e = createEngine({ schema, functions: app, driver: createNodeSqliteDriver(), shardName: () => shard });
    e.migrate();
    return e;
  };
  const ana = { table: "auth:user", id: "u1", doc: { name: "Ana" } };
  const deliver = (e: ReturnType<typeof seeded>, end: { end?: { cut: number } } = { end: { cut: 1 } }) => e.runMutation("_ember:replicaApply", { source: "auth", snapshot: { id: "s1", first: true, rows: [ana], ...end } });
  const code = (f: () => unknown) => {
    try {
      f();
      return "ok";
    } catch (e) {
      return (e as EmberError).code;
    }
  };

  test("answers the caller's copied row, null for a stranger and for nobody", () => {
    const e = seeded("org:acme");
    deliver(e);
    expect(e.runQuery("t:me", {}, as("u1")).value).toMatchObject({ id: "u1", name: "Ana" });
    expect(e.runMutation("t:rename", {}, as("u1")).value).toBe("Ana");
    expect(e.runQuery("t:me", {}, as("u2")).value).toBeNull();
    expect(e.runQuery("t:me", {}).value).toBeNull();
  });

  test("reads the identity (no shared result) and the row (reactive)", () => {
    const e = seeded("org:acme");
    deliver(e);
    for (const ctx of [as("u1"), as("u2"), {}]) {
      const identity = { read: false };
      const r = e.runQuery("t:me", {}, ctx as any, { identity });
      expect(identity.read).toBe(true);
      expect(r.readSet.some((x) => x.table === "auth:user")).toBe("identity" in ctx);
    }
  });

  test("throws where the shard has no copy, instead of answering signed out", () => {
    expect(code(() => seeded("global:main").runQuery("t:me", {}, as("u1")))).toBe("WrongShard");
    expect(code(() => seeded("org:acme").runQuery("t:me", {}, as("u1")))).toBe("Unavailable");
    expect(code(() => seeded("org:acme").runQuery("t:gated", {}, as("u1")))).toBe("Unavailable");
    // The reason that keeps a state which ends by itself from the app's `onError`.
    expect(() => seeded("org:acme").runQuery("t:me", {}, as("u1"))).toThrow(expect.objectContaining({ data: { reason: "copying" } }));
    // While the first copy arrives, a row that is here answers; a missing one may still come.
    const half = seeded("org:acme");
    deliver(half, {});
    expect(half.runQuery("t:me", {}, as("u1")).value).toMatchObject({ name: "Ana" });
    expect(code(() => half.runQuery("t:me", {}, as("u2")))).toBe("Unavailable");
    expect(seeded("global:main").runQuery("t:me", {}).value).toBeNull();
    const plain = createEngine({ schema: base, functions: { "t:me": me }, driver: createNodeSqliteDriver() });
    plain.migrate();
    expect(code(() => plain.runQuery("t:me", {}, as("u1")))).toBe("InvalidFunction");
  });

  test("a shard of a kind that never gets the copy is the wrong shard; one that does, before the first copy, is not ready yet", () => {
    const at = (shard: string, shardKind: string | undefined) => {
      const e = createEngine({ schema: withReplicas(base, [{ ...member, shardKind }, { ...user, shardKind }]), functions: app, driver: createNodeSqliteDriver(), shardName: () => shard });
      e.migrate();
      return code(() => e.runQuery("t:me", {}, as("u1")));
    };
    expect(at("user:u1", "org")).toBe("WrongShard");
    expect(at("org:acme", "org")).toBe("Unavailable");
    expect(at("org:acme", "workspace")).toBe("WrongShard");
    expect(at("workspace:acme", "workspace")).toBe("Unavailable");
    // A Worker built by an older ember-auth does not say the kind.
    expect(at("user:u1", undefined)).toBe("Unavailable");
    // The kind is not part of the schema: naming it changes no deployed app's version.
    expect(withReplicas(base, [{ ...user, shardKind: "org" }]).manifest).toEqual(withReplicas(base, [user]).manifest);
  });

  test("refuses a component's function, which has no table of the app's", () => {
    const c = defineComponent({ name: "c", schema: defineSchema({ tables: { rows: defineTable({ n: v.number() }) } }), functions: { lib: { me } } });
    const { schema: all, functions } = composeApp({ schema, functions: { t: { me } }, app: defineApp().use(c) });
    const e = createEngine({ schema: all, functions: { ...functions, "_ember:replicaApply": replicaApplyFunction(() => all.manifest) }, driver: createNodeSqliteDriver(), shardName: () => "org:acme" });
    e.migrate();
    deliver(e as never);
    expect(e.runQuery("t:me", {}, as("u1")).value).toMatchObject({ name: "Ana" });
    const name = [...Object.keys(functions)].find((f) => f.endsWith("lib:me"))!;
    expect(() => e.runQuery(name, {}, as("u1"))).toThrow(/a component takes the user as an argument/);
  });

  test("finds a user with a numeric id (the token's subject is text)", () => {
    const numeric = withReplicas(base, [{ ...user, idType: "number" }]);
    const e = createEngine({ schema: numeric, functions: { "_ember:replicaApply": replicaApplyFunction(() => numeric.manifest), "t:me": me }, driver: createNodeSqliteDriver(), shardName: () => "org:acme" });
    e.migrate();
    e.runMutation("_ember:replicaApply", { source: "auth", snapshot: { id: "s1", first: true, rows: [{ table: "auth:user", id: 7, doc: { name: "Ana" } }], end: { cut: 1 } } });
    expect(e.runQuery("t:me", {}, as("7")).value).toMatchObject({ id: 7, name: "Ana" });
    expect(e.runQuery("t:me", {}, as("8")).value).toBeNull();
  });
});

test("a delivery flushes the transaction state its triggers filled; a flush that throws fails the delivery whole, for a retry", () => {
  let fail = true;
  const roles = defineTxnState("roles", {
    create: () => [] as string[],
    flush: (ctx, xs) => {
      ctx.db.insert("notes", { text: xs.join() });
      if (fail) throw new Error("not yet");
    },
  });
  const triggers = { "auth:member": (ctx: any, c: any) => void ctx.txn.get(roles).push(`${c.newDoc.userId} ${c.newDoc.role}`) };
  const all = { ...fns, "t:notes": queryGeneric({ args: {}, handler: (ctx) => (ctx.db as any).query("notes").collect().map((n: any) => n.text) }) };
  const engine = createEngine({ schema, functions: all, driver: createNodeSqliteDriver(), now: () => 1000, triggers });
  engine.migrate();
  const rows = [up(1, "m1", { userId: "u1", role: "admin", createdAt: 1 }), up(2, "m2", { userId: "u2", role: "member", createdAt: 1 })];
  const deliver = () => engine.runMutation("_ember:replicaApply", { source: "auth", prev: 0, rows } satisfies ReplicaApplyArgs);
  const read = (fn: string) => engine.runQuery(fn).value as unknown[];
  expect(deliver).toThrow("not yet");
  expect([read("t:all"), read("t:notes")]).toEqual([[], []]);
  fail = false;
  deliver();
  expect(read("t:all")).toHaveLength(2);
  expect(read("t:notes")).toEqual(["u1 admin,u2 member"]);
});
