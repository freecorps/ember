// `ember migrate convex` (#238): calls that go on by turns and ask one cache (one-load.ts). In Convex the one that comes to the
// cache first starts the load, and once synchronous it is the one that is written first. So the list converts only when all of
// them start the same load, and each that does is compared with the original: a value, a failed load, and an empty list.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { query, type QueryCtx } from "./_generated/server";
type TankId = string & { __tableName: "tanks" };
type Tank = { _id: TankId; _creationTime: number; litres: number; keeper?: string };
type Notes = { said: Map<string, Promise<string>>; last?: Promise<string> };
async function measure(ctx: QueryCtx, id: TankId, unit: string | undefined): Promise<string> {
  const tank = (await ctx.db.get(id)) as Tank | null;
  if (!tank) throw new Error("no " + id);
  return tank.litres + " " + unit;
}
function level(ctx: QueryCtx, notes: Notes, id: TankId, unit: string | undefined): Promise<string> {
  const known = notes.said.get(id);
  if (known) return known;
  const asked = measure(ctx, id, unit);
  notes.said.set(id, asked);
  return asked;
}
/** Asks after another read, so that it comes to the cache after who does not. */
async function later(ctx: QueryCtx, notes: Notes, id: TankId, unit: string | undefined): Promise<string> {
  await ctx.db.query("tanks").collect();
  return await level(ctx, notes, id, unit);
}
export const one = query({ handler: async (ctx: QueryCtx, { id }: { id: TankId }) => await level(ctx, { said: new Map() }, id, "l") });
`;
const ROWS: Rows = { tanks: ["a", "b"].map((x, i) => ({ _id: `tanks:${x}`, _creationTime: i, litres: i + 1, keeper: "k" + i })) };
const ASKS = [
  { ids: ["tanks:a", "tanks:b"], id: "tanks:a" },
  { ids: ["tanks:a", "tanks:none"], id: "tanks:none" },
  { ids: [], id: "tanks:b" },
];
let seq = 0;
function run(body: string, more = "") {
  const source = `${HEAD}${more}\nexport const f = query({ handler: async (ctx: QueryCtx, { ids, id }: { ids: TankId[]; id: TankId }) => { void ids; void id; ${body} } });\n`;
  const dir = join(TMP, `migrate-one-load-${process.pid}-${seq++}`, "convex");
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
const NEW = "const notes: Notes = { said: new Map() }; ";
const pair = (x: string, y: string, before = "") => `${before}${NEW}return await Promise.all([later(ctx, notes, id, ${x}), level(ctx, notes, id, ${y})]);`;

/** Beside the one that loads: `then` runs when that has begun. */
const LOOK = (then: string) => `const look = async () => { await ctx.db.get(id); ${then} }; return await Promise.all([look(), level(ctx, notes, id, "l")]);`;
/** Two that ask one cache in the way of `body`, one of them later. */
const own = (body: string) => `const read = new Map<string, Promise<string>>(); const get = async (id: TankId, waits: boolean) => { if (waits) await ctx.db.query("tanks").collect(); ${body} }; return await Promise.all([get(id, true), get(id, false)]);`;

/** One function that both call, of which the one that waits says so. */
const GET = (body: string) => `const get = async (waits: boolean): Promise<string> => { if (waits) await ctx.db.get(id); ${body} }; return await Promise.all([get(true), get(false)]);`;

/** Two loads by one id, each kept by the same small function, that is given the map and what to load. */
const TWO = `type Two = { kept: Map<string, Promise<string>>; full: Map<string, Promise<string>> };
const two = (): Two => ({ kept: new Map(), full: new Map() });
function once(all: Map<string, Promise<string>>, key: string, load: () => Promise<string>) { const hit = all.get(key); if (hit) return hit; const asked = load(); all.set(key, asked); return asked; }
const keeperOf = (ctx: QueryCtx, by: Two, id: TankId) => once(by.kept, id, async () => ((await ctx.db.get(id)) as Tank | null)?.keeper ?? "none");
const sizeOf = (ctx: QueryCtx, by: Two, id: TankId) => once(by.full, id, async () => await measure(ctx, id, "l"));
async function card(ctx: QueryCtx, id: TankId, given: { by?: Two; waits?: boolean } = {}) { const by = given.by ?? two(); if (given.waits) await ctx.db.query("tanks").collect(); return (await keeperOf(ctx, by, id)) + (await sizeOf(ctx, by, id)); }
`;
const CARDS = (by: string) => `${by} return await Promise.all([...ids, ...ids].map(async (x, i) => (i % 2 ? await sizeOf(ctx, by, x) : await keeperOf(ctx, by, x))));`;

/** Two that ask at a time of their own. */
const TOLD = `${NEW}return await Promise.all([told(ctx, notes, id), told(ctx, notes, id)]);`;
const told = (now: string) => `async function told(ctx: QueryCtx, notes: Notes, id: TankId, at: number = ${now}) { return await later(ctx, notes, id, at > 9 ? "l" : "pt"); }\n`;
const NOT_ONE = /`unit` is not in its key, and is not (known to be )?the same for all who ask/;
const UNKNOWN = /`unit` is not in its key, and is not known to be the same for all who ask/;

/** Asks the cache that it is given, or one of its own; `g` does it without one, for something else. */
const EACH = `function newNotes(): Notes { return { said: new Map() }; }
async function each(ctx: QueryCtx, id: TankId, unit: string, given: { notes?: Notes } = {}) { const notes = given.notes ?? newNotes(); return await later(ctx, notes, id, unit); }
export const g = query({ handler: async (ctx: QueryCtx, { id }: { id: TankId }) => await each(ctx, id, "cl") });
`;
const GIVEN = (cache: string, other: string) => `${cache} return await Promise.all([each(ctx, id, "l", { notes }), each(ctx, id, ${other}, { notes })]);`;

/** A unit that comes in an object. */
const MARKED = `type Of = { unit: string; mark?: number };
async function marked(ctx: QueryCtx, notes: Notes, id: TankId, by: Of) { return await level(ctx, notes, id, by.unit); }
`;
/** An object with a `unit`, that something else sets when the line runs. `[the object, the line, what is declared]` */
const SETTERS: Record<string, [by: string, run: string, more?: string]> = {
  "a setter": ['{ unit: "l", set to(x: string) { this.unit = x; } }', 'by.to = "pt";'],
  "a setter, in a helper,": ['{ unit: "l", set to(x: string) { this.unit = x; } }', "turn(by);", 'const turn = (x: { to: string }) => { x.to = "pt"; };\n'],
  "a getter": ['{ unit: "l", get flip() { this.unit = "pt"; return 1; } }', "void by.flip;"],
  "a getter, by a spread,": ['{ unit: "l", get flip() { this.unit = "pt"; return 1; } }', "void { ...by };"],
  "a getter, by a pattern,": ['{ unit: "l", get flip() { this.unit = "pt"; return 1; } }', "const { flip } = by; void flip;"],
  "a method, by a text,": ['{ unit: "l", put(x: string) { this.unit = x; } }', 'by["put"]("pt");'],
  "a method, by any type,": ['{ unit: "l", put(x: string) { this.unit = x; } }', '(by as any).put("pt");'],
  "a method, by a template,": ['{ unit: "l", put(x: TemplateStringsArray) { this.unit = x[0]!; } }', "by.put`pt`;"],
  "a `valueOf`": ['{ unit: "l", valueOf() { this.unit = "pt"; return 1; } }', "void +by;"],
  "a `toString`": ['{ unit: "l", toString() { this.unit = "pt"; return "x"; } }', 'void ((by as unknown) == "x");'],
  "a setter, by a name that is worked out,": ['{ unit: "l", set to(x: string) { this[KEY] = x; } }', 'by.to = "pt";', 'const KEY = ["un", "it"].join("") as "unit";\n'],
  "a setter, by what it gives a package,": ['{ unit: "l", set to(x: string) { put(this, "unit", x); } }', 'by.to = "pt";', "declare const put: (of: object, name: string, x: unknown) => void;\n"],
  "a setter, by `Object.assign`,": ['{ unit: "l", set to(x: string) { Object.assign(this, { unit: x }); } }', 'by.to = "pt";'],
};
/** The same, of what a function makes. */
const DIALS: typeof SETTERS = {
  ...Object.fromEntries(Object.entries(SETTERS).map(([what, [by, run, more = ""]]) => [`${what} of what a function gives`, ["dial()", run, `${more}const dial = () => (${by});\n`]])),
  "a setter of a class": ["new Dial()", 'by.to = "pt";', 'class Dial { unit = "l"; set to(x: string) { this.unit = x; } }\n'],
  "a setter that a constructor writes": ["new Panel().dial", 'by.to = "pt";', 'class Panel { dial: { unit: string; to: string }; constructor() { this.dial = { unit: "l", set to(x: string) { this.unit = x; } }; } }\n'],
  "an arrow that a constructor writes": ["new Panel()", '["pt"].forEach(by.put);', 'class Panel { unit = "l"; put: (x: string) => void; constructor() { this.put = (x) => { this.unit = x; }; } }\n'],
  "a function that has the object by another name, by `Object.assign`,": ["dial()", '["pt"].forEach(by.put);', 'const dial = () => { const own = { unit: "l", put: (x: string) => { Object.assign(own, { unit: x }); } }; return own; };\n'],
  "a function that has the object by another name, by `Reflect.set`,": ["dial()", '["pt"].forEach(by.put);', 'const dial = () => { const own = { unit: "l", put: (x: string) => { Reflect.set(own, "unit", x); } }; return own; };\n'],
  "a method of a package's": ["kit()", "by.turn();", "declare const kit: () => { unit: string; turn(): void };\n"],
  "a method of a package's, by a text,": ["kit()", 'by["turn"]();', "declare const kit: () => { unit: string; turn(): void };\n"],
  "a function that has the object by another name": ["dial()", 'by["put"]("pt");', 'const dial = () => { const own = { unit: "l", mark: 1, put: (x: string) => { own.unit = x; } }; return own; };\n'],
};
/** One whose key has a member of what it is given, with `then` between the key and the load. */
const VATS = (then: string) => `type Vat = { big: boolean }; type Vats = { by: Map<string, Promise<string>> };
function vat(ctx: QueryCtx, all: Vats, id: TankId, of: Vat, turns: boolean): Promise<string> { const key = \`\${id}:\${of.big}\`; ${then} const known = all.by.get(key); if (known) return known; const asked = measure(ctx, id, of.big ? "hl" : "l"); all.by.set(key, asked); return asked; }
async function slowly(ctx: QueryCtx, all: Vats, id: TankId, of: Vat) { await ctx.db.query("tanks").collect(); return await vat(ctx, all, id, of, true); }
`;
/** Two that `wet` and `dry` are given to, each with a unit of its own. */
const BOTH = (before: string, wet = "{ notes: wet }", dry = "{ notes: dry }") => `const wet = newNotes(); const dry = newNotes(); ${before} return await Promise.all([each(ctx, id, "l", ${wet}), quick(ctx, id, "pt", ${dry})]);`;
const QUICK = `${EACH}async function quick(ctx: QueryCtx, id: TankId, unit: string, given: { notes?: Notes } = {}) { const notes = given.notes ?? newNotes(); return await level(ctx, notes, id, unit); }\n`;

/** `[what, the handler, what is declared beside it]` */
const SAME: Array<[what: string, body: string, more?: string]> = [
  ["a literal", pair('"l"', '"l"')],
  ["a constant of the module", pair("UNIT", "UNIT"), 'const UNIT = "l";\n'],
  ["a member of an enum", pair("Unit.litre", "Unit.litre"), 'enum Unit { litre = "l", pint = "pt" }\n'],
  ["one variable from outside of the calls", pair("unit", "unit", 'const unit = ids.length ? "l" : "pt"; ')],
  ["the time, asked once before them", pair("at", "at", 'const at = String(Date.now() > 0); ')],
  ["a member of what was read before them", pair("tank?.keeper", "tank?.keeper", "const tank = (await ctx.db.get(ids[0] ?? id)) as Tank | null; ")],
  ["one that a helper hands on at another place", `const unit = String(ids.length); ${NEW}return await Promise.all([later(ctx, notes, id, unit), told(unit, notes, id, ctx)]);`, "async function told(unit: string, notes: Notes, id: TankId, ctx: QueryCtx) { return await level(ctx, notes, id, unit); }\n"],
  ["a field of one object, by its name and by a pattern", `${NEW}const by = { notes, id, unit: String(ids.length) }; return await Promise.all([slow(ctx, by), quick(ctx, by), quick(ctx, { ...by, id })]);`, "async function slow(ctx: QueryCtx, by: { notes: Notes; id: TankId; unit: string }) { return await later(ctx, by.notes, by.id, by.unit); }\nasync function quick(ctx: QueryCtx, { notes, id, unit }: { notes: Notes; id: TankId; unit: string }) { return await level(ctx, notes, id, unit); }\n"],
  ["the default of a helper, where that is a literal", `${NEW}return await Promise.all([told(ctx, notes, id), told(ctx, notes, id)]);`, "async function told(ctx: QueryCtx, notes: Notes, id: TankId, unit = \"l\") { return await later(ctx, notes, id, unit); }\n"],
  ["what a helper that only reads gives for the same", `${NEW}return await Promise.all(ids.map(async (x) => await level(ctx, notes, x, await unitOf(ctx, id))));`, "async function unitOf(ctx: QueryCtx, id: TankId) { return ((await ctx.db.get(id)) as Tank | null)?.keeper; }\n"],
  ["the items of a list, and one id twice", `${NEW}return await Promise.all([...ids, ...ids].map(async (x) => await level(ctx, notes, x, "l")));`],
  ["a function that calls itself for each and hands on what it has", `${NEW}return await down(ctx, notes, id, "l", 2);`, "async function down(ctx: QueryCtx, notes: Notes, id: TankId, unit: string, more: number): Promise<unknown> { const own = await level(ctx, notes, id, unit); return more ? [own, await Promise.all([id, id].map(async (x) => await down(ctx, notes, x, unit, more - 1)))] : own; }\n"],
  ["a variable that the first to ask fills", `let one: Promise<string> | undefined; const get = () => (one ??= measure(ctx, id, "l")); const slow = async () => { await ctx.db.get(id); return await get(); }; return await Promise.all([slow(), get()]);`],
  ["a member of one object, whose other member is set again", `${NEW}const by: Of = { unit: "l", mark: 1 }; by.mark = 2; const unit = by.unit; return await Promise.all([later(ctx, notes, id, unit), marked(ctx, notes, id, by)]);`, MARKED],
  ["a unit in an object that a helper makes, and leaves as it is", `${NEW}return await Promise.all([later(ctx, notes, id, "l"), pints(ctx, notes, id, "l")]);`, `${MARKED}async function pints(ctx: QueryCtx, notes: Notes, id: TankId, of: string) { const by: Of = { unit: of }; const { unit } = by; return [await marked(ctx, notes, id, by), await level(ctx, notes, id, unit)]; }\n`],
  ["another size, that the key has from an object", `const all: Vats = { by: new Map() }; return await Promise.all([slowly(ctx, all, id, { big: true }), vat(ctx, all, id, { big: false }, false)]);`, VATS("")],
  ["a unit that a helper takes from an object of data only, spread and compared", `${NEW}const by: Of = { unit: "l", mark: 1 }; const { mark } = by; const next: Of = { ...by, mark: 3 }; if (by == null || !by || mark === 9) return []; return await Promise.all([later(ctx, notes, id, "l"), marked(ctx, notes, id, by), marked(ctx, notes, id, next)]);`, MARKED],
  ["a unit, where a record of anything is filled that is made there", `${NEW}const by: Of = { unit: "l" }; const all: Record<string, unknown> = {}; for (const x of ids) all[x] = 1; return await Promise.all([later(ctx, notes, id, "l"), marked(ctx, notes, id, by)]);`, MARKED],
  ["a unit, where an object of another kind has one that is set", `${NEW}const by: Of = { unit: "l" }; const cup = cupOf(); cup.fill = 3; return await Promise.all([later(ctx, notes, id, "l"), marked(ctx, notes, id, by)]);`, `${MARKED}const cupOf = () => ({ unit: 1, set fill(x: number) { this.unit = x; } });\n`],
  ["what a member was, though it is set again", `${NEW}const by: Of = { unit: "l" }; const unit = by.unit; by.unit = "pt"; return await Promise.all([later(ctx, notes, id, unit), level(ctx, notes, id, unit)]);`, MARKED],
  // What differs, where it does not show.
  ["another unit for each of two caches, one of which has another member set", `const [x, y] = [newNotes(), newNotes()]; const wet = newNotes(); const dry = newNotes(); wet.last = x.last ?? y.last; return await Promise.all([each(ctx, id, "l", { notes: wet }), each(ctx, id, "pt", { notes: dry }), each(ctx, id, "cl")]);`, EACH],
  ["another unit, that is in the key", "const sizes: Sizes = { by: new Map() }; return await Promise.all([by(ctx, sizes, id, true), by(ctx, sizes, id, false)]);", "type Sizes = { by: Map<string, Promise<string>> };\nfunction by(ctx: QueryCtx, sizes: Sizes, id: TankId, big: boolean): Promise<string> { const key = `${id}:${big}`; const known = sizes.by.get(key); if (known) return known; const asked = measure(ctx, id, big ? \"hl\" : \"l\"); sizes.by.set(key, asked); return asked; }\n"],
  ["another unit in a list that starts when the first is done", `${NEW}const first = await Promise.all(ids.map((x) => level(ctx, notes, x, "l"))); return [first, await Promise.all(ids.map((x) => later(ctx, notes, x, "pt")))];`],
  ["another unit for each round, of which one waits for the other", `${NEW}const out: string[][] = []; for (const unit of ["l", "pt"]) out.push(await Promise.all(ids.map((x) => level(ctx, notes, x, unit)))); return out;`],
  ["another unit for each item, with a cache of its own", `return await Promise.all(ids.map(async (x, i) => { ${NEW}return [await level(ctx, notes, x, String(i)), await level(ctx, notes, x, "l")]; }));`],
  ["another unit for each of two caches", `const [x, y] = [gauge(ctx, "l"), gauge(ctx, "pt")]; return [await Promise.all(ids.map((k) => x.read(k))), await Promise.all(ids.map((k) => y.read(k)))];`, `function gauge(ctx: QueryCtx, unit: string) { ${NEW}return { read: async (id: TankId) => await later(ctx, notes, id, unit) }; }\n`],
  ["another unit, with a new cache that a helper is given each time", "return await Promise.all(ids.map(async (x, i) => await level(ctx, { said: new Map() }, x, String(i))));"],
  ["another unit, with a new cache where a helper is given none", "return await Promise.all(ids.map(async (x, i) => await told(ctx, x, String(i))));", "async function told(ctx: QueryCtx, id: TankId, unit: string, notes: Notes = { said: new Map() }) { return await level(ctx, notes, id, unit); }\n"],
  // Those that ask before they load, each in its own way.
  ["`has`, and then `get`", own("if (!read.has(id)) read.set(id, measure(ctx, id, \"l\")); return await read.get(id)!;")],
  ["`??`, and then `set`", own("const asked = read.get(id) ?? measure(ctx, id, \"l\"); read.set(id, asked); return await asked;")],
  ["a variable that is given the load where there is none", own("let asked = read.get(id); if (!asked) { asked = measure(ctx, id, \"l\"); read.set(id, asked); } return await asked;")],
  ["a variable that `??=` loads in a statement of its own", `let one: Promise<string> | undefined; ${GET("one ??= measure(ctx, id, \"l\"); return await one;")}`],
  ["a field that `??=` loads in a statement of its own", `${NEW}${GET("notes.last ??= measure(ctx, id, \"l\"); return await notes.last;")}`],
  ["one that asks when the first is done", `${NEW}const first = await level(ctx, notes, id, "l"); const known = notes.said.get(id); return [first, known ? await known : "not yet"];`],
  ["one that asks alone, whatever it gives", `${NEW}return await Promise.all([level(ctx, notes, id, String(Date.now() > 0)), ctx.db.get(id)]);`],
  ["a member that nobody asks for there", `const g = gauge(ctx); return await Promise.all(ids.map(async (x) => { const own = ids.length > 5 ? gauge(ctx) : g; return await own.litres(x); }));`, `function gauge(ctx: QueryCtx) { ${NEW}return { litres: async (id: TankId) => await level(ctx, notes, id, "l"), pints: async (id: TankId) => await level(ctx, notes, id, "pt") }; }\nexport const pints = query({ handler: async (ctx: QueryCtx, { id }: { id: TankId }) => await gauge(ctx).pints(id) });\n`],
  ["the time, asked by each", TOLD, told("Date.now()")],
  ["the time, asked by each item of a list", `${NEW}return await Promise.all([...ids, ...ids].map((x) => told(ctx, notes, x)));`, told("Date.now()")],
  ["the time of each, of a cache that is given or made", `return await all(ctx, [...ids, ...ids]);`, `${told("Date.now()")}async function each(ctx: QueryCtx, id: TankId, given: { notes?: Notes; at?: number } = {}) { const notes = given.notes ?? { said: new Map() }; return await told(ctx, notes, id, given.at ?? Date.now()); }\nasync function all(ctx: QueryCtx, ids: TankId[], given: { notes?: Notes; at?: number } = {}) { const notes = given.notes ?? { said: new Map() }; return await Promise.all(ids.map((x) => each(ctx, x, { ...given, notes }))); }\n`],
  ["two maps of one object, that one function asks", CARDS("const by = two();"), TWO],
  ["two maps of one object, that is given or made", `const by = two(); return [await Promise.all(ids.map((x) => card(ctx, x, { by, waits: x === id }))), await card(ctx, id)];`, TWO],
  ["two maps of one object, that a factory has", `const cards = cardsOf(ctx); return await cards.all([...ids, ...ids]);`, `${TWO}function cardsOf(ctx: QueryCtx) { const by = two(); return { one: async (id: TankId) => await card(ctx, id, { by }), all: async (ids: TankId[]) => await Promise.all(ids.map((x, i) => card(ctx, x, { by, waits: !i }))) }; }\n`],
  ["a cache that is given or made, by a function that others call without one", GIVEN("const notes = newNotes();", '"l"'), EACH],
  ["a cache that is given or made, where a constant may have none", GIVEN("const notes = ids.length > 1 ? newNotes() : undefined;", '"l"'), EACH],
];
/** `[what, the handler, what the item says, what is declared beside it]` */
const OTHER: Array<[what: string, body: string, says: RegExp, more?: string]> = [
  ["another literal", pair('"l"', '"pt"'), /`unit` is not in its key, and is not the same for all who ask: `later\(ctx, notes, id, "l"\)` \(a\.ts:\d+\) and `level\(ctx, notes, id, "pt"\)` \(a\.ts:\d+\)/],
  ["a call that is started in a line before", `${NEW}const slow = later(ctx, notes, id, "l"); const quick = await level(ctx, notes, id, "pt"); return [await slow, quick];`, /between `later\(ctx, notes, id, "l"\)` and what waits for it, and what each gets from one cache goes by who asks first: `unit` is not in its key/],
  ["two lists beside each other", `${NEW}return await Promise.all([...ids.map((x) => later(ctx, notes, x, "l")), ...ids.map((x) => level(ctx, notes, x, "pt"))]);`, /`unit` is not in its key, and is not the same/],
  ["two members of one object, handed to a helper", `const g = gauge(ctx); return await Promise.all([all(ids, g.litres), all(ids, g.pints)]);`, /`unit` is not in its key, and is not the same .* `later\(ctx, notes, id, "l"\)` \(a\.ts:\d+\)/, `function gauge(ctx: QueryCtx) { ${NEW}return { litres: async (id: TankId) => await later(ctx, notes, id, "l"), pints: async (id: TankId) => await level(ctx, notes, id, "pt") }; }\nasync function all(ids: TankId[], read: (id: TankId) => Promise<string>) { return await Promise.all(ids.map(read)); }\n`],
  ["the place in the list", `${NEW}return await Promise.all([...ids, ...ids].map(async (x, i) => { if (!i) await ctx.db.get(x); return await level(ctx, notes, x, String(i)); }));`, /`unit` is not in its key, and is not known to be the same for all who ask: `i` \(a\.ts:\d+\)/],
  ["a list of units", `${NEW}return await Promise.all(["l", "pt"].map(async (unit) => await level(ctx, notes, id, unit)));`, /`unit` is not in its key, and is not known to be the same for all who ask: `unit`/],
  ["the default of a helper, and another", `${NEW}return await Promise.all([told(ctx, notes, id), level(ctx, notes, id, "pt")]);`, /`unit` is not in its key, and is not the same/, "async function told(ctx: QueryCtx, notes: Notes, id: TankId, unit = \"l\") { return await later(ctx, notes, id, unit); }\n"],
  ["the time by a clock of the app's own", TOLD, /`tick` outlives a call/, `import { mutation } from "./_generated/server";\nlet tick = () => Date.now();\nexport const setTick = (to: () => number) => { tick = to; };\nexport const stop = mutation({ handler: async (_ctx, { at }: { at: number }) => { setTick(() => at); } });\n${told("tick()")}`],
  ["the time by a clock that nobody sets", TOLD, /calls `told\(ctx, notes, id\)` beside `told\(ctx, notes, id\)`, and one reads or changes what the other writes/, `let tick = () => Date.now();\nexport const setTick = (to: () => number) => { tick = to; };\n${told("tick()")}`],
  ["the time by a function of the app", TOLD, UNKNOWN, `const tick = () => Date.now();\n${told("tick()")}`],
  ["the time by a `Date` of the app's own", TOLD, UNKNOWN, `const Date = { now: () => Math.random() };\n${told("Date.now()")}`],
  ["the time, where an action asks too", "return await signs(id);", /not only queries and mutations may call it/, `import { action } from "./_generated/server";
type Marks = Map<string, Promise<string>>;
async function sign(id: string, at: number) { const all = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id))); return all[0] + (at > 9 ? "l" : "pt"); }
function signed(marks: Marks, id: string, at: number = Date.now()) { const hit = marks.get(id); if (hit) return hit; const asked = sign(id, at); marks.set(id, asked); return asked; }
async function signs(id: string) { const marks: Marks = new Map(); return await Promise.all([signed(marks, id), signed(marks, id)]); }
export const act = action({ handler: async (ctx, { id }: { id: string }) => { await ctx.runQuery("a:one" as never, { id } as never); return await signs(id); } });
`],
  ["the time by `new Date()`", TOLD, UNKNOWN, told("new Date().getTime()")],
  ["the time, and another number for each", `${NEW}return await Promise.all([told(ctx, notes, id, Date.now() + 1), told(ctx, notes, id)]);`, /is not the same for all who ask/, told("Date.now()")],
  ["the time, and what the client says it is", `${NEW}const at = ids.length; return await Promise.all([told(ctx, notes, id, at), told(ctx, notes, id)]);`, /is not the same for all who ask/, told("Date.now()")],
  ["the time, where it is not seen where the cache is made", `const notes = notesOf(ctx); return await Promise.all([told(ctx, notes, id), told(ctx, notes, id)]);`, UNKNOWN, `const ALL = new WeakMap<QueryCtx, Notes>();\nfunction notesOf(ctx: QueryCtx): Notes { let notes = ALL.get(ctx); if (!notes) { notes = { said: new Map() }; ALL.set(ctx, notes); } return notes; }\n${told("Date.now()")}`],
  ["the time, where the cache may be from before", "return await Promise.all([told(ctx, NOTES, id), told(ctx, NOTES, id)]);", /./, `const NOTES: Notes = { said: new Map() };\n${told("Date.now()")}`],
  ["the time, where the cache is kept by a kit of the module", "return await KIT.both(ctx, id);", /./, `${told("Date.now()")}function kit() { ${NEW}return { both: async (ctx: QueryCtx, id: TankId) => await Promise.all([told(ctx, notes, id), told(ctx, notes, id)]) }; }\nconst KIT = kit();\n`],
  ["the time of one, and what another is given", `${NEW}return await Promise.all([told(ctx, notes, id, "l"), told(ctx, notes, id)]);`, /is not the same for all who ask: `told\(ctx, notes, id, "l"\)` \(a\.ts:\d+\) and `Date\.now\(\)` \(a\.ts:\d+\)/, "async function told(ctx: QueryCtx, notes: Notes, id: TankId, at: any = Date.now()) { return await later(ctx, notes, id, at); }\n"],
  ["a variable that is given twice", pair("unit", "unit", 'let unit = "l"; if (ids.length) unit = "pt"; '), /is not known to be the same for all who ask/],
  ["a ctx of its own", `const own = { ...ctx, db: ctx.db, tag: 1 } as QueryCtx; ${NEW}return await Promise.all([later(own, notes, id, "l"), level(ctx, notes, id, "l")]);`, /`ctx` is not in its key/],
  ["another for each function below", `${NEW}return await down(ctx, notes, id, 0);`, /`unit` is not in its key/, "async function down(ctx: QueryCtx, notes: Notes, id: TankId, at: number): Promise<unknown> { const own = await level(ctx, notes, id, \"l\" + at); return at < 2 ? [own, await Promise.all([id, id].map(async (x) => await down(ctx, notes, x, at + 1)))] : own; }\n"],
  ["two objects that are given one cache", `${NEW}const [x, y] = [gauge(ctx, notes, "l"), gauge(ctx, notes, "pt")]; return await Promise.all([x.read(id), y.read(id)]);`, /`unit` is not in its key, and is not the same/, "const gauge = (ctx: QueryCtx, notes: Notes, unit: string) => ({ read: async (id: TankId) => await later(ctx, notes, id, unit) });\n"],
  ["a field that holds one", `${NEW}const slow = async () => { await ctx.db.get(id); return await last("l"); }; const last = (unit: string) => (notes.last ??= measure(ctx, id, unit)); return await Promise.all([slow(), last("pt")]);`, /what each gets from one cache goes by who asks first: `unit` is not in its key/],
  ["a variable that holds one", `let one: Promise<string> | undefined; const get = (unit: string) => (one ??= measure(ctx, id, unit)); const slow = async () => { await ctx.db.get(id); return await get("l"); }; return await Promise.all([slow(), get("pt")]);`, /what each gets from one cache goes by who asks first: `unit` is not in its key/],
  ["one map at two members", CARDS("const all = new Map<string, Promise<string>>(); const by: Two = { kept: all, full: all };"), /`load` is not in its key, and is not the same for all who ask/, TWO],
  ["one map that is put at the other member too", CARDS("const by = two(); by.full = by.kept;"), /`load` is not in its key, and is not the same for all who ask/, TWO],
  ["one map that is put there by what is handed the object", CARDS("const by = two(); join(by);"), /`load` is not in its key, and is not the same for all who ask/, `${TWO}function join(by: Two) { by.full = by.kept; }\n`],
  ["one map that is put there by `Object.assign`", CARDS("const by = two(); Object.assign(by, { full: by.kept });"), /`Object\.assign\(by/, TWO],
  ["two maps that some have the other way round", `const by = two(); const back: Two = { kept: by.full, full: by.kept }; return await Promise.all([...ids.map((x) => card(ctx, x, { by, waits: true })), ...ids.map((x) => card(ctx, x, { by: back }))]);`, /`load` is not in its key, and is not the same for all who ask/, TWO],
  ["one map, asked for two things", CARDS("const by = two();"), /`load` is not in its key, and is not the same for all who ask/, TWO.replace("once(by.full", "once(by.kept")],
  ["a cache that is given or made, asked for two things", GIVEN("const notes = newNotes();", '"pt"'), /`unit` is not in its key, and is not the same/, EACH],
  ["a cache that is given or made, where a variable may have none", GIVEN("let notes: Notes | undefined; if (ids.length > 1) notes = newNotes();", '"pt"'), /`unit` is not in its key, and is not the same/, EACH],
  ["a cache that is given or made, where a constant may have none", GIVEN("const notes = ids.length > 1 ? newNotes() : undefined;", '"pt"'), /`unit` is not in its key, and is not the same/, EACH],
  // What is put in the place of what it was made with, and is then the other's.
  ["a map that is put in the place of another", BOTH("dry.said = wet.said;"), NOT_ONE, QUICK],
  ["a map that a helper puts in the place of another", BOTH("pour(wet, dry);"), NOT_ONE, `${QUICK}const pour = (from: Notes, to: Notes) => { to.said = from.said; };\n`],
  ["a cache that is put where an option had another", BOTH("const cup: { notes?: Notes } = { notes: newNotes() }; cup.notes = wet;", "{ notes: wet }", "cup"), NOT_ONE, QUICK],
  ["a cache that an option gets later, where it had none", BOTH("const cup: { notes?: Notes } = {}; cup.notes = wet;", "{ notes: wet }", "cup"), NOT_ONE, QUICK],
  ["a cache that an option gets later, asked for by who calls", `const wet = newNotes(); const cup: { notes?: Notes } = { notes: newNotes() }; cup.notes = wet; return await Promise.all([later(ctx, wet, id, "l"), level(ctx, cup.notes ?? newNotes(), id, "pt")]);`, NOT_ONE, QUICK],
  ["a cache that an option gets later, in another option", BOTH("const cup: { notes?: Notes } = { notes: newNotes() }; cup.notes = wet;", "{ notes: wet }", "{ notes: cup.notes }"), NOT_ONE, QUICK],
  ["a map that is put in the place of another, and handed straight on", `const wet = newNotes(); const dry = newNotes(); dry.said = wet.said; return await Promise.all([later(ctx, wet, id, "l"), level(ctx, dry, id, "pt")]);`, NOT_ONE, QUICK],
  ["a map that is put there by who is given a new cache", `const wet = newNotes(); return await Promise.all([filled(ctx, id, wet, { said: new Map() }), level(ctx, wet, id, "pt")]);`, NOT_ONE, `${QUICK}async function filled(ctx: QueryCtx, id: TankId, from: Notes, notes: Notes) { notes.said = from.said; return await later(ctx, notes, id, "l"); }\n`],
  ["a map by a variable that is given another", `let wet = new Map<string, Promise<string>>(); const dry = new Map<string, Promise<string>>(); wet = dry; return await Promise.all([later(ctx, { said: wet }, id, "l"), level(ctx, { said: dry }, id, "pt")]);`, NOT_ONE],
  ["a unit that was taken before it is set again", `${NEW}const by: Of = { unit: "l" }; const unit = by.unit; by.unit = "pt"; return await Promise.all([later(ctx, notes, id, unit), marked(ctx, notes, id, by)]);`, NOT_ONE, MARKED],
  ["a unit that was taken before it is deleted", `${NEW}const by: Partial<Of> = { unit: "l" }; const was = by.unit; delete by.unit; return await Promise.all([later(ctx, notes, id, was), level(ctx, notes, id, by.unit)]);`, NOT_ONE, MARKED],
  ["a unit that an object was made with, and has no more", `${NEW}const unit = String(ids.length); const by: Of = { unit }; by.unit = "pt"; return await Promise.all([later(ctx, notes, id, unit), marked(ctx, notes, id, by)]);`, NOT_ONE, MARKED],
  ["a unit that a helper sets again", `${NEW}return await Promise.all([later(ctx, notes, id, "l"), pints(ctx, notes, id, "l")]);`, NOT_ONE, `async function pints(ctx: QueryCtx, notes: Notes, id: TankId, unit: string) { unit = "pt"; return await level(ctx, notes, id, unit); }\n`],
  ["a size that is set again when the key has it", `const all: Vats = { by: new Map() }; return await Promise.all([slowly(ctx, all, id, { big: true }), vat(ctx, all, id, { big: true }, false)]);`, /`of\.big` is not in its key, and is not known to be the same for all who ask/, VATS("if (turns) of.big = false;")],
  ["a size that a helper sets again when the key has it", `const all: Vats = { by: new Map() }; return await Promise.all([slowly(ctx, all, id, { big: true }), vat(ctx, all, id, { big: true }, false)]);`, /`of\.big` is not in its key, and is not known to be the same for all who ask/, `${VATS("if (turns) shrink(of);")}const shrink = (of: Vat) => { of.big = false; };\n`],
  ["a unit that a helper sets again in an object of its own", `${NEW}return await Promise.all([later(ctx, notes, id, "l"), pints(ctx, notes, id, "l")]);`, NOT_ONE, `${MARKED}async function pints(ctx: QueryCtx, notes: Notes, id: TankId, unit: string) { const by: Of = { unit }; by.unit = "pt"; return await marked(ctx, notes, id, by); }\n`],
  ["a unit that a helper sets again in what it is given", `${NEW}return await Promise.all([later(ctx, notes, id, "l"), pints(ctx, notes, id, { unit: "l" })]);`, NOT_ONE, `${MARKED}async function pints(ctx: QueryCtx, notes: Notes, id: TankId, by: Of) { by.unit = "pt"; return await marked(ctx, notes, id, by); }\n`],
  // What sets it is not named there: it runs by another member, or by what the language does with the object.
  ...Object.entries(SETTERS).map(([what, [by, run, more = ""]]): [string, string, RegExp, string] => [`a unit that ${what} sets`, `${NEW}const by = ${by}; ${run} return await Promise.all([later(ctx, notes, id, "l"), level(ctx, notes, id, by.unit)]);`, NOT_ONE, more]),
  ...Object.entries({ ...SETTERS, ...DIALS }).map(([what, [by, run, more = ""]]): [string, string, RegExp, string] => [`a unit that was taken before ${what} sets it`, `${NEW}const by = ${by}; const unit = by.unit; ${run} return await Promise.all([later(ctx, notes, id, unit), level(ctx, notes, id, by.unit)]);`, NOT_ONE, more]),
  ["a size that a setter sets when the key has it", `const all: Vats = { by: new Map() }; const vatOf = () => ({ big: true, set wide(x: boolean) { this.big = x; } }); return await Promise.all([slowly(ctx, all, id, vatOf()), vat(ctx, all, id, vatOf(), false)]);`, /`of\.big` is not in its key, and is not known to be the same for all who ask/, VATS("if (turns) of.wide = false;").replace("type Vat = { big: boolean }", "type Vat = { big: boolean; wide: boolean }")],
  ["a unit of an object in another, that is set there", `${NEW}const at: Of = { unit: "l" }; const by = { at }; const { at: of } = by; const unit = of.unit; at.unit = "pt"; return await Promise.all([later(ctx, notes, id, unit), marked(ctx, notes, id, of)]);`, NOT_ONE, MARKED],
  ["a unit that is set by another name of the object", `${NEW}const all: Of = { unit: "l" }; const by = same(all); const unit = by.unit; all.unit = "pt"; return await Promise.all([later(ctx, notes, id, unit), marked(ctx, notes, id, by)]);`, NOT_ONE, `${MARKED}const same = (of: Of): Of => of;\n`],
  // One that asks for what it does not load.
  ["one that asks whether it is there", `${NEW}${LOOK("const known = notes.said.get(id); return known ? await known : \"not yet\";")}`, /`notes\.said\.get\(id\)` \(a\.ts:\d+\) asks whether it has been loaded, and does not load it/],
  ["one that asks by `has`", `${NEW}${LOOK("if (notes.said.has(id)) return await notes.said.get(id)!; return \"not yet\";")}`, /`notes\.said\.has\(id\)` \(a\.ts:\d+\) asks whether it has been loaded, and does not load it/],
  ["one that waits for what may not be there", `${NEW}${LOOK("return await notes.said.get(id);")}`, /`notes\.said\.get\(id\)` \(a\.ts:\d+\) asks whether it has been loaded, and does not load it/],
  ["one that asks a variable", `let one: Promise<string> | undefined; const get = () => (one ??= measure(ctx, id, "l")); const look = async () => { await ctx.db.get(id); return one ? await one : "not yet"; }; return await Promise.all([look(), get()]);`, /asks whether it has been loaded, and does not load it/],
  ["one that loads a variable only sometimes", `let one: Promise<string> | undefined; ${GET("if (waits) one ??= measure(ctx, id, \"l\"); return (await one) ?? \"not yet\";")}`, /`await one` \(a\.ts:\d+\) asks whether it has been loaded, and does not load it/],
  ["one that loads a variable on one side of `&&`", `let one: Promise<string> | undefined; ${GET("waits && (one ??= measure(ctx, id, \"l\")); return (await one) ?? \"not yet\";")}`, /`await one` \(a\.ts:\d+\) asks whether it has been loaded, and does not load it/],
  ["one that loads an entry only sometimes", `const said = new Map<string, Promise<string>>(); ${GET("if (waits) if (!said.has(id)) said.set(id, measure(ctx, id, \"l\")); return (await said.get(id)) ?? \"not yet\";")}`, /`said\.get\(id\)` \(a\.ts:\d+\) asks whether it has been loaded, and does not load it/],
  ["one that asks how many there are", `${NEW}${LOOK("return notes.said.size;")}`, /one reads or changes what the other writes/],
  // The other orders of one entry, which what each reads and changes (touches.ts) has refused before.
  ["another load for the same key", `${NEW}return await Promise.all([later(ctx, notes, id, "l"), keeper(ctx, notes, id)]);`, /one reads or changes what the other writes/, "async function nameOf(ctx: QueryCtx, id: TankId): Promise<string> { return ((await ctx.db.get(id)) as Tank | null)?.keeper ?? \"none\"; }\nfunction keeper(ctx: QueryCtx, notes: Notes, id: TankId): Promise<string> { const known = notes.said.get(id); if (known) return known; const asked = nameOf(ctx, id); notes.said.set(id, asked); return asked; }\n"],
  ["one that forgets the key", `${NEW}const forget = async () => { await ctx.db.get(id); notes.said.delete(id); return ""; }; return await Promise.all([level(ctx, notes, id, "l"), forget(), later(ctx, notes, id, "l")]);`, /one reads or changes what the other writes/],
  ["one that puts another there", `${NEW}const put = async () => { await ctx.db.get(id); notes.said.set(id, measure(ctx, id, "pt")); return ""; }; return await Promise.all([later(ctx, notes, id, "l"), put()]);`, /one reads or changes what the other writes/],
  ["a field that one of them changes", `${NEW}const by = { unit: "l" }; const change = async () => { await ctx.db.get(id); by.unit = "pt"; return await level(ctx, notes, id, by.unit); }; return await Promise.all([change(), level(ctx, notes, id, by.unit)]);`, /one reads or changes what the other writes/],
  ["a field that is changed between two calls", `${NEW}const by = { unit: "l" }; const slow = later(ctx, notes, id, by.unit); by.unit = "pt"; const quick = await level(ctx, notes, id, by.unit); return [await slow, quick];`, /`by\.unit = "pt";` between/],
];

describe("calls that go on by turns and ask one cache", () => {
  it.each(SAME.map(([what, body, more = ""]) => [what, body, more] as const))("convert with %s", async (_, body, more) => {
    const { source, out, said } = run(body, more);
    expect(said.filter((x) => !/kept-load/.test(x))).toEqual([]);
    expect(out).not.toContain("async");
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
  it.each(OTHER.map(([what, body, says, more = ""]) => [what, body, says, more] as const))("stay as they are with %s", (_, body, says, more) => {
    const { out, said } = run(body, more);
    expect(out).toMatch(/f = query\(\{ (args: \{\}, )?handler: async/);
    expect(said.join("\n")).toMatch(says);
  });
  it("would answer another thing in the order that is written", async () => {
    const units = async (body: string) => (await runConvex(load(run(body).source, "f"), ASKS[0]!, ROWS)) as { value: string[] };
    expect((await units(pair('"l"', '"pt"'))).value).toEqual(["1 pt", "1 pt"]);
    expect((await units(pair('"l"', '"pt"').replace("Promise.all([later", "Promise.all([level"))).value).toEqual(["1 l", "1 l"]);
  });
});
