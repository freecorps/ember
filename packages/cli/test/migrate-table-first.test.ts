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

  it("a helper with an optional last argument is of both forms, as on Convex: by whether that one is `undefined`", async () => {
    // (As the wrappers of older convex-helpers are written: they hand on what they were given.)
    const forward = `async function maybe(ctx: QueryCtx, a: any, b?: any) { return await ctx.db.get(a, b); }
async function change(ctx: MutationCtx, a: any, b: any, c?: any) { await ctx.db.patch(a, b, c); }
async function swap(ctx: MutationCtx, a: any, b: any, c?: any) { await ctx.db.replace(a, b, c); }
async function drop(ctx: MutationCtx, a: any, b?: any) { await ctx.db.delete(a, b); }
`;
    const row = `return (await ctx.db.query("docs").collect()).map((d: any) => d.body);`;
    const b = [
      HEAD,
      forward,
      q("alone", `(await maybe(ctx, id))?.body`),
      q("both", `(await maybe(ctx, "docs", id))?.body`),
      q("written", `(await ctx.db.get(id, undefined as never))?.body`),
      q("noId", `await maybe(ctx, "docs")`),
      m("changed", `await change(ctx, id, { body: "a" }); ${row}`),
      m("changedIn", `await change(ctx, "docs", id, { body: "b" }); ${row}`),
      m("put", `await swap(ctx, id, { body: "c" }); ${row}`),
      m("dropped", `await drop(ctx, id); ${row}`),
      m("caught", `try { await change(ctx, id, { body: "d" }); await drop(ctx, id); } catch { return "caught"; } ${row}`),
      m("noIdCaught", `try { await drop(ctx, "docs"); } catch { return "caught"; } ${row}`),
    ].join("");
    const a = await app("table-first-optional", b);
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    const want = { alone: "secret", both: "secret", written: "secret", changed: ["a"], changedIn: ["b"], put: ["c"], dropped: [], caught: [], noIdCaught: "caught" };
    const out = await compare(a, Object.keys(want).map((fn) => ({ fn, kind: ["alone", "both", "written"].includes(fn) ? ("query" as const) : ("mutation" as const) })));
    for (const [fn, value] of Object.entries(want)) expect(out[fn], fn).toEqual({ original: [{ value }, { value }], converted: [{ value }, { value }] });
    const { noId } = await compare(a, [{ fn: "noId", kind: "query" }]);
    for (const o of [...noId!.original, ...noId!.converted]) expect(o).toHaveProperty("error");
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
      // (An argument that is \`undefined\`, or may be: the first is the id, or either.)
      idAlone: `delete(id as Id<"docs">, undefined as never)`,
      mayBe: `delete(id as Id<"docs">, table as any as Id<"docs"> | undefined)`,
    };
    const { r } = await app("table-first-triggers", `${HEAD}${TABLES}const OTHER = "audit" as const;\n${triggers}${Object.entries(all).map(([k, x]) => caught(k, x)).join("")}`, {}, true);
    const from = `${HEAD}${TABLES}const OTHER = "audit" as const;\n${triggers}`.split("\n").length;
    const hit = r.findings.filter((f) => f.severity === "manual" && /and the mutation go(es)? on\b/.test(f.message)).map((f) => Object.keys(all)[f.line - from]);
    expect(hit).toEqual(["literal", "constant", "either", "any", "removed", "idAlone", "mayBe"]);
  });

  it("items of a list that read the rows that others write: by the id, which is the second argument", async () => {
    const each = (name: string, body: string) => `export const ${name} = mutation({ args: { rows: v.array(v.object({ id: v.id("docs"), to: v.id("docs") })), table: v.string() }, handler: async (ctx, { rows, table }) => { await Promise.all(rows.map(async (row) => { ${body} })); } });\n`;
    const all = {
      literal: `const d = await ctx.db.get("docs", row.to); await ctx.db.patch("docs", row.to, { body: d!.body + "x" });`,
      variable: `const d = await ctx.db.get(table as "docs", row.to); await ctx.db.patch(table as "docs", row.to, { body: d!.body + "x" });`,
      constant: `const d = await ctx.db.get(DOCS, row.to); await ctx.db.insert("audit", { by: d!.body });`,
      forwarded: `const d = await ctx.db.get(row.to as any, undefined); await ctx.db.patch(row.to, { body: d!.body + "x" });`,
      optional: `const d = await ctx.db.get(table as any, row.id as Id<"docs"> | undefined); await ctx.db.patch(row.id, { body: d!.body + "x" });`,
      apart: `const d = await ctx.db.get("docs", row.to); await ctx.db.insert("audit", { by: d!.body });`,
    };
    const head = `${HEAD}${TABLES}`;
    const { r } = await app("table-first-rows", `${head}${Object.entries(all).map(([k, x]) => each(k, x)).join("")}`, {}, true);
    const from = head.split("\n").length;
    expect(r.findings.filter((f) => f.code === "parallel-writes").map((f) => Object.keys(all)[f.line - from])).toEqual(["literal", "variable", "forwarded", "optional"]);
  });
});
