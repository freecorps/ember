// `ember migrate convex` (#238 item 6): a Promise that is held, cached or given to a caught `Promise.all` converts only in
// a form that is shown to be safe (src/migrate/held.ts, `tells` and `early`), and stays with an item in any other. The forms
// here went through in silence when the rule was the other way around, looking for a known harm: each is one function of
// one app, run as Convex runs it and, converted, as Ember does. Then random ones, of the same parts.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seededRandom } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { mutation, type MutationCtx } from "./_generated/server";
type ItemId = string & { __tableName: "items" };
type Item = { _id: ItemId; _creationTime: number; n: number; to: ItemId };
type Args = { ids: ItemId[]; id: ItemId; on: boolean };
const B = "items:b" as string as ItemId;
async function item(ctx: MutationCtx, id: ItemId): Promise<Item | null> {
  return await ctx.db.get(id);
}
async function sure(ctx: MutationCtx, id: ItemId): Promise<Item> {
  const d = await ctx.db.get(id);
  if (!d) throw new Error("no item");
  return d as Item;
}
async function friend(ctx: MutationCtx, id: ItemId): Promise<Item | null> {
  const d = await ctx.db.get(id);
  return d ? await ctx.db.get(d.to) : null;
}
async function bump(ctx: MutationCtx, id: ItemId): Promise<number> {
  const n = ((await ctx.db.get(id)) as Item | null)?.n ?? 0;
  await ctx.db.patch(id, { n: n + 1 });
  return n + 1;
}
// Each gives a Promise, or nothing.
function orNull(ctx: MutationCtx, k: ItemId | null): Promise<Item | null> | null {
  return k ? item(ctx, k) : null;
}
function orVoid(ctx: MutationCtx, k: ItemId | null): Promise<Item | null> | undefined {
  if (!k) return;
  return item(ctx, k);
}
function orFalse(ctx: MutationCtx, k: ItemId | null): Promise<Item | null> | false {
  if (!k) return false;
  return item(ctx, k);
}
function orKey(ctx: MutationCtx, k: ItemId | null) {
  return k && item(ctx, k);
}
const sessions = (ctx: MutationCtx) => ({ of: (k: ItemId | null) => (k ? item(ctx, k) : null) });
async function eachOf<T, R>(xs: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  return await Promise.all(xs.map((x) => fn(x)));
}
// They keep a load for later, and do not wait for it.
function keep(ctx: MutationCtx, m: Map<ItemId, Promise<unknown>>, k: ItemId) {
  m.set(k, bump(ctx, k));
}
async function keepLater(ctx: MutationCtx, m: Map<ItemId, Promise<unknown>>, k: ItemId) {
  m.set(k, bump(ctx, k));
}
const mk = (l: string[]) => () => void l.push("h");
const mkIn = (l: string[]) => ({ hit: () => void l.push("h") });
const mkOf = (l: string[]) => mkIn(l).hit;
async function reads(ctx: MutationCtx, id: ItemId, l: string[]): Promise<number> {
  await ctx.db.get(id);
  return l.length;
}
class Loads {
  readonly m = new Map<ItemId, Promise<unknown>>();
  go(ctx: MutationCtx, k: ItemId) {
    this.m.set(k, bump(ctx, k));
  }
  get(k: ItemId) {
    return this.m.get(k);
  }
}
`;
const cached = (load: string, type = "Item") => `  const cache = new Map<ItemId, Promise<${type}>>();
  const load = (k: ItemId) => {
    let p = cache.get(k);
    if (!p) {
      p = ${load}(ctx, k);
      cache.set(k, p);
    }
    return p;
  };
