// `ember migrate convex` (#238): two objects of caches that share a part, `{ ...yard(), logs }` each, with a member of one name and
// another load in it. Both are given to the function that asks the shared part, and there they go by one name. What each has under
// the name that is its own is one cache only where something asks for it by that name: caches.ts follows it past a parameter that
// does not. Each way in which such a function may ask for it all the same is a row that stays as it was.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { query, type QueryCtx } from "./_generated/server";
type DockId = string & { __tableName: "docks" };
type BoatId = string & { __tableName: "boats" };
type Dock = { _id: DockId; _creationTime: number; name: string };
type Tide = { _id: string; _creationTime: number; dock: DockId; at: number };
type Fare = { _id: string; _creationTime: number; boat: BoatId; cost: number };
type Yard = { docks: Map<DockId, Promise<Dock | null>>; sides: Map<string, Promise<string>> };
type DockYard = Yard & { logs: Map<string, Promise<Tide[]>> };
type BoatYard = Yard & { logs: Map<string, Promise<Fare[]>> };
const yard = (): Yard => ({ docks: new Map(), sides: new Map() });
const dockYard = (): DockYard => ({ ...yard(), logs: new Map() });
const boatYard = (): BoatYard => ({ ...yard(), logs: new Map() });
function dockOf(ctx: QueryCtx, id: DockId, kit: Yard): Promise<Dock | null> {
  /*here*/
  const hit = kit.docks.get(id);
  if (hit) return hit;
  const made = (async () => (await ctx.db.get(id)) as Dock | null)();
  kit.docks.set(id, made);
  return made;
}
async function measure(ctx: QueryCtx, id: DockId, side: string, kit: Yard): Promise<string> {
  const dock = await dockOf(ctx, id, kit);
  if (!dock || dock.name === side) throw new Error("no " + side + " of " + id);
  return dock.name + side;
}
function sideOf(ctx: QueryCtx, id: DockId, side: string, kit: Yard): Promise<string> {
  const key = id + ":" + side;
  const hit = kit.sides.get(key);
  if (hit) return hit;
  const made = measure(ctx, id, side, kit);
  kit.sides.set(key, made);
  return made;
}
function tides(ctx: QueryCtx, id: DockId, kit: DockYard): Promise<Tide[]> {
  const hit = kit.logs.get(id);
  if (hit) return hit;
  const made = ctx.db.query("tides").withIndex("by_dock", (q) => q.eq("dock", id)).collect() as Promise<Tide[]>;
  kit.logs.set(id, made);
  return made;
}
function fares(ctx: QueryCtx, id: BoatId, kit: BoatYard): Promise<Fare[]> {
  const hit = kit.logs.get(id);
  if (hit) return hit;
  const made = ctx.db.query("fares").withIndex("by_boat", (q) => q.eq("boat", id)).collect() as Promise<Fare[]>;
  kit.logs.set(id, made);
  return made;
}
async function board(ctx: QueryCtx, ids: DockId[], kit: DockYard): Promise<unknown[]> {
  const line = async (id: DockId) => {
    let both: string[] | null = null;
    try {
      both = await Promise.all(["port", "stern"].map((side) => sideOf(ctx, id, side, kit)));
    } catch {
      both = null;
    }
    const dock = await dockOf(ctx, id, kit);
    return [both, dock?.name, (await tides(ctx, id, kit)).map((x) => x.at)];
  };
  const [one, two] = ids;
  return [one && (await line(one)), two && (await line(two)), one && (await line(one))];
}
export const f = query({
  handler: async (ctx: QueryCtx, { ids, boat }: { ids: DockId[]; boat: BoatId }) => {
    const mine = dockYard();
    const other = boatYard();
    const seen = await board(ctx, ids, mine);
    const dock = ids[0] ? await dockOf(ctx, ids[0], other) : null;
    return [seen, dock?.name, (await fares(ctx, boat, other)).map((x) => x.cost), (await fares(ctx, boat, other)).length];
  },
});
`;
// (`tides` and `fares` share an id: were the two caches one, the second would answer with the rows of the first.)
const ROWS: Rows = {
  docks: ["port", "stern", "free"].map((name, i) => ({ _id: `docks:${name}`, _creationTime: i, name })),
  tides: ["free", "port", "free"].map((name, i) => ({ _id: `tides:${i}`, _creationTime: i, dock: `docks:${name}`, at: i })),
  fares: ["free", "none"].map((name, i) => ({ _id: `fares:${i}`, _creationTime: i, boat: `docks:${name}`, cost: 10 + i })),
};
const ASKS = [
  { ids: ["docks:free", "docks:port"], boat: "docks:free" },
  { ids: ["docks:stern", "docks:free"], boat: "docks:none" },
  { ids: ["docks:lost"], boat: "docks:lost" },
  { ids: [], boat: "docks:free" },
];
let seq = 0;
function migrate(source: string) {
  const dir = join(TMP, `migrate-two-kits-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), source);
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  return { out: r.outputs["a.ts"] ?? source, said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
}
/** `line` runs where the shared part is asked, by the object that both kits are given as. */
const here = (line: string, more = "") => HEAD.replace("/*here*/", line).replace("function dockOf(", `${more}function dockOf(`);
const NO = "return Promise.resolve(null);";

