// The host supplies the id and independently inspects the committed token after losing one patch.
import { defineErrors, fromAuth, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type GenericId, type SqlDriver } from "@freecorps/ember-server";
import { rootRangeEngine } from "../../../packages/server/src/range-storage.ts";

export const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) },
  tables: { roots: defineTable({ org: v.string(), n: v.number() }, { idPrefix: "root" }).shard("org", "org") } });

// Only the published first owner holds every child and every forwarding entry.
export const publishedSchema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
  roots: defineTable({ org: v.string(), n: v.number() }, { idPrefix: "root" }).shard("org", "org"),
  items: defineTable({ org: v.string(), root: v.id("roots"), n: v.number() }, { idPrefix: "item" })
    .shard("org", "org").within("roots", "root"),
} });

export const readItem = queryGeneric({ args: { id: v.id("items") },
  handler: ({ db }, { id }) => db.get(id)?.n ?? null });

export const editItem = (reverse: boolean) => mutationGeneric({
  args: reverse ? { root: v.id("roots"), id: v.id("items") } : { id: v.id("items"), root: v.id("roots") },
  handler: ({ db }, { id, root }) => {
    const item = db.get(id);
    const n = item ? Number(item.n) + 1 : 1;
    if (item) db.patch(id, { n });
    else db.insert("items", { org: "new", root, n }, { id });
    return n;
  },
});

export const getRoot = queryGeneric({ args: { id: v.id("roots") }, handler: (ctx, { id }) => ({
  n: ctx.db.get(id)?.n ?? null, time: ctx.now, subject: ctx.auth.getUserIdentity()?.subject ?? null,
}) });

const errors = defineErrors({ WrongRange: { message: "Out of bounds", data: v.int64(), status: 409 } });
export const bounded = queryGeneric({ shard: { org: fromAuth("org") }, args: { id: v.id("roots") },
  errors: [errors.WrongRange], handler: (ctx, { id }) => {
    const n = Number(ctx.db.get(id)?.n ?? 0);
    if (n > 2) throw errors.WrongRange(BigInt(n));
    return n;
  } });

export const refused = queryGeneric({ shard: { org: fromAuth("org") }, args: { id: v.id("roots"), sql: v.boolean() },
  handler: ({ db }, { sql }) => {
    try {
      if (sql) db.sql`SELECT 1`;
      else db.query("roots").first();
    } catch { return "partial"; }
    return "escaped";
  } });

export const byClaim = queryGeneric({ shard: { org: fromAuth("org") }, args: { id: v.id("roots") },
  handler: (ctx, { id }) => ctx.db.get(id)?.n ?? null });
export const byArgument = queryGeneric({ shard: { org: "tenant" }, args: { id: v.id("roots"), tenant: v.string() },
  handler: (ctx, { id }) => ctx.db.get(id)?.n ?? null });

export const postRoot = mutationGeneric({ sensitive: true, shard: { org: fromAuth("org") },
  args: { id: v.id("roots") }, handler: ({ db }, { id }) => {
    const row = db.get(id);
    const n = Number(row?.n ?? 0) + 1;
    if (row) db.patch(id, { n });
    else db.insert("roots", { org: "empty", n }, { id });
    return n;
  } });

export const bump = mutationGeneric({ sensitive: true, args: { id: v.id("roots"), fail: v.optional(v.boolean()) },
  handler: ({ db, auth }, { id, fail }) => {
    const row = db.get(id);
    const n = row ? Number(row.n) + 1 : 1;
    if (row) db.patch(id, { n });
    else db.insert("roots", { org: "new", n }, { id });
    if (fail) throw new Error("abort published patch");
    return { n, subject: auth.getUserIdentity()?.subject };
  },
});

export const increment = mutationGeneric({ args: { id: v.id("roots") }, handler: ({ db }, { id }) => {
  const n = Number(db.get(id)!.n) + 1;
  db.patch(id, { n });
  return n;
} });

export function patchRoot(driver: SqlDriver, time: number, args: unknown, lo: number, hi: number) {
  const engine = rootRangeEngine({ schema, driver, now: () => time }, "org:a", "open", { lo, hi, draws: 8 });
  return JSON.stringify(engine.runMutation(increment, args).value);
}

export function writeRoot(driver: SqlDriver, time: number, key: string, n: number, interval?: { lo: number; hi: number; draws: number }, org = "a") {
  const engine = rootRangeEngine({ schema, driver, now: () => time }, "org:" + org, n === 1 ? "create" : "open", interval);
  const id = key as GenericId<"roots">;
  engine.runMutation(mutationGeneric({ handler: ctx => {
    if (n === 1) ctx.db.insert("roots", { org, n }, { id });
    else ctx.db.patch(id, { n });
  } }), {});
}

const grouped = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
  roots: defineTable({ org: v.string() }, { idPrefix: "root" }).shard("org", "org"),
  items: defineTable({ org: v.string(), root: v.id("roots"), n: v.optional(v.number()) }, { idPrefix: "item" }).shard("org", "org").within("roots", "root"),
  parts: defineTable({ org: v.string(), item: v.id("items") }).shard("org", "org").within("items", "item"),
} });

