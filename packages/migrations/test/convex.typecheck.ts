// The types of `/convex`, as Convex's: checked by `tsc -b`, never run.
import { defineSchema, defineTable, internalMutationGeneric, v, type ActionCtx, type DataModelFromSchema, type MutationBuilder, type MutationCtx, type QueryCtx, type RegisteredMutation } from "@freecorps/ember-server";
import { Migrations, runToCompletion, type MigrationArgs, type MigrationFunctionReference, type MigrationResult, type MigrationsComponent, type MigrationStatus } from "../src/convex.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};
declare const component: MigrationsComponent;
declare const m: MutationCtx;
declare const q: QueryCtx;
declare const a: ActionCtx;
declare const ref: MigrationFunctionReference;

const schema = defineSchema({ tables: { orgs: defineTable({ name: v.string(), plan: v.optional(v.string()) }).index("by_plan", ["plan"]) } });
type DataModel = DataModelFromSchema<typeof schema>;
const internalMutation = internalMutationGeneric as MutationBuilder<DataModel, "internal">;

// With the schema, with the data model, and with neither (any table).
const migrations = new Migrations(component, { internalMutation, schema });
const byModel = new Migrations<DataModel>(component, { internalMutation });
new Migrations(component).define({ table: "anything", migrateOne: () => ({ plan: "free" }) });

const setPlan = migrations.define({
  table: "orgs",
  batchSize: 10,
  customRange: (query) => query.withIndex("by_plan", (r) => r.eq("plan", undefined)),
  migrateOne: (ctx, doc) => {
    assert<Equal<typeof doc.plan, string | undefined>>();
    ctx.db.patch(doc._id, { plan: "free" });
  },
});
assert<Equal<typeof setPlan, RegisteredMutation<"internal", MigrationArgs, MigrationResult>>>();
byModel.define({ table: "orgs", migrateOne: () => ({ plan: "free" }) });

// @ts-expect-error no such table
migrations.define({ table: "nope", migrateOne: () => {} });
// @ts-expect-error a plan is a string
migrations.define({ table: "orgs", migrateOne: () => ({ plan: 1 }) });
// @ts-expect-error a plan is a string, by the data model too
byModel.define({ table: "orgs", migrateOne: () => ({ plan: 1 }) });
// @ts-expect-error no such index
migrations.define({ table: "orgs", customRange: (query) => query.withIndex("by_name"), migrateOne: () => {} });
// @ts-expect-error a mutation is synchronous (PLAN D6)
migrations.define({ table: "orgs", migrateOne: async () => ({ plan: "free" }) });

migrations.runner();
migrations.runner(ref);
migrations.runner([ref, ref]);

const one = migrations.runOne(m, ref, { cursor: null, batchSize: 1, dryRun: false, reset: true });
const oneInAction = migrations.runOne(a, ref);
const series = migrations.runSerially(m, [ref]);
const statuses = migrations.getStatus(q, { migrations: [ref, "setPlan"], limit: 1 });
const statusesInAction = migrations.getStatus(a, {});
const canceled = migrations.cancel(m, "setPlan");
const allCanceled = migrations.cancelAll(a);
const completed = runToCompletion(a, component, ref, { name: "x", cursor: null, batchSize: 1, dryRun: false });
assert<Equal<typeof one, MigrationStatus>>();
assert<Equal<typeof oneInAction, Promise<MigrationStatus>>>();
assert<Equal<typeof series, MigrationStatus | undefined>>();
assert<Equal<typeof statuses, MigrationStatus[]>>();
assert<Equal<typeof statusesInAction, Promise<MigrationStatus[]>>>();
assert<Equal<typeof canceled, MigrationStatus>>();
assert<Equal<typeof allCanceled, Promise<MigrationStatus[]>>>();
assert<Equal<typeof completed, Promise<MigrationStatus>>>();
// @ts-expect-error a query ctx starts nothing
migrations.runOne(q, ref);

// A helper of the app takes the app's own `MutationCtx`, whose claims are typed (`_generated/claims.d.ts`).
declare function rename(ctx: MutationCtx<DataModel, { sid: string; org?: string }>, id: string): void;
migrations.define({ table: "orgs", migrateOne: (ctx, doc) => rename(ctx, doc._id) });
