// `ember migrate convex` (#238): a `catch` counts for a cache of loads only where the object that holds it may be there before and
// after that `catch`. One that is made on the way down from the `try`, and goes nowhere from there, is gone with the call: nobody
// asks it for the failed load again, nor for one that was not made (`isOwn`, one-load.ts). Each that converts is compared with the
// original, with the failure in the first and in the second of two loads that go on together, and each line of what still counts
// has its row.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const LOADS = `import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
type KilnId = string & { __tableName: "kilns" };
type Kiln = { _id: KilnId; _creationTime: number; name: string };
type Firing = { heat?: Promise<string>; glaze?: Promise<string> };
async function read(ctx: QueryCtx, id: KilnId, cold: boolean, what: string): Promise<string> {
  const kiln = (await ctx.db.get(id)) as Kiln | null;
  if (!kiln || cold) throw new Error("no " + what + " of " + id);
  return kiln.name + what;
}
function heatOf(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing = newFiring()): Promise<string> { return (firing.heat ??= (async () => await read(ctx, id, bad === "heat", "heat"))()); }
function glazeOf(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing = newFiring()): Promise<string> { return (firing.glaze ??= (async () => await read(ctx, id, bad === "glaze", "glaze"))()); }
async function fire(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing = newFiring()): Promise<string> {
  const [heat, glaze] = await Promise.all([heatOf(ctx, id, bad, firing), bad === "raw" ? "raw" : glazeOf(ctx, id, bad, firing)]);
  return heat + " " + glaze;
}
async function batch(ctx: QueryCtx, id: KilnId, bad: string, firing?: Firing) { return await fire(ctx, id, bad, firing); }
`;
const NEW = "const newFiring = (): Firing => ({});\n";
const ROWS: Rows = { kilns: ["a", "b"].map((x, i) => ({ _id: `kilns:${x}`, _creationTime: i, name: x })) };
const ASKS = [
  { ids: ["kilns:a", "kilns:b"], id: "kilns:a" },
  { ids: ["kilns:none", "kilns:a"], id: "kilns:none" },
  { ids: [], id: "kilns:b" },
];
let seq = 0;
function run(body: string, more = NEW, kind = "query") {
  const Ctx = kind === "query" ? "QueryCtx" : "MutationCtx";
  const source = `${LOADS}${more}export const f = ${kind}({ handler: async (ctx: ${Ctx}, { ids, id }: { ids: KilnId[]; id: KilnId }) => { void ids; void id; ${body} } });\n`;
  const dir = join(TMP, `migrate-own-cache-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), source);
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  return { source, out: r.outputs["a.ts"] ?? source, said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
}

/** Each kind of failure in turn, under one `try`: none, of the first load, of the second. */
const TRY = (call: string, or = '"failed: " + (e as Error).message') => `const out: unknown[] = []; for (const bad of ["raw", "heat", "glaze", ""]) { try { out.push(await ${call}); } catch (e) { void e; out.push(${or}); } } `;
/** Another way to the loads, with one object for several calls: nothing catches there. */
const SHARED = 'const firing = newFiring(); const all = ids.length > 1 && id === ids[0] ? [await batch(ctx, id, "raw", firing), await batch(ctx, id, "", firing)] : []; ';

