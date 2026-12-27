// A cache that is given, or made where none is given (`how.charts ?? newCharts()`), and the object of closures that has it (#238):
// an app that goes from one to the other through several files, under real convex and convex-helpers and converted, and the same
// app with one thing changed at a time, each of which lets the cache live on. See migrate-owner-gone.test.ts for the rule.
import { describe, expect, it } from "vitest";
import { holes } from "./migrate-app.ts";
import { all, BUILDER, FACTORY, HEAD, run, twice } from "./owner-gone-app.ts";

const f = (says: string) => `export const f = noting({ args: { id: v.id("docs") }, ${all(says)} });\n`;

/** One use each, of the object that `palateOf` gives (owner-gone-app.ts). */
const FORMS: Record<string, string> = {
  "it is asked for with something else": `type Shelf = { ripe: Palate["ripe"] | null; most: number };
async function pick(ctx: Any, rows: Doc<"docs">[], shelf: Shelf) { const are = shelf.ripe ? await Promise.all(rows.map((d) => d._id).map(shelf.ripe)) : []; return shelf.ripe && rows.length > shelf.most ? rows.find((_, i) => are[i])?.body : are.length; }
async function picked(ctx: Any, isWanted: boolean) { const ripe = isWanted ? palateOf(ctx, { min: 1 }).ripe : null; return await pick(ctx, await ctx.db.query("docs").collect(), { ripe, most: 2 }); }
${f("[await picked(ctx, true), await picked(ctx, false)]")}`,
  "it is spread by a name, with another member after it": `type Given = { palate?: Palate; label?: string };
async function low(id: Id<"docs">, given: Given) { return [given.label, await given.palate?.ripe(id)]; }
async function mid(ctx: Any, id: Id<"docs">, given: Given = {}) { const own: Given = { ...given, palate: given.palate ?? palateOf(ctx, { min: 1 }) }; return [await low(id, own), await low(id, { ...own, label: "again" })]; }
async function top(ctx: Any, id: Id<"docs">) { const palate = palateOf(ctx, { min: 2 }); const own = { palate }; return [await mid(ctx, id, own), await mid(ctx, id, { ...own, label: "top" })]; }
${f('[await top(ctx, id), await mid(ctx, id, { label: "alone" })]')}`,
  "a visitor has it, that a function hands to itself": `type Tree = { id: Id<"docs">; under: Tree[] };
async function visit(tree: Tree, ask: (id: Id<"docs">) => Promise<unknown>): Promise<unknown[]> { const own = await ask(tree.id); const out: unknown[] = [own]; for (const x of tree.under) out.push(await visit(x, ask)); return out; }
async function visited(ctx: Any, id: Id<"docs">) { const palate = palateOf(ctx, { min: 1 }); let one: Promise<boolean | null> | undefined; const of = { most: 1, first: () => (one ??= palate.ripe(id)) }; return await visit({ id, under: [{ id, under: [] }] }, async (x) => [await palate.ripe(x), await of.first(), of.most]); }
${f("await visited(ctx, id)")}`,
};

