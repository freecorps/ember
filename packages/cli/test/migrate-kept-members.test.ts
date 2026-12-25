// `ember migrate convex` (#238): a function that is a member of an object, and hands on what a cache of loads keeps. Every call of
// it has to be seen, to know who gets a failed load. So the object is followed: into an option, a spread, a list that is mapped
// by the member. Each that converts is compared with the original: a value, a load that fails, and an empty list.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { query, type QueryCtx } from "./_generated/server";
type SeedId = string & { __tableName: "seeds" };
type Seed = { _id: SeedId; _creationTime: number; name: string };
async function find(ctx: QueryCtx, id: SeedId, must: boolean): Promise<string> {
  const seed = (await ctx.db.get(id)) as Seed | null;
  if (!seed && must) throw new Error("no " + id);
  return seed?.name ?? "?";
}
function seedOf(ctx: QueryCtx, seeds: Map<SeedId, Promise<string>>, id: SeedId, must: boolean): Promise<string> {
  const known = seeds.get(id);
  if (known) return known;
  const asked = find(ctx, id, must);
  seeds.set(id, asked);
  return asked;
}
type Packet = { soft: (id: SeedId) => Promise<string>; hard: (id: SeedId) => Promise<string> };
function packet(ctx: QueryCtx): Packet {
  const seeds = new Map<SeedId, Promise<string>>();
  return {
    soft: async (id) => { try { return await seedOf(ctx, seeds, id, true); } catch { return "none"; } },
    hard: async (id) => (await seedOf(ctx, seeds, id, false)) + "!",
  };
}
`;
const ROWS: Rows = { seeds: ["a", "b"].map((x, i) => ({ _id: `seeds:${x}`, _creationTime: i, name: x })) };
const ASKS = [
  { ids: ["seeds:a", "seeds:b", "seeds:a"], id: "seeds:a" },
  { ids: ["seeds:a", "seeds:none", "seeds:none"], id: "seeds:none" },
  { ids: [], id: "seeds:b" },
];
let seq = 0;
function run(body: string, more = "") {
  const source = `${HEAD}${more}\nexport const f = query({ handler: async (ctx: QueryCtx, { ids, id }: { ids: SeedId[]; id: SeedId }) => { void ids; void id; ${body} } });\n`;
  const dir = join(TMP, `migrate-kept-members-${process.pid}-${seq++}`, "convex");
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

/** Somewhere in the app, a class calls its own methods by a name that is not known. */
const BY_NAME = "export class Shed { own = 1; tell(name: string) { return (this as any)[name]; } }\n";
const SOWN = `type Sown = { depth?: number; label?: any; packet?: Packet };
async function sow(ctx: QueryCtx, id: SeedId, by: Sown = {}) { const from = by.packet ?? packet(ctx); return [by.depth ?? 0, await from.soft(id)]; }
`;
const EACH = "async function each(ctx: QueryCtx, ids: SeedId[], by: { row: any; read: Packet[\"soft\"] | null }) { USE const [first] = ids; if (first) await ctx.db.get(first); return by.read ? await Promise.all(ids.map(by.read)) : []; }\n";
/** `[what, the handler, what is declared beside it]` */
const SEEN: Array<[what: string, body: string, more?: string]> = [
  ["asked where the object is made", "return await packet(ctx).soft(id);"],
  ["handed to a helper that maps a list by it, where it may be missing", "return [await names(ctx, ids, packet(ctx).soft), await names(ctx, ids)];", "async function names(ctx: QueryCtx, ids: SeedId[], read?: Packet[\"soft\"]) { if (!(await ctx.db.query(\"seeds\").first())) return []; return read ? await Promise.all(ids.map(read)) : []; }\n"],
  ["of an object that a helper is given, and asks in a condition", "return (await isNamed(packet(ctx), id)) ? id : null;", "async function isNamed(from: Packet, id: SeedId) { return Boolean(id && (await from.soft(id)) !== \"none\"); }\n"],
  ["of an object in the options of a helper, spread, beside what may be anything", "const by: Sown = { depth: 2, label: JSON.parse(\"1\") }; const all = { ...by, packet: by.packet ?? packet(ctx) }; return await Promise.all(ids.map(async (x) => await sow(ctx, x, all)));", BY_NAME + SOWN],
  ["a member of an argument that a list is mapped by, beside what may be anything", "return await each(ctx, ids, { row: JSON.parse(\"1\"), read: ids.length ? packet(ctx).soft : null });", BY_NAME + EACH.replace("USE ", "")],
  ["one of two that a list may be mapped by", "return await each(ctx, ids, { row: 0, read: ids.length > 5 ? packet(ctx).hard : packet(ctx).soft });", EACH.replace("USE ", "")],
  ["of an object that is made with a ctx of the app's", "return await packet(counted(ctx)).soft(id);", "function counted(ctx: QueryCtx): QueryCtx { let reads = 0; const db = new Proxy(ctx.db, { get: (to: any, name: string) => { if (name === \"get\") return (id: string) => { reads++; return to.get(id); }; return to[name]; } }); return { ...ctx, db } as QueryCtx; }\n"],
];
const ROW = 'return await each(ctx, ids, { row: JSON.parse("null"), read: packet(ctx).soft });';
/** What else is done with the object: `[what, the handler, what is declared beside it, what the item says]` */
const AT = (name: string): RegExp => new RegExp("not every call of `soft` \\(a\\.ts:\\d+\\) is followed, which goes out of sight at `" + name);
const LOST: Array<[what: string, body: string, more: string, says: RegExp]> = [
  ["a neighbour is called on the object, which it has as its `this`", ROW, BY_NAME + EACH.replace("USE", "by.row?.();"), AT("row: JSON")],
  ["a neighbour is called by a name that is not known", ROW, BY_NAME + EACH.replace("USE", "const name = Object.keys(by)[0]!; (by as any)[name]?.();"), AT("row: JSON")],
  ["a neighbour is called with the object by `call`", ROW, BY_NAME + EACH.replace("USE", "by.row?.call(by);"), AT("row: JSON")],
  ["a neighbour is a `then`, which an `await` calls", ROW.replace("row:", "then:"), BY_NAME + EACH.replace("USE ", "").replace("row: any", "then: any"), AT("then: JSON")],
  ["the list may be mapped by a function that is not seen", "return await each(ctx, ids, { row: 0, read: ids.length > 1 ? told : packet(ctx).soft });", `import { told } from "elsewhere";\n${EACH.replace("USE ", "")}`, /its callback `by\.read` is not a function the analysis can see/],
  ["the list may be mapped by one that waits for something else", "return await each(ctx, ids, { row: 0, read: ids.length > 1 ? plain : packet(ctx).soft });", `async function plain(id: SeedId): Promise<string> { await new Promise((done) => setTimeout(done, 1)); return id; }\n${EACH.replace("USE ", "")}`, /over `ids\.map\(by\.read\)`: `plain` \(a\.ts:\d+\), an async function that is not a database helper/],
];

describe("a member that hands on what a cache keeps", () => {
  it.each(SEEN.map(([what, body, more = ""]) => [what, body, more] as const))("is followed: %s", async (_, body, more) => {
    const { source, out, said } = run(body, more);
    expect(said.filter((x) => !/gives back a ctx with its own/.test(x))).toEqual([]);
    expect(out).toContain("keep(");
    expect(out).toMatch(/f = query\(\{ (args: \{\}, )?handler: \(/);
    for (const ask of ASKS) expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(await runConvex(load(source, "f"), ask, ROWS));
  });
  it.each(LOST)("stays as it is where %s", (_, body, more, says) => {
    const { out, said } = run(body, more);
    expect(out).toMatch(/f = query\(\{ (args: \{\}, )?handler: async/);
    expect(said.join("\n")).toMatch(says);
  });
});
