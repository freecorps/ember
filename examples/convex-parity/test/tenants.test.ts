// Code that walks the schema, as a Convex app writes it (#245): `validator.kind`, `.members`, `.fields`, ...,
// `schema.doc("t")`, `schema.id("t")`, `schema.tables.t.export()`, on workerd. It erases one tenant's rows: a table it
// did not see (a union, a nested id) would keep them and the erasure would still report success.
import { describe, expect, it } from "vitest";
import { testClient } from "@freecorps/ember-example-testing";
import { api } from "../ember/_generated/api";

describe("erasing a tenant by walking the schema", () => {
  it("every table that may name the tenant is visited: an object, one variant of a union (its field a string or a number in the others), a nested array", async () => {
    const client = testClient();
    const plan = await client.query(api.tenants.plan, {});
    expect(plan).toEqual({ tickets: "by_tenant", activity: null, settings: null, boards: null });
    const erase = async (tenant: typeof a) => {
      const erased: Record<string, number> = {};
      for (const table of Object.keys(plan)) erased[table] = await client.mutation(api.tenants.eraseFrom, { tenant, table });
      return erased;
    };
    const a = await client.mutation(api.tenants.seed, { name: "a" });
    const b = await client.mutation(api.tenants.seed, { name: "b" });
    expect(await erase(a)).toEqual({ tickets: 1, activity: 1, settings: 1, boards: 1 });
    expect(await erase(a)).toEqual({ tickets: 0, activity: 0, settings: 0, boards: 0 });
    // The `returns: v.array(schema.doc("activity"))` accepts both variants.
    const left = await client.query(api.tenants.activity, {});
    expect(left.map((x) => (x.kind === "signup" ? x.tenantId : x.version)).sort()).toEqual(["a", "b", b].sort());
    // The other variants' settings are still there, each found by a value of its own type.
    const settings = async (value: string | number) => (await client.query(api.tenants.settingsOf, { value })).map((x) => x.kind);
    expect([await settings("a"), await settings(7), await settings("7"), await settings(a), await settings(b)]).toEqual([["theme"], ["limit", "limit"], [], [], ["owner"]]);
    client.close();
  });
});