const TYPES = 'import type { MutationCtx, QueryCtx } from "./_generated/server";\nimport type { Doc, Id } from "./_generated/dataModel";\nexport type Any = QueryCtx | MutationCtx;\nexport type Lock = Doc<"docs">;\n';
/** What is kept of the locks of a canal: how deep the water is past each, and which locks are near it. */
const CHARTS = `import type { Any, Lock } from "./types";
import type { Id } from "./_generated/dataModel";
type Depths = { past: Map<string, Promise<number>> };
export type Charts = Depths & { near: Map<string, Promise<Lock[]>> };
const newDepths = (): Depths => ({ past: new Map() });
export function newCharts(): Charts { return { ...newDepths(), near: new Map() }; }
async function sound(ctx: Any, id: Id<"docs">): Promise<number> {
  const lock = await ctx.db.get(id);
  const next = lock?.next && (await ctx.db.get(lock.next));
  if (!next || next.depth === 7) throw new Error("no lock to be let down to");
  return next.depth ?? 0;
}
function depthPast(ctx: Any, id: Id<"docs">, depths: Depths): Promise<number> {
  const known = depths.past.get(id);
  if (known) return known;
  const asked = sound(ctx, id);
  depths.past.set(id, asked);
  return asked;
}
async function nearTo(ctx: Any, id: Id<"docs">, charts: Charts) {
  const known = charts.near.get(id);
  if (known) return known;
  const asked = ctx.db.query("docs").take(9);
  charts.near.set(id, asked);
  return asked;
}
export type How = { charts?: Charts; day?: number };
export async function draftAt(ctx: Any, least: number, lock: Lock, how: How = {}): Promise<number> {
  const charts = how.charts ?? newCharts();
  const near = (await nearTo(ctx, lock._id, charts)).filter((x) => x._id === lock._id || x._id === lock.next);
  const depths = await Promise.all(near.map((x) => depthPast(ctx, x._id, charts)));
  return (how.day ?? Date.now()) > 0 ? Math.max(least, ...depths) : least;
}
export async function isDeep(ctx: Any, least: number, lock: Lock, how: How = {}) { return (await draftAt(ctx, least, lock, how)) > least; }
`;
const PILOT = `import type { Any, Lock } from "./types";
import { isDeep, newCharts } from "./charts";
export type Pilot = { pass: (lock: Lock) => Promise<boolean | null>; moor: (lock: Lock) => Promise<boolean> };
function lazily<T>(make: () => Promise<T>) { let made: Promise<T> | undefined; return () => (made ??= make()); }
async function leastOf(ctx: Any) { return ((await ctx.db.query("docs").first())?.depth ?? 1) - 1; }
export function pilotOf(ctx: Any, isKnown: boolean, day: number = Date.now()): Pilot {
  const least = lazily(() => leastOf(ctx));
  const charts = newCharts();
  const others = newCharts();
  return {
    pass: async (lock) => {
      if (!isKnown) return false;
      return await isDeep(ctx, await least(), lock, { charts, day }).catch(() => null);
    },
    moor: async (lock) => isKnown && (lock.depth ?? 0) > 1 && (await isDeep(ctx, await least(), lock, { charts: others, day })),
  };
}
`;
const RULES = `import type { Lock } from "./types";
type Leaf = { is: "low" | "led" };
export type Rule = Leaf | { every: boolean; of: Rule[] };
type Asked = { day: number; leader: () => Promise<Lock | null> };
async function weigh(rule: Rule, ask: (leaf: Leaf) => Promise<boolean>): Promise<boolean> {
  if ("is" in rule) return await ask(rule);
  for (const x of rule.of) if ((await weigh(x, ask)) !== rule.every) return !rule.every;
  return rule.every;
}
async function says(lock: Lock, leaf: Leaf, asked: Asked) { return leaf.is === "low" ? (lock.depth ?? 0) < 3 && asked.day > 0 : (await asked.leader()) !== null; }
export async function fits(lock: Lock, rule: Rule | undefined, given: { day?: number; leader: () => Promise<Lock | null> }): Promise<boolean> {
  if (!rule) return true;
  let found: Promise<Lock | null> | undefined;
  const asked: Asked = { day: given.day ?? Date.now(), leader: () => (found ??= given.leader()) };
  return weigh(rule, (leaf) => says(lock, leaf, asked));
}
`;
const LOG = `import type { Any, Lock } from "./types";
import { type Pilot, pilotOf } from "./pilot";
export async function leaderOf(ctx: Any, lock: Lock, most: number, may?: (lock: Lock) => Promise<boolean | null>): Promise<Lock | null> {
  for (const x of await ctx.db.query("docs").take(most)) if (x._id !== lock._id && (!may || (await may(x)))) return x;
  return null;
}
export type Given = { pilot?: Pilot; label?: string };
export async function lineOf(ctx: Any, lock: Lock, given: Given = {}) {
  const pilot = given.pilot ?? pilotOf(ctx, true);
  const may = pilot.pass;
  return { led: (await leaderOf(ctx, lock, 9, may))?.body, label: given.label };
}
export async function rowOf(ctx: Any, of: { may: Pilot["pass"] | null; lock: Lock }) {
  const [next, near] = await Promise.all([of.lock.next ? ctx.db.get(of.lock.next) : null, of.may ? ctx.db.query("docs").take(9) : Promise.resolve([])]);
  const may = of.may ? await Promise.all(near.map(of.may)) : [];
  const first = of.may && (of.lock.depth ?? 0) < 9 ? near.find((_, i) => may[i]) : undefined;
  return { next: next?.body, first: first?.body, notes: first ? [] : ["late"] };
}
`;
const APP = `import type { Lock } from "./types";
import { isDeep } from "./charts";
import { type Given, leaderOf, lineOf, rowOf } from "./log";
import { pilotOf } from "./pilot";
import { fits, type Rule } from "./rules";
const RULE: Rule = { every: false, of: [{ every: true, of: [{ is: "low" }, { is: "led" }] }, { is: "led" }] };
type Page = Given & { rule?: Rule; isLate?: boolean };
async function pageOf(ctx: Any, how: Page = {}) {
  const pilot = how.pilot ?? pilotOf(ctx, true);
  const more: Given = { ...how, pilot: how.pilot ?? pilotOf(ctx, true) };
  const may = how.isLate && how.label !== "none" ? pilotOf(ctx, true, Date.now()).pass : null;
  const locks: Lock[] = await ctx.db.query("docs").collect();
  const fit = await Promise.all(locks.map((lock) => fits(lock, how.rule, { leader: () => leaderOf(ctx, lock, 9, pilot.pass) })));
  const left = locks.filter((_, i) => fit[i]);
  return await Promise.all(left.map(async (lock) => { const row = await rowOf(ctx, { may, lock }); return [row.notes.includes("late") ? row : row.first, await lineOf(ctx, lock, more), await lineOf(ctx, lock, { ...more, label: "again" })]; }));
}
export const moored = query({ args: { id: v.id("docs") }, handler: async (ctx) => { const pilot = pilotOf(ctx, true); return await Promise.all((await ctx.db.query("docs").take(1)).map((lock) => pilot.moor(lock))); } });
export const deep = query({ args: { id: v.id("docs") }, handler: async (ctx, args) => { const lock = await ctx.db.get(args.id); return lock && [await isDeep(ctx, 0, lock).catch(() => null), await lineOf(ctx, lock)]; } });
`;
const FILES = { "types.ts": TYPES, "charts.ts": CHARTS, "pilot.ts": PILOT, "rules.ts": RULES, "log.ts": LOG };
const PAGES = "[await pageOf(ctx, { rule: RULE, isLate: true }), await pageOf(ctx)]";
/** `[what lets the cache live on, the file, what is there, what is there instead]` */
const HELD: Array<[what: string, file: keyof typeof FILES | "b.ts", was: string, is: string]> = [
  ["the cache is one of the module", "pilot.ts", "export function pilotOf", "const CHARTS = newCharts();\nexport function pilotOf"],
  ["the default is one of the module", "charts.ts", "how.charts ?? newCharts()", "how.charts ?? COMMON"],
  ["the object is kept by the module", "log.ts", "given.pilot ?? pilotOf(ctx, true)", "given.pilot ?? (last.pilot ??= pilotOf(ctx, true))"],
  ["the function that is given the visitor keeps it", "rules.ts", 'if ("is" in rule) return await ask(rule);', 'if ("is" in rule) { kept.push(ask); return await ask(rule); }'],
  ["what the visitor asks is kept by the module", "rules.ts", "(found ??= given.leader())", "(LED.found ??= given.leader())"],
  ["the closure is kept by who asks whether it is there", "log.ts", "const first = of.may &&", "KEPT.may = of.may; const first = of.may &&"],
];
const MORE: Record<string, string> = {
  "the cache is one of the module": "",
  "the default is one of the module": "const COMMON = newCharts();\n",
  "the object is kept by the module": "const last: { pilot?: Pilot } = {};\n",
  "the function that is given the visitor keeps it": "const kept: unknown[] = [];\n",
  "what the visitor asks is kept by the module": "const LED: { found?: Promise<Lock | null> } = {};\n",
  "the closure is kept by who asks whether it is there": 'const KEPT: { may?: Pilot["pass"] | null } = {};\n',
};
const OUTER = "const palate = palateOf(ctx, { min: 1 });";
/** One use each that lets the object out, or brings one from before. */
const KEPT: Record<string, string> = {
  "what is spread has one from before": `type Given = { palate?: Palate; label?: string };
async function low(id: Id<"docs">, given: Given) { return String(await given.palate?.ripe(id)); }
async function mid(ctx: Any, id: Id<"docs">, given: Given) { const own = { palate: palateOf(ctx, { min: 1 }) }; return await low(id, { ...own, ...given, label: "again" }); }
export const o = ${twice("await palate.ripe(args.id)", "await mid(ctx, args.id, { palate })", OUTER)}`,
  "what the type of the spread does not say has one from before": `async function low(id: Id<"docs">, given: { palate: Palate; label?: string }) { return String(await given.palate.ripe(id)); }
async function mid(ctx: Any, id: Id<"docs">, given: { label?: string }) { return await low(id, { palate: palateOf(ctx, { min: 1 }), ...given }); }
export const o = ${twice("await palate.ripe(args.id)", "await mid(ctx, args.id, more)", `${OUTER} const more = { palate, label: "x" };`)}`,
  "the function hands itself another visitor": `async function visit(id: Id<"docs">, left: number, ask: (id: Id<"docs">) => Promise<unknown>, next: (id: Id<"docs">) => Promise<unknown>): Promise<unknown[]> { const own = await ask(id); return left ? [own, await visit(id, left - 1, next, next)] : [own]; }
async function visited(ctx: Any, id: Id<"docs">, before: Palate) { const palate = palateOf(ctx, { min: 1 }); return await visit(id, 1, async (x) => await palate.ripe(x), async (x) => await before.ripe(x)); }
export const o = ${twice("await visited(ctx, args.id, palate)", "await visited(ctx, args.id, palate)", OUTER)}`,
};

