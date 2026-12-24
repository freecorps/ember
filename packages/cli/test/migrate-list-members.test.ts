// `ember migrate convex` (#238): an object with functions, over a cache of loads, that is put in each element of a list and read off
// it later (`boats.map((boat) => dock(ctx, boat.berth))`). Every use of the list is one of those that are followed here, and none
// gives an element to what is not, or changes it: a row for each. Each that converts is compared with the original: a value, a
// load that fails, and an empty list.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { query, type QueryCtx } from "./_generated/server";
type BoatId = string & { __tableName: "boats" };
type Boat = { _id: BoatId; _creationTime: number; name: string };
async function haul(ctx: QueryCtx, id: BoatId, how: string): Promise<string> {
  const boat = (await ctx.db.get(id)) as Boat | null;
  if (!boat && how === "sure") throw new Error("no " + id);
  return how + " " + (boat?.name ?? "?");
}
function hauled(ctx: QueryCtx, held: Map<BoatId, Promise<string>>, id: BoatId, how: string): Promise<string> {
  const known = held.get(id);
  if (known) return known;
  const begun = haul(ctx, id, how);
  held.set(id, begun);
  return begun;
}
type Crane = { lift: (id: BoatId) => Promise<string>; ease: (id: BoatId) => Promise<string>; by: (id: BoatId, how: string) => Promise<string> };
function craneOf(ctx: QueryCtx): Crane {
  const held = new Map<BoatId, Promise<string>>();
  return {
    lift: async (id) => { try { return await hauled(ctx, held, id, "sure"); } catch { return "sunk"; } },
    ease: async (id) => { await ctx.db.get(id); return await hauled(ctx, held, id, "slow"); },
    by: async (id, how) => await hauled(ctx, held, id, how),
  };
}
type Berth = { crane: Crane; tide?: number };
const still: Crane = { lift: async () => "still", ease: async () => "still", by: async () => "still" };
`;
const ROWS: Rows = { boats: ["a", "b"].map((x, i) => ({ _id: `boats:${x}`, _creationTime: i, name: x })) };
const ASKS = [
  { ids: ["boats:a", "boats:b", "boats:a"], id: "boats:a" },
  { ids: ["boats:a", "boats:none", "boats:none"], id: "boats:none" },
  { ids: [], id: "boats:b" },
];
let seq = 0;
function run(body: string, more = "") {
  const source = `${more}${HEAD}export const f = query({ handler: async (ctx: QueryCtx, { ids, id }: { ids: BoatId[]; id: BoatId }) => { void ids; void id; ${body} } });\n`;
  const dir = join(TMP, `migrate-list-members-${process.pid}-${seq++}`, "convex");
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

const CRANE = "const crane = craneOf(ctx); ";
/** A list whose elements each have the crane, one member down. */
const fleet = (element: string, before = "") => `${CRANE}const calls = ids.map((id) => ({ id, stops: [id] })); const fleet = await Promise.all(calls.map(async (call) => { const boat = (await ctx.db.get(call.id)) as Boat | null; void boat; ${before}return ${element}; })); `;
const FLEET = fleet("{ ...call, berth: { crane, tide: boat ? 1 : 0 } satisfies Berth as Berth }");
const LIFT = "return await Promise.all(fleet.map(async (one) => [one.id, await one.berth.crane.lift(one.id)]));";

/** `[what, the handler, what is declared beside it]` */
const SEEN: Array<[what: string, body: string, more?: string]> = [
  ["of a list that is made at once", `${CRANE}const fleet = ids.map((id) => ({ id, berth: { crane } })); ${LIFT}`],
  ["after a spread, of a list that is waited for as a whole", FLEET + LIFT],
  ["by a function that has a name", `${CRANE}const moor = async (id: BoatId) => { await ctx.db.get(id); return { id, berth: { crane } }; }; const fleet = await Promise.all(ids.map(moor)); ${LIFT}`],
  ["one object that all elements have", `${CRANE}const berth: Berth = { crane }; const fleet = ids.map((id) => ({ id, berth })); ${LIFT}`],
  ["handed from the element to a helper", `${FLEET}return await Promise.all(fleet.map(async (one) => await dock(one.stops, one.berth)));`, "async function dock(ids: BoatId[], berth: Berth) { return [berth.tide, await Promise.all(ids.map(async (id) => await berth.crane.lift(id)))]; }\n"],
  ["by the names of a pattern", `${FLEET}return await Promise.all(fleet.map(async ({ id, berth: { crane: own } }) => await own.lift(id)));`],
  ["with `.length`", `${FLEET}const { length } = fleet; return [length, fleet.length, await Promise.all(fleet.map(async (one) => await one.berth.crane.lift(one.id)))];`],
  ["with another `.map`, that takes a plain member", `${FLEET}const most = fleet.map((one) => one.stops.length); return [most, await Promise.all(fleet.map(async (one, i) => [most[i], await one.berth.crane.lift(one.id)]))];`],
  ["with another `.map`, that gives each on under a spread", `${FLEET}const far = fleet.map((one) => ({ ...one, far: true })); return await Promise.all(far.map(async (one) => [one.far, await one.berth.crane.lift(one.id)]));`],
  ["with `.filter`", `${FLEET}const some = fleet.filter((one) => one.id !== id); return await Promise.all(some.map(async (one) => await one.berth.crane.lift(one.id)));`],
  ["with `.some`", `${FLEET}if (fleet.some((one) => one.stops.length > 1)) return "far"; ${LIFT}`],
  ["with an index", `${FLEET}return [await fleet[0]?.berth.crane.lift(id), fleet[ids.length - 1]?.id ?? null];`],
  ["with `for…of`", `${FLEET}const out: string[] = []; for (const one of fleet) out.push(await one.berth.crane.lift(one.id)); return [out, await fleet[0]?.berth.crane.lift(id)];`],
  ["of those that are there", `${CRANE}const fleet = (await Promise.all(ids.map(async (id) => { const boat = await ctx.db.get(id); if (!boat) return null; return { id, berth: { crane } }; }))).filter((one) => one !== null); ${LIFT}`],
];
/** What gives an element something else, or gives it away: `[what, the place that the item names, the handler, what is declared before]` */
const PORT = 'import { harbor } from "harbor";\n';
const LOST: Array<[what: string, at: string, body: string, more?: string]> = [
  ["the list is given to a package", "fleet", `${FLEET}if (ids.length > 9) harbor(fleet); ${LIFT}`, PORT],
  ["one of its elements is given to a package", "fleet[0]", `${FLEET}if (ids.length > 9) harbor(fleet[0]); ${LIFT}`, PORT],
  ["the list is given to a function that keeps it", "fleet", `${FLEET}const log: unknown[] = []; keep(log, fleet); ${LIFT}`, "function keep(log: unknown[], what: unknown) { log.push(what); }\n"],
  ["the list is given to a function that changes its elements", "fleet", `${FLEET}calm(fleet); ${LIFT}`, "function calm(all: { berth: Berth }[]) { for (const one of all) one.berth = { crane: still }; }\n"],
  ["an element with another object is pushed", "fleet.push", `${FLEET}fleet.push({ id, stops: [], berth: { crane: still } }); ${LIFT}`],
  ["an element with another object is put in", "fleet[0]", `${FLEET}fleet[0] = { id, stops: [], berth: { crane: still } }; ${LIFT}`],
  ["the list is another later", "fleet = ids.map(", `${CRANE}let fleet = ids.map((id) => ({ id, berth: { crane } as Berth })); if (ids.length > 1) fleet = [{ id, berth: { crane: still } }]; ${LIFT}`],
  ["an element is changed before", "first.berth", `${FLEET}const [first] = fleet; if (first) first.berth = { crane: still }; ${LIFT}`],
  ["the object in an element is changed before", "one.berth.crane", `${FLEET}for (const one of fleet) if (one.id === id) one.berth.crane = still; ${LIFT}`],
  ["an element that `.filter` gave is changed", "some[0].berth", `${FLEET}const some = fleet.filter((one) => one.id === id); if (some[0]) some[0].berth = { crane: still }; ${LIFT}`],
  ["an element that `.find` gave is changed", "some.berth", `${FLEET}const some = fleet.find((one) => one.id === id); if (some) some.berth = { crane: still }; ${LIFT}`],
  ["the object that all elements have is changed", "berth.crane", `${CRANE}const berth: Berth = { crane }; const fleet = ids.map((id) => ({ id, berth })); berth.crane = still; ${LIFT}`],
  ["the element is changed where it is made", "made.berth", `${fleet("made", "const made = { ...call, berth: { crane } as Berth }; if (made.id === id) made.berth = { crane: still }; ")}${LIFT}`],
  ["a spread comes after it", "call", `${fleet("{ berth: { crane } as Berth, ...call, ...(harbor(call) as { berth?: Berth }) }")}${LIFT}`, PORT],
  ["one branch has another", "harbor(ctx)", `${fleet("{ ...call, berth: ids.length > 9 ? { crane } : (harbor(ctx) as Berth) }")}${LIFT}`, PORT],
  ["a member of a computed name may be it", "{ ...call, berth", `${fleet('{ ...call, berth: { crane } as Berth, ["ber" + call.id]: { crane: still } }')}${LIFT}`],
];
/** Elements that ask by turns, and one cache for all: `[what, the handler]` */
const SLOW = "if (one.id === ids[0]) await ctx.db.get(one.id); ";
const SAME: Array<[what: string, body: string]> = [
  ["each gives the same", `${FLEET}return await Promise.all(fleet.map(async (one) => { ${SLOW}return await one.berth.crane.by(id, "slow"); }));`],
  ["what they give is made of what the entry is kept under", `${FLEET}return await Promise.all(fleet.map(async (one) => { ${SLOW}return await one.berth.crane.by(one.id, "to " + one.id); }));`],
];
const OTHER: Array<[what: string, body: string, says: RegExp]> = [
  ["each gives something of its own", `${FLEET}return await Promise.all(fleet.map(async (one) => { ${SLOW}return await one.berth.crane.by(id, one.id); }));`, /`how` is not in its key, and is not known to be the same for all who ask: `one` \(a\.ts:\d+\)/],
  ["one calls another member than the next", `${FLEET}return await Promise.all(fleet.map(async (one) => (one.id === ids[0] ? await one.berth.crane.ease(id) : await one.berth.crane.by(id, "quick"))));`, /`how` is not in its key, and is not the same for all who ask: .*"quick".* and .*"slow"/],
  ["another asks beside the list", `${FLEET}return await Promise.all([Promise.all(fleet.map(async (one) => await one.berth.crane.ease(id))), crane.by(id, "quick")]);`, /`how` is not in its key, and is not the same for all who ask/],
];

const IS_SYNC = /f = query\(\{ (args: \{\}, )?handler: \(/;
const IS_ASYNC = /f = query\(\{ (args: \{\}, )?handler: async/;
describe("an object in each element of a list", () => {
  it.each([...SEEN, ...SAME.map(([what, body]) => [`by turns, where ${what}`, body] as [string, string])].map(([what, body, more = ""]) => [what, body, more] as const))("is followed: %s", async (_, body, more) => {
    const { source, out, said } = run(body, more);
    expect(said).toEqual([]);
    expect(out).toMatch(IS_SYNC);
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
  it.each(LOST.map(([what, at, body, more = ""]) => [what, at, body, more] as const))("stays as it is where %s", (_, at, body, more) => {
    const { out, said } = run(body, more);
    expect(out).toMatch(IS_ASYNC);
    expect(said.at(-1)).toContain(`whose function may be another: what it is a member of is changed, or goes out of sight, at \`${at}`);
  });
  it.each(OTHER)("stays as it is by turns, where %s", (_, body, says) => {
    const { out, said } = run(body);
    expect(out).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(says);
  });
});
