// Code that walks the schema, as a Convex app writes it (#245): `validator.kind`, `.members`, `.fields`, ...,
// `schema.doc("t")`, `schema.id("t")`, `schema.tables.t.export()`, on workerd. It erases one tenant's rows: a table it
// did not see (a union, a nested id) would keep them and the erasure would still report success.
import { describe, expect, it } from "vitest";
import { testClient } from "@freecorps/ember-example-testing";
import { api } from "../ember/_generated/api";

describe("erasing a tenant by walking the schema", () => {
  it("every table that may name the tenant is visited: an object, one variant of a union, a nested array", async () => {
    const client = testClient();
    const plan = await client.query(api.tenants.plan, {});
    expect(plan).toEqual({ tickets: "by_tenant", activity: null, boards: null });
    const erase = async (tenant: typeof a) => {
      const erased: Record<string, number> = {};
      for (const table of Object.keys(plan)) erased[table] = await client.mutation(api.tenants.eraseFrom, { tenant, table });
      return erased;
    };
    const a = await client.mutation(api.tenants.seed, { name: "a" });
    const b = await client.mutation(api.tenants.seed, { name: "b" });
    expect(await erase(a)).toEqual({ tickets: 1, activity: 1, boards: 1 });
    expect(await erase(a)).toEqual({ tickets: 0, activity: 0, boards: 0 });
    // The `returns: v.array(schema.doc("activity"))` accepts both variants.
    const left = await client.query(api.tenants.activity, {});
    expect(left.map((x) => (x.kind === "signup" ? x.tenantId : x.version)).sort()).toEqual(["a", "b", b].sort());
    client.close();
  });
});