describe("a caught failure of a load whose cache is given, or made where none is, and gone by then", () => {
  it.each(Object.entries(FORMS))("%s", async (_, code) => {
    const { a, out, isAsync } = await run(HEAD + BUILDER + FACTORY + code, {}, [{ fn: "f", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(isAsync("f"), a.r.findings.map((x) => x.message).join("\n")).toBe(false);
    expect(out.f!.converted).toEqual(out.f!.original);
  }, 60_000);
  it("all of it, through the files of an app", async () => {
    const { a, out, isAsync } = await run(HEAD + APP + BUILDER + f(PAGES), FILES, [{ fn: "f", kind: "mutation" }, { fn: "moored", kind: "query" }, { fn: "deep", kind: "query" }]);
    expect(holes(out)).toEqual({});
    expect(isAsync("f"), a.r.findings.map((x) => x.message).join("\n")).toBe(false);
    for (const x of Object.values(out)) expect(x.converted).toEqual(x.original);
    // (It says one thing before the locks have changed, and another after.)
    expect(new Set((out.f!.original[0] as { value: unknown[] }).value.map((x) => JSON.stringify(x))).size).toBeGreaterThan(1);
  }, 60_000);
  it.each(HELD)("not where %s", async (what, file, was, is) => {
    let code = { "b.ts": APP, ...FILES }[file];
    expect(code).toContain(was);
    code = code.replace(was, is);
    if (what === "the cache is one of the module") code = code.replace("  const charts = newCharts();", "  const charts = CHARTS;");
    code += MORE[what]!;
    const { out, isAsync } = await run(HEAD + APP + BUILDER + f(PAGES), { ...FILES, [file]: code }, [{ fn: "f", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(isAsync("f")).toBe(true);
    expect(out.f!.converted).toEqual([{ error: "refused" }, { error: "refused" }]);
  }, 60_000);
  it.each(Object.entries(KEPT))("nor where %s", async (_, code) => {
    const { a, out, isAsync } = await run(HEAD + FACTORY + code, {}, [{ fn: "o", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(isAsync("o")).toBe(true);
    expect(a.r.findings.filter((x) => x.message.startsWith("tasted stays async")).map((x) => x.message)).toEqual([expect.stringContaining("keeps the failed load")]);
  }, 60_000);
});