`;
const m = (name: string, body: string) => `export const ${name} = mutation({\n  handler: async (ctx: MutationCtx, { ids, id, on }: Args) => {\n${body}\n  },\n});\n`;

const NO = 'return "denied";';
const YES = 'await p;\n  return "secret";';
/** Forms that nothing shows to be safe: each stays, and has an item. */
const STAYS: Record<string, string> = {
  // 1. What a call gives is a Promise, or nothing at all: the test of it is a check of access.
  nullTested: `  const p = orNull(ctx, on ? id : null);\n  if (!p) ${NO}\n  ${YES}`,
  nullCompared: `  const p = orNull(ctx, on ? id : null);\n  if (p === null) ${NO}\n  ${YES}`,
  nullLoose: `  const p = orNull(ctx, on ? id : null);\n  if (p == null) ${NO}\n  ${YES}`,
  nullTernary: `  const p = orNull(ctx, on ? id : null);\n  return p ? [await p, "secret"] : "denied";`,
  nullAnd: `  const p = orNull(ctx, on ? id : null);\n  if (p && ids.length) return [await p, "secret"];\n  ${NO}`,
  nullLet: `  let p = orNull(ctx, on ? id : null);\n  if (!p) ${NO}\n  ${YES}`,
  nullLater: `  let p: Promise<Item | null> | null = null;\n  p = orNull(ctx, on ? id : null);\n  if (!p) ${NO}\n  ${YES}`,
  nullFilled: `  let p: Promise<Item | null> | null = null;\n  p ??= orNull(ctx, on ? id : null);\n  if (!p) ${NO}\n  ${YES}`,
  nullInside: `  let p: Promise<Item | null> | null = null;\n  const get = () => (p ??= orNull(ctx, on ? id : null));\n  await get();\n  if (!p) ${NO}\n  return "secret";`,
  nullNamed: `  const q = orNull(ctx, on ? id : null);\n  const p = q;\n  if (!p) ${NO}\n  ${YES}`,
  voidTested: `  const p = orVoid(ctx, on ? id : null);\n  if (!p) ${NO}\n  ${YES}`,
  voidCompared: `  const p = orVoid(ctx, on ? id : null);\n  if (p === undefined) ${NO}\n  ${YES}`,
  falseTested: `  const p = orFalse(ctx, on ? id : null);\n  if (!p) ${NO}\n  ${YES}`,
  keyTested: `  const p = orKey(ctx, on ? id : null);\n  if (!p) ${NO}\n  ${YES}`,
  methodTested: `  const p = sessions(ctx).of(on ? id : null);\n  if (!p) ${NO}\n  ${YES}`,
  cacheTested: `  const cache = new Map<ItemId, Promise<Item | null> | null>();\n  if (!cache.has(id)) cache.set(id, orNull(ctx, on ? id : null));\n  const p = cache.get(id);\n  if (!p) ${NO}\n  ${YES}`,
  cacheHas: `  const cache = new Map<ItemId, Promise<Item | null>>();\n  const p = orNull(ctx, on ? id : null);\n  if (p) cache.set(id, p);\n  if (!cache.has(id)) ${NO}\n  await cache.get(id);\n  return "secret";`,
  // 2. What is held goes on to the next turn, or to the next call.
  nextTurn: `  const out: unknown[] = [];\n  let p: Promise<Item | null> | undefined;\n  for (const k of ids) {\n    if (p) out.push((await p)?.n ?? null);\n    p = friend(ctx, k);\n    await ctx.db.patch(B, { n: 100 });\n  }\n  return out;`,
  doWhile: `  let i = 0;\n  let p: Promise<Item | null> | undefined;\n  const out: unknown[] = [];\n  do {\n    if (p) out.push((await p)?.n ?? null);\n    p = friend(ctx, ids[i] ?? id);\n    await ctx.db.patch(B, { n: i });\n  } while (++i < 3);\n  return out;`,
  gate: `  let gate: Promise<Item | null> | null = null;\n  for (const k of ids) {\n    if (gate && !(await gate)) return "denied";\n    gate = friend(ctx, k);\n    await ctx.db.patch(B, { to: "items:none" as ItemId });\n  }\n  return "ok";`,
  nextCall: `  let last: Promise<Item | null> | undefined;\n  const step = async (k: ItemId) => {\n    const n = last ? (await last)?.n : null;\n    last = friend(ctx, k);\n    await ctx.db.patch(B, { n: 7 });\n    return n;\n  };\n  const out: unknown[] = [];\n  for (const k of ids) out.push(await step(k));\n  return out;`,
  // 3. A load that nobody waits for where it is started, and that another waits for in a \`try\`.
  floats: `${cached("sure")}  for (const k of ids) void load(k);\n  try {\n    await Promise.all(ids.map(load));\n  } catch {\n    return "caught";\n  }\n  return "all";`,
  floatsEach: `${cached("sure")}  ids.forEach((k) => {\n    load(k);\n  });\n  try {\n    await load(id);\n  } catch {\n    return "caught";\n  }\n  return "all";`,
  // 4. An element that fails before it is a Promise: the ones after it never start.
  parses: '  try {\n    await Promise.all(ids.map((k) => ctx.db.insert("logs", { v: JSON.parse(k === id ? "{" : "1") })));\n  } catch {\n    return "caught";\n  }\n  return "all";',
  missing: '  const names: Record<string, string> = { "items:a": "a" };\n  try {\n    await Promise.all(ids.map((k) => ctx.db.insert("logs", { v: names[k]!.length })));\n  } catch {\n    return "caught";\n  }\n  return "all";',
  decodes: '  try {\n    await Promise.all(ids.map((k) => ctx.db.insert("logs", { v: decodeURIComponent(k === id ? "%" : k) })));\n  } catch {\n    return "caught";\n  }\n  return "all";',
  url: '  try {\n    await Promise.all(ids.map((k) => ctx.db.insert("logs", { v: new URL(k === id ? "" : "https://a.test").host })));\n  } catch {\n    return "caught";\n  }\n  return "all";',
  listed: '  try {\n    await Promise.all([ctx.db.insert("logs", { v: 1 }), ctx.db.insert("logs", { v: JSON.parse(on ? "{" : "1") }), ctx.db.insert("logs", { v: 3 })]);\n  } catch {\n    return "caught";\n  }\n  return "all";',
  unpacked: '  const pairs = ids.map((k) => (k === id ? null : { k })) as Array<{ k: ItemId }>;\n  try {\n    await Promise.all(pairs.map(({ k }) => ctx.db.insert("logs", { v: k })));\n  } catch {\n    return "caught";\n  }\n  return "all";',
  // 6. What a class keeps goes on after the call that started it.
  dropped: "  const l = new Loads();\n  l.go(ctx, B);\n  const d = (await ctx.db.get(B)) as Item | null;\n  return d?.n;",
  // The same, by a function that fills a cache that stays one of Promises (`Object.entries` of it is not followed).
  leftByIt: "  const m = new Map<ItemId, Promise<unknown>>();\n  const go = (k: ItemId) => {\n    m.set(k, bump(ctx, k));\n  };\n  go(B);\n  const d = (await ctx.db.get(B)) as Item | null;\n  return [d?.n, Object.entries(m).length];",
  leftByAsync: "  const m = new Map<ItemId, Promise<unknown>>();\n  const go = async (k: ItemId) => {\n    m.set(k, bump(ctx, k));\n  };\n  void go(B);\n  const d = (await ctx.db.get(B)) as Item | null;\n  return [d?.n, Object.entries(m).length];",
  leftByHelper: "  const m = new Map<ItemId, Promise<unknown>>();\n  keep(ctx, m, B);\n  const d = (await ctx.db.get(B)) as Item | null;\n  return [d?.n, Object.entries(m).length];",
  leftByAsyncHelper: "  const m = new Map<ItemId, Promise<unknown>>();\n  void keepLater(ctx, m, B);\n  const d = (await ctx.db.get(B)) as Item | null;\n  return [d?.n, Object.entries(m).length];",
  // 7. A function that gives what it just kept.
  givenAssigned: '  let p: Promise<Item | null> | undefined;\n  const get = () => (p ??= item(ctx, id));\n  if (!get()) return "none";\n  await get();\n  return "some";',
  givenSet: '  let p: Promise<Item | null> | undefined;\n  const get = () => (p = item(ctx, id));\n  if (!get()) return "none";\n  await p;\n  return "some";',
  // 10. What a function changes that another one made.
  made: "  const log: string[] = [];\n  const hit = mk(log);\n  const go = async () => {\n    hit();\n    return 1;\n  };\n  return await Promise.all([reads(ctx, id, log), go()]);",
  madeIn: "  const log: string[] = [];\n  const { hit } = mkIn(log);\n  const go = async () => {\n    hit();\n    return 1;\n  };\n  return await Promise.all([reads(ctx, id, log), go()]);",
  madeOf: "  const log: string[] = [];\n  const hit = mkOf(log);\n  const go = async () => {\n    hit();\n    return 1;\n  };\n  return await Promise.all([reads(ctx, id, log), go()]);",
  // A mark: who finds it does not wait for the load.
  marked: "  const seen = new Map<ItemId, Promise<void>>();\n  const walk = async (k: ItemId): Promise<void> => {\n    const d = (await ctx.db.get(k)) as Item | null;\n    if (d && !seen.has(d.to)) {\n      const next = walk(d.to);\n      seen.set(d.to, next);\n      await next;\n    }\n  };\n  await walk(id);\n  return seen.size;",
  slotDropped: "  let p: Promise<Item | null> | undefined;\n  const get = () => (p ??= friend(ctx, id));\n  void get();\n  await ctx.db.patch(B, { n: 50 });\n  return await get();",
};
/** The same parts, in a form that is shown to be safe: each converts. */
const CONVERTS: Record<string, string> = {
  cacheOf: `${cached("item", "Item | null")}  return await Promise.all(ids.map((k) => load(k)));`,
  cacheOne: `${cached("friend", "Item | null")}  const d = await load(id);\n  const e = await load(B);\n  return [d, e, await load(id)];`,
  slot: "  let p: Promise<Item | null> | undefined;\n  const get = () => (p ??= item(ctx, id));\n  return [await get(), await get()];",
  slotRead: "  let p: Promise<Item | null> | undefined;\n  const get = () => (p ??= item(ctx, id));\n  await get();\n  await ctx.db.patch(B, { n: 50 });\n  return await get();",
  caught: '  try {\n    await Promise.all(ids.map((k) => ctx.db.delete(k)));\n  } catch {\n    return "caught";\n  }\n  return "all";',
  caughtAsync: '  try {\n    await Promise.all(ids.map(async (k) => ctx.db.insert("logs", { v: JSON.parse(k === id ? "{" : "1") })));\n  } catch {\n    return "caught";\n  }\n  return "all";',
};

const ROWS = { items: [{ _id: "items:a", _creationTime: 1, n: 1, to: "items:b" }, { _id: "items:b", _creationTime: 2, n: 1, to: "items:a" }, { _id: "items:c", _creationTime: 3, n: 5, to: "items:b" }], logs: [] };
const ARGS = [["items:a", "items:b"], ["items:c", "items:a", "items:b"], ["items:a", "items:x", "items:b"], []].flatMap((ids) => ["items:b", "items:x"].flatMap((id) => [true, false].map((on) => ({ ids, id, on }))));

let seq = 0;
function convert(text: string): MigrateResult {
  const dir = join(TMP, `migrate-held-forms-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), text);
  try {
    return migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
/** What each function of an app became: it "stays" and an item names it, it "converts" and answers the same, or it is wrong. */
async function outcomes(fns: Record<string, string>): Promise<Record<string, string>> {
  const text = `${HEAD}${Object.entries(fns).map(([name, body]) => m(name, body)).join("")}`;
  const r = convert(text);
  const out = r.outputs["a.ts"] ?? text;
  const is: Record<string, string> = {};
  for (const name of Object.keys(fns)) {
    if (new RegExp(`export const ${name} = mutation\\(\\{\\s*handler: async`).test(out)) {
      is[name] = r.findings.some((x) => x.severity === "manual" && x.message.includes(`mutation ${name} stays async`)) ? "stays" : "stays, and has no item";
      continue;
    }
    is[name] = "converts";
    for (const args of ARGS) {
      const was = await runConvex(load(text, name), args, ROWS);
      const now = runEmber(load(out, name), args, ROWS);
      // (An item that says to look: the order in which the elements of one list write is another.)
      if (JSON.stringify(now) !== JSON.stringify(was)) is[name] = r.findings.some((x) => (x.message.startsWith(`${name}:`) || (name === "handed" && x.message.startsWith("eachOf: "))) && x.code === "parallel-writes") ? "converts, to read" : `answers ${JSON.stringify(now).slice(0, 120)} for ${JSON.stringify(was).slice(0, 120)}`;
    }
  }
  return is;
}

it("a form that nothing shows to be safe stays, with an item", async () => {
  expect(await outcomes(STAYS)).toEqual(Object.fromEntries(Object.keys(STAYS).map((k) => [k, "stays"])));
});
it("a form that is shown to be safe converts, and answers the same", async () => {
  expect(await outcomes(CONVERTS)).toEqual(Object.fromEntries(Object.keys(CONVERTS).map((k) => [k, "converts"])));
});
it("the items of a list that is given to a helper share a row: to read", async () => {
  const is = await outcomes({ handed: "  return await eachOf(ids, (k) => bump(ctx, k ? B : k));", plain: "  return await Promise.all(ids.map((k) => bump(ctx, k ? B : k)));" });
  expect(is).toEqual({ handed: "converts, to read", plain: "converts, to read" });
});

// Random ones: what starts a load, what holds it, what is asked or done before it is awaited, and where the error goes.
const SEED = Number(process.env.EMBER_TEST_SEED ?? 1);
it("random forms: the same answer, or an item", async () => {
  const random = seededRandom(SEED);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
  const fns: Record<string, string> = {};
  for (let i = 0; i < 90; i++) {
    const key = pick(["id", "B", "ids[0] ?? id"]);
    const ask = pick([`item(ctx, ${key})`, `sure(ctx, ${key})`, `friend(ctx, ${key})`, `bump(ctx, ${key})`, `orNull(ctx, on ? ${key} : null)`, `orVoid(ctx, on ? ${key} : null)`, `sessions(ctx).of(on ? ${key} : null)`]);
    const act = pick(["", "", "  await ctx.db.patch(B, { n: 50 });\n", '  await ctx.db.insert("logs", { v: 1 });\n', "  await bump(ctx, B);\n"]);
    const test = pick(["", '  if (!p) return "none";\n', '  if (p === undefined) return "none";\n', '  if (p == null) return "none";\n']);
    const wait = pick(["  return await p;", '  try {\n    return await p;\n  } catch {\n    return "caught";\n  }', "  const d = await p;\n  return [d, (await ctx.db.get(B)) as Item | null];"]);
    const loop = (body: string) => `  const out: unknown[] = [];\n  for (const k of ids) {\n${body}  }\n  return out;`;
    fns[`f${i}`] = pick([
      () => `  const p = ${ask};\n${act}${test}${wait}`,
      () => `  let p: Promise<unknown> | null | undefined;\n  p ??= ${ask};\n${act}${test}${wait}`,
      () => `  let p: Promise<unknown> | null | undefined;\n  const get = () => (p ??= ${ask});\n${pick(["", "  void get();\n", "  await get();\n", '  if (!get()) return "none";\n'])}${act}${test}${wait.replace("await p", "await get()")}`,
      () => `  const cache = new Map<ItemId, Promise<unknown> | null | undefined>();\n  if (!cache.has(id)) cache.set(id, ${ask});\n${act}  const p = cache.get(id);\n${test}${wait}`,
      () => `${cached(pick(["item", "sure", "friend", "bump"]), "unknown")}${pick(["", "  void load(id);\n", "  for (const k of ids) void load(k);\n", "  await load(id);\n", '  try {\n    await load(id);\n  } catch {}\n'])}${act}  const p = load(id);\n${test}${wait}`,
      () => `${cached(pick(["item", "sure", "friend", "bump"]), "unknown")}${loop(`    ${pick(["out.push(await load(k));", "try {\n      out.push(await load(k));\n    } catch {\n      out.push(cache.size);\n    }", "void load(k);\n    out.push(await load(id));"])}\n  ${act}`)}`,
      () => `  const m = new Map<ItemId, Promise<unknown>>();\n  const go = ${pick(["", "async "])}(k: ItemId) => {\n    m.set(k, ${pick(["item", "sure", "friend", "bump"])}(ctx, k));\n  };\n  ${pick(["void go(id);", "go(B);", "await go(B);"])}\n${act}  const d = (await ctx.db.get(B)) as Item | null;\n  return [d?.n, ${pick(["m.size", "m.has(id)", "Object.entries(m).length", "(await m.get(B)) ?? null"])}];`,
      () => `  let p: Promise<unknown> | null | undefined;\n${loop(`    if (p) out.push(await p);\n    p = ${ask.replaceAll(key, "k")};\n  ${act}`)}`,
      () => {
        const v = pick(["1", 'JSON.parse(k === id ? "{" : "1")', "k.length", '({ "items:a": "a" } as Record<string, string>)[k]!.length', "ids.indexOf(k)", "decodeURIComponent(k === id ? \"%\" : k)"]);
        return `  try {\n    await Promise.all(ids.map(${pick(["", "async "])}(k) => ${pick([`ctx.db.insert("logs", { v: ${v} })`, "ctx.db.delete(k)", "bump(ctx, k)"])}));\n  } catch {\n    return "caught";\n  }\n${act}  return "all";`;
      },
    ])();
  }
  const is = await outcomes(fns);
  expect(Object.fromEntries(Object.entries(is).filter(([, x]) => !/^(stays|converts|converts, to read)$/.test(x)).map(([k, x]) => [fns[k], x])), `seed ${SEED}`).toEqual({});
  // It is not that every one is refused.
  expect(Object.values(is).filter((x) => x === "converts").length).toBeGreaterThan(5);
}, 240_000);
