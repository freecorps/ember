// `ember migrate convex` (#245): who asks which function a call runs, and must not miss one. A member that another object of the
// same type has too, or that is written later, is "not known" by its name (member-writes.ts). That is never "it does nothing": each
// of these is asked with one object of the type, where the item was there before, and with another beside it.
import { describe, expect, it } from "vitest";
import { migrateFiles } from "./migrate-oracle.ts";

const HEAD = `import { mutation, type MutationCtx } from "./_generated/server";
type Id = any;
const once = <T>(load: () => Promise<T>) => { let p: Promise<T> | undefined; return () => (p ??= load()); };
type Desk = { name: () => Promise<string> };
`;
const AUTH = `import { betterAuth } from "better-auth";
import { createClient } from "@convex-dev/better-auth";
import { components } from "./_generated/api";
`;
const CREATE = "\nexport const createAuth = (ctx: any) => betterAuth({ database: authComponent.adapter(ctx) });\n";
/** `kit`: the members of the object that is asked about; `spare`: those of the other; `use`: what is done with one of them; `below`: written beside `use`. */
interface Case { kit: string; spare: string; use: string; item: RegExp; below?: string }
const CASES: Record<string, Case> = {
  "what is given the ctx, gives no Promise, and starts something": {
    kit: `{ note: (ctx: any): void => { void (async () => { await ctx.db.insert("logs", { n: 1 }); await ctx.db.insert("logs", { n: 2 }); })(); } }`,
    spare: "{ note: (ctx: any): void => {} }",
    use: "kit.note(ctx); return 1;",
    item: /^use stays async because it calls `kit\.note\(ctx\)`, which starts /,
  },
  "what each item of a list does with a row that another one writes": {
    kit: `{ take: async (ctx: MutationCtx) => { const n = (await ctx.db.query("books").collect()).length; await ctx.db.insert("books", { n }); } }`,
    spare: "{ take: async (ctx: MutationCtx) => { await ctx.db.get('b' as any); } }",
    use: "await Promise.all([id, id].map(() => kit.take(ctx))); return 1;",
    item: /^use: `ctx\.db\.query\("books"\)` reads `books`, which .* also writes for each item/,
  },
  "a load that is kept once, and comes back to itself": {
    kit: "{ next: async (ctx: MutationCtx, d: Desk): Promise<string> => { await ctx.db.get('b' as any); return await d.name(); } }",
    spare: "{ next: async (ctx: MutationCtx, d: Desk): Promise<string> => { await ctx.db.get('b' as any); return ''; } }",
    use: "const d: Desk = { name: once(async () => { const b: any = await ctx.db.get(id); return b ? b.name : await kit.next(ctx, d); }) }; return await d.name();",
    item: /its load may ask for it again/,
  },
  "a load of a map, that comes back to where it only asks whether there is one": {
    kit: "{ next: async (ctx: MutationCtx, go: Walk, id: Id): Promise<number> => { await ctx.db.get(id); return await go.of(id); } }",
    spare: "{ next: async (ctx: MutationCtx, go: Walk, id: Id): Promise<number> => { await ctx.db.get(id); return 0; } }",
    use: "const seen = new Map<Id, Promise<number>>(); const go: Walk = { of: async (x) => { if (seen.has(x)) return 0; const p = kit.next(ctx, go, x); seen.set(x, p); return (await p) + 1; } }; return await go.of(id);",
    item: /which only asks whether it is in/,
  },
  "a load of a map, that asks the same map for another, where a failure is caught": {
    kit: "{ up: (ctx: MutationCtx, run: Run, b: any): Promise<any> => memo(run.books, b.up, async () => await ctx.db.get(b.up)) }",
    spare: "{ up: (ctx: MutationCtx, run: Run, b: any): Promise<any> => ctx.db.get(b.up) }",
    below: `interface Run { books: Map<Id, Promise<any>> }
function memo<T>(m: Map<Id, Promise<T>>, id: Id, load: () => Promise<T>): Promise<T> { let p = m.get(id); if (!p) { p = load(); m.set(id, p); } return p; }
const book = (ctx: MutationCtx, run: Run, kit: Kit, id: Id): Promise<any> => memo(run.books, id, async () => { const b: any = await ctx.db.get(id); return b?.up ? await kit.up(ctx, run, b) : b; });
`,
    use: "const run: Run = { books: new Map() }; try { return await book(ctx, run, kit, id); } catch { return await book(ctx, run, kit, id); }",
    item: /^book stays async because .*whose failure is caught/,
  },
};
/** The same in files that Better Auth and the schema are in. `files`: with the other object, and the one that is used. */
const APP: Record<string, { kit: string; spare: string; files: (desks: string, kit: string) => Record<string, string>; item: RegExp }> = {
  "a table of the schema, with a name of Better Auth's": {
    kit: "{ tables: () => ({ session: defineTable({ a: v.string() }) }) }",
    spare: "{ tables: () => ({ session: defineTable({ a: v.string() }) }) }",
    files: (desks, kit) => ({
      "schema.ts": `import { defineSchema, defineTable } from "convex/server"; import { v } from "convex/values";
${desks}const kit = ${kit};
export default defineSchema({ books: defineTable({ a: v.string() }), ...kit.tables() });
`,
      "auth.ts": `${AUTH}export const authComponent = createClient<any>(components.betterAuth);${CREATE}`,
    }),
    item: /^the table `session` has the name of one of Better Auth's/,
  },
  "a trigger that can throw": {
    kit: '{ check: (x: any): void => { if (!x) throw new Error("no"); } }',
    spare: "{ check: (x: any): void => {} }",
    files: (desks, kit) => ({
      "auth.ts": `${AUTH}${desks}const kit = ${kit};
const checked = (k: Kit, x: any) => k.check(x);
export const authComponent = createClient<any>(components.betterAuth, { triggers: { user: { onCreate: async (ctx: any, doc: any) => { checked(kit, doc.email); } } } });${CREATE}`,
    }),
    item: /It can throw/,
  },
};
const WAYS: Record<string, (c: Pick<Case, "spare">) => { more: string; calls: string[] }> = {
  "the one object of its type": () => ({ more: "", calls: ["newKit()"] }),
  "with another of its type": (c) => ({ more: `const spare: Kit = ${c.spare};\n`, calls: ["newKit()", "spare"] }),
  "of which one is not seen": (c) => ({ more: `const spare = (given: any): Kit => ({ ...${c.spare}, ...given });\n`, calls: ["newKit()", "spare(a.given)"] }),
  "and it is written later": (c) => ({ more: `const spare = (): Kit => { const k = newKit(); const of: Kit = ${c.spare}; Object.assign(k, of); return k; };\n`, calls: ["newKit()", "spare()"] }),
};
const run = (c: Case, way: string) => {
  const { more, calls } = WAYS[way]!(c);
  return migrateFiles({
    "a.ts": `${HEAD}type Walk = { of: (id: Id) => Promise<number> };
const newKit = () => (${c.kit});
type Kit = ReturnType<typeof newKit>;
${more}${c.below ?? ""}async function use(ctx: MutationCtx, kit: Kit, id: Id): Promise<any> { ${c.use} }
${calls.map((x, i) => `export const f${i} = mutation({ args: {}, handler: async (ctx: MutationCtx, a: any) => await use(ctx, ${x}, a.id) });`).join("\n")}
`,
  });
};
describe.each(Object.entries(CASES))("%s", (_, c) => {
  it.each(Object.keys(WAYS))("%s", (way) => {
    const said = run(c, way).findings.filter((f) => f.severity !== "info").map((f) => f.message);
    // (Of one that is not seen, what is said may be just that.)
    const isSeen = !/not seen|later/.test(way);
    expect(said.filter((m) => c.item.test(m) || (!isSeen && m.startsWith("use stays async ")))).not.toEqual([]);
  });
});
describe.each(Object.entries(APP))("%s", (_, c) => {
  it.each(Object.keys(WAYS))("%s", (way) => {
    const { more, calls } = WAYS[way]!(c);
    const desks = `const newKit = () => (${c.kit});\ntype Kit = ReturnType<typeof newKit>;\n${more}`;
    // (The object that is used is the first: it is of the other that nothing may be concluded.)
    const { findings } = migrateFiles({ "auth.config.ts": "export default { providers: [] };\n", ...c.files(desks, calls[0]!) });
    expect(findings.filter((f) => f.severity !== "info" && c.item.test(f.message))).toHaveLength(1);
  });
});
