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
const F = (body: string, kind = "query") => `export const f = ${kind}({ handler: async (ctx: ${kind === "query" ? "QueryCtx" : "MutationCtx"}, { ids, id }: { ids: DockId[]; id: DockId }) => { ${body} } });\n`;
function migrate(source: string) {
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
function run(body: string, more = "", kind = "query") {
  return migrate(HEAD + more + F(body, kind));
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

// The bays of a gate are of the dock that comes first. An element has put its load in there as it starts, so nothing after the `catch`
// comes before it; one that waits for something first has not.
const LATE = (each: string) => HEAD.replace("(side) => bay(ctx, bays, id, side)", each);
const FIRST = NOT_LOADED("one that is still running in Convex when the failure is caught \\(a\\.ts:\\d+\\) and what runs after that \\(a\\.ts:\\d+\\) ask one cache, and what they get goes by who asks first: `id` is not in its key");
describe("an element that asks the cache once it has waited", () => {
  const body = "const gate = gateOf(ctx, true); const seen: unknown[] = []; for (const one of ids) seen.push(await gate.pass(one)); return [seen, await gate.look(id)];";
  it.each([
    ["for something else", "async (side) => { await ctx.db.get(id); return await bay(ctx, bays, id, side); }"],
    ["for what it asks by", "async (side) => await bay(ctx, bays, await same(id), side)"],
    ["in a loop", 'async (side) => { let all = ""; for (const x of [side, "side"]) all += await bay(ctx, bays, id, x); return all; }'],
  ])("%s: what it gets goes by who is first, and it stays async", (_, each) => {
    const { out, said } = migrate(`${LATE(each)}async function same(id: DockId): Promise<DockId> { return id; }\n${F(body)}`);
    expect(out, said.join("\n")).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(FIRST);
  });
  it("after a way out that waits for what is there: it has not waited, and converts", async () => {
    const source = `${LATE("async (side) => { const hit = bays.by.get(side); if (hit) return await hit; return await bay(ctx, bays, id, side); }")}${F(body)}`;
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
});

// The bays are made in the same run as the list and what comes after it, so both ask the same ones: that they are gone when the run
// ends says nothing of who asks first in it. Convex loads the late one's bay for `id` here; with each element run by then, it is there.
const TARDY = 'async (side) => { if (side === "stern") for (let i = 0; i < 4; i++) await ctx.db.get(id); return await bay(ctx, bays, id, side); }';
const OPEN = "const bays: Bays = { by: new Map() };";
const LOOKS = 'await bay(ctx, bays, id, "stern").catch(() => "none")';
const TRIED = (first: string) => `let got: unknown = null; try { got = await sides(ctx, bays, ${first}); } catch { got = "shut"; }`;
const HERE: Array<[what: string, body: string, more?: string]> = [
  ["in the handler", `${OPEN} ${TRIED("ids[0]!")} return [got, ${LOOKS}];`],
  ["in the handler, with a handler for it", `${OPEN} const got = await sides(ctx, bays, ids[0]!).catch(() => "shut"); return [got, ${LOOKS}];`],
  ["in a function that has it all", "return await tour(ctx, ids, id);", `async function tour(ctx: AnyCtx, ids: DockId[], id: DockId) { ${OPEN} ${TRIED("ids[0]!")} return [got, ${LOOKS}]; }\n`],
  ["in each turn of a loop", `const seen: unknown[] = []; for (const one of ids) { ${OPEN} ${TRIED("one")} seen.push(got, ${LOOKS}); } return seen;`],
  ["before a loop, whose next turn asks", `${OPEN} const seen: unknown[] = []; for (const one of ids) { ${TRIED("one")} seen.push(got); } return [seen, ${LOOKS}];`],
];
/** The same with nothing around the `Map`. */
const BARE = (source: string) => source.replaceAll("bays.by.", "bays.").replace(/^type Bays = .*\n/m, "").replaceAll("bays: Bays", "bays: Map<string, Promise<string>>").replaceAll("{ by: new Map() }", "new Map()");
/** Without `gateOf`, whose functions keep a cache for whoever calls them. */
const ALONE = (source: string) => source.replace(/^interface Gate [\s\S]*?^}\n/m, "");
describe.each([["a `Map`", (s: string) => ALONE(BARE(s))], ["an object that has it", ALONE], ["a `Map`, and one that functions keep", BARE]] as const)("a cache that is made in the run that has the list and the `catch`, %s", (_kind, as) => {
  const FEW = [{ ids: ["docks:port"], id: "docks:free" }, { ids: ["docks:free", "docks:port"], id: "docks:stern" }, ...ASKS.slice(0, 1)];
  it.each(HERE)("%s: a late element and what comes after ask it by turns, and it stays async", (_, body, more = "") => {
    const { out, said } = migrate(as(`${LATE(TARDY)}${more}${F(body)}`));
    expect(out, said.join("\n")).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(FIRST);
  });
  it.each(HERE)("%s: with each asked for at once, it converts", async (_, body, more = "") => {
    const source = as(`${HEAD}${more}${F(body)}`);
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toContain("runAll(");
    for (const ask of FEW) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
  it("in each element, for itself: nobody else asks it, and it converts", async () => {
    const source = as(`${HEAD}${F(`const of = async (one: DockId) => { ${OPEN} return [await bay(ctx, bays, one, "port"), await bay(ctx, bays, one, "port")].join(); }; let got: unknown = null; try { got = await Promise.all(ids.map(of)); } catch { got = "shut"; } return [got, await of(id).catch(() => null)];`)}`);
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    for (const ask of FEW) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
});

// A load is given the object that its caches are in (`kit`), and so is what runs after the `catch`. Of an object with nothing in it
// but such caches, texts and numbers that nobody writes, neither shows the other what it did: who asks first loads, and that is the
// same load. (`isOfMemos`, touches.ts; `firstLoad` for what goes by who is first.)
const KIT = (has = "", reads = "dock.name + side", more = "") => `import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
type DockId = string & { __tableName: "docks" };
type Dock = { _id: DockId; _creationTime: number; name: string; crew: number };
type AnyCtx = QueryCtx | MutationCtx;
type Kit = { ${has}rows: Map<DockId, Promise<Dock | null>>; bays: Map<string, Promise<string>> };
function dockOf(ctx: AnyCtx, kit: Kit, id: DockId, more = ""): Promise<Dock | null> {
  const hit = kit.rows.get(id);
  if (hit) return hit;
  const made = (async () => { const dock = (await ctx.db.get(id)) as Dock | null; return dock && { ...dock, name: dock.name + more }; })();
  kit.rows.set(id, made);
  return made;
}
async function measure(ctx: AnyCtx, kit: Kit, id: DockId, side: string): Promise<string> {
  if (side === "port" && !(await ctx.db.get(id))) throw new Error("no " + side + " of " + id);
  const dock = await dockOf(ctx, kit, id);
  if (!dock || dock.name === side) throw new Error("no " + side + " of " + id);
  return ${reads};
}
function bay(ctx: AnyCtx, kit: Kit, id: DockId, side: string): Promise<string> {
  const key = id + ":" + side;
  const hit = kit.bays.get(key);
  if (hit) return hit;
  const made = measure(ctx, kit, id, side);
  kit.bays.set(key, made);
  return made;
}
async function sides(ctx: AnyCtx, kit: Kit, id: DockId): Promise<string> { return (await Promise.all(["port", "stern"].map((side) => bay(ctx, kit, id, side)))).join(); }
${more}`;
const PORT = (holds = "", before = "", look = 'await bay(ctx, kit, id, "stern").catch(() => "none")', of = "") => `function portOf(ctx: AnyCtx) {
  const kit: Kit = { ${holds}rows: new Map(), bays: new Map() };
  ${of}
  return { pass: async (id: DockId) => { ${before} return await sides(ctx, kit, id).catch(() => null); }, look: async (id: DockId) => ${look} };
}
export const f = query({ handler: async (ctx: QueryCtx, { ids, id }: { ids: DockId[]; id: DockId }) => { const port = portOf(ctx); const out: unknown[] = []; for (const one of ids) out.push(await port.pass(one)); return [out, await port.look(id)]; } });
`;
const WITH_AT = KIT("at: number; ", "dock.name + side + kit.at");
const GOES_BY = NOT_LOADED("what is loaded goes by something that is changed after the `catch`");
describe("what runs after a `catch`, given the object that the caches are in", () => {
  it.each<[what: string, source: string]>([
    ["with two caches, one asked by the load of the other", KIT() + PORT()],
    ["which has a number too, that a load reads", WITH_AT + PORT("at: 1, ")],
    ["which a helper is given for its number alone", KIT("at: number; ", "dock.name + side + atOf(kit)", "function atOf(of: { at: number }): number { return of.at; }\n") + PORT("at: 1, ")],
    ["which is in another, that has a member that is written", WITH_AT + PORT("at: 1, ", "box.turns += 1; void (await dockOf(ctx, box.kit, id));", undefined, "const box = { kit, turns: 0 };")],
    ["beside a variable that is loaded once", KIT() + PORT("", "if (!(await count())) return 0;", undefined, 'let kept: Promise<number> | undefined; const count = () => (kept ??= (async () => (await ctx.db.query("docks").collect()).length)());')],
    ["and the code after it asks the first cache itself", KIT() + PORT("", "", "(await dockOf(ctx, kit, id))?.crew")],
  ])("converts: %s", async (_, source) => {
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toMatch(IS_SYNC);
    expect(out).toContain("runAll(");
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
  it.each<[what: string, says: RegExp, source: string]>([
    ["a number in it is written there", GOES_BY, WITH_AT + PORT("at: 1, ", "kit.at += 1;")],
    ["a number in it is written there under a cast", GOES_BY, WITH_AT + PORT("at: 1, ", "(kit as any).at += 1;")],
    ["a number in it is written by a helper", GOES_BY, KIT("at: number; ", "dock.name + side + kit.at", "function turn(of: { at: number }) { of.at += 1; }\n") + PORT("at: 1, ", "turn(kit);")],
    ["a number in it is written by a name that is worked out", /uses it where the analysis does not look/, WITH_AT + PORT("at: 1, ", 'const all: Record<string, unknown> = kit as any; all[id.slice(0, 2)] = 3;')],
    ["a member of it is worked out where it is read", GOES_BY, KIT("at: number; ", "dock.name + side + kit.at") + PORT("get at() { return seen.length; }, ", "seen.push(id);").replace("const kit: Kit", "const seen: string[] = []; const kit: Kit")],
    ["what its type does not say is read under a cast", GOES_BY, KIT("", "dock.name + side + (kit as any).turns") + PORT("", "(kit as any).turns = id;")],
    ["what its type does not say is read by who is given it as `any`", GOES_BY, KIT("", "dock.name + side + turnsOf(kit)", "function turnsOf(of: any): string { return String(of.turns); }\n") + PORT("", "(kit as any).turns = id;")],
    ["what its type does not say is read by who is given it as one that may have it", GOES_BY, KIT("", "dock.name + side + turnsOf(kit)", "function turnsOf(of: Kit & { turns?: string }): string { return String(of.turns); }\n") + PORT("", "(kit as any).turns = id;")],
    ["what its type does not say is taken out of it", GOES_BY, KIT("", "dock.name + side + turnsOf(kit)", "function turnsOf({ turns }: any): string { return String(turns); }\n") + PORT("", "(kit as any).turns = id;")],
    ["a member of the object that it is in is written, which is it", GOES_BY, WITH_AT + PORT("at: 1, ", "box.kit.at += 1;", undefined, "const box = { kit };")],
    ["a list in it is added to", GOES_BY, KIT("seen: string[]; ", "dock.name + side + kit.seen.length") + PORT("seen: [], ", "kit.seen.push(id);")],
    ["an entry is taken out of it", /f stays async/, KIT() + PORT("", "kit.rows.delete(id);")],
    ["it is asked whether an entry is there", /f stays async/, KIT() + PORT("", "", "kit.rows.has(id)")],
    ["who asks the first cache there loads something else", NOT_LOADED("one that is still running in Convex when the failure is caught \\(a\\.ts:\\d+\\) and what runs after that \\(a\\.ts:\\d+\\) ask one cache, and what they get goes by who asks first: `more` is not in its key"), KIT() + PORT("", "", '(await dockOf(ctx, kit, id, "!"))?.name')],
  ])("stays async where %s", (_, says, source) => {
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(says);
  });
});

// An element is a call of a function that is not `async`: what it does before it gives its Promise may throw, and then the ones after
// it do not start in Convex. Each way through a `switch` or an `if` ends in a `return` of one.
const BY = (body: string, more = "") => HEAD.replace("(side) => bay(ctx, bays, id, side)", "(side) => bayBy(ctx, bays, id, side)") + `${more}function bayBy(ctx: AnyCtx, bays: Bays, id: DockId, side: string): Promise<string> { ${body} }\n` + F("const gate = gateOf(ctx, true); const seen: unknown[] = []; for (const one of ids) seen.push(await gate.pass(one)); return [seen, await gate.look(id)];");
const STERN = 'case "port": { const at = side; return bay(ctx, bays, id, at); } case "aft": case "stern": return bay(ctx, bays, id, side);';
describe("an element that goes one of several ways before it is a Promise", () => {
  it.each([
    ["a `switch`", `switch (side) { ${STERN} default: return bay(ctx, bays, id, "none"); }`],
    ["a `switch` with no `default`", `if (side === "") return bay(ctx, bays, id, "none"); switch (side as "port" | "aft" | "stern") { ${STERN} }`],
    ["an `if` and its `else`", 'if (side === "port") { const at = side; return bay(ctx, bays, id, at); } else if (side === "aft") return bay(ctx, bays, id, "none"); else { return bay(ctx, bays, id, side); }'],
  ])("converts: %s", async (_, body) => {
    const source = BY(body);
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toContain("runAll(");
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
  it.each([
    ["a case throws", `switch (side) { ${STERN} default: throw new Error("no side"); }`],
    ["a case calls what may throw", `switch (side) { ${STERN} default: return bay(ctx, bays, id, sure(side)); }`],
    ["a case is told by what may throw", `switch (side) { case sure("aft"): return bay(ctx, bays, id, "aft"); default: return bay(ctx, bays, id, side); }`],
    ["the `switch` asks what may throw", `switch (sure(side)) { ${STERN} default: return bay(ctx, bays, id, "none"); }`],
    ["a case goes on to what comes after", `switch (side) { case "port": break; default: return bay(ctx, bays, id, side); } return bay(ctx, bays, id, sure(side));`],
    ["one side of an `if` throws", 'if (side === "stern") return bay(ctx, bays, id, side); else throw new Error("no side");'],
    ["an `if` is told by what may throw", 'if (sure(side) === "port") return bay(ctx, bays, id, side); else return bay(ctx, bays, id, "stern");'],
  ])("stays async where %s", (_, body) => {
    const { out, said } = migrate(BY(body, 'function sure(side: string): string { if (!side) throw new Error("no side"); return side; }\n'));
    expect(out, said.join("\n")).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(/an element may throw before it is a Promise/);
  });
});

/** The gate is made in `over`, and is gone with it, but for who runs that beside a write: the loads of another run have not failed. */
const OVER = `async function over(ctx: MutationCtx, ids: DockId[]) { const gate = gateOf(ctx, true); const seen: unknown[] = []; for (const id of ids) seen.push(await gate.pass(id)); return seen; }
async function crewed<T>(ctx: MutationCtx, id: DockId, work: () => Promise<T>): Promise<T> { if (await ctx.db.get(id)) await ctx.db.patch(id, { crew: 5 }); try { return await work(); } finally { if (await ctx.db.get(id)) await ctx.db.patch(id, { crew: 6 }); } }
async function handed<T>(ctx: MutationCtx, id: DockId, work: () => Promise<T>): Promise<T> { return await crewed(ctx, id, work); }
async function twice<T>(work: () => Promise<T>): Promise<T[]> { return await Promise.all([work(), work()]); }
async function twiceOf<T>(work: () => Promise<T>): Promise<T[]> { return await twice(work); }
`;
const CREW = "for (const one of [id, ...ids]) if (await ctx.db.get(one)) await ctx.db.patch(one, { crew: 9 });";
describe("what is written when the function that made the caches is over", () => {
  it.each([
    ["after it", `const seen = await over(ctx, ids); ${CREW} return [seen, await over(ctx, [id])];`],
    ["by the function that runs it, before and after", "return [await crewed(ctx, id, async () => await over(ctx, ids)), await over(ctx, [id])];"],
    ["by one that a function gives it to", "return [await handed(ctx, id, async () => await over(ctx, ids)), await over(ctx, [id])];"],
    ["after the `try` that makes them", `let seen: unknown = "none"; try { const bays: Bays = { by: new Map() }; seen = await sides(ctx, bays, id); } catch { seen = "failed"; } ${CREW} return [seen, await over(ctx, [id])];`],
  ])("does not count: %s", async (_, body) => {
    const { source, out, said } = run(body, OVER, "mutation");
    expect(said).toEqual([]);
    expect(out).toContain("runAll(");
    for (const args of ASKS) expect(runEmber(load(out, "f"), args, ROWS)).toEqual(await runConvex(load(source, "f"), args, ROWS));
  });
  const WRITES = `if (await ctx.db.get(id)) await ctx.db.patch(id, { crew: 9 });`;
  const RUNS = NOT_LOADED("one that is still running in Convex when the failure is caught .* may read `docks`, which is written after that");
  const BOTH = /`\[work\(\), work\(\)\]` \(a\.ts:\d+\) has several, which in Convex go on by turns, and one may write what another one loads/;
  it.each<[what: string, says: RegExp, body: string]>([
    ["in the callback of a list", RUNS, `return await Promise.all(ids.map(async (id) => { const seen = await over(ctx, ids); ${WRITES} return seen; }));`],
    ["in the callback of a list, of caches that a `try` makes", RUNS, `return await Promise.all(ids.map(async (id) => { let seen: unknown = "none"; try { const bays: Bays = { by: new Map() }; seen = await sides(ctx, bays, ids[0]!); } catch { seen = "failed"; } ${WRITES} return seen; }));`],
    ["in one that runs twice at once", BOTH, `return await twice(async () => { const seen = await over(ctx, ids); ${WRITES} return seen; });`],
    ["in one that is handed on, and runs twice at once", BOTH, `return await twiceOf(async () => { const seen = await over(ctx, ids); ${WRITES} return seen; });`],
  ])("counts where another run may be on: %s", (_, says, body) => {
    const { out, said } = run(body, OVER, "mutation");
    expect(out).not.toContain("runAll(");
    expect(said.join("\n")).toMatch(says);
  });
});
