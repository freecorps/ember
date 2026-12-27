// A value that a builder keeps for its triggers and that nothing used (#240): in Convex its flush runs in every mutation of the builder, in
// Ember only once something asked for it. A flush that does nothing then (src/migrate/fresh.ts) is the same; for any other the builder asks.
// Each app runs as it was written, under the real convex-helpers, and converted, in Ember's engine.
import { describe, expect, it } from "vitest";
import { ADD, check, input, lend, NEW, reasons, SIGNED, TRIGGER, type Case } from "./migrate-states-app.ts";

/** Functions of the builder that use nothing: one that writes to no table of a trigger, and one that writes nothing. */
const QUIET = `export const quietFn = lend({ args: { id: v.id("docs") }, handler: async (ctx: any) => { await ctx.db.insert("audit", { by: "quiet" }); return 1; } } as any);
export const idleFn = lend({ args: { id: v.id("docs") }, handler: async () => 1 } as any);
export const plainFn = mutation({ args: { id: v.id("docs") }, handler: async (ctx) => { await ctx.db.insert("audit", { by: "plain" }); return 1; } });\n`;
const CALLS = ["lendFn", "quietFn", "idleFn", "plainFn"];
const flush = (body: string, helpers = "") => `${TRIGGER}\n${helpers}\nconst reindex = async (ctx: MutationCtx, bodies: Set<string>) => { ${body} };`;
const EACH = `for (const by of bodies) await ctx.db.insert("audit", { by });`;
const ASKS = "export const lend = mutation.use((ctx) => { ctx.txn.get(touchedState); });";
const HEARTBEAT = flush(`await ctx.db.insert("audit", { by: "beat " + bodies.size }); ${EACH}`);
const SOME = `const some = async (ctx: MutationCtx, all: string[]) => { if (all.length === 0) return; await ctx.db.insert("audit", { by: all.join() }); };`;

/** What the flush of an unused one does nothing in: the builder is its base. */
const NOTHING: Record<string, [body: string, helpers?: string]> = {
  loop: [EACH],
  values: [`for (const by of [...bodies.values()]) await ctx.db.insert("audit", { by });`],
  early: [`if (!bodies.size) return; await ctx.db.insert("audit", { by: "all " + bodies.size });`],
  condition: [`if (bodies.size > 0) { await ctx.db.insert("audit", { by: "all " + bodies.size }); }`],
  helper: [`const all = Array.from(bodies); bodies.clear(); await some(ctx, all);`, SOME],
  callback: [`const all = [...bodies].filter((by) => by !== "none").map((by) => by + "!"); if (all.length && all.some((by) => by !== "")) await ctx.db.insert("audit", { by: all.join() });`],
  while: [`const all = [...bodies]; while (all.length) { await ctx.db.insert("audit", { by: all.splice(0, 1)[0]! }); }`],
};
/** What does something, or may: the builder asks for it. */
const SOMETHING: Record<string, [body: string, helpers?: string]> = {
  heartbeat: [`await ctx.db.insert("audit", { by: "beat " + bodies.size }); ${EACH}`],
  otherwise: [`if (bodies.size) { ${EACH} } else { await ctx.db.insert("audit", { by: "none" }); }`],
  signed: [`${SIGNED} ${EACH}`],
  helper: [`await some(ctx, [...bodies, "end"]);`, SOME],
  reads: [`const rows = await ctx.db.query("docs").collect(); if (rows.length < 2) await ctx.db.insert("audit", { by: "few" }); ${EACH}`],
  handed: [`await note(ctx, bodies);`, `const note = async (ctx: MutationCtx, all: Set<string>) => { await ctx.db.insert("audit", { by: "n" + all.size }); };`],
  logs: [`console.log("flushed", bodies.size); ${EACH}`],
  // (What it calls is not one of the few that are run.)
  sorted: [`const all = [...bodies].sort(); if (all.length) await ctx.db.insert("audit", { by: all.join() });`],
};

/** The same of a value that starts with one, "1": a loop goes on over what is added to its list. */
const GROWS: Record<string, string> = {
  set: `for (const by of bodies) { if (by === "1") bodies.add("2"); if (by === "2") await ctx.db.insert("audit", { by }); }`,
  list: `const all = [...bodies]; for (const by of all) { if (by === "1") all.push("2"); if (by === "2") await ctx.db.insert("audit", { by }); }`,
  forEach: `const out: string[] = []; bodies.forEach((by) => { if (by === "1") bodies.add("2"); if (by === "2") out.push(by); }); for (const by of out) await ctx.db.insert("audit", { by });`,
  whole: `const out = [...bodies].filter((by, _, all) => all.length > 0); for (const by of out) await ctx.db.insert("audit", { by });`,
  // What is on the right of `??` is not run.
  nullish: `const n = bodies.size ?? bodies.clear(); if (n > 5) return; ${EACH}`,
};
const SEEDED = `const touched = new Set<string>(["1"]);`;

