// `ember migrate convex` (#238): two more forms of a load that is kept. An id that may be of one of several tables reads each of them,
// and no other: what is written after a caught failure counts only where it is one of these. And `load(id).then(f)`, which goes on with
// what a load gave, is kept whole by `keep`, with its failure. A mill grinds with two stones; the worn one fails.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const ROWS: Rows = {
  mills: ["a", "b", "c"].map((name, i) => ({ _id: `mills:${name}`, _creationTime: i, name, sacks: i, ...(i ? {} : { next: "mills:b" }) })),
  carts: [{ _id: "carts:a", _creationTime: 0, name: "cart" }],
  logs: [],
};
const ASKS = ["mills:a", "mills:c", "mills:none"].map((id) => ({ id }));
interface Parts {
  /** What runs once the failure is caught. */
  after?: string;
  /** What the new stone gives at its end. */
  gives?: string;
  /** What starts a load. */
  starts?: string;
  key?: string;
  more?: string;
}
const APP = ({ after = "", gives = "return stone + now?.sacks;", starts = "millOf(ctx, id, stone, bin)", key = 'id + ":" + stone', more = "" }: Parts = {}) => `import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
type MillId = string & { __tableName: "mills" };
type CartId = string & { __tableName: "carts" };
type Mill = { _id: MillId; _creationTime: number; name: string; sacks: number; next?: MillId };
type Bin = { turns: number };
type Grain = { by: Map<string, Promise<string | null>> };
${more}
async function nameOf(ctx: MutationCtx, id: MillId): Promise<string> {
  const mill = (await ctx.db.get(id)) as Mill | null;
  return mill ? mill.name : "none";
}
async function millOf(ctx: MutationCtx, id: MillId, stone: string, bin: Bin): Promise<string> {
  const mill = (await ctx.db.get(id)) as Mill | null;
  if (!mill || stone === "worn") throw new Error("no " + stone + " of " + id);
  for (let i = 0; i < 9; i++) await ctx.db.get(id);
  const now = (await ctx.db.get(id)) as Mill | null;
  ${gives}
}
function grind(ctx: MutationCtx, grain: Grain, id: MillId, stone: string, bin: Bin): Promise<string | null> {
  const key = ${key};
  const hit = grain.by.get(key);
  if (hit) return hit;
  const made = ${starts};
  grain.by.set(key, made);
  return made;
}
export const f = mutation({ handler: async (ctx: MutationCtx, { id }: { id: MillId }) => {
  const grain: Grain = { by: new Map() };
  const bin: Bin = { turns: 1 };
  let seen: unknown = "none";
  try { seen = await Promise.all(["worn", "new"].map((stone) => grind(ctx, grain, id, stone, bin))); } catch { seen = null; }
  ${after}
  return [seen, await grind(ctx, grain, id, "new", bin).catch(() => "lost")];
} });
`;
let seq = 0;
function migrate(source: string) {
  const dir = join(TMP, `migrate-kept-then-${process.pid}-${seq++}`, "convex");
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
async function same(source: string, out: string) {
  for (const ask of ASKS) {
    const was = await runConvex(load(source, "f"), ask, ROWS);
    expect(was).toHaveProperty("value");
    expect(runEmber(load(out, "f"), ask, ROWS)).toEqual(was);
  }
}
const IS_ASYNC = /f = mutation\(\{ (args: \{\}, )?handler: async/;

describe("a load by an id that may be of one of several tables", () => {
  const ANY_OF = (of: string) => `async function anyOf<T extends ${of}>(ctx: MutationCtx, id: string & { __tableName: T }): Promise<string> { await ctx.db.get(id); return String(((await ctx.db.get(id)) as Mill | null)?.name); }`;
  const NAMED = "const other = (await ctx.db.get(one)) as Mill | null; return stone + other?.name;";
  const ONE = 'const one = "carts:a" as string as string & { __tableName: "mills" | "carts" };';
  it.each<[what: string, parts: Parts]>([
    ["the type of the id says which", { more: ONE, gives: NAMED }],
    ["the function has it as a parameter of its type", { more: ANY_OF('"mills" | "carts"'), gives: "return stone + (await anyOf(ctx, id));" }],
  ])("reads each of them: %s", async (_, parts) => {
    const quiet = migrate(APP({ ...parts, after: 'await ctx.db.insert("logs", { id });' }));
    expect(quiet.said).toEqual([]);
    expect(quiet.out).toContain("runAll(");
    await same(quiet.source, quiet.out);
    const { out, said } = migrate(APP({ ...parts, more: `${parts.more}\nconst cart = "carts:a" as string as CartId;`, after: 'await ctx.db.patch(cart, { name: "x" });' }));
    expect(out).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(/may read `carts`, which is written after that/);
  });
  it("is not known where it may be any text", () => {
    const { out, said } = migrate(APP({ more: ANY_OF("string"), gives: "return stone + (await anyOf(ctx, id));" }));
    expect(out).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(/what an element does is not known, by `ctx\.db\.get\(id\)`/);
  });
});

// By the stone alone, so that a failed load is asked for again for another mill: that one is kept.
describe("a load that goes on with what another gave", () => {
  const THEN = (then: string, more = ""): string => APP({ key: "stone", starts: `millOf(ctx, id, stone, bin)${then}`, gives: "return stone === \"new\" ? id : stone;", more }).replace("return [seen,", 'const last = await grind(ctx, grain, "mills:b" as MillId, "worn", bin).catch((e: Error) => e.message); return [last, seen,');
  it.each<[what: string, source: string]>([
    ["a value or a Promise", THEN('.then((name) => (name === "mills:a" ? nameOf(ctx, name as MillId) : null))')],
    ["a value", THEN(".then((name) => name.length + name)")],
    ["a value, by a function that has a name", THEN(".then(said)", "const said = (name: string) => name + name;")],
    ["a Promise, of an `async` function", THEN(".then(async (name) => { const more = await nameOf(ctx, id); return name + more; })")],
    ["one after another", THEN(".then((name) => (name ? name : null)).then((name) => (name ? nameOf(ctx, id) : null))")],
  ])("is kept: %s", async (_, source) => {
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toMatch(/const made = keep\(\(\) => /);
    await same(source, out);
  });
  it.each<[what: string, says: RegExp, source: string]>([
    ["it gets the failure too", /is not one call that always gives a Promise/, THEN(".then((name) => name + name).catch(() => null)")],
    ["it is given two functions", /with 2 arguments/, THEN(".then((name) => name + name, () => null)")],
    ["it asks the cache that it is for", /in a load, may ask for an entry of it/, THEN('.then((name) => (name === "mills:a" ? grind(ctx, grain, "mills:b" as MillId, stone, bin) : null))')],
  ])("stays async where %s", (_, says, source) => {
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(IS_ASYNC);
    expect(said.join("\n")).toMatch(says);
  });
});
