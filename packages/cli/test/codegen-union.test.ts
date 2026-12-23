// Union tables through codegen (#245, docs/design/union-tables.md "Types"): `Doc<"t">` in `_generated/dataModel.d.ts`
// is the union of the variants, narrowed by a discriminator as in Convex, the server's `DataModel` agrees with it, a
// query returning such documents prints `Doc<"t">`, and manifest.json carries the variants. The modules below assert
// the types: a mismatch is a codegen warning (a type error).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codegen, type CodegenResult } from "../src/codegen/index.ts";
import type { Project } from "../src/config.ts";
import { cleanup, sampleProject } from "./helpers.ts";

const SCHEMA = `import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export const click = v.object({ kind: v.literal("click"), page: v.string(), x: v.number(), y: v.number() });
export const view = v.object({ kind: v.literal("view"), page: v.string(), durationMs: v.number(), referrer: v.optional(v.string()) });
export default defineSchema({
  tables: {
    events: defineTable(v.union(click, view)).index("by_page", ["page"]).index("by_x", ["x"], { sparse: true }),
    // One name, another type per variant (docs/design/union-tables.md "Fields with several types").
    values: defineTable(v.union(v.object({ kind: v.literal("text"), value: v.string() }), v.object({ kind: v.literal("ref"), value: v.object({ to: v.id("events") }) }))),
  },
});
`;

const EVENTS = `import { v } from "@freecorps/ember-server";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

assert<
  Equal<
    Doc<"events">,
    | { _id: Id<"events">; _creationTime: number; kind: "click"; page: string; x: number; y: number }
    | { _id: Id<"events">; _creationTime: number; kind: "view"; page: string; durationMs: number; referrer?: string }
  >
>();

assert<
  Equal<
    Doc<"values">,
    | { _id: Id<"values">; _creationTime: number; kind: "text"; value: string }
    | { _id: Id<"values">; _creationTime: number; kind: "ref"; value: { to: Id<"events"> } }
  >
>();

export const values = query({
  handler: (ctx) => ctx.db.query("values").collect(),
});

export const texts = query({
  handler: (ctx) => ctx.db.query("values").collect().map((d) => (d.kind === "text" ? d.value.length : d.value.to)),
});

export const track = mutation({
  args: { page: v.string(), x: v.optional(v.number()) },
  handler: (ctx, { page, x }) =>
    x === undefined ? ctx.db.insert("events", { kind: "view", page, durationMs: 0 }) : ctx.db.insert("events", { kind: "click", page, x, y: 0 }),
});

export const mixed = mutation({
  handler: (ctx) => {
    // @ts-expect-error a click with a view's field and without its own
    ctx.db.insert("events", { kind: "click", page: "/", durationMs: 1 });
  },
});

export const byPage = query({
  args: { page: v.string() },
  handler: (ctx, { page }) => ctx.db.query("events").withIndex("by_page", (q) => q.eq("page", page)).collect(),
});

/** Narrowed by the discriminator, with the generated document type. */
export function describeEvent(e: Doc<"events">): string {
  if (e.kind === "click") return \`click at \${e.x},\${e.y}\`;
  return \`view of \${e.durationMs} ms\`;
}

export const one = query({
  args: { id: v.id("events") },
  handler: (ctx, { id }) => ctx.db.get(id),
});

export const clicks = query({
  handler: (ctx) => ctx.db.query("events").withIndex("by_x").collect().map(describeEvent),
});
`;

describe("codegen: union tables", () => {
  let project: Project;
  let result: CodegenResult;
  const gen = (f: string) => readFileSync(join(project.generatedDir, f), "utf8");

  beforeAll(async () => {
    project = sampleProject("codegen-union");
    writeFileSync(join(project.dir, "schema.ts"), SCHEMA);
    writeFileSync(join(project.dir, "messages.ts"), "export {};\n");
    writeFileSync(join(project.dir, "crons.ts"), 'import { cronJobs } from "@freecorps/ember-server";\nexport default cronJobs();\n');
    writeFileSync(join(project.dir, "events.ts"), EVENTS);
    result = await codegen(project);
  }, 120_000);
  afterAll(() => cleanup(project));

  it("Doc<\"events\"> is the union of the variants, narrowed by its discriminator, with no type error", () => {
    expect(result.warnings).toEqual([]);
    const dm = gen("dataModel.d.ts");
    expect(dm).toMatch(/events:\n {4}\| \{\n[\s\S]*kind: "click";[\s\S]*\}\n {4}\| \{\n[\s\S]*kind: "view";[\s\S]*referrer\?: string;\n {4}\};/);
    const api = gen("api.d.ts");
    expect(api).toMatch(/byPage: Query<\{\s*page: string;?\s*\}, Doc<"events">\[\], never>/);
    expect(api).toMatch(/values: Query<[^\n]*Doc<"values">\[\], never>/);
    expect(api).toMatch(/texts: Query<[^\n]*\(Id<"events"> \| number\)\[\], never>/);
    // `Doc<"events"> | null` flattens into the variants and null: printed back as the document.
    expect(api).toMatch(/one: Query<\{\s*id: Id<"events">;?\s*\}, Doc<"events"> \| null, never>/);
  });

  it("manifest.json carries the merged document and the variants", () => {
    const m = JSON.parse(gen("manifest.json")) as { schema: { tables: Record<string, { document: { fields: Record<string, { optional: boolean }> }; variants?: unknown[] }> } };
    const t = m.schema.tables.events!;
    expect(t.variants).toHaveLength(2);
    expect(m.schema.tables.values!.document.fields.value).toMatchObject({ optional: false, shape: { kind: "union", members: [{ kind: "string" }, { kind: "object" }] } });
    expect(Object.fromEntries(Object.entries(t.document.fields).map(([k, f]) => [k, f.optional]))).toEqual({
      kind: false,
      page: false,
      x: true,
      y: true,
      durationMs: true,
      referrer: true,
    });
  });
});
