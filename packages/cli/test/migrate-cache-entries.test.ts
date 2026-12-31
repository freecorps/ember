// `ember migrate convex` (#774): a function that never waits, and takes an entry out of a cache of Promises. In a cache of values the
// entry is the value: it has no `then`, and is no `Promise`. So what each such function does with it is asked (`asPromise` in caches.ts),
// and the cache stays one of Promises where a value would not do.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const ROWS: Rows = { items: [{ _id: "items:a", _creationTime: 1, title: "a" }] };
const ARGS = { id: "items:a" };
/** The Promise of a row that is not there counts as there, and its result does not. */
const NO_ROW = { id: "items:none" };
let seq = 0;
function migrate(source: string) {
  const dir = join(TMP, `migrate-cache-entries-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), source);
  try {
    const r = migrateConvex({ src: dir, dryRun: true });
    return { out: r.outputs["a.ts"] ?? source, said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
/** `watch` never waits, and does `body` with the cache of `kit`, which has the item by then. */
const app = (body: string, { kit = "kit: Kit", more = "" } = {}) => `import { query, type QueryCtx } from "./_generated/server";
type Id = string & { __tableName: "items" };
type Item = { _id: Id; title: string };
type Kit = { items: Map<Id, Promise<Item | null>> };
function itemOf(ctx: QueryCtx, id: Id, kit: Kit): Promise<Item | null> {
  const hit = kit.items.get(id);
  if (hit) return hit;
  const made = ctx.db.get(id) as Promise<Item | null>;
  kit.items.set(id, made);
  return made;
}
${more}
function watch(${kit}, id: Id): unknown { ${body} }
export const f = query({ args: {}, handler: async (ctx: QueryCtx, { id }: { id: Id }) => {
  const kit: Kit = { items: new Map() };
  const item = await itemOf(ctx, id, kit);
  return [item?.title, watch(kit, id)];
} });
`;
type Extra = { kit?: string; more?: string };

describe("an entry of a cache of Promises", () => {
  it.each<[string, string, unknown, string, Extra?]>([
    ["has its `then` called", "const kept = kit.items.get(id); if (kept !== undefined) void kept.then((x) => x?.title); return kept !== undefined;", true, "kept.then"],
    ["has its `then` called, by an `any`", "const kept = (kit as any).items.get(id); if (kept !== undefined) kept.then((x: Item) => x.title); return kept !== undefined;", true, "kept.then"],
    ["has its `then` called, of a parameter that is an `any`", "const kept = kit.items.get(id); if (kept !== undefined) void kept.then((x: Item) => x.title); return kept !== undefined;", true, "kept.then", { kit: "kit: any" }],
    ["has its `finally` called", "const kept = kit.items.get(id); if (kept !== undefined) void kept.finally(() => 1); return kept !== undefined;", true, "kept.finally"],
    ["is asked whether it is a `Promise`", "const kept = kit.items.get(id); return kept instanceof Promise;", true, "kept instanceof Promise"],
    ["is asked for it where it is taken out", "return kit.items.get(id) instanceof Promise;", true, "instanceof Promise"],
    ["is asked for it by a variable that gets it later", "let kept; kept = kit.items.get(id); return kept instanceof Promise;", true, "kept"],
    ["is asked whether it has a `then`", 'const kept = kit.items.get(id); return kept !== undefined && "then" in kept;', true, '"then" in kept'],
    ["is asked for the type of its `then`", "const kept = (kit as any).items.get(id); return typeof kept?.then;", "function", "kept?.then"],
    ["is read as the value that it is not", 'return (kit as any).items.get(id)?.title ?? "none";', "none", "title"],
    ["is made a text", "return String(kit.items.get(id));", "[object Promise]", "String(kit.items.get(id))"],
    ["is asked by a function of the app that is given it", "return isOne(kit.items.get(id));", true, "x instanceof Promise", { more: "function isOne(x: unknown): boolean { return x instanceof Promise; }" }],
    ["is asked by who calls the function that gives it", "return peek(kit, id) instanceof Promise;", true, "peek(kit, id) instanceof Promise", { more: "function peek(kit: Kit, id: Id) { return kit.items.get(id); }" }],
  ])("stays a Promise where it %s", async (_, body, answer, at, extra) => {
    const source = app(body, extra);
    expect(await runConvex(load(source, "f"), ARGS, ROWS)).toMatchObject({ value: ["a", answer] });
    const { out, said } = migrate(source);
    expect(out).toContain("items: Map<Id, Promise<Item | null>>");
    expect(out).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toContain("may need an entry of it to be a Promise, and once synchronous it is the value. `await` the entry there, and use what it gives");
    expect(said.join("\n")).toContain(at);
  });
  it.each<[string, string, unknown, Extra?]>([
    ["by its truth", "const kept = kit.items.get(id); return kept ? 1 : 0;", 1],
    ["by `if`, and is put in the cache again", "const kept = kit.items.get(id); if (kept) kit.items.set(id, kept); return !!kept;", true],
    ["by `!`", 'const kept = kit.items.get(id); if (!kept) return "cold"; return "warm";', "warm"],
    ["by `!= null`", "const kept = kit.items.get(id); return kept != null;", true],
    ["by `=== null`", "const kept = kit.items.get(id); return kept === null;", false],
    ["by `??`", "const kept = kit.items.get(id) ?? null; return kept === null;", false],
    ["by `??`, of the name", 'const kept = kit.items.get(id); const it = kept ?? "none"; return it === "none";', false],
    ["by `&&`", "const kept = kit.items.get(id); return (kept && 1) === 1;", true],
    ["by who calls the function that gives it", "return peek(kit, id) ? 1 : 0;", 1, { more: "function peek(kit: Kit, id: Id) { return kit.items.get(id); }" }],
  ])("stays a Promise where a name of it is asked whether it is there, and the row may not be: %s", async (_, body, answer, extra) => {
    const source = app(body, extra);
    expect(await runConvex(load(source, "f"), NO_ROW, ROWS)).toMatchObject({ value: [undefined, answer] });
    const { out, said } = migrate(source);
    expect(out).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toContain("asks by its value whether an entry of it is there: a Promise always counts as there, and once synchronous a result with nothing in it does not. Ask `kit.items.has(key)`");
  });
  it.each<[string, string, unknown, Extra?]>([
    ["is asked whether it is there", "return kit.items.get(id) !== undefined;", true],
    ["is asked whether it is there, by its truth", "return kit.items.get(id) ? 1 : 0;", 1],
    ["is asked whether it is there, by an `any`", "return !!(kit as any).items.get(id);", true],
    ["is asked whether it is there, by a name", "const kept = kit.items.get(id); return kept !== undefined;", true],
    ["is counted by its key", "return kit.items.has(id);", true],
    ["is put in the cache again", "const kept = kit.items.get(id); if (kept !== undefined) kit.items.set(id, kept); return kit.items.size;", 1],
    ["is given to who asks whether it is there", "return peek(kit, id) !== undefined;", true, { more: "function peek(kit: Kit, id: Id) { return kit.items.get(id); }" }],
  ])("is its value where it %s", async (_, body, answer, extra) => {
    const source = app(body, extra);
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toMatch(/handler: \(ctx/);
    for (const [args, title] of [[ARGS, "a"], [NO_ROW, undefined]] as const) {
      const was = await runConvex(load(source, "f"), args, ROWS);
      expect(was).toMatchObject({ value: [title, answer] });
      expect(runEmber(load(out, "f"), args, ROWS)).toEqual(was);
    }
  });
  it("is its value where a name of it is asked by its truth, and it is always a row", async () => {
    const more = 'async function sure(ctx: QueryCtx, id: Id): Promise<Item> { const row = (await ctx.db.get(id)) as Item | null; if (!row) throw new Error("no " + id); return row; }';
    const source = app("const kept = kit.items.get(id); return kept ? 1 : 0;", { more }).replaceAll("Promise<Item | null>", "Promise<Item>").replace("ctx.db.get(id) as Promise<Item>;", "sure(ctx, id);");
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    const was = await runConvex(load(source, "f"), ARGS, ROWS);
    expect(was).toMatchObject({ value: ["a", 1] });
    expect(runEmber(load(out, "f"), ARGS, ROWS)).toEqual(was);
  });
});
