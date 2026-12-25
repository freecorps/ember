// `ember migrate convex` (#238): a cache that keeps a failed load, in whole apps. Each runs as it was written, under convex-helpers,
// and converted, on Ember's engine: the cache is asked by a trigger, by functions of several files, and by an action too.
import { describe, expect, it } from "vitest";
import { answered, app, type Call, HEAD, holes } from "./migrate-app.ts";

const CACHE = `export type Run = { notes: Map<string, Promise<string>> };
export const newRun = (): Run => ({ notes: new Map() });
async function find(ctx: { db: QueryCtx["db"] }, body: string): Promise<string> {
  const doc = (await ctx.db.query("docs").collect()).find((d) => d.body === body);
  if (!doc) throw new Error("no " + body);
  return "has " + doc.body;
}
export function noteOf(ctx: { db: QueryCtx["db"] }, run: Run, body: string): Promise<string> {
  const hit = run.notes.get(body);
  if (hit) return hit;
  const pending = find(ctx, body);
  run.notes.set(body, pending);
  return pending;
}
`;
/** Asks twice for what is written between: the second time the failure is there, in Convex. */
const twice = (ask = "noteOf(ctx, run, \"late\")") => `const run = newRun(); const out: string[] = [];
  for (const by of ["first", "second"]) {
    try { out.push(await ${ask}); } catch (e) { out.push(by + " " + (e as Error).message); }
    await ctx.db.insert("docs", { body: "late" });
  }`;
const f = (body: string, by = "mutation") => `export const f = ${by}({ args: { id: v.id("docs") }, handler: async (ctx: any, args: any) => { ${body} } } as any);\n`;
const typed = (s: string) => s.replace("(ctx: any, args: any)", "(ctx: MutationCtx)");
const CALLS: Call[] = [{ fn: "f", kind: "mutation" }];
const KEPT = "first no late,second no late";
let n = 0;
async function converted(b: string, files: Record<string, string> = {}) {
  const a = await app(`kept-${++n}`, HEAD + b, files);
  const out = await answered(a, CALLS, [undefined]);
  expect(holes(out)).toEqual({});
  return { out: out.f!, r: a.r, text: a.text };
}

describe("a cache that keeps a failed load", () => {
  it("is asked by a trigger", async () => {
    const setup = `const triggers = new Triggers<any, MutationCtx>();
triggers.register("audit", async (ctx, change) => {
  if (change.operation !== "insert" || change.newDoc.by !== "go") return;
  ${twice()}
  await ctx.db.insert("docs", { body: out.join() });
});
const own = customMutation(mutation, customCtx(triggers.wrapDB as any));
`;
    const { out, r } = await converted(`${CACHE}${setup}${f('await ctx.db.insert("audit", { by: "go" }); return (await ctx.db.query("docs").collect()).map((d: any) => d.body);', "own")}`);
    expect(out.original).toEqual([{ value: ["secret", "late", "late", KEPT] }]);
    expect(out.converted).toEqual(out.original);
    expect(r.findings.some((x) => x.code === "kept-load")).toBe(true);
  });
  it("is shared by functions of several files", async () => {
    const { out, r } = await converted(`import { newRun } from "./cache";\nimport { labelOf } from "./labels";\nimport { shout } from "./shout";\n${typed(f(`${twice('labelOf(ctx, run, "late")')} try { out.push(await shout(ctx, run)); } catch (e) { out.push((e as Error).message); } return out.join();`))}`, {
      "cache.ts": `import type { QueryCtx } from "./_generated/server";\n${CACHE}`,
      "labels.ts": `import type { QueryCtx } from "./_generated/server";\nimport { noteOf, type Run } from "./cache";\nexport const labelOf = async (ctx: QueryCtx, run: Run, body: string) => "label " + (await noteOf(ctx, run, body));\n`,
      "shout.ts": `import type { QueryCtx } from "./_generated/server";\nimport { noteOf, type Run } from "./cache";\nexport async function shout(ctx: QueryCtx, run: Run) { return (await noteOf(ctx, run, "late")).toUpperCase(); }\n`,
    });
    expect(out.original).toEqual([{ value: `${KEPT},no late` }]);
    expect(out.converted).toEqual(out.original);
    expect(r.outputs["cache.ts"]).toContain("Kept<string>");
  });
  it("is asked by an action too, where it stays as it was, and nothing that has it converts", async () => {
    const { out, r, text } = await converted(`${CACHE}export const act = action({ args: {}, handler: async (ctx) => { const run = newRun(); try { return await noteOf(ctx as any, run, "late"); } catch { return "none"; } } });\n${typed(f(`${twice()} return out.join();`))}`);
    expect(out.original).toEqual([{ value: KEPT }]);
    expect(out.converted).toEqual([{ error: "refused" }]);
    expect(text).not.toContain("keep(");
    expect(r.findings.filter((x) => x.severity === "manual").map((x) => x.message).join("\n")).toMatch(/mutation f stays async because it awaits `noteOf`/);
  });
});
