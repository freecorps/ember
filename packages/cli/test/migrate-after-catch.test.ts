// `ember migrate convex` (#238): what runs after a `catch`, where the function that has it is a member of an object that another
// function gives back. The loads past the failure may only be left to `runAll` when all of that is seen: it may write what they
// read. The member is followed to each of its calls (records.ts), through parameters, options and lists. Each that converts is
// compared with the original: the first and the second of the loads fail, and a later one asks for the same. (The bays of a
// gate are of the dock that comes first, and a failed one is kept.)
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
type DockId = string & { __tableName: "docks" };
type Dock = { _id: DockId; _creationTime: number; name: string; crew: number };
type Bays = { by: Map<string, Promise<string>> };
type AnyCtx = QueryCtx | MutationCtx;
async function measure(ctx: AnyCtx, id: DockId, side: string): Promise<string> {
  const dock = (await ctx.db.get(id)) as Dock | null;
  if (!dock || dock.name === side) throw new Error("no " + side + " of " + id);
  const now = (await ctx.db.get(id)) as Dock | null;
  return dock.name + side + now?.crew;
}
function bay(ctx: AnyCtx, bays: Bays, id: DockId, side: string): Promise<string> {
  const hit = bays.by.get(side);
  if (hit) return hit;
  const made = measure(ctx, id, side);
  bays.by.set(side, made);
  return made;
}
async function sides(ctx: AnyCtx, bays: Bays, id: DockId): Promise<string> { return (await Promise.all(["port", "stern"].map((side) => bay(ctx, bays, id, side)))).join(); }
interface Gate { pass: (id: DockId) => Promise<unknown>; look: (id: DockId) => Promise<unknown> }
function gateOf(ctx: AnyCtx, isOpen: boolean): Gate {
  const bays: Bays = { by: new Map() };
  return {
    pass: async (id) => {
      if (!isOpen) return false;
      return await sides(ctx, bays, id).catch(() => null);
    },
    look: async (id) => await bay(ctx, bays, id, "stern").catch(() => "none"),
  };
}
`;
const ROWS: Rows = { docks: ["port", "stern", "free"].map((name, i) => ({ _id: `docks:${name}`, _creationTime: i, name, crew: i })), logs: [] };
const ASKS = [{ ids: ["docks:port", "docks:free", "docks:stern"], id: "docks:port" }, { ids: ["docks:none"], id: "docks:stern" }, { ids: [], id: "docks:free" }];
let seq = 0;
function run(body: string, more = "", kind = "query") {
  const source = `${HEAD}${more}export const f = ${kind}({ handler: async (ctx: ${kind === "query" ? "QueryCtx" : "MutationCtx"}, { ids, id }: { ids: DockId[]; id: DockId }) => { ${body} } });\n`;
  const dir = join(TMP, `migrate-after-catch-${process.pid}-${seq++}`, "convex");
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

const WALK = (does = "", more = "", ctx = "QueryCtx") => `${more}interface Tour { gate: Gate; at: number }
async function walk(ctx: ${ctx}, tour: Tour, ids: DockId[]) { const seen: unknown[] = []; for (const id of ids) { seen.push(await tour.gate.pass(id)); ${does} } seen.push(await ctx.db.query("logs").collect()); return seen; }
`;
const THERE = "const tour: Tour = { gate: gateOf(ctx, true), at: 1 }; const seen = await walk(ctx, tour, ids); return [seen, await tour.gate.look(id)];";
const SEEN: Array<[what: string, body: string, more?: string, kind?: string]> = [
  ["called where it is made", "const gate = gateOf(ctx, true); const seen: unknown[] = []; for (const one of ids) seen.push(await gate.pass(one)); return [seen, await gate.look(id)];"],
  ["in an object that a helper is given", THERE, WALK()],
  ["given to a helper as it is", "const gate = gateOf(ctx, true); return [await each(ids, gate.pass), await gate.look(id)];", "async function each(ids: DockId[], go: (id: DockId) => Promise<unknown>) { const seen: unknown[] = []; for (const id of ids) seen.push(await go(id)); return seen; }\n"],
  ["where a mutation writes another table after", THERE, WALK('await ctx.db.insert("logs", { id });', "", "MutationCtx"), "mutation"],
];
const NOT_LOADED = (why: string) => new RegExp("`runAll` cannot load them, for " + why);
const LOST: Array<[what: string, says: RegExp, body: string, more?: string, kind?: string]> = [
  ["who is given the object writes what they read", NOT_LOADED("one that is still running in Convex when the failure is caught \\(a\\.ts:\\d+\\) may read `docks`, which is written after that"), THERE, WALK("await ctx.db.patch(id, { crew: 9 });", "", "MutationCtx"), "mutation"],
  ["who calls that one writes what they read", NOT_LOADED("one that is still running in Convex when the failure is caught \\(a\\.ts:\\d+\\) may read `docks`, which is written after that"), THERE.replace("return [seen", 'await ctx.db.patch(id, { crew: 9 }); return [seen'), WALK("", "", "MutationCtx"), "mutation"],
  ["the object goes to a package", /is not all seen|is followed, which goes out of sight at/, THERE.replace("const seen", "keepIt(tour); const seen"), WALK("", 'import { keepIt } from "elsewhere";\n')],
];
/** Another function, `g`, gives one that has a `catch` to a package: it stays async, and what runs after that `catch` is somewhere in it. */
const ASIDE = (kind: string, does: string, more = "") => `import { keepIt } from "elsewhere";\n${more}export const g = ${kind}({ handler: async (ctx: ${kind === "query" ? "QueryCtx" : "MutationCtx"}, { id }: { id: DockId }) => { const bays: Bays = { by: new Map() }; const near = { pass: async (one: DockId) => await sides(ctx, bays, one).catch(() => null) }; const got = await keepIt(near); ${does} return got; } });\n`;
const NEAR = "const bays: Bays = { by: new Map() }; const near = { pass: async (one: DockId) => await sides(ctx, bays, one).catch(() => null) }; keepIt(near);";
const UNSEEN = /`runAll` cannot load them, for what runs after the `catch` \(a\.ts:\d+\) is not all seen: not every call of `pass` \(a\.ts:\d+\) is followed/;
const PLAIN = "const bays: Bays = { by: new Map() }; const all: unknown[] = []; for (const one of ids) all.push(await bay(ctx, bays, one, \"port\").catch(() => null)); return [all, await bay(ctx, bays, id, \"stern\").catch(() => \"none\")];";
const IS_SYNC = /f = (query|mutation)\(\{ (args: \{\}, )?handler: \(/;
const IS_ASYNC = /f = (query|mutation)\(\{ (args: \{\}, )?handler: async/;
describe("what runs after a `catch` in a member of what a function gives", () => {
  it.each(SEEN.map(([what, body, more = "", kind = "query"]) => [what, body, more, kind] as const))("is seen: %s", async (_, body, more, kind) => {
    const { source, out, said } = run(body, more, kind);
    expect(said).toEqual([]);
    expect(out).toMatch(IS_SYNC);
    expect(out).toContain("runAll(");
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
  it("is somewhere in a query, which writes nothing: the others convert", async () => {
    const { source, out, said } = run(PLAIN, ASIDE("query", 'await ctx.db.query("logs").collect();'));
    expect(said.join("\n")).not.toMatch(/`runAll` cannot load them/);
    expect(out).toMatch(/f = query\(\{ (args: \{\}, )?handler: \(/);
    expect(out).toMatch(/g = query\(\{ (args: \{\}, )?handler: async/);
    // (`sides` has an item of its own: whether `pass` may run beside it is not known.)
    expect(out).toContain("keep(() => measure(ctx, id, side))");
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
  it.each([
    ["a mutation that writes what they read", ASIDE("mutation", "await ctx.db.patch(id, { crew: 9 });"), /may read `docks`, which is written after that/],
    ["a mutation that gives it to a package, which may write anything", ASIDE("mutation", ""), /may read `docks`, which is written after that/],
    ["a function that a package is given", `import { keepIt } from "elsewhere";\nkeepIt(async (ctx: QueryCtx) => { ${NEAR} });\n`, /not every call of `pass` \(a\.ts:\d+\) is followed, which goes out of sight at `near`/],
    ["a function that a builder is given to run before a handler", `import { keepIt } from "elsewhere";\nimport { customCtx, customQuery } from "convex-helpers/server/customFunctions";\nconst known = customQuery(query, customCtx(async (ctx: QueryCtx) => { ${NEAR} return {}; }));\nexport const g = known({ args: {}, handler: async () => 1 });\n`, UNSEEN],
    ["a function that is not seen to be called", `import { keepIt } from "elsewhere";\nconst near = { pass: async (ctx: QueryCtx, bays: Bays, one: DockId) => await sides(ctx, bays, one).catch(() => null) };\nexport const other = keepIt(near);\n`, /it is handed to `pass` \(a\.ts:\d+\), not every call of which can be followed/],
  ])("is somewhere in %s: nothing converts", (_, more, says) => {
    const { out, said } = run(PLAIN, more);
    expect(out).toMatch(/f = query\(\{ (args: \{\}, )?handler: async/);
    expect(said.join("\n")).toMatch(says);
  });
  it.each(LOST.map(([what, says, body, more = "", kind = "query"]) => [what, says, body, more, kind] as const))("stays async where %s", (_, says, body, more, kind) => {
    const { out, said } = run(body, more, kind);
    expect(out, said.join("\n")).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(says);
  });
});