const collision = defineErrors({ RangeCoordinatorRequired: { message: "Blocked", data: v.int64() } });

// A proof must hold even when the handler skips the id entirely.
export const groupApp = { schema: grouped, functions: {
  "items:touch": mutationGeneric({ args: { id: v.id("items"), other: v.id("roots"), mode: v.string() },
    errors: [collision.RangeCoordinatorRequired],
    handler: ({ db }, { id, other, mode }) => {
      const n = Number(db.get(id)!.n ?? 0) + 1;
      db.patch(id, { n });
      if (mode === "app") throw collision.RangeCoordinatorRequired(BigInt(n));
      try {
        if (mode === "nonlocal id") db.get(other);
        if (mode === "scan") db.query("roots").first();
        if (mode === "sql") db.sql`SELECT 1`;
      } catch { /* Try to commit the patch despite the refusal. */ }
      return n;
    } }),
  "items:count": queryGeneric({ args: { id: v.id("items") }, handler: ({ db }, { id }) => db.get(id)?.n ?? null }),
  "items:parent": queryGeneric({ args: { id: v.id("items"), skip: v.boolean() },
    handler: ({ db }, { id, skip }) => skip ? true : db.get(id)?.root ?? null }),
  "items:attach": mutationGeneric({ args: { id: v.id("items"), root: v.id("roots"), skip: v.boolean() },
    handler: ({ db }, { id, root, skip }) => {
      if (skip) return true;
      const previous = db.get(id)!.root;
      db.patch(id, { root });
      return previous;
    } }),
} };

type Bounds = { lo: number; hi: number };

export function groupEngine(driver: SqlDriver, time: number, mode: "create" | "open", bounds?: Bounds) {
  return rootRangeEngine({ schema: grouped, driver, now: () => time, random: () => 0.5 }, "org:a", mode,
    bounds && { lo: bounds.lo, hi: bounds.hi, draws: 128, groups: true });
}

export function writeGroup(driver: SqlDriver, time: number, ids: [string, string, string], step: "create" | "attach" | "delete", bounds?: Bounds) {
  const engine = groupEngine(driver, time, step === "create" ? "create" : "open", bounds);
  const [a, b, item] = ids as [GenericId<"roots">, GenericId<"roots">, GenericId<"items">];
  engine.runMutation(mutationGeneric({ handler: ({ db }) => {
    if (step === "attach") return db.patch(item, { root: b });
    if (step === "delete") return db.delete(item);
    db.insert("roots", { org: "a" }, { id: a });
    db.insert("roots", { org: "a" }, { id: b });
    db.insert("items", { org: "a", root: a }, { id: item });
    db.insert("parts", { org: "a", item });
    db.delete(a);
  } }), {});
}

// Attempt an out-of-range operation after a local write. Even when the handler
// catches the refusal, neither the earlier write nor its forwards may commit.
export function probeGroup(driver: SqlDriver, time: number, bounds: Bounds, ids: [string, string, string, string]) {
  const engine = groupEngine(driver, time, "open", bounds);
  const [b, item, other, parent] = ids as [GenericId<"roots">, GenericId<"items">, GenericId<"items">, GenericId<"roots">];
  return {
    read: (id: string) => engine.runQuery(queryGeneric({ handler: ({ db }) => db.get(id as GenericId<"items">)?.root ?? null }), {}).value,
    attempt: (op: "get" | "insert" | "patch" | "parent") => engine.runMutation(mutationGeneric({ handler: ({ db }) => {
      if (op === "parent") db.delete(b);
      else db.patch(item, { root: b });
      try {
        if (op === "get") db.get(other);
        else if (op === "insert") db.insert("items", { org: "a", root: b }, { id: other });
        else if (op === "patch") db.patch(other, { root: b });
        else db.patch(item, { root: parent });
      } catch { /* try to commit the earlier write */ }
    } }), {}),
  };
}

// The host picks the interval independently. Both wrong-range reads and writes are
// attempted after a local patch. A handler that catches the error must still lose the patch.
export function checkPoint(driver: SqlDriver, time: number, local: string, remote: string, lo: number, hi: number, write: boolean) {
  const options = { schema, driver, now: () => time, random: () => 0.5 };
  const e = rootRangeEngine(options, "org:a", "create", { lo, hi, draws: 8 });
  const id = local as GenericId<"roots">;
  const other = remote as GenericId<"roots">;
  e.runMutation(mutationGeneric({ handler: ({ db }) => db.insert("roots", { org: "a", n: 1 }, { id }) }), {});
  try {
    e.runMutation(mutationGeneric({ handler: ({ db }) => {
      db.patch(id, { n: 2 });
      try {
        if (write) db.insert("roots", { org: "a", n: 3 }, { id: other });
        else db.get(other);
      } catch { /* the application wants to commit anyway */ }
    } }), {});
  } catch (error) {
    if (error instanceof Error && error.message === "Static range refused nonlocal id") return true;
    throw error;
  }
  return false;
}