/** What a helper may be given: `how`, which may have the object or not. */
const HOW = (get = "how.firing ?? newFiring()", before = "") => `${NEW}type How = { firing?: Firing; at?: number };
async function open(ctx: QueryCtx, id: KilnId, bad: string, how: How = {}) { ${before}const firing = ${get}; return await fire(ctx, id, bad, firing); }
`;
const IN_HOW = "const firing = newFiring(); const all = [await open(ctx, id, \"raw\", { firing, at: 2 }), ids.length > 1 && id === ids[0] ? await open(ctx, id, \"\", { firing }) : \"\"]; ";
/** A record of rules, each of which is given an object with the kit in it, by a shorthand. */
const RULES = (low = "async ({ ctx, kit, id, bad }) => await fire(ctx, id, bad, kit.firing)", has = "firing: newFiring()") => `${NEW}type Kit = { at: number; firing: Firing; seen: Record<string, number>; names: Map<string, string> };
const newKit = (how: { at?: number; firing?: Firing } = {}): Kit => ({ at: how.at ?? 1, ${has}, seen: {}, names: new Map() });
type Ask = { ctx: QueryCtx; kit: Kit; id: KilnId; bad: string; box?: { kit?: Kit } };
const RULES: Record<"low" | "high", { open(x: Ask): Promise<string> }> = { low: { open: ${low} }, high: { open: async (x) => "high " + (await fire(x.ctx, x.id, x.bad, x.kit.firing)) } };
async function open(ctx: QueryCtx, kit: Kit, id: KilnId, bad: string, box: { kit?: Kit } = {}) { return await RULES[id === "kilns:a" ? "low" : "high"].open({ ctx, kit, id, bad, box }); }
`;
/** An object with the kit in it, that an `async` function gives. */
const DESK = (has = "kit: newKit()", more = "", isGiven = (has + more).includes("own")) => `${NEW}type Kit = { firing: Firing };
const newKit = (): Kit => ({ firing: newFiring() });
async function deskOf(ctx: QueryCtx, id: KilnId${isGiven ? ", own: Kit" : ""}) { const kiln = await ctx.db.get(id); ${more}return { name: kiln ? "one" : "none", at: 1, ${has} }; }
async function atDesk(ctx: QueryCtx, id: KilnId, bad: string${isGiven ? ", own: Kit" : ""}) { const desk = await deskOf(ctx, id${isGiven ? ", own" : ""}); return desk.name + (await fire(ctx, id, bad, desk.kit.firing)) + (await fire(ctx, id, bad, desk.kit.firing)); }
`;
/** A builder of the app, whose handlers get what `body` returns on the ctx. */
const BUILDER = (body: string) => `import { customCtx, customQuery } from "convex-helpers/server/customFunctions";\n${NEW}const known = customQuery(query, customCtx(async (ctx: QueryCtx) => { const id = "kilns:a" as KilnId; ${body} }));\nexport const g = known({ args: {}, handler: async (ctx) => (await ctx.db.query("kilns").collect()).length });\n`;
/** A cache that is given its load, which asks another cache of the same kit. */
const ONCE = (does = "const made = load();", after = "") => `${NEW}type Kit = { marks: Map<string, Promise<string>>; firing: Firing };
const newKit = (): Kit => ({ marks: new Map(), firing: newFiring() });
type Later = Array<() => Promise<string>>;
const run = (go: () => Promise<string>): Promise<string> => go();
function once(kept: Map<string, Promise<string>>, key: string, later: Later, load: () => Promise<string>): Promise<string> { const hit = kept.get(key); if (hit) return hit; ${does} kept.set(key, made); ${after}return made; }
const mark = (ctx: QueryCtx, id: KilnId, bad: string, kit: Kit, later: Later = []) => once(kit.marks, id, later, async () => "mark " + (await fire(ctx, id, bad, kit.firing)));
async function both(ctx: QueryCtx, id: KilnId, bad: string, kit: Kit = newKit()) { return (await mark(ctx, id, bad, kit)) + (await mark(ctx, id, bad, kit)); }
`;
/** `[what, the handler, what is declared beside it]` */
const OWN: Array<[what: string, body: string, more?: string]> = [
  ["a parameter that is left out, whose default makes it", `${TRY("batch(ctx, id, bad)")}${SHARED}return [out, all];`],
  ["an `undefined` that is written", `${TRY("batch(ctx, id, bad, undefined)")}${SHARED}return [out, all];`],
  ["a call of a function that makes it", `${TRY("fire(ctx, id, bad, newFiring())")}${SHARED}return [out, all];`],
  ["one of two that each make it", `${TRY("fire(ctx, id, bad, ids.length ? newFiring() : {})")}return out;`],
  ["a variable in the `try`, that two calls are given", `${TRY("twice(bad)")}return out;`.replace("const out", "const twice = async (bad: string) => { const firing = newFiring(); return [await batch(ctx, id, bad, firing), await batch(ctx, id, bad, firing)]; }; const out")],
  ["a member of an object that is made there", `${TRY("inBox(ctx, id, bad, { firing: newFiring(), at: 1 })")}return out;`, `${NEW}async function inBox(ctx: QueryCtx, id: KilnId, bad: string, box: { firing: Firing; at: number }) { return await fire(ctx, id, bad, box.firing); }\n`],
  ["a `.catch` in place of the `try`", `const out: unknown[] = []; for (const bad of ["raw", "heat", "glaze", ""]) out.push(await batch(ctx, id, bad).catch(() => "failed")); return out;`],
  ["helpers that call each other", `${TRY("up(ctx, id, bad, 3)")}${SHARED}return [out, all];`, `${NEW}async function up(ctx: QueryCtx, id: KilnId, bad: string, left: number, firing?: Firing): Promise<string> { return left ? await down(ctx, id, bad, left - 1, firing) : await batch(ctx, id, bad, firing); }\nasync function down(ctx: QueryCtx, id: KilnId, bad: string, left: number, firing?: Firing): Promise<string> { return left ? await up(ctx, id, bad, left - 1, firing) : await batch(ctx, id, bad, firing); }\n`],
  // What the object is a member of, and may not be there.
  ["a member that the default has not", `${TRY("open(ctx, id, bad)")}${IN_HOW}return [out, all];`, HOW()],
  ["a member that is not in what is given", `${TRY("open(ctx, id, bad, { at: 1 })")}${IN_HOW}return [out, all];`, HOW()],
  ["a member of what is given by a shorthand, to one of a record", `${TRY("open(ctx, newKit(), id, bad)")}const kit = newKit({ at: 2 }); return [out, await open(ctx, kit, id, "raw"), ids.length > 1 && id === ids[0] ? await open(ctx, kit, id, "") : ""];`, RULES()],
  // An object that an `async` function gives, with the cache in it.
  ["a member of what an awaited call makes", `${TRY("atDesk(ctx, id, bad)")}return out;`, DESK()],
  ["a member of what an awaited call makes, with two ways out", `${TRY("atDesk(ctx, id, bad)")}return out;`, DESK("kit: newKit()", 'if (id === "kilns:b") return { name: "first", at: 0, kit: newKit() }; ')],
  // What a function there has from around it.
  ["a load that is given to a function which only calls it", `${TRY("both(ctx, id, bad)")}return out;`, ONCE()],
  ["a load that is given on to one more", `${TRY("both(ctx, id, bad)")}return out;`, ONCE("const made = run(load);")],
  ["each item of a list, of which one waits first", `return await Promise.all(ids.map(async (one, i) => { if (!i) await ctx.db.get(one); return await batch(ctx, one, i ? "" : "raw").catch(() => "failed"); }));`],
];
const KEEPS = (line: string, args = "") => `${NEW}async function own(ctx: QueryCtx, id: KilnId, bad: string${args}) { const firing = newFiring(); ${line} return await fire(ctx, id, bad, firing); }\n`;
const COUNTS = /a failure is caught|whose failure (is|may be) caught/;
/** `[what, the handler, what the items say, what is declared beside it]` */
const MET: Array<[what: string, body: string, says: RegExp, more?: string]> = [
  // From outside of the `try`.
  ["handed in", `const firing = newFiring(); ${TRY("batch(ctx, id, bad, firing)")}return out;`, COUNTS],
  ["handed in, in a field", `const box = { firing: newFiring() }; ${TRY("inBox(ctx, id, bad, box)")}return out;`, COUNTS, `${NEW}async function inBox(ctx: QueryCtx, id: KilnId, bad: string, box: { firing: Firing }) { return await fire(ctx, id, bad, box.firing); }\n`],
  ["handed in, by a closure", `const firing = newFiring(); const go = async (bad: string) => await fire(ctx, id, bad, firing); ${TRY("go(bad)")}return out;`, COUNTS],
  ["handed in, in a list", `const all = [newFiring()]; ${TRY("fire(ctx, id, bad, all[0])")}return out;`, COUNTS],
  ["handed in through helpers that call each other", `const firing = newFiring(); ${TRY("up(ctx, id, bad, 3, firing)")}return [out, await down(ctx, id, "", 1)];`, COUNTS, OWN.find(([what]) => what === "helpers that call each other")![2]!],
  ["handed in, and put in a member of what is made there", `const firing = newFiring(); ${TRY("inBox(ctx, id, bad, firing)")}return out;`, COUNTS, `${NEW}async function inBox(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing) { const box = { firing: newFiring() }; box.firing = firing; return await fire(ctx, id, bad, box.firing); }\n`],
  ["handed in, and put there by a helper", `const firing = newFiring(); ${TRY("inBox(ctx, id, bad, firing)")}return out;`, COUNTS, `${NEW}function put(box: { firing: Firing }, firing: Firing) { box.firing = firing; }\nasync function inBox(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing) { const box = { firing: newFiring() }; put(box, firing); return await fire(ctx, id, bad, box.firing); }\n`],
  ["handed in, and put in what a function made", `const firing = newFiring(); ${TRY("inBox(ctx, id, bad, firing)")}return out;`, COUNTS, `${NEW}const makeBox = () => ({ firing: newFiring() });\nasync function inBox(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing) { const box = makeBox(); box.firing = firing; return await fire(ctx, id, bad, box.firing); }\n`],
  ["handed in, and put there under another name", `const firing = newFiring(); ${TRY("inBox(ctx, id, bad, firing)")}return out;`, COUNTS, `${NEW}async function inBox(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing) { const shed = { box: { firing: newFiring() } }; const { box } = shed; box.firing = firing; return await fire(ctx, id, bad, shed.box.firing); }\n`],
  ["a copy of one that has loads", `const firing = newFiring(); ${TRY("batch(ctx, id, bad, { ...firing })")}return out;`, COUNTS],
  // Made there, and it leaves.
  ["returned", `${TRY("last(ctx, id, bad)")}return out;`, COUNTS, `${NEW}async function own(ctx: QueryCtx, id: KilnId, bad: string) { const firing = newFiring(); const said = await fire(ctx, id, bad, firing); return { said, firing }; }\nasync function last(ctx: QueryCtx, id: KilnId, bad: string) { const { said, firing } = await own(ctx, id, bad); return said + (await fire(ctx, id, "", firing)); }\n`],
  ["put in what is not made there", `const box: { firing?: Firing } = {}; ${TRY("own(ctx, id, bad, box)")}return [out, ids.length ? await fire(ctx, id, "", box.firing) : ""];`, COUNTS, KEEPS("box.firing = firing;", ", box: { firing?: Firing }")],
  ["given to what is not followed", `${TRY("own(ctx, id, bad)")}return out;`, /`note\(firing\)` \(a\.ts:\d+\) uses it where the analysis does not look/, `import { note } from "elsewhere";\n${KEEPS('if (bad === "none") note(firing);')}`],
  ["held by a function that leaves", `const out: unknown[] = []; let last: (() => Promise<string>) | undefined; for (const bad of ["raw", "heat"]) { try { const { said, go } = await own(ctx, id, bad); last = go; out.push(said); } catch { out.push("failed"); } } return [out, last ? await last() : ""];`, COUNTS, `${NEW}async function own(ctx: QueryCtx, id: KilnId, bad: string) { const firing = newFiring(); const go = async () => await fire(ctx, id, "", firing); return { said: await fire(ctx, id, bad, firing), go }; }\n`],
  ["held by a function that leaves the one that makes it, and not the `try`", `${TRY("last(ctx, id, bad)")}return out;`, /awaits `go\(\)`, a Promise/, `${NEW}async function own(ctx: QueryCtx, id: KilnId, bad: string) { const firing = newFiring(); const go = async () => await fire(ctx, id, "", firing); return { said: await fire(ctx, id, bad, firing), go }; }\nasync function last(ctx: QueryCtx, id: KilnId, bad: string) { const { said, go } = await own(ctx, id, bad); return said + (await go()); }\n`],
  // A default that makes none.
  ["a default that is a constant of the module", `${TRY("batch(ctx, id, bad)")}return out;`, /at module level/, "const COMMON: Firing = {};\nconst newFiring = (): Firing => COMMON;\n"],
  ["a default that a function keeps", `${TRY("batch(ctx, id, bad)")}return out;`, /stays async/, "const keeper = () => { let one: Firing | undefined; return (): Firing => (one ??= {}); };\nconst newFiring = keeper();\n"],
  ["a call that gives back what it is given", `const firing: Firing = {}; ${TRY("fire(ctx, id, bad, newFiring(firing))")}return out;`, COUNTS, "const newFiring = (from?: Firing): Firing => from ?? {};\n"],
  // One call that gives it, or not.
  ["given by one branch", `const firing = newFiring(); ${TRY("batch(ctx, id, bad, ids.length ? firing : undefined)")}return out;`, COUNTS],
  ["given by one of two calls in the `try`", `const firing = newFiring(); const go = async (bad: string) => (await batch(ctx, id, bad)) + (await batch(ctx, id, bad, firing)); ${TRY("go(bad)")}return out;`, COUNTS],
  // The `try` runs again, and the object is from before.
  ["the function has a `try` and is run again with it", 'return [await again(ctx, id, "heat", 1), await again(ctx, id, "glaze", 1)];', COUNTS, `${NEW}async function again(ctx: QueryCtx, id: KilnId, bad: string, left: number, firing: Firing = newFiring()): Promise<string> { try { return await fire(ctx, id, bad, firing); } catch { return left ? await again(ctx, id, "", left - 1, firing) : "none"; } }\n`],
  ["the `catch` asks it", `${TRY("twice(ctx, id, bad)")}return out;`, COUNTS, `${NEW}async function twice(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing = newFiring()) { try { return await fire(ctx, id, bad, firing); } catch { return await fire(ctx, id, "", firing); } }\n`],
  // A member that is not there, and what may put it there.
  ["a member that a spread may have", `const more: How = ids.length ? { firing: newFiring() } : {}; ${TRY("open(ctx, id, bad, { at: 1, ...more })")}return out;`, COUNTS, HOW()],
  ["a member under a name that is worked out", `const name: string = ["fir", "ing"].join(""); const firing = newFiring(); ${TRY("open(ctx, id, bad, { [name]: firing })")}return out;`, /`\[name\]: firing` \(a\.ts:\d+\) uses it where the analysis does not look/, HOW()],
  ["a member that is put there after", `const firing = newFiring(); ${TRY("open(ctx, id, bad, {}, firing)")}return out;`, COUNTS, HOW("how.firing ?? newFiring()", "how.firing = own; ").replace("how: How = {})", "how: How = {}, own: Firing = newFiring())")],
  ["what comes in place of a member that is not there, from outside", `const firing = newFiring(); ${TRY("open(ctx, id, bad, {}, firing)")}return out;`, COUNTS, HOW("how.firing ?? own").replace("how: How = {})", "how: How = {}, own: Firing = newFiring())")],
  // A member that a shorthand gives.
  ["handed in, by a shorthand", `const kit = newKit(); ${TRY("open(ctx, kit, id, bad)")}return out;`, COUNTS, RULES()],
  ["what makes it takes the one that it is given", `const firing = newFiring(); ${TRY("open(ctx, newKit({ firing }), id, bad)")}return out;`, COUNTS, RULES(undefined, "firing: how.firing ?? newFiring()")],
  ["one of the record keeps it", `const box: { kit?: Kit } = {}; ${TRY("open(ctx, newKit(), id, bad, box)")}return [out, box.kit ? await fire(ctx, id, "", box.kit.firing) : ""];`, COUNTS, RULES("async ({ ctx, kit, id, bad, box }) => { if (box) box.kit = kit; return await fire(ctx, id, bad, kit.firing); }")],
  // An object that an `async` function gives, with a cache that is not made for it.
  ["a member of what an awaited call makes, which it was given", `const kit = newKit(); ${TRY("atDesk(ctx, id, bad, kit)")}return out;`, COUNTS, DESK("kit: own")],
  ["a member of what an awaited call makes, of one made before the `try`", `const desk = await deskOf(ctx, id); ${TRY("fire(ctx, id, bad, desk.kit.firing)")}return out;`, COUNTS, DESK()],
  ["a member of what an awaited call makes, where one way out gives what it was given", `const kit = newKit(); ${TRY("atDesk(ctx, id, bad, kit)")}return out;`, COUNTS, DESK("kit: newKit()", 'if (id === "kilns:b") return { name: "first", at: 0, kit: own }; ')],
  // A load that asks another cache, and is given to who does more than to call it.
  ["a load that is kept by who is given it", `const later: Later = []; ${TRY("mark(ctx, id, bad, newKit(), later)")}return [out, later.length ? await later[0]!() : ""];`, COUNTS, ONCE("const made = load(); later.push(load);")],
  ["a load that who is given it calls in a function that leaves", `const later: Later = []; ${TRY("mark(ctx, id, bad, newKit(), later)")}return [out, later.length ? await later[0]!() : ""];`, /because of once: what calls it cannot be seen/, ONCE("const made = load(); later.push(() => load());")],
];
/** A load that writes, in a cache of its own: `body` waits for it. */
const LOGS = (body: string) => `${NEW}type Notes = { log?: Promise<string> };
async function logged(ctx: MutationCtx, id: KilnId, bad: string): Promise<string> { await ctx.db.insert("logs", { id }); if (bad === "heat") throw new Error("no log"); return "logged"; }
const logOf = (ctx: MutationCtx, id: KilnId, bad: string, notes: Notes) => (notes.log ??= (async () => await logged(ctx, id, bad))());
async function note(ctx: MutationCtx, id: KilnId, bad: string, notes: Notes = {}) { ${body} }
`;
const NOTES = `${TRY("note(ctx, id, bad)")}return [out, (await ctx.db.query("logs").collect()).length];`;

