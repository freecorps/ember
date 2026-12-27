// `ember migrate convex` (#238 item 6) on what hides under a `Promise.all`: helpers that run a function they are given
// (`asyncMap(list, fn)`, the app's own or convex-helpers'), `Array.from(list, fn)`, conditionals, the declared type of an
// array of promises; and the review item for elements that all read and write one row. One case per pattern with its
// before and after, and a negative case for each.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { unchecked } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { query, mutation, type QueryCtx, type MutationCtx } from "./_generated/server";
type Id<T extends string> = string & { __tableName: T };
type Item = { _id: Id<"items">; ownerId: Id<"owners">; n: number };
async function item(ctx: QueryCtx, id: Id<"items">): Promise<Item | null> {
  return await ctx.db.get(id);
}
async function mail(to: string): Promise<string> {
  const r = await fetch("https://mail.test/" + to);
  return await r.text();
}
`;
const EACH = `export async function eachOf<A, B>(xs: Iterable<A>, fn: (a: A, i: number) => Promise<B>): Promise<B[]> {
  const out: Promise<B>[] = [];
  let i = 0;
  for (const x of xs) out.push(fn(x, i++));
  return Promise.all(out);
}
`;
const EACH_SYNC = (name = "eachOf") => `export function ${name}<A, B>(xs: Iterable<A>, fn: (a: A, i: number) => B): B[] {
  const out: B[] = [];
  let i = 0;
  for (const x of xs) out.push(fn(x, i++));
  return out;
}
`;
let seq = 0;
function snippet(files: Record<string, string>) {
  const dir = join(TMP, `migrate-promise-all-${process.pid}-${seq++}`, "convex");
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  return { r, out: (f: string) => unchecked(r.outputs[f] ?? files[f]!), of: (code: string) => r.findings.filter((x) => x.code === code), manual: r.findings.filter((x) => x.severity === "manual").map((x) => `${x.file}:${x.code}`) };
}
const handler = (kind: string, body: string, name = "f") => `export const ${name} = ${kind}(async (ctx, { ids }: { ids: Id<"items">[] }) => {\n${body}\n});\n`;

describe("a helper that runs a function it is given", () => {
  it("given synchronous functions only: it becomes synchronous where it is, its types too", () => {
    const s = snippet({ "util.ts": EACH, "a.ts": `import { eachOf } from "./util";\n${HEAD}${handler("query", "  return await eachOf(ids, async (id) => await item(ctx, id));")}` });
    expect(s.manual).toEqual([]);
    expect(s.out("util.ts")).toContain(EACH_SYNC());
    expect(s.out("a.ts")).toContain("  return eachOf(ids, (id) => item(ctx, id));");
    expect(s.of("sync-helper")[0]!.message).toContain("eachOf became synchronous (every call hands it functions that are)");
  });

  // (The counter in a statement of its own: only a loop that does nothing else is `map`.)
  const APART = EACH.replace("  for (const x of xs) out.push(fn(x, i++));\n", "  for (const x of xs) {\n    out.push(fn(x, i));\n    i += 1;\n  }\n");
  it("with a counter in a statement of its own", () => {
    const s = snippet({ "util.ts": APART, "a.ts": `import { eachOf } from "./util";\n${HEAD}${handler("query", "  return await eachOf(ids, async (id) => await item(ctx, id));")}` });
    expect(s.manual).toEqual([]);
    expect(s.out("util.ts")).toContain("  for (const x of xs) {\n    out.push(fn(x, i));\n    i += 1;\n  }\n  return out;\n");
    expect(s.out("a.ts")).toContain("  return eachOf(ids, (id) => item(ctx, id));");
  });
  it.each([
    ["something else in the loop", APART.replace("    i += 1;\n", "    i += 1;\n    seen.push(i);\n").replace("export", "const seen: number[] = [];\nexport")],
    ["a counter that something else asks", APART.replace("fn(x, i)", "fn(x, i, () => i)").replace("i: number) =>", "i: number, now: () => number) =>")],
  ])("%s: it stays as it is, with an item", (_, util) => {
    const s = snippet({ "util.ts": util, "a.ts": `import { eachOf } from "./util";\n${HEAD}${handler("query", "  return await eachOf(ids, async (id) => await item(ctx, id));")}` });
    expect(s.manual.length).toBeGreaterThan(0);
    expect(s.out("util.ts")).toBe(util);
  });

  it("given real I/O somewhere: that call keeps the original, the others get a synchronous copy", () => {
    const s = snippet({ "util.ts": EACH, "a.ts": `import { eachOf } from "./util";\n${HEAD}${handler("query", "  return await eachOf(ids, (id) => item(ctx, id));")}export const all = async (xs: string[]) => await eachOf(xs, mail);\n` });
    expect(s.manual).toEqual([]);
    expect(s.out("util.ts")).toContain(EACH);
    expect(s.out("util.ts")).toContain(EACH_SYNC("eachOfSync"));
    expect(s.out("a.ts")).toContain("  return eachOfSync(ids, (id) => item(ctx, id));");
    expect(s.out("a.ts")).toContain("await eachOf(xs, mail)");
    expect(s.of("sync-twin")[0]!.message).toContain("eachOf runs a function it is given (`fn: (a: A, i: number) => Promise<B>`), synchronous in some calls and not in others");
  });

  it("through another helper, and one that takes a loader", () => {
    const names = 'async function names(ids: Id<"items">[], get: (id: Id<"items">) => Promise<Item | null>) {\n  const out: number[] = [];\n  for (const id of ids) out.push((await get(id))?.n ?? 0);\n  return out;\n}\nasync function twice<A, B>(xs: A[], fn: (a: A) => Promise<B>) {\n  await eachOf(xs, fn);\n  return await eachOf(xs, fn);\n}\n';
    const s = snippet({ "a.ts": `${HEAD}${EACH}${names}${handler("query", "  await twice(ids, (id) => item(ctx, id));\n  return await names(ids, (id) => item(ctx, id));")}` });
    expect(s.manual).toEqual([]);
    expect(s.out("a.ts")).toContain('function names(ids: Id<"items">[], get: (id: Id<"items">) => Item | null) {');
    expect(s.out("a.ts")).toContain("function twice<A, B>(xs: A[], fn: (a: A) => B) {\n  eachOf(xs, fn);\n  return eachOf(xs, fn);");
  });

  it("negative: a handler that hands it I/O stays as it was, and so does the helper", () => {
    const body = "  return await eachOf(ids, async (id) => await mail(id));";
    const s = snippet({ "a.ts": `${HEAD}${EACH}${handler("mutation", body)}` });
    expect(s.manual).toEqual(["a.ts:async-handler"]);
    expect(s.out("a.ts")).toContain(EACH);
    expect(s.out("a.ts")).toContain(body);
    expect(s.of("async-handler")[0]!.message).toContain("awaits `eachOf`, its callback `f (nested function)` (a.ts:");
  });

  it("negative: a helper with a ctx has no copy: one call with I/O keeps it, and all its callers", () => {
    const each = 'async function rows(ctx: QueryCtx, fn: (d: Item) => Promise<void>) {\n  for (const d of await ctx.db.query("items").collect()) await fn(d);\n}\n';
    const ok = handler("mutation", "  await rows(ctx, async (d) => {\n    await ctx.db.delete(d._id);\n  });");
    const good = snippet({ "a.ts": `${HEAD}${each}${ok}` });
    expect(good.manual).toEqual([]);
    expect(good.out("a.ts")).toContain('function rows(ctx: QueryCtx, fn: (d: Item) => void) {\n  for (const d of ctx.db.query("items").collect()) fn(d);');
    const bad = snippet({ "a.ts": `${HEAD}${each}${ok}${handler("query", "  await rows(ctx, async (d) => {\n    await mail(d._id);\n  });", "g")}` });
    expect(bad.manual).toEqual(["a.ts:async-helper", "a.ts:async-handler", "a.ts:async-handler"]);
    expect(bad.of("async-helper")[0]!.message).toContain("`fn`, which the call at a.ts:");
    expect(bad.out("a.ts")).toContain(each);
  });

  it("negative: a failure caught in one caller, with writes in the callback (d of migrate-held.test.ts)", () => {
    const s = snippet({ "a.ts": `${HEAD}${EACH}${handler("mutation", "  try {\n    await eachOf(ids, (id) => ctx.db.delete(id));\n  } catch {\n    return 0;\n  }")}` });
    expect(s.manual).toEqual(["a.ts:async-handler"]);
    const reads = snippet({ "a.ts": `${HEAD}${EACH}${handler("mutation", "  try {\n    await eachOf(ids, (id) => item(ctx, id));\n  } catch {\n    return 0;\n  }")}` });
    expect(reads.manual).toEqual([]);
  });
});

describe("asyncMap of convex-helpers", () => {
  it("→ Array.from(list, fn), and its import goes with its last use", () => {
    const s = snippet({ "a.ts": `import { asyncMap } from "convex-helpers";\n${HEAD}${handler("query", '  const rows = await ctx.db.query("items").collect();\n  await asyncMap(rows, async (r) => await ctx.db.get(r.ownerId));\n  return await asyncMap(new Set(ids), (id) => item(ctx, id));')}` });
    expect(s.manual).toEqual([]);
    expect(s.out("a.ts")).not.toContain("convex-helpers");
    expect(s.out("a.ts")).toContain("  Array.from(rows, (r) => ctx.db.get(r.ownerId));\n  return Array.from(new Set(ids), (id) => item(ctx, id));");
  });

  it.each([
    ["a local of the same name, given by its name alone", "export function pack(asyncMap: number) { return { asyncMap }; }\n", false],
    ["what another module exports by that name", 'export { asyncMap } from "./other";\n', false],
    ["itself, exported", "export { asyncMap };\n", true],
    ["itself, exported by another name", "export { asyncMap as mapAsync };\n", true],
    ["itself, given by its name alone", "export const helpers = { asyncMap };\n", true],
  ])("its import goes with its last use: beside %s", (_, more, stays) => {
    const s = snippet({ "a.ts": `import { asyncMap } from "convex-helpers";\n${HEAD}${handler("query", "  return await asyncMap(ids, (id) => item(ctx, id));")}${more}`, "other.ts": "export const asyncMap = 1;\n" });
    expect(s.out("a.ts").includes("convex-helpers")).toBe(stays);
    expect(s.out("a.ts")).toContain("  return Array.from(ids, (id) => item(ctx, id));");
  });

  it("→ runAll over Array.from, where a failure of its writes is caught", () => {
    const s = snippet({ "a.ts": `import { asyncMap } from "convex-helpers";\n${HEAD}${handler("mutation", "  try {\n    await asyncMap(ids, (id) => ctx.db.delete(id));\n  } catch {}")}` });
    expect(s.manual).toEqual([]);
    expect(s.out("a.ts")).toContain("    runAll(Array.from(ids, (id) => () => ctx.db.delete(id)));");
    expect(s.out("a.ts")).toContain('import { runAll } from "@freecorps/ember-server";');
    expect(s.out("a.ts")).not.toContain("convex-helpers");
  });

  it("negative: real I/O, a caught failure of writes: it stays, and so do the import and its item", () => {
    for (const body of ["  return await asyncMap(ids, (id) => mail(id));", '  let n = 0;\n  try {\n    await asyncMap(ids, async (id) => {\n      await ctx.db.delete(id);\n      n++;\n    });\n  } catch {}\n  return n;']) {
      const s = snippet({ "a.ts": `import { asyncMap } from "convex-helpers";\n${HEAD}${handler("mutation", body)}` });
      expect(s.manual.sort()).toEqual(["a.ts:async-handler", "a.ts:convex-helpers"]);
      expect(s.out("a.ts")).toContain(body);
      expect(s.out("a.ts")).toContain('import { asyncMap } from "convex-helpers";');
    }
  });
});

describe("other arrays a Promise.all takes", () => {
  it("Array.from(list, fn), a conditional, and a declared type", () => {
    const s = snippet({ "a.ts": `${HEAD}${handler("query", '  const a = await Promise.all(Array.from(new Set(ids), (id) => item(ctx, id)));\n  const b = await Promise.all(ids.length ? ids.map((id) => item(ctx, id)) : []);\n  const ps: Array<Promise<Item | null>> = ids.map((id) => item(ctx, id));\n  const qs: Promise<string | Item | null>[] = [];\n  return [a, b, await Promise.all(ps), await Promise.all(qs)];')}` });
    expect(s.manual).toEqual([]);
    expect(s.out("a.ts")).toContain('  const a = Array.from(new Set(ids), (id) => item(ctx, id));\n  const b = ids.length ? ids.map((id) => item(ctx, id)) : [];\n  const ps: Array<Item | null> = ids.map((id) => item(ctx, id));\n  const qs: (string | Item | null)[] = [];\n  return [a, b, ps, [...qs]];');
  });

  it.each([
    ["Array.from with I/O", "Array.from(ids, (id) => mail(id))"],
    ["one arm of a conditional with I/O", "ids.length ? ids.map((id) => mail(id)) : []"],
    [".concat (a list among its values would be flattened once synchronous)", "ids.map((id) => item(ctx, id)).concat(item(ctx, ids[0]!))"],
    [".filter (a null would be dropped once synchronous, a Promise never)", "ids.map((id) => item(ctx, id)).filter(Boolean)"],
  ])("negative: %s", (_, arg) => {
    const s = snippet({ "a.ts": `${HEAD}${handler("query", `  return await Promise.all(${arg});`)}` });
    expect(s.manual).toEqual(["a.ts:async-handler"]);
    expect(s.out("a.ts")).toContain(`return await Promise.all(${arg});`);
  });
});

describe("elements that all read and write one row", () => {
  const COUNTER = 'async function bump(ctx: MutationCtx, by: number) {\n  const c = (await ctx.db.query("counters").first())!;\n  await ctx.db.patch(c._id as Id<"counters">, { n: c.n + by });\n}\n';
  it.each([
    ["in the callback", '  await Promise.all(\n    ids.map(async (id) => {\n      const c = (await ctx.db.query("counters").first())!;\n      await ctx.db.patch(c._id as Id<"counters">, { n: c.n + id.length });\n    }),\n  );'],
    ["in a helper", "  await Promise.all(ids.map((id) => bump(ctx, id.length)));"],
    ["by asyncMap", "  await eachOf(ids, async (id) => await bump(ctx, id.length));"],
  ])("%s: converts, and is listed for review", (_, body) => {
    const s = snippet({ "a.ts": `${HEAD}${EACH}${COUNTER}${handler("mutation", body)}` });
    expect(s.manual).toEqual([]);
    const f = s.of("parallel-writes");
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe("review");
    expect(f[0]!.message).toContain('`ctx.db.query("counters")` reads `counters`, which `');
    expect(f[0]!.message).toContain("also writes for each item");
  });

  it.each([
    ["the element's own row, of ids that are there once", "  await Promise.all(\n    [...new Set(ids)].map(async (id) => {\n      const d = (await ctx.db.get(id))!;\n      await ctx.db.patch(id, { n: d.n + 1 });\n    }),\n  );"],
    ["a shared row that is only read", '  await Promise.all(\n    ids.map(async (id) => {\n      const c = await ctx.db.query("counters").first();\n      await ctx.db.patch(id, { n: c!.n });\n    }),\n  );'],
    ["in a query", "  await Promise.all(ids.map((id) => item(ctx, id)));"],
  ])("negative: %s: no item", (_, body) => {
    const s = snippet({ "a.ts": `${HEAD}${handler("mutation", body)}` });
    expect(s.manual).toEqual([]);
    expect(s.of("parallel-writes")).toEqual([]);
  });

  it("the element's own row is listed where the caller gives the ids: one may be there twice", () => {
    const s = snippet({ "a.ts": `${HEAD}${handler("mutation", "  await Promise.all(\n    ids.map(async (id) => {\n      const d = (await ctx.db.get(id))!;\n      await ctx.db.patch(id, { n: d.n + 1 });\n    }),\n  );")}` });
    expect(s.manual).toEqual([]);
    expect(s.of("parallel-writes").map((f) => [f.severity, f.message])).toEqual([["review", expect.stringContaining("reads its own row (`ctx.db.get(id)`), and writes it by what it read (`ctx.db.patch(id, { n: d.n + 1 })`), or answers by it: if `ids` has one id twice")]]);
  });

  it("a row found through the element is listed too: two of them may have the same", () => {
    const s = snippet({ "a.ts": `${HEAD}${handler("mutation", '  await Promise.all(\n    ids.map(async (id) => {\n      const d = (await item(ctx, id))!;\n      const o = await ctx.db.query("owners").withIndex("by_item", (q) => q.eq("item", d._id)).first();\n      await ctx.db.patch(o!._id as Id<"owners">, { n: d.n });\n    }),\n  );')}` });
    expect(s.manual).toEqual([]);
    expect(s.of("parallel-writes").map((f) => f.message)).toEqual([expect.stringContaining('`ctx.db.query("owners")` reads `owners`, which `')]);
  });
});
