import { v, type Validator } from "@freecorps/ember-server";
import type { TableNames } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import schema from "./schema";

/** Whether a value of `validator` may hold a tenant's id, anywhere: written as on Convex, over the validators' `kind`. */
function mayHoldTenant(validator: Validator<any, any, any>): boolean {
  switch (validator.kind) {
    case "id":
      return validator.tableName === "tenants";
    case "object":
      return Object.values(validator.fields).some((f) => mayHoldTenant(f));
    case "union":
      return validator.members.some((m) => mayHoldTenant(m));
    case "array":
      return mayHoldTenant(validator.element);
    case "record":
      return mayHoldTenant(validator.key) || mayHoldTenant(validator.value);
    default:
      return false;
  }
}

const holds = (value: unknown, id: string): boolean => value === id || (typeof value === "object" && value !== null && Object.values(value).some((x) => holds(x, id)));

/** The tables that may name a tenant, and the index that finds its rows (null: scan). */
export const plan = query({
  args: {},
  returns: v.record(v.nullable(v.string())),
  handler: () =>
    Object.fromEntries(
      Object.entries(schema.tables)
        .filter(([, table]) => mayHoldTenant(table.validator))
        .map(([name, table]) => [name, table.export().indexes.find((i) => i.fields[0] === "tenantId")?.indexDescriptor ?? null]),
    ),
});

export const seed = mutation({
  args: { name: v.string() },
  returns: schema.id("tenants"),
  handler: (ctx, { name }) => {
    const tenant = ctx.db.insert("tenants", { name });
    ctx.db.insert("tickets", { tenantId: tenant, title: name });
    ctx.db.insert("activity", { kind: "signup", tenantId: tenant });
    ctx.db.insert("activity", { kind: "deploy", version: name });
    ctx.db.insert("boards", { name, sharedWith: [{ tenant, role: "viewer" }] });
    ctx.db.insert("boards", { name });
    return tenant;
  },
});

/** Erases every row that names the tenant, in every table whose validator says it may. */
export const erase = mutation({
  args: { tenant: v.id("tenants") },
  returns: v.record(v.number()),
  handler: (ctx, { tenant }) => {
    const erased: Record<string, number> = {};
    for (const name of Object.keys(schema.tables) as TableNames[]) {
      if (!mayHoldTenant(schema.tables[name].validator)) continue;
      const rows = ctx.db.query(name).collect().filter((row) => holds(row, tenant));
      for (const row of rows) ctx.db.delete(row._id);
      erased[name] = rows.length;
    }
    return erased;
  },
});

export const activity = query({
  args: {},
  returns: v.array(schema.doc("activity")),
  handler: (ctx) => ctx.db.query("activity").collect(),
});
