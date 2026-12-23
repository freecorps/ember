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
    ctx.db.insert("settings", { kind: "theme", value: name });
    ctx.db.insert("settings", { kind: "limit", value: 7 });
    ctx.db.insert("settings", { kind: "owner", value: tenant });
    ctx.db.insert("boards", { name, sharedWith: [{ tenant, role: "viewer" }] });
    ctx.db.insert("boards", { name });
    return tenant;
  },
});

/**
 * Erases every row of one table that names the tenant; returns how many. The caller runs it for each table of `plan`:
 * one transaction per table, so a large tenant does not have to fit in one.
 */
export const eraseFrom = mutation({
  args: { tenant: v.id("tenants"), table: v.string() },
  returns: v.number(),
  handler: (ctx, { tenant, table }) => {
    const rows = ctx.db.query(table as TableNames).collect().filter((row) => holds(row, tenant));
    // eslint-disable-next-line ember/no-db-in-loop -- one tenant's rows of one table; no batch delete to replace it
    for (const row of rows) ctx.db.delete(row._id);
    return rows.length;
  },
});

/** The settings with this value, whichever variant holds it: the index tells `7` from `"7"`. */
export const settingsOf = query({
  args: { value: v.union(v.string(), v.number()) },
  returns: v.array(schema.doc("settings")),
  handler: (ctx, { value }) =>
    ctx.db
      .query("settings")
      .withIndex("by_value", (q) => q.eq("value", value))
      .collect(),
});

export const activity = query({
  args: {},
  returns: v.array(schema.doc("activity")),
  handler: (ctx) => ctx.db.query("activity").collect(),
});
