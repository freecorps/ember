// `ember migrate convex` (#238, #530): when an `await` may go (src/migrate/awaits.ts). Everything it can reach must be
// synchronous after the conversion, asked again once the rules are done. An `await` left out before a Promise makes
// `if (!(await allowed()))` pass for everyone.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Analysis, forEachDirect } from "../src/migrate/analyze.ts";
import { Awaits } from "../src/migrate/awaits.ts";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { Reach } from "../src/migrate/reach.ts";
import { TMP } from "./helpers.ts";
import { type Files, migrateFiles, see } from "./migrate-oracle.ts";

const HEAD = 'import { query, mutation, action, internalAction, type QueryCtx, type MutationCtx, type ActionCtx } from "./_generated/server";\n';
let seq = 0;
function snippet(text: string): MigrateResult {
  const dir = join(TMP, `migrate-awaits-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), HEAD + text);
  try {
    return migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
const manual = (r: MigrateResult) => r.findings.filter((f) => f.severity === "manual").map((f) => `${f.code} ${f.message}`);

describe("the last check, with a rule that is wrong", () => {
  afterEach(() => void vi.restoreAllMocks());
  const DB = "{ visible: async (ctx: QueryCtx, id: string) => !!(await ctx.db.get(id as never)) }";
  const IO = '{ visible: async (_ctx: QueryCtx, id: string) => (await fetch("https://rules.example/" + id)).ok }';
  const see = (e: string) => `export const see = query({ handler: async (ctx: QueryCtx, { id, kind }: { id: string; kind: "a" | "b" }) => {\n  if (!(await ${e})) return "denied";\n  return "secret";\n} });\n`;

  it("each entry of a record is asked, though the call is taken for the first (#530)", () => {
    // (By their types. Of two objects of one type the checker keeps one: there only `Reach.others`, asked here too, can tell.)
    vi.spyOn(Reach.prototype, "others").mockReturnValue(undefined);
    const other = IO.replace("{ visible", "{ remote: true, visible");
    for (const code of [`const RULES = { a: ${DB}, b: ${other} };\n${see("RULES[kind].visible(ctx, id)")}`, `const A = { ...${DB}, local: true };\nconst B = ${other};\n${see('(kind === "a" ? A : B).visible(ctx, id)')}`]) {
      const r = snippet(code);
      expect(r.outputs["a.ts"]).toContain("query({ handler: async (ctx: QueryCtx");
      expect(r.outputs["a.ts"]).toMatch(/if \(!\(await .*visible\(ctx, id\)\)\) return "denied";/);
      expect(manual(r).join("\n")).toMatch(/async-handler query see stays async because it may still wait on `visible` \(a\.ts:\d\), which stays async/);
    }
  });

  it("whatever the rules say, what waits keeps its await", () => {
    vi.spyOn(Analysis.prototype, "classify").mockReturnValue({ k: "sync" });
    vi.spyOn(Analysis.prototype, "allBlocks").mockReturnValue([]);
    const WAITS: Record<string, string> = {
      fetch: 'await fetch("x")',
      "a runAction": 'await (ctx as any).runAction("x")',
      "a new Promise": "await new Promise((r) => setTimeout(r, 1))",
      "an async function": "await outside(1)",
      "an async function in a conditional": "await (x ? outside(1) : null)",
      "after ??": "await (x ?? outside(1))",
      "in a const": "await held",
      "a Promise.race": "await Promise.race([outside(1)])",
      "an element of a Promise.all": "await Promise.all([ctx.db.get(x), outside(1)])",
      "a mapped function": "await Promise.all([1, 2].map((n) => outside(n)))",
      "a mapped function by name": "await Promise.all([1, 2].map(outside))",
      "a then": "await outside(1).then((n) => n)",
      "a then that waits": "await ctx.db.get(x).then(() => outside(1))",
      "a function of a type": "await typed(1)",
      "of no known type": "await (x as any).load()",
      "WebCrypto": 'await crypto.subtle.digest("SHA-512", new Uint8Array(1))',
    };
    for (const [name, e] of Object.entries(WAITS)) {
      const code = `const outside = async (n: number) => (await fetch("x" + n)).ok;\ndeclare const typed: (n: number) => Promise<number>;\nexport const m = mutation({ handler: async (ctx: MutationCtx, { x }: { x: never }) => {\n  const held = outside(2);\n  const value = ${e};\n  return value;\n} });\n`;
      const out = snippet(code).outputs["a.ts"] ?? HEAD + code;
      expect(out, name).toContain(`const value = ${e};`);
      expect(out, name).toContain("mutation({ handler: async (");
    }
  });
});

// What the original refuses, the converted app refuses: each case is an access check that a service answers with a no,
// in a form where the rules see nothing that waits. The function stays async, with a manual item.
describe("a check that waits is never lost", () => {
  afterEach(() => void vi.restoreAllMocks());
  const DATA = `import { query, type QueryCtx } from "./_generated/server";
import * as svc from "acme-rules";
const local = async (ctx: QueryCtx, id: string): Promise<boolean> => !!(await ctx.db.get(id as never));
const remote = async (id: string): Promise<boolean> => (await fetch(id)).ok;
`;
  const handler = (body: string) => `export const see = query({ handler: async (ctx: QueryCtx, { id, ids, kind }: { id: string; ids: string[]; kind: "a" | "b" }) => {\n  ${body}\n  return "secret";\n} });\n`;
  const unless = (e: string, before = "") => handler(`${before}if (!(${e})) return "denied";`);
  const helper = (body: string, type = "") => `async function check(ctx: QueryCtx, id: string, ids: string[])${type} {\n  if (!(await ctx.db.get(id as never))) return false;\n  ${body}\n}\n${unless("await check(ctx, id, ids)")}`;
  const CASES: Record<string, string | [code: string, more: Files]> = {
    // An array filled after its declaration.
    "an array that is pushed to": handler('const ps: Promise<boolean>[] = [];\n  for (const x of ids) ps.push(remote(x));\n  const ok = await Promise.all(ps);\n  if (!ok.every(Boolean)) return "denied";'),
    "an array written by index": handler('const ps: Promise<boolean>[] = [];\n  ids.forEach((x, i) => {\n    ps[i] = remote(x);\n  });\n  const ok = await Promise.all(ps);\n  if (!ok.every(Boolean)) return "denied";'),
    "an array under another name": handler('const ps: Promise<boolean>[] = [];\n  const list = ps;\n  for (const x of ids) list.push(remote(x));\n  const ok = await Promise.all(ps);\n  if (!ok.every(Boolean)) return "denied";'),
    "an array handed to a function": `function fill(to: Promise<boolean>[], ids: string[]) {\n  for (const x of ids) to.push(remote(x));\n}\n${handler('const ps: Promise<boolean>[] = [];\n  fill(ps, ids);\n  const ok = await Promise.all(ps);\n  if (!ok.every(Boolean)) return "denied";')}`,
    "an array pushed to by apply": handler('const ps: Promise<boolean>[] = [];\n  ps.push.apply(ps, ids.map(remote));\n  const ok = await Promise.all(ps);\n  if (!ok.every(Boolean)) return "denied";'),
    "a part of an array": handler('const ps: Promise<boolean>[] = [];\n  for (const x of ids) ps.push(remote(x));\n  const ok = await Promise.all([...ps]);\n  if (!ok.every(Boolean)) return "denied";'),
    // A returned value of no known type.
    "a returned call of no known type": helper("return svc.allowed(id);"),
    "the same, of an `any`": `const any: any = svc;\n${helper("return any.allowed(id);")}`,
    "the same, declared a Promise of a type": helper("return svc.allowed(id);", ": Promise<boolean>"),
    "the same, cast": helper("return svc.allowed(id) as boolean;"),
    "a returned call that is given the ctx in an object": helper("return svc.check({ ctx, id });"),
    "a returned const": helper("const p = svc.allowed(id);\n  return p;"),
    "a returned variable": helper("let p = null;\n  p = svc.allowed(id);\n  return p;"),
    "a branch of a conditional": helper("return id ? svc.allowed(id) : false;"),
    "after &&": helper("const d = await ctx.db.get(id as never);\n  return d && svc.allowed(id);"),
    "a Promise.all of calls of no known type": handler('const ok = await Promise.all(ids.map((x) => svc.allowed(x)));\n  if (!ok.every(Boolean)) return "denied";'),
    "a then that returns one": unless("await ctx.db.get(id as never).then((d: any) => svc.allowed(d._id))"),
    "a function that returns unknown": helper("return svc.allowed(id);", ": Promise<unknown>"),
    "a function of two steps": `async function first(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return svc.allowed(id);\n}\n${helper("return first(ctx, id);")}`,
    "a function of a JavaScript module": [`import { allowed } from "./rules.js";\n${helper("return allowed(id);")}`, { "rules.js": "/** @returns {any} */\nexport function allowed(id) {\n  return fetch(id).then((r) => r.ok);\n}\n" }],
    // A type that can hold a Promise without saying so.
    "a type parameter": `async function run<T>(ctx: QueryCtx, f: (id: string) => T, id: string) {\n  await ctx.db.get(id as never);\n  return await f(id);\n}\n${unless("await run(ctx, remote, id)")}`,
    "a value of a type parameter": `async function first<T>(ctx: QueryCtx, v: T, id: string) {\n  await ctx.db.get(id as never);\n  return await v;\n}\n${unless("await first(ctx, remote(id), id)")}`,
    "the type {}": `const rule: (id: string) => {} = remote;\n${unless("await rule(id)", "await ctx.db.get(id as never);\n  ")}`,
    "object or boolean": `const rule: (id: string) => object | boolean = remote;\n${unless("await rule(id)", "await ctx.db.get(id as never);\n  ")}`,
    "void": `type Guard = (ctx: QueryCtx, id: string) => void;\nconst GUARDS: Guard[] = [async (_ctx, id) => {\n  if (!(await remote(id))) throw new Error("denied");\n}];\n${handler("await ctx.db.get(id as never);\n  for (const g of GUARDS) await g(ctx, id);")}`,
    "a method that returns void": `interface Guard { assert(id: string): void }\nconst guard: Guard = { assert: async (id) => {\n  if (!(await remote(id))) throw new Error("denied");\n} };\n${handler("await ctx.db.get(id as never);\n  await guard.assert(id);")}`,
    // The elements of a loop that waits, and of a generator.
    "the elements of a `for await`": handler('for await (const ok of [local(ctx, id), remote(id)]) if (!ok) return "denied";'),
    "mapped elements of a `for await`": handler('await ctx.db.get(id as never);\n  for await (const ok of ids.map((x) => remote(x))) if (!ok) return "denied";'),
    "a `yield`": `async function* checks(ctx: QueryCtx, ids: string[]) {\n  for (const x of ids) {\n    await ctx.db.get(x as never);\n    yield remote(x);\n  }\n}\n${handler('for await (const ok of checks(ctx, ids)) if (!ok) return "denied";')}`,
    "a `yield*`": `async function* checks(ctx: QueryCtx) {\n  await ctx.db.get("x" as never);\n  yield* [remote("x")];\n}\n${handler('for await (const ok of checks(ctx)) if (!ok) return "denied";')}`,
    // An object that holds what waits: the `await` of the object goes, the one of the field stays.
    "a field, destructured": `async function rules(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return { ok: remote(id) };\n}\n${unless("await ok", "const { ok } = await rules(ctx, id);\n  ")}`,
    "the same, of no known type": `async function rules(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return { ok: svc.allowed(id) };\n}\n${unless("await ok", "const { ok } = await rules(ctx, id);\n  ")}`,
    "a field of a const of the object": `async function rules(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return { ok: svc.allowed(id) };\n}\n${unless("await held.ok", "const made = await rules(ctx, id);\n  const held = made;\n  ")}`,
    "a field, returned": `async function rules(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return { ok: svc.allowed(id) };\n}\nasync function check(ctx: QueryCtx, id: string) {\n  return (await rules(ctx, id)).ok;\n}\n${unless("await check(ctx, id)")}`,
    "a field read in another file": [`import { rules } from "./rules";\n${unless("await ok", "const { ok } = await rules(ctx, id);\n  ")}`, { "rules.ts": 'import type { QueryCtx } from "./_generated/server";\nimport * as svc from "acme-rules";\nexport async function rules(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return { ok: svc.allowed(id), sure: fetch(id).then((r) => r.ok) };\n}\n' }],
    // A field of what a helper is given: a caller may hand over an object that holds a Promise.
    "a field of an `any` parameter": `async function allowed(ctx: QueryCtx, row: any) {\n  await ctx.db.get(row._id as never);\n  return row.value;\n}\n${unless("await allowed(ctx, { _id: id, value: remote(id) })")}`,
    "a field of a document that a caller made": `type Row = { _id: string; _creationTime: number; value: any };\nasync function allowed(ctx: QueryCtx, row: Row) {\n  await ctx.db.get(row._id as never);\n  return row.value;\n}\n${unless("await allowed(ctx, { _id: id, _creationTime: 0, value: remote(id) })")}`,
    // A ctx of the app's own.
    "a helper given a db of the app's": `async function load(ctx: QueryCtx, id: string) {\n  return await ctx.db.get(id as never);\n}\n${unless("await load({ ...ctx, db: { get: async (x: string) => ((await remote(x)) ? { _id: x } : null) } as never }, id)")}`,
    "the same, held and handed on": `async function load(ctx: QueryCtx, id: string) {\n  return await ctx.db.get(id as never);\n}\nasync function outer(ctx: QueryCtx, id: string) {\n  return await load(ctx, id);\n}\n${unless("await outer(own, id)", "const db = { get: async (x: string) => ((await remote(x)) ? { _id: x } : null) } as never;\n  const own = { ...ctx, db };\n  ")}`,
    "a db given to a helper": `async function load({ db }: { db: QueryCtx["db"] }, id: string) {\n  return await db.get(id as never);\n}\n${unless("await load({ db: { get: async (x: string) => ((await remote(x)) ? { _id: x } : null) } as never }, id)")}`,
    "a `let db` given another": unless("await db.get(id as never)", 'let db = ctx.db;\n  if (kind === "b") db = { get: async (x: string) => ((await remote(x)) ? { _id: x } : null) } as never;\n  '),
    "a db written on the ctx": unless("await ctx.db.get(id as never)", "(ctx as any).db = { get: async (x: string) => ((await remote(x)) ? { _id: x } : null) };\n  "),
  };
  const files = (c: string | [string, Files]): Files => (typeof c === "string" ? { "a.ts": DATA + c } : { "a.ts": DATA + c[0], ...c[1] });
  for (const [name, c] of Object.entries(CASES))
    it(name, async () => {
      const app = files(c);
      expect(await see(app, false)).toBe("denied");
      const r = migrateFiles(app);
      // (A `.then` that stays has nothing to be called on: the query fails, which is a no too.)
      expect(await see({ ...app, ...r.outputs }, true)).toMatch(/^denied$|\.then is not a function$/);
      expect(r.outputs["a.ts"] ?? app["a.ts"]).toContain("export const see = query({ handler: async (");
      expect(manual(r).filter((m) => m.startsWith("async-handler"))).toHaveLength(1);
      expect(r.roots.rootItems, JSON.stringify([manual(r), r.roots])).toBeGreaterThan(0);
    });

  it("without the last check they are lost", async () => {
    const off = vi.spyOn(Awaits.prototype, "check").mockImplementation(function (this: Awaits, fn) {
      forEachDirect(fn, (n) => {
        if (ts.isAwaitExpression(n) || ts.isForOfStatement(n)) this.removable.add(n);
      });
      return undefined;
    });
    const kept: string[] = [];
    for (const [name, c] of Object.entries(CASES)) {
      if (name === "void" || name === "a method that returns void") continue; // (lost as a rejection nobody handles)
      const app = files(c);
      if ((await see({ ...app, ...migrateFiles(app).outputs }, true)) === "denied") kept.push(name);
      off.mockClear(); // (it holds every program it was called with)
    }
    // (The rules of analyze.ts and own-ctx.ts are enough for these.)
    expect(kept).toEqual(["a field, destructured", "the same, of no known type", "a field of a const of the object", "a field read in another file", "a helper given a db of the app's", "the same, held and handed on", "a db given to a helper", "a `let db` given another", "a db written on the ctx"]);
  }, 60_000);

  it("one root for a callee of no known type, however many wait on it", () => {
    const r = migrateFiles({ "a.ts": `${DATA}async function check(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return svc.allowed(id);\n}\n${["a", "b", "c", "d"].map((n) => `export const ${n} = query({ handler: async (ctx: QueryCtx, { id }: { id: string }) => ((await check(ctx, id)) ? 1 : 0) });\n`).join("")}` });
    expect(manual(r)).toHaveLength(4);
    expect(r.roots.roots.filter((x) => x.kind !== "finding").map((x) => [x.kind, x.label, x.blastRadius])).toEqual([["unknown-type", "svc.allowed", 4]]);
  });

  // What is proven converts: the same answer, and nothing left to do.
  const CONVERTS: Record<string, string> = {
    "an array pushed to with what is synchronous": handler('const ps: Promise<boolean>[] = [];\n  for (const x of ids) ps.push(local(ctx, x));\n  ps[2] = local(ctx, id);\n  if (ps.length !== 3) return "denied";\n  const ok = await Promise.all(ps);\n  if (!ok.every(Boolean)) return "denied";'),
    "a field of any value": `async function field(ctx: QueryCtx, id: string) {\n  const row: any = await ctx.db.get(id as never);\n  return row?.open;\n}\n${unless("await field(ctx, id)")}`,
    "the same, destructured, and in rows": `async function field(ctx: QueryCtx, ids: string[]) {\n  const rows = await Promise.all(ids.map((x) => ctx.db.get(x as never) as any));\n  const [first] = rows;\n  const { open } = first;\n  return rows.map((r: any) => r.open).filter(Boolean).length && open;\n}\n${unless("await field(ctx, ids)")}`,
    "a field of a document that every caller read": `type Row = { _id: string; _creationTime: number; open: any };\nasync function allowed(ctx: QueryCtx, row: Row) {\n  await ctx.db.get(row._id as never);\n  return row.open;\n}\n${unless("await allowed(ctx, row as any)", "const row = await ctx.db.get(id as never);\n  ")}`,
    "an argument of any value": `export const see = query({ handler: async (ctx: QueryCtx, args: any) => {\n  const pick = async () => {\n    await ctx.db.get(args.id);\n    return args.id;\n  };\n  if (!(await pick())) return "denied";\n  return "secret";\n} });\n`,
    "JSON.parse": `async function parsed(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return JSON.parse("true");\n}\n${unless("await parsed(ctx, id)")}`,
    "a function of a type parameter, given a value": `async function first<T>(ctx: QueryCtx, v: T, id: string) {\n  await ctx.db.get(id as never);\n  return v;\n}\n${unless("await first(ctx, id, id)")}`,
    "a function that returns nothing": `async function touch(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  console.log(id);\n}\n${handler("await touch(ctx, id);\n  await local(ctx, id).then((x) => console.log(x));")}`,
    "the elements of a `for await`": handler('for await (const ok of ids.map((x) => local(ctx, x))) if (!ok) return "denied";'),
    "a generator": `async function* checks(ctx: QueryCtx, ids: string[]) {\n  for (const x of ids) yield await local(ctx, x);\n  yield* [local(ctx, "x")];\n}\n${handler('for await (const ok of checks(ctx, ids)) if (!ok) return "denied";')}`,
    "a ctx with more in it": unless("await local({ ...ctx, user: id } as QueryCtx, id)"),
    "a ctx with its own db": unless("await local({ ...ctx, db: ctx.db }, id)"),
  };
  for (const [name, code] of Object.entries(CONVERTS))
    it(`converts: ${name}`, async () => {
      const app = files(code);
      expect(await see(app, false)).toBe("secret");
      const r = migrateFiles(app);
      expect(manual(r)).toEqual([]);
      expect(r.outputs["a.ts"]).not.toMatch(/\bawait\b(?!ed)[^;]*ctx/);
      expect(await see({ ...app, ...r.outputs }, true)).toBe("secret");
    });

  it("a returned call that nobody waits on converts: Ember refuses a Promise there", () => {
    const r = migrateFiles(files(handler("if (id) return svc.allowed(id);")));
    expect(manual(r)).toEqual([]);
  });
});

it("without semicolons, a statement does not go on the one before it", async () => {
  const code = `import { query, type QueryCtx } from "./_generated/server"
const local = async (ctx: QueryCtx, id: string): Promise<boolean> => !!(await ctx.db.get(id as never))
export const see = query({ handler: async (ctx: QueryCtx, { id, kind }: { id: string; kind: "a" | "b" }) => {
  const d = await ctx.db.get(id as never)
  await Promise.all([local(ctx, id), local(ctx, id)])
  const x = id
  await (kind === "a" ? local(ctx, x) : local(ctx, id))
  if (!d) return "denied"
  await local(ctx, id)
  return "secret"
} })
`;
  expect(await see({ "a.ts": code }, false)).toBe("secret");
  const r = migrateFiles({ "a.ts": code });
  expect(manual(r)).toEqual([]);
  const out = r.outputs["a.ts"]!;
  expect(out).toContain("\n  ;[local(ctx, id), local(ctx, id)]\n");
  expect(out).toContain('\n  ;(kind === "a" ? local(ctx, x) : local(ctx, id))\n');
  expect(out).toContain("\n  local(ctx, id)\n");
  expect(await see({ "a.ts": out }, true)).toBe("secret");
});
