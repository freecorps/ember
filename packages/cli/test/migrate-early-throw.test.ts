// `ember migrate convex` (#238): an element of a `Promise.all` that throws as it is made, before there is a Promise. In Convex the
// ones before it have started by then and nobody waits for them any more: if one of those fails too, that ends the whole function,
// whatever `catch` is around the list. Once synchronous the first error is thrown there, and is caught. Each that converts is
// compared with the original: no failure, the first fails, the later one throws, and both.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { query, type QueryCtx } from "./_generated/server";
type HiveId = string & { __tableName: "hives" };
type Hive = { _id: HiveId; _creationTime: number; name: string };
async function hive(ctx: QueryCtx, id: HiveId): Promise<string> { const row = (await ctx.db.get(id)) as Hive | null; if (!row) throw new Error("no " + id); return row.name; }
function need(id: HiveId): HiveId { if (id === "hives:shut") throw new Error("shut"); return id; }
function known(ctx: QueryCtx, id: HiveId): Promise<string> { if (id === "hives:shut") throw new Error("shut"); return hive(ctx, id); }
async function sure(ctx: QueryCtx, id: HiveId): Promise<string> { if (id === "hives:shut") throw new Error("shut"); return await hive(ctx, id); }
function tried(ctx: QueryCtx, id: HiveId): Promise<string> { let by = id; try { by = need(id); } catch { by = "hives:a" as HiveId; } return hive(ctx, by); }
`;
const ROWS: Rows = { hives: ["a", "b"].map((name, i) => ({ _id: `hives:${name}`, _creationTime: i, name })) };
const ASKS = [["hives:a", "hives:b"], ["hives:none", "hives:b"], ["hives:a", "hives:shut"], ["hives:none", "hives:shut"], ["hives:shut", "hives:none"]].map((ids) => ({ ids }));
let seq = 0;
function run(list: string, { caught = true, before = "" } = {}) {
  const all = `${before}const got = await ${list}; return got.join();`;
  const source = `${HEAD}export const f = query({ handler: async (ctx: QueryCtx, { ids }: { ids: HiveId[] }) => { const [one, two] = ids as [HiveId, HiveId]; void one; void two; ${caught ? `try { ${all} } catch (e) { return "caught"; }` : all} } });\n`;
  const dir = join(TMP, `migrate-early-throw-${process.pid}-${seq++}`, "convex");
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
const both = { ids: ["hives:none", "hives:shut"] };
const PUSHED = (...xs: string[]) => ({ before: `const jobs: Promise<string>[] = []; ${xs.map((x) => `jobs.push(${x}); `).join("")}` });

const SAME: Array<[what: string, list: string, how?: Parameters<typeof run>[1]]> = [
  ["an `async` function", "Promise.all([hive(ctx, one), sure(ctx, two)])"],
  ["an `async` function, for each of a list", "Promise.all(ids.map((id) => sure(ctx, id)))"],
  ["one that catches it itself", "Promise.all([hive(ctx, one), tried(ctx, two)])"],
  ["an argument by the language, which does not throw", "Promise.all([hive(ctx, one), hive(ctx, two.trim() as HiveId)])"],
  ["one with nothing before it", "Promise.all([known(ctx, one), hive(ctx, two)])"],
  ["an argument of an `async` callback", "Promise.all(ids.map(async (id) => await hive(ctx, need(id))))"],
  ["an `async` function in a list that is filled by steps", "Promise.all(jobs)", PUSHED("hive(ctx, one)", "sure(ctx, two)")],
  ["no `catch` around the list", "Promise.all([hive(ctx, one), known(ctx, two)])", { caught: false }],
];
const OTHER: Array<[what: string, list: string, how?: Parameters<typeof run>[1]]> = [
  ["a function that is not `async`", "Promise.all([hive(ctx, one), known(ctx, two)])"],
  ["an argument", "Promise.all([hive(ctx, one), hive(ctx, need(two))])"],
  ["an argument, for each of a list", "Promise.all(ids.map((id) => hive(ctx, need(id))))"],
  ["a function that is not `async`, for each of a list", "Promise.all(ids.map((id) => known(ctx, id)))"],
  ["a function that is not `async`, given to `map` by its name", "Promise.all(ids.map(each))", { before: "const each = (id: HiveId) => known(ctx, id); " }],
  ["a function in a list that is filled by steps", "Promise.all(jobs)", PUSHED("hive(ctx, one)", "known(ctx, two)")],
  ["an argument in a list that is filled by steps", "Promise.all(jobs)", PUSHED("hive(ctx, one)", "hive(ctx, need(two))")],
];
/** What the call runs is not found: it may throw there, and may do anything else. */
const NOT_FOUND: Array<[what: string, list: string, before: string, call: string]> = [
  ["a function out of a map", "Promise.all([hive(ctx, one), hive(ctx, BY.get('need')!(two))])", "const BY = new Map<string, (id: HiveId) => HiveId>([['need', need]]); ", "BY.get('need')!(two)"],
  ["a member that is given another function", "Promise.all([hive(ctx, one), hive(ctx, kit.see(two))])", "const kit = { see: (id: HiveId): HiveId => id }; kit.see = need; ", "kit.see(two)"],
];
const IS_ASYNC = /f = query\(\{ (args: \{\}, )?handler: async/;
describe("an element that throws before it is a Promise", () => {
  it.each(SAME.map(([what, list, how = {}]) => [what, list, how] as const))("converts: %s", async (_, list, how) => {
    const { source, out, said } = run(list, how);
    expect(said).toEqual([]);
    expect(out).not.toMatch(IS_ASYNC);
    // (With no `catch` both end there, by the error of either.)
    for (const ask of ASKS) {
      const [mine, theirs] = [runEmber(load(out, "f"), ask, ROWS), await runConvex(load(source, "f"), ask, ROWS)];
      if (how.caught === false && ask.ids[1] === "hives:shut" && ask.ids[0] === "hives:none") expect([mine, theirs]).toEqual([expect.objectContaining({ error: expect.any(String) }), expect.objectContaining({ error: expect.any(String) })]);
      else expect(mine).toEqual(theirs);
    }
  });
  it.each(OTHER.map(([what, list, how = {}]) => [what, list, how] as const))("stays async: %s", async (_, list, how) => {
    const { source, out, said } = run(list, how);
    expect(out).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(/a later element may throw as it is made \(`.*`, a\.ts:\d+\), and a failure is caught \(a\.ts:\d+\)/);
    // (In Convex the first ends the whole function. A `catch` would get it.)
    expect(await runConvex(load(source, "f"), both, ROWS)).toMatchObject({ error: "no hives:none" });
  });
  it.each(NOT_FOUND)("stays async: %s, which is not found", async (_, list, before, call) => {
    const { source, out, said } = run(list, { before });
    expect(out).toMatch(IS_ASYNC);
    expect(said.join("\n")).toContain(`is not known, by \`${call}\``);
    expect(await runConvex(load(source, "f"), both, ROWS)).toMatchObject({ error: "no hives:none" });
  });
});
