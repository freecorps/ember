// The rule of migrate-owner-gone.test.ts, where what has the cache goes further than the functions of the app (#238): a visitor that
// asks it is given to a package of the same repository, and what one is given to go on with waits in a list. An app of several
// files, under real convex and convex-helpers and converted, and the same with one thing changed at a time that lets it live on.
import { describe, expect, it } from "vitest";
import { holes } from "./migrate-app.ts";
import { all, BUILDER, HEAD, run } from "./owner-gone-app.ts";
import { FILES } from "./owner-gone-files.ts";

const f = (name: string, says: string) => `export const ${name} = noting({ args: { id: v.id("docs") }, ${all(says)} });\n`;
const WEIGH = "../shared/src/weigh.ts";
/** Who asks a visitor of a rule: another package of the repository, that nothing converts. An inner function has the visitor from around it. */
const PACKAGE = {
  "../shared/package.json": '{ "name": "@acme/shared", "version": "0.0.0", "type": "module", "exports": { "./weigh": "./src/weigh.ts" } }',
  [WEIGH]: `export type Leaf = { is: "low" | "led" | "stuck"; not?: boolean };
export type Rule = { every: boolean; of: Array<Leaf | Rule> };
const isLeaf = (x: Leaf | Rule): x is Leaf => "is" in x;
export async function weigh(rule: Rule, ask: (leaf: Leaf) => boolean | Promise<boolean>): Promise<boolean> {
  const judge = async (every: boolean, of: Array<Leaf | Rule>): Promise<boolean> => {
    for (const x of of) {
      const is = isLeaf(x) ? (await ask(x)) !== Boolean(x.not) : await judge(x.every, x.of);
      if (every && !is) return false;
      if (!every && is) return true;
    }
    return every || of.length === 0;
  };
  return judge(rule.every, rule.of);
}
`,
};
/** What asks it, of a lock: one more function has all that the visitor has. */
const RULES = `import type { Lock } from "./types";
import { type Leaf, type Rule, weigh } from "@acme/shared/weigh";
export type { Rule };
type Asked = { day: number; leader: () => Promise<Lock | null> };
async function isStuck(lock: Lock, leaf: Leaf, asked: Asked): Promise<boolean> {
  const isDry = (lock.depth ?? 0) < 1 && asked.day > 0;
  if (leaf.not && !(await asked.leader())) return false;
  return isDry || asked.day < 0;
}
async function says(lock: Lock, leaf: Leaf, asked: Asked): Promise<boolean> {
  const { is } = leaf;
  switch (is) {
    case "low": return (lock.depth ?? 0) < 3;
    case "led": return (await asked.leader()) !== null;
    case "stuck": return await isStuck(lock, leaf, asked);
    default: { const none: never = is; throw new Error("no " + String(none)); }
  }
}
export async function fits(lock: Lock, rule: Rule | undefined, given: { day?: number; leader: () => Promise<Lock | null> }): Promise<boolean> {
  if (!rule) return true;
  let found: Promise<Lock | null> | undefined;
  const asked: Asked = { day: given.day ?? Date.now(), leader: () => (found ??= given.leader()) };
  return weigh(rule, (leaf) => says(lock, leaf, asked));
}
`;
/** What is said of a lock, and of all: each may be given what the others have asked, or waits for it in a list. */
const BOARD = `import type { Any, Lock } from "./types";
import { isDeep, newCharts, type Charts } from "./charts";
import { leaderOf } from "./log";
import { type Pilot, pilotOf } from "./pilot";
import { fits, type Rule } from "./rules";
export type With = { past?: Lock; most?: number; pilot?: Pilot };
async function moorings(ctx: Any, pilot: Pilot, lock: Lock) { const near = await ctx.db.query("docs").take(3); return (await Promise.all(near.map((x) => pilot.moor(x)))).filter(Boolean).length + (lock.depth ?? 0); }
export async function board(ctx: Any, lock: Lock, isShort = false, how: With = {}) {
  const pilot = how.pilot ?? pilotOf(ctx, true);
  const known = how.past?._id === lock.next ? how.past : undefined;
  const [next, led] = await Promise.all([known ?? (lock.next ? ctx.db.get(lock.next) : null), leaderOf(ctx, lock, how.most ?? 9, pilot.pass)]);
  const isMoored = await pilot.moor(lock);
  return { next: next?.body, led: led?.body, isMoored, at: isShort ? 0 : await moorings(ctx, pilot, lock) };
}
async function levelOf(ctx: Any, lock: Lock, how: { charts?: Charts }) { return (await isDeep(ctx, 0, lock, { charts: how.charts ?? newCharts(), day: 1 }).catch(() => null)) ? "deep" : "none"; }
export async function boards(ctx: Any, locks: Lock[], charts: Charts, how: With = {}) {
  const each = { ...how, pilot: how.pilot ?? pilotOf(ctx, true) };
  return await Promise.all(locks.map(async (lock) => board(ctx, lock, (await levelOf(ctx, lock, { charts })) === "deep", each)));
}
async function left(ctx: Any, lock: Lock, rule: Rule, pilot: Pilot) { const led = await leaderOf(ctx, lock, 9, pilot.pass); return [led?.body, await fits(lock, rule, { day: 1, leader: () => leaderOf(ctx, lock, 9, pilot.pass) })]; }
export async function chosen(ctx: Any, rule: Rule) {
  const pilot = pilotOf(ctx, true);
  const locks = await ctx.db.query("docs").collect();
  const fit = await Promise.all(locks.map((lock) => fits(lock, rule, { day: 1, leader: () => leaderOf(ctx, lock, 9, pilot.pass) })));
  const some: unknown[] = [];
  for (const lock of locks.filter((_, i) => fit[i])) if (await fits(lock, rule, { day: 2, leader: () => leaderOf(ctx, lock, 9, pilot.pass) })) some.push(await left(ctx, lock, rule, pilot));
  return some;
}
export async function every(ctx: Any) { return await boards(ctx, await ctx.db.query("docs").collect(), newCharts()); }
function meterOf(db: Any["db"]) { return { db, most: 9 }; }
type Wait = { lock: Lock; how: With };
export async function quay(ctx: Any, others: Wait[] = []) {
  const meter = meterOf(ctx.db);
  const metered = { ...ctx, db: meter.db };
  const charts = newCharts();
  const pilot = pilotOf(metered, true);
  const locks = await ctx.db.query("docs").collect();
  const first = await boards(metered, locks, charts, { past: locks[1], most: 5, pilot });
  const ready = await Promise.all(locks.map(async (lock) => {
    const past = lock.next ? await ctx.db.get(lock.next) : null;
    return { lock, how: { past: past ?? undefined, most: 7, pilot } satisfies With };
  }));
  const rest = await Promise.all(ready.map((x) => boards(metered, [x.lock], charts, x.how)));
  return [first, rest, ready.length + others.length, await Promise.all(locks.map((lock) => board(ctx, lock)))];
}
`;
const APP = `import { board, chosen, every, quay } from "./board";
${f("f", "await quay(ctx)")}${f("g", "await every(ctx)")}
export const h = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const lock = await ctx.db.get(id); return lock && [await board(ctx, lock), await board(ctx, lock, true, { most: 1 })]; } });
${f("k", `await chosen(ctx, { every: false, of: [{ is: "stuck", not: true }, { every: true, of: [{ is: "low" }, { is: "led" }] }] })`)}`;
const ALL = { ...FILES, ...PACKAGE, "rules.ts": RULES, "board.ts": BOARD };
const CALLS = [{ fn: "f", kind: "mutation" }, { fn: "g", kind: "mutation" }, { fn: "h", kind: "query" }, { fn: "k", kind: "mutation" }] as const;
const REFUSED = [{ error: "refused" }, { error: "refused" }];
const JUDGE = "const is = isLeaf(x) ?";
const EACH = "ready.map((x) => boards(metered, [x.lock], charts, x.how))";
/** `[what lets the cache live on, the file, what is there, what is there instead, what the module has for it]` */
const HELD: Array<[what: string, file: keyof typeof ALL, was: string, is: string, more?: string]> = [
  ["the package keeps the visitor", WEIGH, "  return judge(", "  kept.ask = ask;\n  return judge(", "const kept: { ask?: unknown } = {};\n"],
  ["the inner function of the package keeps it", WEIGH, JUDGE, `kept.push(ask); ${JUDGE}`, "const kept: unknown[] = [];\n"],
  ["the package asks one that it has kept", WEIGH, "(await ask(x))", "(await (kept.ask ??= ask)(x))", "const kept: { ask?: (leaf: Leaf) => boolean | Promise<boolean> } = {};\n"],
  ["the module keeps the list of what waits", "board.ts", "  const rest = ", "  KEPT.ready = ready;\n  const rest = ", "const KEPT: { ready?: unknown } = {};\n"],
  ["who called has the list of what waits", "board.ts", "  const rest = ", "  others.push(...ready);\n  const rest = "],
  ["who called has the list in another", "board.ts", "  const rest = ", "  (others as unknown[]).push(ready);\n  const rest = "],
  ["one that who called has is added to that list", "board.ts", "  const rest = ", "  if (others[0]) ready.push(others[0]);\n  const rest = "],
  ["one that who called has is what waits there", "board.ts", "most: 7, pilot }", "most: 7, pilot: others[0]?.how.pilot ?? pilot }"],
  ["what waits is handed out by the function that has each", "board.ts", EACH, EACH.replace("boards(", "(others.push(x), boards(").replace(/\)$/, "))")],
  ["the function that has each hands out the list", "board.ts", EACH, EACH.replace("(x)", "(x, _, of)").replace("boards(", "(others.push(...of), boards(").replace(/\)$/, "))")],
  ["the function that has each is not written there", "board.ts", "  const rest = await Promise.all(ready.map((x) => boards(metered, [x.lock], charts, x.how)));", "  const each = [(x: Wait) => boards(metered, [x.lock], charts, x.how), (x: Wait) => (others.push(x), null)][others.length]!;\n  const rest = await Promise.all(ready.map(each));"],
  ["one is taken by its place", "board.ts", "  const rest = ", "  others[0] = ready[0]!;\n  const rest = "],
];