describe("two objects of caches that share a part, and have a member of one name", () => {
  it.each<[what: string, source: string]>([
    ["each given to the function that asks the shared part", HEAD],
    ["which goes by another name there", here(`const all: Yard = kit; if (!all.docks) ${NO}`)],
    ["which gives it on to one that asks no more of it", here(`if (!isMade(kit)) ${NO}`, "function isMade(of: Yard): boolean { return !!of && !!of.sides; }\n")],
    ["which gives it to one that calls it again", here(`if (!isMade(kit, 2)) ${NO}`, "function isMade(of: Yard, n: number): boolean { return n ? isMade(of, n - 1) : !!of.sides; }\n")],
    ["which takes the shared part out of it", HEAD.replace("id: DockId, kit: Yard): Promise<Dock | null>", "id: DockId, { docks }: Yard): Promise<Dock | null>").replaceAll("kit.docks.", "docks.")],
    ["which has another type of the same member", HEAD.replace("id: DockId, kit: Yard): Promise<Dock | null>", 'id: DockId, kit: Pick<Yard, "docks">): Promise<Dock | null>')],
    ["one of which has its own member in the shared part too, that it writes over", HEAD.replace("const dockYard = (): DockYard => ({ ...yard(), logs", "const dockYard = (): DockYard => ({ ...boatYard(), logs")],
  ])("converts: %s", async (_, source) => {
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toMatch(/handler: \(ctx/);
    expect(out).toContain("runAll(");
    for (const [i, ask] of ASKS.entries()) {
      const was = await runConvex(load(source, "f"), ask, ROWS);
      // (Two runs that fail alike say nothing of the caches.)
      expect(was).toHaveProperty("value");
      expect(runEmber(load(out, "f"), ask, ROWS), `ask ${i}`).toEqual(was);
    }
  });

  const GOES_BY = /`runAll` cannot load them, for what is loaded goes by something that is changed after the `catch`/;
  const NOT_SEEN = /uses it where the analysis does not look/;
  const ENTRIES = /asks for more than one entry/;
  const big = (e: string) => `if (${e}.size > 90) ${NO}`;
  it.each<[what: string, says: RegExp, source: string]>([
    ["casts it to one of the two", GOES_BY, here(big("(kit as DockYard).logs"))],
    ["casts it to `any`", GOES_BY, here(big("(kit as any).logs"))],
    ["gives it the wider type in a variable", GOES_BY, here(`const all = kit as DockYard; ${big("all.logs")}`)],
    ["gives it another name that may be given another object", GOES_BY, here(`let all: Yard = kit; if (!all.docks) ${NO}`)],
    ["asks for a name that is worked out", ENTRIES, here(big("(kit as Record<string, any>)[String(id).slice(0, 4)]?"))],
    ["copies it", GOES_BY, here(`const all = { ...kit } as DockYard; ${big("all.logs")}`)],
    ["takes the rest of it", ENTRIES, here(`const { docks, ...more } = kit; if (docks.size > 90 && Object.keys(more).length > 3) ${NO}`)],
    ["asks for all its values", NOT_SEEN, here(`if (Object.values(kit).some((m) => m.size > 90)) ${NO}`)],
    ["goes through its names", NOT_SEEN, here(`for (const k in kit) if (k.length > 9) ${NO}`)],
    ["asks whether it has one of that name", NOT_SEEN, here(`if ("logs" in kit && !kit) ${NO}`)],
    ["gives it to one that takes anything", GOES_BY, here(`if (isFull(kit)) ${NO}`, "const isFull = (of: any): boolean => of.logs.size > 90;\n")],
    ["gives it to one that takes any object", GOES_BY, here(`if (isFull(kit)) ${NO}`, "const isFull = (of: object): boolean => (of as DockYard).logs.size > 90;\n")],
    ["gives it to one that casts it", GOES_BY, here(`if (isFull(kit)) ${NO}`, "const isFull = (of: Yard): boolean => (of as DockYard).logs.size > 90;\n")],
    ["puts it in another object", GOES_BY, here(`const box = { kit }; if (!box.kit) ${NO}`)],
    ["gives it back", GOES_BY, here(`if (!same(kit).docks) ${NO}`, "const same = (of: Yard): Yard => of;\n")],
    ["asks for it by its place", NOT_SEEN, here(big("arguments[2].logs"))],
    ["calls a method of it that asks for it", NOT_SEEN, here(`if (kit.count() > 90) ${NO}`).replace("sides: Map<string, Promise<string>> };", "sides: Map<string, Promise<string>>; count(): number };").replace("sides: new Map() })", "sides: new Map(), count() { return (this as any).logs.size; } })")],
    ["is given one whose shared part comes last", GOES_BY, HEAD.replaceAll("({ ...yard(), logs: new Map() })", "({ logs: new Map(), ...yard() })")],
  ])("stays async where the function that both are given to %s", (_, says, source) => {
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toMatch(says);
  });

  it("is one cache where a function asks either for it", () => {
    const either = "const isIn = (kit: DockYard | BoatYard, id: string): boolean => kit.logs.get(id) !== undefined;\n";
    const source = HEAD.replace("async function board(", `${either}async function board(`).replace("const dock = ids[0]", "if (isIn(mine, boat) && isIn(other, boat)) return null;\n    const dock = ids[0]");
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toMatch(GOES_BY);
  });
});
