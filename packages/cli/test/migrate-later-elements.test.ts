// `ember migrate convex` (#810): a `Promise.all` whose failure is caught, and a later element that may fail as the list is made. In Convex
// that error is caught with the first load under way, and if the load fails too its error ends the function, past the `catch`. So a list
// converts only where each later element is made of what cannot fail, by a closed list (`Held.early`).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const ROWS: Rows = { items: [{ _id: "items:a", _creationTime: 1, title: "a", count: 0 }, { _id: "items:b", _creationTime: 2, title: "b", count: 0 }] };
const ARGS = { a: "items:gone", b: "items:x", day: 5 };
let seq = 0;
function migrate(source: string) {
  const dir = join(TMP, `migrate-later-elements-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), source);
  try {
    const r = migrateConvex({ src: dir, dryRun: true });
    return { out: r.outputs["a.ts"] ?? source, said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
async function converts(source: string, value: unknown) {
  const { out, said } = migrate(source);
  expect(said).toEqual([]);
  expect(out).toMatch(/handler: \(ctx/);
  const was = await runConvex(load(source, "f"), ARGS, ROWS);
  expect(was).toMatchObject({ value });
  expect(runEmber(load(out, "f"), ARGS, ROWS)).toEqual(was);
}
async function stays(source: string, value: unknown, why: string) {
  expect(await runConvex(load(source, "f"), ARGS, ROWS)).toMatchObject({ value });
  const { out, said } = migrate(source);
  expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
  expect(said).toEqual([expect.stringContaining(why)]);
}
const LATER = "in a list of which a later element may throw as it is made";
const query = (body: string, more = "") => `import { query, type QueryCtx } from "./_generated/server";
type Id = string & { __tableName: "items" };
type Item = { _id: Id; title: string };
async function open(ctx: QueryCtx, id: Id): Promise<Item> { const row = (await ctx.db.get(id)) as Item | null; if (!row) throw new Error("no item " + id); return row; }
async function tell(ctx: QueryCtx, x: unknown): Promise<string> { await ctx.db.get("items:a" as Id); return JSON.stringify(x) ?? ""; }
function tag(id: Id): Id { if (id.endsWith("x")) throw new Error("bad tag " + id); return id; }
${more}
export const f = query({ args: {}, handler: async (ctx: QueryCtx, { a, b, n, day }: { a: Id; b: Id; n?: number; day: number }) => { ${body} } });
`;
const TRY = (list: string) => `try { return (await Promise.all(${list})).length; } catch { return "closed"; }`;

describe("a later element that may fail as the list is made", () => {
  it.each<[string, string, string?, string?]>([
    ["a function of a list calls one that throws", "[b].map(tag)[0]!"],
    ["`find` calls one that throws", "[b].find((x) => tag(x))!"],
    ["a method throws", "kit.tag(b)", "const kit = { tag };"],
    ["a getter of an object throws", "slot.id", "const slot = { get id(): Id { return tag(b); } };"],
    ["a getter of a class throws", "new Slot(b).id", "", "class Slot { constructor(private x: Id) {} get id(): Id { return tag(this.x); } }"],
    ["a constructor throws", "new Label(b).id", "", "class Label { id: Id; constructor(x: Id) { this.id = tag(x); } }"],
    ["a generator throws", "[...gen(b)][0]!", "", "function* gen(x: Id) { yield tag(x); }"],
    ["a `toString` throws", "`${slot}` as Id", "const slot = { toString() { return tag(b); } };"],
    ["what `!` says is there is not", "maybe.x!.id", "const maybe: { x?: { id: Id } } = {};"],
    ["an element of a list is not there", "ids[3]!.id", "const ids: { id: Id }[] = [];"],
    ["a text that is not there has a method called", "(maybe.x as string).trim() as Id", "const maybe: { x?: string } = {};"],
    ["a name that only a cast says is a text has a method called", "text.trim() as Id", "const maybe: { x?: string } = {}; const text = maybe.x as string;"],
    ["`JSON.parse` fails", 'JSON.parse("{" + b)'],
    ["`new URL` fails", 'new URL("//" + b).href as Id'],
    ["`BigInt` fails", "String(BigInt(b)) as Id"],
    ["`decodeURIComponent` fails", 'decodeURIComponent("%" + b) as Id'],
    ["a date that is none is made a text", "new Date(NaN).toISOString() as Id"],
  ])("%s", async (_, e, pre = "", more = "") => {
    const source = query(`${pre} ${TRY(`[open(ctx, a), open(ctx, ${e})]`)}`, more);
    // (The load that nobody waits for fails: the `catch` does not see it.)
    expect(JSON.stringify(await runConvex(load(source, "f"), ARGS, ROWS))).toContain("no item items:gone");
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
    expect(said).toEqual([expect.stringContaining(LATER)]);
  });
  it("a function for each of the list throws before its load", () => {
    const { out, said } = migrate(query(TRY("[a, b].map((x) => open(ctx, tag(x)))")));
    expect(out).toMatch(/handler: async \(ctx/);
    expect(said).toEqual([expect.stringContaining(LATER)]);
  });
});

describe("a later element that is made of what cannot fail", () => {
  it.each<[string, unknown]>([
    ["a.trim()", "items:gone"],
    ['a.split(":")[1]', "gone"],
    ['a.startsWith("x") ? a : b', "items:x"],
    ["`${a}-${day}`", "items:gone-5"],
    ["-day", -5],
    ["Math.max(n ?? 1, day)", 5],
    ["String(day)", "5"],
    ['Number("7")', 7],
    ["Boolean(n)", false],
    ["ids.map((id) => ({ id }))", [{ id: "items:gone" }, { id: "items:x" }]],
    ["ids.filter((x) => x !== a)", ["items:x"]],
    ["ids.slice(0, 1)", ["items:gone"]],
    ["ids.includes(a)", true],
    ["new Set(ids).size", 2],
    ["new Date(day).getTime()", 5],
    ["Object.keys({ a })", ["a"]],
    ["keyOf(a)", "k:items:gone"],
  ])("%s", async (e, value) => {
    const more = "const keyOf = (x: Id) => `k:${x}`;";
    const list = (first: string) => query(`const ids = [a, b]; try { return (await Promise.all([open(ctx, ${first}), tell(ctx, ${e})]))[1]; } catch { return "closed"; }`, more);
    await converts(list('"items:a" as Id'), JSON.stringify(value));
    await converts(list("a"), "closed");
  });
});

/** What a function that is not `async` does before it gives its Promise. `tag` throws for the second id. */
describe("a later element by a function that is not `async`", () => {
  const helped = (body: string, take = "id: Id", give = "b", more = "") =>
    query(`try { return JSON.stringify(await Promise.all([open(ctx, a), help(ctx, ${give})])); } catch { return "closed"; }`, `${more}function help(ctx: QueryCtx, ${take}): Promise<unknown> { ${body} }`);
  it.each<[string, string, string?, string?, string?]>([
    ["which gives a query a name", 'const q = ctx.db.query("items").order("desc"); return q.collect();'],
    ["which chooses, by `if` and `else`", 'let n = 5; if (id === "items:x") { n = 1; } else { n += 1; } return ctx.db.query("items").order(n > 1 ? "desc" : "asc").collect();'],
    ["which chooses, by `switch`", 'switch (id) { case "items:x": return ctx.db.query("items").collect(); default: return ctx.db.get(id); }'],
    ["which counts in a loop", 'let n = 0; for (const x of ids) n += x.length; return ctx.db.query("items").order(n > 1 ? "desc" : "asc").collect();', "ids: Id[]", "[a, b]"],
    ["which writes to the console", 'console.log("open", id); return ctx.db.get(id);'],
    ["which fills a list and a set", "const all: Id[] = []; all.push(id); const seen = new Set<Id>(); seen.add(id); return Promise.all(all.map((x) => ctx.db.get(x)));"],
    ["which catches what fails there", "let by = id; try { by = tag(id); } catch { by = \"items:a\" as Id; } return ctx.db.get(by);"],
    ["with a parameter that is left out", 'return ctx.db.query("items").order(n > 1 ? "desc" : "asc").collect();', "id: Id, n = 2"],
    ["with a parameter that a function makes", "seen.n = 1; return ctx.db.get(id);", "id: Id, seen = made()", "b", "const made = () => ({ n: 0 });\n"],
    ["with a parameter that is taken apart", "return ctx.db.get(id);", "{ id }: { id: Id }", "{ id: b }"],
    ["which takes a parameter apart", "const { id } = of; return ctx.db.get(id);", "of: { id: Id }", "{ id: b }"],
    ["which filters by a field", 'return ctx.db.query("items").filter((q) => q.eq(q.field("title"), id)).collect();'],
  ])("converts: one %s", async (_, body, take, give, more) => {
    const source = helped(body, take, give, more);
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    for (const id of ["items:a", "items:gone"]) {
      const args = { ...ARGS, a: id };
      const was = await runConvex(load(source, "f"), args, ROWS);
      expect(was).toMatchObject({ value: id === "items:a" ? expect.stringContaining('"title":"a"') : "closed" });
      expect(runEmber(load(out, "f"), args, ROWS)).toEqual(was);
    }
  });
  it.each<[string, string, string?, string?]>([
    ["throws", 'if (id.endsWith("x")) throw new Error("no"); return ctx.db.get(id);'],
    ["throws, by one that it calls", "const by = tag(id); return ctx.db.get(by);"],
    ["throws in a `catch`", "let by = id; try { by = tag(id); } catch { by = tag(id); } return ctx.db.get(by);"],
    ["throws, with nothing that catches it", "let by = id; try { by = tag(id); } finally { by = id; } return ctx.db.get(by);"],
    ["throws in a loop", "for (const x of ids) { tag(x); } return ctx.db.get(ids[0]!);", "ids: Id[]", "[a, b]"],
    ["throws in what it writes to the console", "console.log(tag(id)); return ctx.db.get(id);"],
    ["throws in what it leaves out", "return ctx.db.get(by);", "id: Id, by = tag(id)"],
    ["takes apart what is not there", "const { id } = of.in!; return ctx.db.get(id);", "of: { in?: { id: Id } }", "{}"],
  ])("stays: one that %s", async (_, body, take, give) => {
    const source = helped(body, take, give);
    expect(JSON.stringify(await runConvex(load(source, "f"), ARGS, ROWS))).toContain("no item items:gone");
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
    expect(said).toEqual([expect.stringContaining(LATER)]);
  });
});
