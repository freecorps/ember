// Due indexes (docs/design/due-indexes.md §2.2): `.due()` exists only on what `.index()` returns, takes a due field of
// that index, an internal mutation over `{ ids, now }` returning nothing or `{ leaseJob }`, and the `where` prefix the
// field needs; `defineSchema` refuses a handler typed for another table's ids. `dueArgs` validates `{ ids, now }`.
// Checked by `tsc -b`.
import { defineSchema, defineTable, dueArgs, unsafeRef, v, type DueResult, type FunctionReference, type GenericId, type Infer } from "../src/index.ts";
import type { ObjectType } from "@freecorps/ember-values";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

/** References as `_generated/api.d.ts` types them (a handler returning nothing is typed `null` there). */
declare const expire: FunctionReference<"mutation", "internal", { ids: GenericId<"sessions">[]; now: number }, null>;
declare const reclaim: FunctionReference<"mutation", "internal", { ids: GenericId<"tasks">[]; now: number }, { leaseJob: string } | null>;
declare const publicExpire: FunctionReference<"mutation", "public", { ids: GenericId<"sessions">[]; now: number }, null>;
declare const query: FunctionReference<"query", "internal", { ids: GenericId<"sessions">[]; now: number }, null>;
declare const returnsNumber: FunctionReference<"mutation", "internal", { ids: GenericId<"sessions">[]; now: number }, number>;
declare const stringIds: FunctionReference<"mutation", "internal", { ids: string[]; now: number }, null>;

const sessions = defineTable({ userId: v.string(), expiresAt: v.optional(v.number()), label: v.string() });
const tasks = defineTable({ state: v.union(v.literal("queued"), v.literal("leased")), leaseExpiresAt: v.union(v.number(), v.null()) });

export const ok = defineSchema({
  tables: {
    sessions: sessions.index("by_expiresAt", ["expiresAt"]).due("expiresAt", expire, { batch: 50, coalesceMs: 1000 }),
    tasks: tasks.index("by_state_lease", ["state", "leaseExpiresAt"]).due("leaseExpiresAt", reclaim, { where: { state: "leased" } }),
    retention: defineTable({ body: v.string() })
      .index("by_created", ["_creationTime"])
      .due("_creationTime", unsafeRef<"mutation">("retention:purge"), { after: 1000 }),
  },
});

// The handler of another table: refused at that table's entry.
defineSchema({
  tables: {
    // @ts-expect-error tasks' handler bound to sessions
    sessions: sessions.index("by_expiresAt", ["expiresAt"]).due("expiresAt", reclaim),
  },
});
// @ts-expect-error the same with the Convex form
defineSchema({ sessions: sessions.index("by_expiresAt", ["expiresAt"]).due("expiresAt", reclaim) });

// A public mutation, a query, another return type, untyped ids: refused by `.due()` itself.
// @ts-expect-error public
sessions.index("a", ["expiresAt"]).due("expiresAt", publicExpire);
// @ts-expect-error a query
sessions.index("a", ["expiresAt"]).due("expiresAt", query);
// @ts-expect-error returns a number
sessions.index("a", ["expiresAt"]).due("expiresAt", returnsNumber);
// @ts-expect-error ids are plain strings
sessions.index("a", ["expiresAt"]).due("expiresAt", stringIds);

// The due field: a number field of the index (or `_creationTime`), not a string one, not another index's.
// @ts-expect-error label is a string
sessions.index("a", ["label", "expiresAt"]).due("label", expire);
// @ts-expect-error userId is not in the index
sessions.index("a", ["expiresAt"]).due("userId", expire);
sessions.index("a", ["expiresAt"]).due("_creationTime", expire, { where: { expiresAt: 1 } });

// `where`: required (and typed) when the due field is not the first.
// @ts-expect-error where is missing
tasks.index("a", ["state", "leaseExpiresAt"]).due("leaseExpiresAt", reclaim);
// @ts-expect-error a value the field does not take
tasks.index("a", ["state", "leaseExpiresAt"]).due("leaseExpiresAt", reclaim, { where: { state: "done" } });
// @ts-expect-error no where on the first field
sessions.index("a", ["expiresAt"]).due("expiresAt", expire, { where: { expiresAt: 1 } });

// `.due()` exists only right after `.index()`.
// @ts-expect-error after .due()
sessions.index("a", ["expiresAt"]).due("expiresAt", expire).due("expiresAt", expire);
// @ts-expect-error on a table
sessions.due("expiresAt", expire);
// @ts-expect-error after .shard() (it returns the table, not what .index() returns)
sessions.index("a", ["expiresAt"]).shard("s", "userId").due("expiresAt", expire);
// @ts-expect-error after .replicated()
sessions.index("a", ["expiresAt"]).replicated().due("expiresAt", expire);

// The due field is `v.number()` (optional or nullable), as defineSchema checks it: not a literal, not `v.any()`.
const odd = defineTable({ one: v.literal(1), anything: v.any(), maybe: v.optional(v.number()), userId: v.string() });
declare const oddExpire: FunctionReference<"mutation", "internal", { ids: GenericId<"odd">[]; now: number }, null>;
// @ts-expect-error a number literal
odd.index("a", ["one"]).due("one", oddExpire);
// @ts-expect-error v.any()
odd.index("a", ["anything"]).due("anything", oddExpire);
odd.index("a", ["maybe"]).due("maybe", oddExpire);
// A where value is never undefined (an optional prefix field still needs a value).
// @ts-expect-error undefined in where
odd.index("a", ["maybe", "_creationTime"]).due("_creationTime", oddExpire, { where: { maybe: undefined } });
odd.index("a", ["maybe", "_creationTime"]).due("_creationTime", oddExpire, { where: { maybe: 5 } });
// `_creationTime` before the due field takes a number (defineSchema accepts it too).
sessions.index("a", ["_creationTime", "expiresAt"]).due("expiresAt", expire, { where: { _creationTime: 5 } });

// Union tables (#245): the merged document's fields; `where` on the discriminator takes its literals.
const events = defineTable(
  v.union(
    v.object({ kind: v.literal("reminder"), at: v.optional(v.number()), text: v.string() }),
    v.object({ kind: v.literal("lease"), at: v.optional(v.number()), holder: v.string() }),
  ),
);
declare const fire: FunctionReference<"mutation", "internal", { ids: GenericId<"events">[]; now: number }, null>;
export const unionOk = defineSchema({ tables: { events: events.index("by_kind_at", ["kind", "at"]).due("at", fire, { where: { kind: "lease" } }) } });
// @ts-expect-error a kind no variant has
events.index("a", ["kind", "at"]).due("at", fire, { where: { kind: "other" } });

// dueArgs: `{ ids: Id<table>[]; now: number }`.
const args = dueArgs("sessions");
assert<Equal<ObjectType<typeof args>, { ids: GenericId<"sessions">[]; now: number }>>();
assert<Equal<Infer<typeof args.ids>, GenericId<"sessions">[]>>();
// The return type is pinned.
assert<Equal<DueResult, void | null | { leaseJob: string }>>();