const CASES: Record<string, Case> = {
  ...Object.fromEntries(Object.entries(NOTHING).map(([k, [body, helpers]]) => [`nothing: ${k}`, { source: `${lend(input(), flush(body, helpers))}${QUIET}`, calls: CALLS, has: ["export const lend = mutation;"] }])),
  ...Object.fromEntries(Object.entries(SOMETHING).map(([k, [body, helpers]]) => [`something: ${k}`, { source: `${lend(input(), flush(body, helpers))}${QUIET}`, calls: CALLS, has: [ASKS] }])),
  ...Object.fromEntries(Object.entries(GROWS).map(([k, body]) => [`grows: ${k}`, { source: `${lend(input({ made: SEEDED }), flush(body))}${QUIET}`, calls: CALLS, has: [ASKS] }])),
  // A list with nothing in its places.
  holes: {
    source: `${lend(input({ made: "const touched = new Array<string>(3);" }), `${TRIGGER.replace("touched.add", "touched.push")}\nconst reindex = async (ctx: MutationCtx, bodies: string[]) => { const all = bodies.filter((by) => by !== "none").map((by) => by + "!"); for (const by of all) await ctx.db.insert("audit", { by }); };`)}${QUIET}`,
    calls: CALLS,
    has: ["export const lend = mutation;"],
  },
  // The builder does more: it asks after its own.
  more: { source: `${lend(input({ before: SIGNED, ctx: "triggers.wrapDB({ ...ctx, reader: 1, touched })" }), HEARTBEAT, `await ctx.db.insert("audit", { by: "reader " + ctx.reader });`)}${QUIET}`, calls: CALLS, has: [/\.use\(\{ args: \{\}, handler: [\s\S]*\}\)\.use\(\(ctx\) => \{ ctx\.txn\.get\(touchedState\); \}\);/] },
  moreHeld: {
    source: `${lend("desk", `${HEARTBEAT}\nconst desk = { args: {}, input: async (ctx: any) => { const touched = new Set<string>(); return { ctx: triggers.wrapDB({ ...ctx, reader: 1, touched }), args: {}, onSuccess: async () => { await reindex(ctx, touched); } }; } };`)}${QUIET}`,
    calls: CALLS,
    has: [/desk\.input\(ctx\)[\s\S]*?\}\)\.use\(\(ctx\) => \{ ctx\.txn\.get\(touchedState\); \}\);/],
  },
  // Two, and only one of them does something: that one, in its place.
  one: {
    source: `${lend(
      `{ args: {}, input: async (ctx) => { const touched = new Set<string>(); const totals = { n: 0 }; const c = triggers.wrapDB({ ...ctx, touched, totals }); return { ctx: c, args: {}, onSuccess: async () => { await reindex(ctx, touched); await sum(ctx, totals); } }; } }`,
      `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { ctx.touched.add(change.newDoc!.body); ctx.totals.n++; } });\nconst reindex = async (ctx: MutationCtx, bodies: Set<string>) => { ${EACH} };\nasync function sum(ctx: MutationCtx, totals: { n: number }) { await ctx.db.insert("audit", { by: "rows " + totals.n }); }`,
    )}${QUIET}`,
    calls: CALLS,
    has: ["export const lend = mutation.use((ctx) => { ctx.txn.get(totalsState); });"],
  },
  // A mutation that runs another has its own, and so has that one.
  nested: {
    source: `import { anyApi } from "convex/server";\n${lend(input(), HEARTBEAT)}${QUIET}export const outerFn = lend({ args: { id: v.id("docs") }, handler: async (ctx: any, { id }: any) => { await ctx.runMutation(anyApi.b!.quietFn, { id }); await ctx.runMutation(anyApi.b!.lendFn, { id }); return 1; } } as any);\n`,
    calls: ["outerFn"],
    has: [ASKS],
  },
  // It is in another file than the builder.
  elsewhere: {
    source: `import { customMutation as made } from "convex-helpers/server/customFunctions";\nimport { desk } from "./desk";\nexport const lend = made(mutation, desk);\nexport const lendFn = ${ADD("lend")};\n${QUIET}`,
    files: {
      "trig.ts": `import { Triggers } from "convex-helpers/server/triggers";\nexport const triggers = new Triggers<any, any>();\n${NEW}${TRIGGER}\n`,
      "desk.ts": `import type { MutationCtx } from "./_generated/server";\nimport { triggers } from "./trig";\nconst reindex = async (ctx: MutationCtx, bodies: Set<string>) => { await ctx.db.insert("audit", { by: "beat " + bodies.size }); };\nexport const desk = ${input().replace("async (ctx)", "async (ctx: MutationCtx)")};\n`,
    },
    calls: CALLS,
    has: [`import { touchedState } from "./desk";`, ASKS.replace("mutation", "mutation")],
  },
};

describe("ember migrate convex: a value kept for the triggers that nothing used", () => {
  it.each(Object.entries(CASES))("%s", async (name, c) => {
    const a = await check(`unused-${name.replace(/\W+/g, "-")}`, c);
    const said = a.r.findings.filter((f) => f.code === "txn-state").map((f) => f.message).join("\n");
    expect(reasons(a)).toBeUndefined();
    expect(said).toMatch(/\.use\(/.test(c.has!.join()) || c.has!.some((h) => h instanceof RegExp) ? /the flush may do something also with a value that nothing used, so this builder asks for it/ : /the flush of a value that nothing used was read, and does nothing/);
  }, 60_000);
});