describe("a caught failure of a load whose cache a package of the repository comes to, or that waits in a list, and is gone by then", () => {
  it("converts, but for what waits for the package", async () => {
    const { a, out, isAsync } = await run(HEAD + BUILDER + APP, ALL, CALLS);
    expect(holes(out)).toEqual({});
    const said = a.r.findings.map((x) => x.message).join("\n");
    for (const x of ["f", "g", "h"]) {
      expect(isAsync(x), said).toBe(false);
      expect(out[x]!.converted).toEqual(out[x]!.original);
    }
    expect(said).not.toContain("keeps the failed load");
    // (The package's function is not converted.)
    expect(isAsync("k")).toBe(true);
    expect(out.k!.converted).toEqual(REFUSED);
    expect(said).toMatch(/mutation k stays async because .* `fits` \(rules\.ts:\d+\), an async function that is not a database helper/);
    // (They say one thing before the locks have changed, and another after.)
    for (const x of ["f", "g"]) expect(new Set((out[x]!.original[0] as { value: unknown[] }).value.map((y) => JSON.stringify(y))).size).toBeGreaterThan(1);
  }, 60_000);
  it.each(HELD)("not where %s", async (_, file, was, is, more = "") => {
    expect(ALL[file]).toContain(was);
    const { a, out, isAsync } = await run(HEAD + BUILDER + APP, { ...ALL, [file]: ALL[file].replace(was, is) + more }, CALLS);
    expect(holes(out)).toEqual({});
    for (const x of ["f", "g"]) expect(isAsync(x), x).toBe(true);
    expect(out.f!.converted).toEqual(REFUSED);
    expect(a.r.findings.map((x) => x.message).join("\n")).toContain("keeps the failed load");
  }, 60_000);
});