/** A second query, `g`, which has the place that is not followed: that one stays async, and `f` asks the same loads. */
const G = (body: string) => `export const g = query({ handler: async (ctx: QueryCtx, { ids, id }: { ids: KilnId[]; id: KilnId }) => { ${body} } });\n`;
const PLAIN = 'const firing = newFiring(); return [await batch(ctx, id, "raw", firing), await batch(ctx, id, "", firing), await batch(ctx, id, "raw", firing)];';
const LIST = (steps: string, end = "await Promise.all(work); return out;", get = "all(ctx, ids, id, newFiring())") => `${NEW}async function all(ctx: QueryCtx, ids: KilnId[], id: KilnId, firing: Firing) { const out: string[] = []; const work: Promise<void>[] = []; ${steps} ${end} }\n${G(`return await ${get};`)}`;
const PUSH = "for (const x of ids) work.push((async () => { out.push(await fire(ctx, x, \"\", firing)); })());";
const ASIDE: Array<[what: string, more: string]> = [
  ["a list that is filled in a loop, and waited for", LIST(PUSH)],
  ["a list that is filled after something else was waited for, and returned", LIST(`if (ids.length) work.push((async () => { out.push(await fire(ctx, id, "", firing)); })()); const row = await ctx.db.get(id); if (row) work.push((async () => { out.push(await fire(ctx, id, "", firing)); })());`, "return Promise.all(work);")],
  ["a function that a package is given, which makes the object", `import { matches } from "elsewhere";\n${NEW}${G('return await matches(ids, async (x: KilnId) => await batch(ctx, x, ""));')}`],
  ["a function that a package is given, which hands its own on to another", `import { matches } from "elsewhere";\n${NEW}${G('return await matches(ids, async (x: KilnId) => { const firing = newFiring(); const next = () => batch(ctx, x, "", firing); return (await next()) + (await next()); });')}`],
];
const IN_G = /, and a failure is caught \(a\.ts:\d+/;
const MET_ASIDE: Array<[what: string, more: string, says?: RegExp]> = [
  ["a list that is filled in a loop, and waited for in a `try` that others come after", LIST(PUSH, undefined, 'all(ctx, ids, id, firing).catch(() => []); return await batch(ctx, id, "", firing)').replace("return await all(", "const firing = newFiring(); await all(")],
  ["a list that is filled in a `try`", LIST(`try { ${PUSH} } catch { out.push("none"); }`)],
  ["a list that a `return` may leave", LIST(`${PUSH} if (!id) return out;`)],
  ["a list that is waited for by `allSettled`", LIST(PUSH, "await Promise.allSettled(work); return out;")],
  ["a list that has another use before", LIST(`${PUSH} const more = [...work]; void more;`)],
  ["a list that has another use after", LIST(PUSH, "await Promise.all(work); return [...out, work.length];")],
  ["a list that is waited for on one side of an `if`", LIST(PUSH, "if (ids.length) { await Promise.all(work); } return out;")],
  ["a function that a package is given, with an object from outside", `import { matches } from "elsewhere";\n${NEW}${G('const firing = newFiring(); return await matches(ids, async (x: KilnId) => await batch(ctx, x, "", firing));')}`],
  ["a function that a package is given, and gives the object to", `import { matches } from "elsewhere";\n${NEW}${G('return await matches(ids, async (x: KilnId, firing: Firing) => await batch(ctx, x, "", firing));')}`, /it is handed to `<anonymous>` \(a\.ts:\d+\), not every call of which can be followed/],
];

const IS_SYNC = /f = query\(\{ (args: \{\}, )?handler: \(/;
const IS_ASYNC = /f = (query|mutation)\(\{ (args: \{\}, )?handler: async/;
describe("a `catch`, and a cache of loads that is made under it", () => {
  it.each(OWN.map(([what, body, more]) => [what, body, more] as const))("does not count: %s", async (_, body, more) => {
    const { source, out, said } = run(body, more);
    expect(said).toEqual([]);
    expect(out).toMatch(IS_SYNC);
    expect(out).not.toContain("keep(");
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
  it.each(MET.map(([what, body, says, more]) => [what, body, says, more] as const))("counts: %s", (_, body, says, more) => {
    const { out, said } = run(body, more);
    expect(out, said.join("\n")).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(says);
  });
  // Of a place that is not followed, the function that has it stays async. The others that ask the same loads do not.
  it.each(ASIDE)("does not count for the others: %s", async (_, more) => {
    const { source, out, said } = run(PLAIN, more);
    expect(out, said.join("\n")).toMatch(IS_SYNC);
    expect(out).toMatch(/g = query\(\{ (args: \{\}, )?handler: async/);
    expect(out).not.toContain("keep(");
    expect(said.join("\n")).not.toMatch(IN_G);
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
  it.each(MET_ASIDE.map(([what, more, says = IN_G]) => [what, more, says] as const))("counts for the others: %s", (_, more, says) => {
    const { out, said } = run(PLAIN, more);
    expect(out, said.join("\n")).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(says);
  });
  // What a builder is given to run before a handler is not run by what a handler does.
  it("does not count: an object of a function that a builder is given, which is for several", async () => {
    const { source, out, said } = run(`${TRY("batch(ctx, id, bad)")}return out;`, BUILDER("let firing = newFiring(); const one = await batch(ctx, id, \"raw\", firing); if (id === one) firing = newFiring(); return { one, two: await batch(ctx, id, \"\", firing) };"));
    expect(out, said.join("\n")).toMatch(IS_SYNC);
    expect(out).not.toContain("keep(");
    // (The builder itself is an item, and refuses each call.)
    const alone = (s: string) => load(s.replace(/const known = [^]*?(?=export const f)/, ""), "f");
    for (const ask of ASKS) expect(runEmber(alone(out), ask, ROWS)).toEqual(await runConvex(alone(source), ask, ROWS));
  });
  it("says how many places there are", () => {
    const { said } = run(`const firing = newFiring(); ${TRY("batch(ctx, id, bad, firing)")} const more = await batch(ctx, id, "", firing).catch(() => ""); const last = await fire(ctx, id, "", firing).catch(() => ""); return [out, more, last];`);
    expect(said.join("\n")).toMatch(/a failure is caught \(a\.ts:\d+, and in 2 more places\)/);
  });
  // What a load writes is seen outside of the cache, wherever that was made.
  it("counts where a load writes: beside another, it stays", () => {
    const { out, said } = run(NOTES, LOGS("return (await Promise.all([logOf(ctx, id, bad, notes), 1])).join();"), "mutation");
    expect(out).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(COUNTS);
  });
  it("counts where a load writes: alone, the failed one is kept", async () => {
    const { source, out, said } = run(NOTES, LOGS("return await logOf(ctx, id, bad, notes);"), "mutation");
    expect(said).toEqual([]);
    expect(out).toContain("keep(");
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
});

// A load that asks the cache it is for waits for itself in Convex, and the function ends with "Returned promise will never resolve",
// which no `catch` can have. Once synchronous it calls itself until the stack is full, and that error is one a `catch` has. So a
// caught failure has an item there, wherever the cache was made (`waitsForItself`, kept.ts). A kiln draws its heat from another.
const DRAWN: Rows = { kilns: ["a", "b", "c"].map((x, i) => ({ _id: `kilns:${x}`, _creationTime: i, name: x, from: [undefined, "kilns:a", "kilns:c"][i] })), logs: [] };
const DRAWS = [{ ids: ["kilns:a", "kilns:b"] }, { ids: ["kilns:none"] }, { ids: ["kilns:b", "kilns:c"] }];
const DRAW = (f: string, o: { heat?: string; more?: string; kind?: string } = {}) => {
  const Ctx = o.kind === "mutation" ? "MutationCtx" : "QueryCtx";
  return `import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
type KilnId = string & { __tableName: "kilns" };
type Kiln = { _id: KilnId; _creationTime: number; name: string; from?: KilnId };
type Fires = { heats: Map<KilnId, Promise<number>>; names: Map<KilnId, Promise<string>> };
const newFires = (): Fires => ({ heats: new Map(), names: new Map() });
async function kilnOf(ctx: ${Ctx}, id: KilnId): Promise<Kiln> { const kiln = (await ctx.db.get(id)) as Kiln | null; if (!kiln) throw new Error("no " + id); return kiln; }
${o.more ?? "async function nameIn(ctx: " + Ctx + ", id: KilnId, fires: Fires): Promise<string> { return (await kilnOf(ctx, id)).name; }"}
function nameOf(ctx: ${Ctx}, id: KilnId, fires: Fires): Promise<string> {
  const hit = fires.names.get(id);
  if (hit) return hit;
  const made = nameIn(ctx, id, fires);
  fires.names.set(id, made);
  return made;
}
async function heatIn(ctx: ${Ctx}, id: KilnId, fires: Fires): Promise<number> { const kiln = await kilnOf(ctx, id); ${o.heat ?? "return kiln.from ? 1 + (await heatOf(ctx, kiln.from, fires)) : 1;"} }
function heatOf(ctx: ${Ctx}, id: KilnId, fires: Fires): Promise<number> {
  const hit = fires.heats.get(id);
  if (hit) return hit;
  const made = heatIn(ctx, id, fires);
  fires.heats.set(id, made);
  return made;
}
export const f = ${o.kind ?? "query"}({ handler: async (ctx: ${Ctx}, { ids }: { ids: KilnId[] }) => { const out: unknown[] = []; ${f} return out; } });
`;
};
const EACH = 'for (const id of ids) { try { const fires = newFires(); out.push(await heatOf(ctx, id, fires)); } catch { out.push("cold"); } }';
const HEATS = `const heats = new Map<KilnId, Promise<number>>();
  const heat = (id: KilnId): Promise<number> => { const hit = heats.get(id); if (hit) return hit; const made = warm(id); heats.set(id, made); return made; };
  const warm = async (id: KilnId): Promise<number> => { const kiln = await kilnOf(ctx, id); return kiln.from ? 1 + (await heat(kiln.from)) : 1; };`;
const ITSELF = /a failure of what `[\w.]+` loads is caught at a\.ts:\d+.*in a load, may ask for an entry of it: in Convex that would wait for itself, and the function ends with that/;
describe("a load that asks the cache that it is for", () => {
  const convert = (source: string) => {
    const dir = join(TMP, `migrate-own-cache-${process.pid}-${seq++}`, "convex");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.ts"), source);
    try {
      const r = migrateConvex({ src: dir, dryRun: true });
      return { out: r.outputs["a.ts"] ?? source, said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  };
  it.each<[what: string, source: string]>([
    ["in an object that is made under the `try`", DRAW(EACH)],
    ["the same, in a mutation that writes after it", DRAW(`${EACH} await ctx.db.insert("logs", { n: out.length });`, { kind: "mutation" })],
    ["in a variable of the handler", DRAW(`${HEATS} for (const id of ids) { try { out.push(await heat(id)); } catch { out.push("cold"); } }`)],
    ["in a variable of a helper, whose caller catches", DRAW('for (const id of ids) out.push(await heatFrom(ctx, id).catch(() => "cold"));', { more: `async function nameIn(ctx: QueryCtx, id: KilnId, fires: Fires): Promise<string> { return (await kilnOf(ctx, id)).name; }\nasync function heatFrom(ctx: QueryCtx, id: KilnId): Promise<number> { ${HEATS} return await heat(id); }` })],
    ["by a load of another cache, which asks it", DRAW(EACH, { heat: "return (await nameOf(ctx, kiln.from ?? id, fires)).length;", more: 'async function nameIn(ctx: QueryCtx, id: KilnId, fires: Fires): Promise<string> { const kiln = await kilnOf(ctx, id); return kiln.from ? kiln.name + (await heatOf(ctx, kiln.from, fires)) : "a"; }' })],
  ])("stays async where its failure is caught: %s", async (_, source) => {
    const { out, said } = convert(source);
    expect(out, said.join("\n")).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(ITSELF);
    // (What the `catch` would hide.)
    expect(await runConvex(load(source, "f"), DRAWS[2], DRAWN)).toHaveProperty("error", "Returned promise will never resolve");
  });
  // (What is not found may write too, for which it had an item before.)
  it("counts what a load runs and is not found as one that asks", async () => {
    const alone = `${LOADS}${NEW}export const f = query({ handler: async (ctx: QueryCtx, { ids, id }: { ids: KilnId[]; id: KilnId }) => { void ids; ${TRY("heatOf(ctx, id, bad)")}return out; } });\n`;
    const { out, said } = convert(alone);
    expect(said).toEqual([]);
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(alone, "f"), ask, ROWS));
    const lost = convert(alone.replace("return kiln.name + what;", "peek(id); return kiln.name + what;").replace("async function read(", "const peek: (id: KilnId) => void = (globalThis as any).peek ?? (() => {});\nasync function read("));
    expect(lost.out, lost.said.join("\n")).toMatch(IS_ASYNC);
    expect(lost.said.join("\n")).toMatch(/`peek\(id\)` \(a\.ts:\d+\), in a load, runs what is not known: it may ask for an entry of it/);
  });
  it.each<[what: string, source: string]>([
    ["nobody catches its failure", DRAW("const fires = newFires(); for (const id of ids) out.push(await heatOf(ctx, id, fires));")],
    ["it asks another cache alone", DRAW(EACH, { heat: "return (await nameOf(ctx, kiln.from ?? id, fires)).length;" })],
  ])("converts where %s", async (_, source) => {
    const { out, said } = convert(source);
    expect(said).toEqual([]);
    expect(out).toMatch(IS_SYNC);
    for (const ask of DRAWS) {
      const [was, is] = [await runConvex(load(source, "f"), ask, DRAWN), runEmber(load(out, "f"), ask, DRAWN)];
      // (A load that waits for itself is an error in both, each with its own words.)
      if (was.error === "Returned promise will never resolve") expect(is).toEqual({ ...was, error: expect.stringMatching(/call stack/) });
      else expect(is).toEqual(was);
    }
  });
});
