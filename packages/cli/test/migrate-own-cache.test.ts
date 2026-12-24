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
  return { source, out: r.outputs["a.ts"]!, said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
}

/** Each kind of failure in turn, under one `try`: none, of the first load, of the second. */
const TRY = (call: string, or = '"failed: " + (e as Error).message') => `const out: unknown[] = []; for (const bad of ["raw", "heat", "glaze", ""]) { try { out.push(await ${call}); } catch (e) { void e; out.push(${or}); } } `;
/** Another way to the loads, with one object for several calls: nothing catches there. */
const SHARED = 'const firing = newFiring(); const all = ids.length > 1 && id === ids[0] ? [await batch(ctx, id, "raw", firing), await batch(ctx, id, "", firing)] : []; ';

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
  ["handed in through helpers that call each other", `const firing = newFiring(); ${TRY("up(ctx, id, bad, 3, firing)")}return [out, await down(ctx, id, "", 1)];`, COUNTS, OWN[7]![2]!],
  ["handed in, and put in a member of what is made there", `const firing = newFiring(); ${TRY("inBox(ctx, id, bad, firing)")}return out;`, COUNTS, `${NEW}async function inBox(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing) { const box = { firing: newFiring() }; box.firing = firing; return await fire(ctx, id, bad, box.firing); }\n`],
  ["handed in, and put there by a helper", `const firing = newFiring(); ${TRY("inBox(ctx, id, bad, firing)")}return out;`, COUNTS, `${NEW}function put(box: { firing: Firing }, firing: Firing) { box.firing = firing; }\nasync function inBox(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing) { const box = { firing: newFiring() }; put(box, firing); return await fire(ctx, id, bad, box.firing); }\n`],
  ["handed in, and put in what a function made", `const firing = newFiring(); ${TRY("inBox(ctx, id, bad, firing)")}return out;`, COUNTS, `${NEW}const makeBox = () => ({ firing: newFiring() });\nasync function inBox(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing) { const box = makeBox(); box.firing = firing; return await fire(ctx, id, bad, box.firing); }\n`],
  ["handed in, and put there under another name", `const firing = newFiring(); ${TRY("inBox(ctx, id, bad, firing)")}return out;`, COUNTS, `${NEW}async function inBox(ctx: QueryCtx, id: KilnId, bad: string, firing: Firing) { const shed = { box: { firing: newFiring() } }; const { box } = shed; box.firing = firing; return await fire(ctx, id, bad, shed.box.firing); }\n`],
  ["a copy of one that has loads", `const firing = newFiring(); ${TRY("batch(ctx, id, bad, { ...firing })")}return out;`, COUNTS],
  // Made there, and it leaves.
  ["returned", `${TRY("last(ctx, id, bad)")}return out;`, COUNTS, `${NEW}async function own(ctx: QueryCtx, id: KilnId, bad: string) { const firing = newFiring(); const said = await fire(ctx, id, bad, firing); return { said, firing }; }\nasync function last(ctx: QueryCtx, id: KilnId, bad: string) { const { said, firing } = await own(ctx, id, bad); return said + (await fire(ctx, id, "", firing)); }\n`],
  ["put in what is not made there", `const box: { firing?: Firing } = {}; ${TRY("own(ctx, id, bad, box)")}return [out, ids.length ? await fire(ctx, id, "", box.firing) : ""];`, COUNTS, KEEPS("box.firing = firing;", ", box: { firing?: Firing }")],
  ["given to what is not followed", `${TRY("own(ctx, id, bad)")}return out;`, /`note\(firing\)` \(a\.ts:\d+\) uses it where the analysis does not look/, `import { note } from "elsewhere";\n${KEEPS('if (bad === "none") note(firing);')}`],
  ["held by a function that leaves", `${TRY("last(ctx, id, bad)")}return out;`, COUNTS, `${NEW}async function own(ctx: QueryCtx, id: KilnId, bad: string) { const firing = newFiring(); const go = async () => await fire(ctx, id, "", firing); return { said: await fire(ctx, id, bad, firing), go }; }\nasync function last(ctx: QueryCtx, id: KilnId, bad: string) { const { said, go } = await own(ctx, id, bad); return said + (await go()); }\n`],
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
];
/** A load that writes, in a cache of its own: `body` waits for it. */
const LOGS = (body: string) => `${NEW}type Notes = { log?: Promise<string> };
async function logged(ctx: MutationCtx, id: KilnId, bad: string): Promise<string> { await ctx.db.insert("logs", { id }); if (bad === "heat") throw new Error("no log"); return "logged"; }
const logOf = (ctx: MutationCtx, id: KilnId, bad: string, notes: Notes) => (notes.log ??= (async () => await logged(ctx, id, bad))());
async function note(ctx: MutationCtx, id: KilnId, bad: string, notes: Notes = {}) { ${body} }
`;
const NOTES = `${TRY("note(ctx, id, bad)")}return [out, (await ctx.db.query("logs").collect()).length];`;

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
