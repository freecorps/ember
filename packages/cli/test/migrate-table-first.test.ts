// `ember migrate convex` on `ctx.db.get(table, id)`, and `patch`, `replace` and `delete` with the table first (#662): each stays as
// it is written, since Ember has the same form and refuses an id of another table as Convex does. What the codemod asks of
// a call, which table it reads or writes, is asked of the longer form too, also when the table is in a variable.
import { describe, expect, it } from "vitest";
import { verifyMigration } from "../src/migrate/index.ts";
import { app, compare, HEAD } from "./migrate-app.ts";

const TABLES = `import type { Doc, Id } from "./_generated/dataModel";
type Name = "docs" | "audit";
const DOCS = "docs" as const;
async function read<T extends Name>(ctx: QueryCtx, table: T, id: Id<T>): Promise<Doc<T> | null> { return await ctx.db.get(table, id); }
`;
const q = (name: string, body: string) => `export const ${name} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => ${body} });\n`;
const m = (name: string, body: string) => `export const ${name} = mutation({ args: { id: v.id("docs"), table: v.optional(v.union(v.literal("docs"), v.literal("audit"))) }, handler: async (ctx, { id, table = "docs" }) => { ${body} } });\n`;

describe("the table first", () => {
  it("stays as it is written, and answers as it did: the row, or a refusal", async () => {
    const b = [
      HEAD,
      TABLES,
      q("literal", `(await ctx.db.get("docs", id))?.body`),
      q("constant", `(await ctx.db.get(DOCS, id))?.body`),
      q("helper", `(await read(ctx, "docs", id))?.body`),
      m("patch", `await ctx.db.patch("docs", id, { body: "a" });`),
      m("patchIn", `await ctx.db.patch(table as "docs", id, { body: "b" });`),
      m("remove", `await ctx.db.delete(DOCS, id);`),
      // An id of another table: refused by the server, in Convex and here.
      q("other", `await read(ctx, "audit", id as never)`),
      q("none", `await ctx.db.get("docs", undefined as never)`),
      m("patchOther", `await ctx.db.patch("audit" as "docs", id, { body: "a" });`),
      m("removeOther", `await ctx.db.delete("audit", id as never);`),
    ].join("");
    const a = await app("table-first", b);
    expect(a.r.findings.filter((f) => f.severity !== "info")).toEqual([]);
    for (const call of [`ctx.db.get("docs", id)`, `ctx.db.get(DOCS, id)`, `ctx.db.get(table, id)`, `ctx.db.patch("docs", id, {`, `ctx.db.patch(table as "docs", id, {`, `ctx.db.delete(DOCS, id)`]) expect(a.text).toContain(call);
    const calls = ["literal", "constant", "helper"].map((fn) => ({ fn, kind: "query" as const }));
    const writes = ["patch", "patchIn", "remove"].map((fn) => ({ fn, kind: "mutation" as const }));
    const out = await compare(a, [...calls, ...writes]);
    for (const { fn } of calls) expect(out[fn], fn).toEqual({ original: [{ value: "secret" }, { value: "secret" }], converted: [{ value: "secret" }, { value: "secret" }] });
    for (const { fn } of writes) expect(out[fn], fn).toEqual({ original: [{ value: null }, { value: null }], converted: [{ value: null }, { value: null }] });
    const refused = await compare(a, [{ fn: "other", kind: "query" }, { fn: "none", kind: "query" }, { fn: "patchOther", kind: "mutation" }, { fn: "removeOther", kind: "mutation" }]);
    const why = { other: /not an id of audit/, none: /needs an id string/, patchOther: /not an id of audit/, removeOther: /not an id of audit/ };
    for (const [fn, x] of Object.entries(refused)) {
      expect(x.original.every((o) => "error" in o), fn).toBe(true);
      for (const o of x.converted) expect(o, fn).toEqual({ error: expect.stringMatching(why[fn as keyof typeof why]) });
      expect(x.wrote, fn).toBeUndefined();
    }
    const checked = await verifyMigration(`${a.dir}/ember`, { root: a.dir, compilerOptions: { customConditions: ["@freecorps/ember-source"] } });
    expect(checked.diagnostics.filter((d) => /^b\.ts/.test(d))).toEqual([]);
  }, 120_000);

  it("a write whose error is caught, on a table with a trigger: also by a table in a variable", async () => {
    const triggers = `const triggers = new Triggers<any>();
triggers.register("docs", async (ctx: any) => { await ctx.db.insert("audit", { by: "seen" }); });
const guarded = customMutation(mutation, customCtx(triggers.wrapDB as any));
`;
    const caught = (name: string, call: string) => `export const ${name} = guarded({ args: {}, handler: async (ctx: any, { id, table }: { id: any; table: Name }) => { try { await ctx.db.${call}; } catch {} return 1; } } as any);\n`;
    const all = {
      literal: `patch("docs", id, { body: "x" })`,
      constant: `patch(DOCS, id, { body: "x" })`,
      either: `patch(table, id, { body: "x" })`,
      any: `replace(table as any, id, { body: "x" })`,
      removed: `delete(table, id)`,
      other: `patch("audit", id, { by: "x" })`,
      otherConstant: `patch(OTHER, id, { by: "x" })`,
      otherRemoved: `delete(OTHER, id)`,
    };
    const { r } = await app("table-first-triggers", `${HEAD}${TABLES}const OTHER = "audit" as const;\n${triggers}${Object.entries(all).map(([k, x]) => caught(k, x)).join("")}`, {}, true);
    const from = `${HEAD}${TABLES}const OTHER = "audit" as const;\n${triggers}`.split("\n").length;
    const hit = r.findings.filter((f) => f.severity === "manual" && /and the mutation go(es)? on\b/.test(f.message)).map((f) => Object.keys(all)[f.line - from]);
    expect(hit).toEqual(["literal", "constant", "either", "any", "removed"]);
  });

  it("items of a list that read the rows that others write: by the id, which is the second argument", async () => {
    const each = (name: string, body: string) => `export const ${name} = mutation({ args: { rows: v.array(v.object({ id: v.id("docs"), to: v.id("docs") })), table: v.string() }, handler: async (ctx, { rows, table }) => { await Promise.all(rows.map(async (row) => { ${body} })); } });\n`;
    const all = {
      literal: `const d = await ctx.db.get("docs", row.to); await ctx.db.patch("docs", row.to, { body: d!.body + "x" });`,
      variable: `const d = await ctx.db.get(table as "docs", row.to); await ctx.db.patch(table as "docs", row.to, { body: d!.body + "x" });`,
      constant: `const d = await ctx.db.get(DOCS, row.to); await ctx.db.insert("audit", { by: d!.body });`,
      apart: `const d = await ctx.db.get("docs", row.to); await ctx.db.insert("audit", { by: d!.body });`,
    };
    const head = `${HEAD}${TABLES}`;
    const { r } = await app("table-first-rows", `${head}${Object.entries(all).map(([k, x]) => each(k, x)).join("")}`, {}, true);
    const from = head.split("\n").length;
    expect(r.findings.filter((f) => f.code === "parallel-writes").map((f) => Object.keys(all)[f.line - from])).toEqual(["literal", "variable"]);
  });
});
