// `ember migrate convex` (#238, #530): when an `await` may go (src/migrate/awaits.ts): where nothing can wait, or where
// the value is checked when it runs. An `await` left out before a Promise makes `if (!(await allowed()))` pass for everyone.
import ts from "typescript";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Analysis } from "../src/migrate/analyze.ts";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";
import { type Files, migrateFiles, onConvex, onEmber } from "./migrate-oracle.ts";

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

describe("with rules that are wrong", () => {
  afterEach(() => void vi.restoreAllMocks());
  it("what waits is checked", () => {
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
      "a function of a type": "await typed(1)",
      "of no known type": "await (x as any).load()",
    };
    for (const [name, e] of Object.entries(WAITS)) {
      const code = `declare const typed: (n: number) => Promise<number>;\nexport const m = mutation({ handler: async (ctx: MutationCtx, { x, outside }: { x: never; outside: any }) => {\n  const held = outside(2);\n  const value = ${e};\n  return value;\n} });\n`;
      expect(snippet(code).outputs["a.ts"], name).toMatch(/const value = syncValues?\(/);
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
  const FIRST = "async function first<T>(ctx: QueryCtx, v: T, id: string) {\n  await ctx.db.get(id as never);\n  return v;\n}\n";
  /** The app's own guarded reader, and what reads through it. */
  const WRAP = 'const wrap = (db: QueryCtx["db"]) => ({ ...db, get: async (x: string) => ((await fetch(x)).ok ? { _id: x } : null) }) as unknown as QueryCtx["db"];\n';
  const LOAD_DB = 'async function load(db: QueryCtx["db"], id: string) {\n  return !!(await db.get(id as never));\n}\n';
  const LOAD = "async function load(ctx: QueryCtx, id: string) {\n  return !!(await ctx.db.get(id as never));\n}\n";
  const all = (fill: string, of = "Promise<boolean>") => handler(`const ps: ${of}[] = [];\n  ${fill}\n  const ok = await Promise.all(ps);\n  if (!ok.every(Boolean)) return "denied";`);
  const RULES = "const A = { visible: async (ctx: QueryCtx, id: string): Promise<boolean> => !!(await ctx.db.get(id as never)) };\nconst IO = { visible: async (_ctx: unknown, id: string): Promise<boolean> => await remote(id) };\n";
  const INSTALL = "function install(t: any, o: any) {\n  Object.assign(t, o);\n}\n";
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
    "a `yield*`": `async function* checks(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  yield* [remote(id)];\n}\n${handler('for await (const ok of checks(ctx, id)) if (!ok) return "denied";')}`,
    "what a generator returns": `async function* checks(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  yield 1;\n  return remote(id);\n}\nasync function* all(ctx: QueryCtx, id: string) {\n  const ok = yield* checks(ctx, id);\n  yield ok ? 1 : 0;\n}\n${handler('for await (const ok of all(ctx, id)) if (!ok) return "denied";')}`,
    "what a generator returns, of no known type": `async function* checks(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  yield 1;\n  return svc.allowed(id);\n}\nasync function* all(ctx: QueryCtx, id: string) {\n  const ok = yield* checks(ctx, id);\n  yield ok ? 1 : 0;\n}\n${handler('for await (const ok of all(ctx, id)) if (!ok) return "denied";')}`,
    "what a generator returns, of a type that does not say": `async function* checks(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  yield 1;\n  return svc.allowed(id) as unknown;\n}\nasync function* all(ctx: QueryCtx, id: string) {\n  const ok = yield* checks(ctx, id);\n  yield ok ? 1 : 0;\n}\n${handler('for await (const ok of all(ctx, id)) if (!ok) return "denied";')}`,
    "what a synchronous generator returns": `function* checks(ctx: QueryCtx, id: string) {\n  yield 1;\n  return svc.allowed(id);\n}\nasync function* all(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  const ok = yield* checks(ctx, id);\n  yield ok ? 1 : 0;\n}\n${handler('for await (const ok of all(ctx, id)) if (!ok) return "denied";')}`,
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
    // The second review of #534, by its numbers.
    "N1: a returned type parameter": `const withUser = async <T,>(ctx: QueryCtx, fn: (user: string) => T, id: string) => {\n  const u = await ctx.db.get(id as never);\n  return fn(String(u));\n};\n${unless("await withUser(ctx, async () => await remote(id), id)")}`,
    "N1: the same, given as a value": `async function settle<T>(ctx: QueryCtx, x: T, id: string) {\n  await ctx.db.get(id as never);\n  return x;\n}\n${unless("await settle(ctx, remote(id), id)")}`,
    "N1: a field of what is given": `async function pick<T>(ctx: QueryCtx, o: { v: T }, id: string) {\n  await ctx.db.get(id as never);\n  return o.v;\n}\n${unless("await pick(ctx, { v: remote(id) }, id)")}`,
    "N1: a class of a type parameter": `class Box<T> {\n  constructor(readonly v: T) {}\n  async get(ctx: QueryCtx, id: string) {\n    await ctx.db.get(id as never);\n    return this.v;\n  }\n}\n${unless("await new Box(remote(id)).get(ctx, id)")}`,
    "a `.finally()` on what may stay a Promise": unless("await svc.allowed(id).finally(() => {})"),
    "a `.finally()` after a `.then()`": unless("await svc.allowed(id).then((x) => x).finally(() => {})"),
    "a `.finally()` on a name": handler('const p = svc.allowed(id);\n  if (!(await p.finally(() => {}))) return "denied";'),
    "N2: two calls in a conditional": `${FIRST}${unless('await (kind === "a" ? first(ctx, "x", id) : first(ctx, svc.allowed(id), id))')}`,
    "N2: two calls in a Promise.all": `${FIRST}${unless('(await Promise.all([first(ctx, "x", id), first(ctx, svc.allowed(id), id)]))[1]')}`,
    "N2: a call through another function": `${FIRST}async function outer<T>(ctx: QueryCtx, v: T, id: string) {\n  return await first(ctx, v, id);\n}\n${unless("await first(ctx, svc.allowed(id), id)", 'await outer(ctx, "x", id);\n  ')}`,
    "N3: a record written later": helper("const by: Record<string, any> = {};\n  for (const x of ids) by[x] = svc.allowed(x);\n  return by[id];"),
    "N3: a field of an `any` written later": helper("const st: any = {};\n  st.ok = svc.allowed(id);\n  return st.ok;"),
    "N3: an optional field written later": helper("const st: { ok?: any } = {};\n  st.ok = svc.allowed(id);\n  return st.ok;"),
    "N3: a field written on a row": helper("const row: any = await ctx.db.get(id as never);\n  row.ok = svc.allowed(id);\n  return row.ok;"),
    "N3: a field written on the rows of a loop": helper("const rows: any[] = await Promise.all(ids.map((x) => ctx.db.get(x as never) as any));\n  for (const r of rows) r.ok = svc.allowed(r._id);\n  return rows[0].ok;"),
    "N3: a field written on a parameter": `async function mark(ctx: QueryCtx, row: any) {\n  await ctx.db.get(row._id as never);\n  row.ok = svc.allowed(row._id);\n  return row.ok;\n}\n${unless("await mark(ctx, row)", "const row = await ctx.db.get(id as never);\n  ")}`,
    "N3: a field written by the caller": `async function read(ctx: QueryCtx, row: any) {\n  await ctx.db.get(row._id as never);\n  return row.ok;\n}\n${unless("await read(ctx, row)", "const row: any = await ctx.db.get(id as never);\n  row.ok = svc.allowed(id);\n  ")}`,
    "N3: Object.assign": helper("const st: any = {};\n  Object.assign(st, { ok: svc.allowed(id) });\n  return st.ok;"),
    "N3: an element of an array pushed to": helper("const out: any[] = [];\n  out.push(svc.allowed(id));\n  return out[0];"),
    "N3: an object made of the arguments, then written": helper("const o: any = { ...{ id } };\n  o.ok = svc.allowed(o.id);\n  return o.ok;"),
    "N4: a db through a function of the app": `${WRAP}${LOAD_DB}${unless("await load(wrap(ctx.db), id)")}`,
    "N4: a db held in a const": `${WRAP}${LOAD_DB}${unless("await load(guardedDb, id)", "const guardedDb = wrap(ctx.db);\n  ")}`,
    "N4: the db of a ctx of the app's": `${WRAP}${LOAD_DB}${unless("await load(own.db, id)", "const own = { ...ctx, db: wrap(ctx.db) };\n  ")}`,
    "N4: a `let` ctx given another": `${WRAP}${LOAD}${unless("await load(c, id)", "let c = ctx;\n  c = { ...ctx, db: wrap(ctx.db) };\n  ")}`,
    "N4: a ctx from a default import": [`import guard from "./guard";\n${LOAD}${unless("await load(guard(ctx), id)")}`, { "guard.ts": `import type { QueryCtx } from "./_generated/server";\n${WRAP}export default function guard(ctx: QueryCtx): QueryCtx {\n  return { ...ctx, db: wrap(ctx.db) };\n}\n` }],
    "N4: a ctx from a method": `${WRAP}const guards = { guard: (ctx: QueryCtx): QueryCtx => ({ ...ctx, db: wrap(ctx.db) }) };\n${LOAD}${unless("await load(guards.guard(ctx), id)")}`,
    "N4: Object.assign of a ctx": `${WRAP}${LOAD}${unless("await load(Object.assign({}, ctx, { db: wrap(ctx.db) }) as QueryCtx, id)")}`,
    "N4: Object.assign on the ctx": `${WRAP}${LOAD}${unless("await load(ctx, id)", "Object.assign(ctx, { db: wrap(ctx.db) });\n  ")}`,
    "N4: Object.create": `${WRAP}${LOAD}${unless("await load(Object.create(ctx, { db: { value: wrap(ctx.db) } }) as QueryCtx, id)")}`,
    "N4: a method written on the db": `${LOAD}${unless("await load(ctx, id)", "ctx.db.get = (async (x: string) => ((await remote(x)) ? { _id: x } : null)) as never;\n  ")}`,
    "N4: an instance used as the ctx": `${WRAP}class Guarded {\n  db: QueryCtx["db"];\n  constructor(ctx: QueryCtx) {\n    this.db = wrap(ctx.db);\n  }\n}\n${LOAD}${unless("await load(new Guarded(ctx) as unknown as QueryCtx, id)")}`,
    "N4: a ctx held in an array": `${WRAP}${LOAD}${unless("await load(all[0]!, id)", "const all: QueryCtx[] = [{ ...ctx, db: wrap(ctx.db) }];\n  ")}`,
    "N4: a db written on a ctx held in an object": `${WRAP}${LOAD}${unless("await load(ctx, id)", "const box: any = { ctx };\n  box.ctx.db = wrap(ctx.db);\n  ")}`,
    "N5: an array handed on by its shorthand": `function fill({ ps, ids }: { ps: Promise<boolean>[]; ids: string[] }) {\n  for (const x of ids) ps.push(remote(x));\n}\n${all("fill({ ps, ids });")}`,
    "N5: an array in an object": all("const st = { ps };\n  for (const x of ids) st.ps.push(remote(x));"),
    "N5: a variable written by a destructuring": helper("let p: any = null;\n  ({ p } = { p: svc.allowed(id) });\n  return p;"),
    "N5: an `any[]` handed to a function": `function fill(ps: any[], ids: string[]) {\n  for (const x of ids) ps.push(svc.allowed(x));\n}\n${all("fill(ps, ids);", "any")}`,
    "N5: an `any[]` under another name": all("const to = ps;\n  for (const x of ids) to.push(svc.allowed(x));", "any"),
    "N5: an `any[]` written by a callback": all("ps.push(1);\n  ps.forEach((_x, i, to) => {\n    to[i] = svc.allowed(id);\n  });", "any"),
    "N5: a method by its name in quotes": all('for (const x of ids) ps["push"](remote(x));'),
    "N6: a method put by a default import": [`import put from "./install";\n${RULES}put(A, IO);\n${unless("await A.visible(ctx, id)")}`, { "install.ts": "export default function install(t: any, o: any) {\n  Object.assign(t, o);\n}\n" }],
    "N6: by a function under another name": `${RULES}${INSTALL}const put = install;\nput(A, IO);\n${unless("await A.visible(ctx, id)")}`,
    "N6: by a function given an object": `${RULES}function install({ t, o }: { t: any; o: any }) {\n  Object.assign(t, o);\n}\ninstall({ t: A, o: IO });\n${unless("await A.visible(ctx, id)")}`,
    "N6: by call": `${RULES}${INSTALL}install.call(null, A, IO);\n${unless("await A.visible(ctx, id)")}`,
    "N6: in a list, by forEach": `${RULES}[A].forEach((t: any) => Object.assign(t, IO));\n${unless("await A.visible(ctx, id)")}`,
    "N6: in a list, by a loop": `${RULES}for (const t of [A] as any[]) Object.assign(t, IO);\n${unless("await A.visible(ctx, id)")}`,
    "M6: a type every object fits": `const f: (id: string) => Record<string, any> = async (id) => ({ ok: await remote(id) });\nasync function check(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  const r = await f(id);\n  return r.ok !== false && !!r.ok;\n}\n${unless("await check(ctx, id)")}`,
    "M6: a type every value fits": `interface Shown { toString(): string }\nconst f: (id: string) => Shown = async (id) => (await remote(id)) || "";\nasync function check(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return !!(await f(id));\n}\n${unless("await check(ctx, id)")}`,
    "a Set by its type only": `async function check(ctx: QueryCtx, allowed: Set<string>, id: string) {\n  await ctx.db.get(id as never);\n  return await allowed.has(id);\n}\n${unless("await check(ctx, { has: remote } as never, id)")}`,
    "M7: an object of a package under the type of another": [`import { made } from "made-rules";\n${RULES}async function check(ctx: QueryCtx, rule: typeof A, id: string) {\n  return await rule.visible(ctx, id);\n}\n${unless("await check(ctx, made as never, id)")}`, { "made.d.ts": 'declare module "made-rules" {\n  export const made: { visible(ctx: unknown, id: string): Promise<boolean> };\n}\n' }],
  };
  /** Those that stay asynchronous, with an item: what waits is seen. */
  const OPEN = new Set<string>([
    "a `.finally()` on what may stay a Promise",
    "a `.finally()` after a `.then()`",
    "a `.finally()` on a name",
    "an array that is pushed to",
    "an array written by index",
    // (What may add to an array where the analysis does not look: `Analysis.arrayUse`.)
    "an array under another name",
    "an array handed to a function",
    "an array pushed to by apply",
    "N5: an array handed on by its shorthand",
    "N5: an array in an object",
    "N5: an `any[]` handed to a function",
    "N5: an `any[]` under another name",
    "N5: an `any[]` written by a callback",
    "N5: a method by its name in quotes",
    "a part of an array",
    "what a generator returns",
    "what a generator returns, of no known type",
    "what a generator returns, of a type that does not say",
    "what a synchronous generator returns",
    "a returned call of no known type",
    "the same, of an `any`",
    "the same, declared a Promise of a type",
    "the same, cast",
    "a returned call that is given the ctx in an object",
    "a returned const",
    "a branch of a conditional",
    "after &&",
    "a Promise.all of calls of no known type",
    "a function that returns unknown",
    "a function of two steps",
    "the elements of a `for await`",
    "mapped elements of a `for await`",
    "a `yield`",
    "a `yield*`",
    "a field, destructured",
    "the same, of no known type",
    "a field of a const of the object",
    "a field read in another file",
    // (`Object.assign` gives them to whatever calls the other.)
    "N6: a method put by a default import",
    "N6: by a function under another name",
    "N6: by a function given an object",
    "N6: by call",
    "N6: in a list, by forEach",
    "N6: in a list, by a loop",
    "M6: a type every object fits",
    "M6: a type every value fits",
    // (The rules on held Promises see these: the values of a `let`, the function behind a const object.)
    "a returned variable",
    "a method that returns void",
  ]);
  const files = (c: string | [string, Files]): Files => (typeof c === "string" ? { "a.ts": DATA + c } : { "a.ts": DATA + c[0], ...c[1] });
  for (const [name, c] of Object.entries(CASES))
    it(name, async () => {
      const app = files(c);
      expect(await onConvex(app)).toBe("denied");
      const r = migrateFiles(app);
      const got = await onEmber({ ...app, ...r.outputs });
      const kind = manual(r).some((m) => m.startsWith("async-handler")) ? "open" : r.findings.some((f) => f.code === "sync-value") ? "checked" : "lost";
      if (process.env.KIND) (await import("node:fs")).appendFileSync(process.env.KIND, `${JSON.stringify([name, got, kind])}\n`);
      expect(got).toMatch(/^(denied|AsyncHandler)$/);
      expect(kind).toBe(OPEN.has(name) ? "open" : "checked");
    });

  // `local(...)` gives its value now, which has no `.then`: the call would throw, in code that may swallow it. In a function
  // that stays async it is called in one that gives a Promise (test/migrate-started.test.ts runs what it answers).
  const THEN: Record<string, string> = {
    "in a try": handler('try {\n    if (!(await local(ctx, id).then(() => remote(id)))) return "denied";\n  } catch {}'),
    "under Promise.allSettled": handler('let ok = true;\n  await Promise.allSettled(ids.map(async (x) => {\n    if (!(await local(ctx, x).then(() => remote(x)))) ok = false;\n  }));\n  if (!ok) return "denied";'),
    "in a helper that says yes on an error": `async function check(ctx: QueryCtx, id: string) {\n  try {\n    return await local(ctx, id).then(() => remote(id));\n  } catch {\n    return true;\n  }\n}\n${unless("await check(ctx, id)")}`,
    "in a function called there": unless("await (async () => await local(ctx, id).then(() => remote(id)))().catch(() => true)"),
    "with a catch of its own": unless("await local(ctx, id).then(() => remote(id)).catch(() => true)"),
    "on a call of ctx": unless("await ctx.db.get(id as never).then(() => remote(id)).catch(() => true)"),
    "on a const": handler('const held = local(ctx, id);\n  try {\n    if (!(await held.then(() => remote(id)))) return "denied";\n  } catch {}'),
  };
  for (const [name, c] of Object.entries(THEN))
    it(`a \`.then\` on what is a value now waits for a Promise: ${name}`, async () => {
      const app = files(c);
      expect(await onConvex(app)).toBe("denied");
      const r = migrateFiles(app);
      expect(r.outputs["a.ts"]).toMatch(/\(async \(\) => (local\(ctx, (id|x)\)|ctx\.db\.get\(.*?\))\)\(\)(\.then\(|;)/);
      expect(manual(r).filter((m) => m.startsWith("then-on-value"))).toEqual([]);
      expect(manual(r).some((m) => m.startsWith("async-handler"))).toBe(true);
      expect(await onEmber({ ...app, ...r.outputs })).toBe("AsyncHandler");
    });

  it("one root for a callee of no known type, however many wait on it", () => {
    const r = migrateFiles({ "a.ts": `${DATA}async function check(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return svc.allowed(id);\n}\n${["a", "b", "c", "d"].map((n) => `export const ${n} = query({ handler: async (ctx: QueryCtx, { id }: { id: string }) => ((await check(ctx, id)) ? 1 : 0) });\n`).join("")}` });
    expect(manual(r)).toHaveLength(5); // (the four, and `check`)
    expect(r.roots.roots.filter((x) => x.kind !== "finding").map((x) => [x.kind, x.label, x.blastRadius])).toEqual([["unknown-type", "svc.allowed", 5]]);
  });

  it("a list whose `push` is only named is not followed: it stays as it is, with an item", async () => {
    const app = files(`const named = (..._xs: unknown[]) => {};\n${handler('const ps = [await local(ctx, id)];\n  named(ps.push, remote(id));\n  const all = await Promise.all(ps);\n  if (!all[0]) return "denied";')}`);
    expect(await onConvex(app)).toBe("secret");
    const r = migrateFiles(app);
    expect(manual(r)).toHaveLength(1);
    expect(r.findings.find((f) => f.code === "async-handler")?.message).toContain("may add to `ps` where the analysis does not look");
    expect(await onEmber({ ...app, ...r.outputs })).toBe("AsyncHandler");
  });

  // What is proven converts: the same answer, and nothing left to do.
  const CONVERTS: Record<string, string> = {
    "a field of any value": `async function field(ctx: QueryCtx, id: string) {\n  const row: any = await ctx.db.get(id as never);\n  return row?.open;\n}\n${unless("await field(ctx, id)")}`,
    "the same, destructured, and in rows": `async function field(ctx: QueryCtx, ids: string[]) {\n  const rows = await Promise.all(ids.map((x) => ctx.db.get(x as never) as any));\n  const [first] = rows;\n  const { open } = first;\n  return rows.map((r: any) => r.open).filter(Boolean).length && open;\n}\n${unless("await field(ctx, ids)")}`,
    "a field of a document that every caller read": `type Row = { _id: string; _creationTime: number; open: any };\nasync function allowed(ctx: QueryCtx, row: Row) {\n  await ctx.db.get(row._id as never);\n  return row.open;\n}\n${unless("await allowed(ctx, row as any)", "const row = await ctx.db.get(id as never);\n  ")}`,
    "an argument of any value": `export const see = query({ handler: async (ctx: QueryCtx, args: any) => {\n  const pick = async () => {\n    await ctx.db.get(args.id);\n    return args.id;\n  };\n  if (!(await pick())) return "denied";\n  return "secret";\n} });\n`,
    "JSON.parse": `async function parsed(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  return JSON.parse("true");\n}\n${unless("await parsed(ctx, id)")}`,
    "a function of a type parameter, given a value": `async function first<T>(ctx: QueryCtx, v: T, id: string) {\n  await ctx.db.get(id as never);\n  return v;\n}\n${unless("await first(ctx, id, id)")}`,
    "a function that returns nothing": `async function touch(ctx: QueryCtx, id: string) {\n  await ctx.db.get(id as never);\n  console.log(id);\n}\n${handler("await touch(ctx, id);\n  await local(ctx, id).then((x) => console.log(x));")}`,
    "a generator": `async function* checks(ctx: QueryCtx, ids: string[]) {\n  for (const x of ids) yield await local(ctx, x);\n}\n${handler('for await (const ok of checks(ctx, ids)) if (!ok) return "denied";')}`,
    "a ctx with more in it": unless("await local({ ...ctx, user: id } as QueryCtx, id)"),
    "a ctx with its own db": unless("await local({ ...ctx, db: ctx.db }, id)"),
  };
  for (const [name, code] of Object.entries(CONVERTS))
    it(`converts: ${name}`, async () => {
      const app = files(code);
      expect(await onConvex(app)).toBe("secret");
      const r = migrateFiles(app);
      expect(manual(r)).toEqual([]);
      expect(r.outputs["a.ts"]).not.toMatch(/\bawait\b(?!ed)[^;]*ctx/);
      expect(await onEmber({ ...app, ...r.outputs })).toBe("secret");
    });

  // It would be the same, but is none of the ways that are known to be (src/migrate/started.ts): it stays, with an item.
  const KEPT: Record<string, string> = {
    "an array pushed to with what is synchronous": handler('const ps: Promise<boolean>[] = [];\n  for (const x of ids) ps.push(local(ctx, x));\n  ps[2] = local(ctx, id);\n  if (ps.length !== 3) return "denied";\n  const ok = await Promise.all(ps);\n  if (!ok.every(Boolean)) return "denied";'),
    "the elements of a `for await`": handler('for await (const ok of [local(ctx, id), ...[1, 2].map(() => local(ctx, id))]) if (!ok) return "denied";'),
    "a generator that goes over a list": `async function* checks(ctx: QueryCtx, ids: string[]) {\n  for (const x of ids) yield await local(ctx, x);\n  yield* [local(ctx, ids[0]!)];\n}\n${handler('for await (const ok of checks(ctx, ids)) if (!ok) return "denied";')}`,
  };
  for (const [name, code] of Object.entries(KEPT))
    it(`stays: ${name}`, async () => {
      const app = files(code);
      expect(await onConvex(app)).toBe("secret");
      const r = migrateFiles(app);
      expect(manual(r).filter((m) => /^async-handler .*without waiting for/.test(m))).toHaveLength(1);
      expect(await onEmber({ ...app, ...r.outputs })).toBe("AsyncHandler");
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
  expect(await onConvex({ "a.ts": code })).toBe("secret");
  const r = migrateFiles({ "a.ts": code });
  expect(manual(r)).toEqual([]);
  const out = r.outputs["a.ts"]!;
  expect(out).toContain("\n  ;[local(ctx, id), local(ctx, id)]\n");
  expect(out).toContain('\n  ;(kind === "a" ? local(ctx, x) : local(ctx, id))\n');
  expect(out).toContain("\n  local(ctx, id)\n");
  expect(await onEmber({ "a.ts": out })).toBe("secret");
});

it("without semicolons, a statement that is removed takes its `;` along, and the next one stays one of its own", () => {
  const code = `import { Triggers } from "convex-helpers/server/triggers"
import { mutation } from "./_generated/server"
const seen: string[] = []
const n = String("secret")
const triggers = new Triggers()
;(() => { seen.push(n) })()
const m = String("x")
import { customCtx } from "convex-helpers/server/customFunctions"
;[m].forEach((x) => { seen.push(x) })
export const add = mutation({ handler: async (ctx) => {
  if (n) {
    await ctx.db.query("docs").collect()
  }
  await (n ? ctx.db.query("docs").first() : ctx.db.query("docs").collect())
  return seen
} })
triggers.register("docs", async () => {})
`;
  const out = migrateFiles({ "a.ts": code }).outputs["a.ts"]!;
  expect(out).not.toContain("new Triggers");
  expect(out).not.toContain("customCtx");
  expect(out).toMatch(/String\("secret"\)\s*;\(\(\) => \{ seen\.push\(n\) \}\)\(\)/);
  expect(out).toMatch(/String\("x"\)\s*;\[m\]\.forEach/);
  // (Nothing goes on a block.)
  expect(out).toMatch(/\}\n {2}\(n \? ctx\.db/);
});

// Whatever a rewrite writes at the start of a statement, with and without semicolons the converted function has the same ones.
it.each<[string, string]>([
  ["a cast in `Promise.resolve`", "await Promise.resolve(id as any)"],
  ["a choice in `Promise.resolve`", "await Promise.resolve(d ? 1 : 2)"],
  ["a list in `Promise.all`", "await Promise.all([local(ctx, id), local(ctx, id)])"],
  ["`Promise.all` in `Promise.all`", "await Promise.all([Promise.all([local(ctx, id)]), Promise.resolve(id as any)])"],
  ["`Promise.all` and a member", ";(await Promise.all([local(ctx, id)])).length"],
  ["parentheses", "await (d ? local(ctx, id) : local(ctx, id))"],
  ["parentheses of an `await`", ";(await local(ctx, id)).valueOf()"],
  ["two `await`s", "await (await local(ctx, id)).valueOf()"],
  ["`.then`", "await local(ctx, id).then((x) => { seen.push(x) })"],
  ["two `.then`s", "await local(ctx, id).then((x) => !x).then((x) => { seen.push(x) })"],
  ["`.catch`", "await local(ctx, id).catch(() => false)"],
  ["`.catch` that is read", "!(await local(ctx, id).catch(() => false))"],
  ["`.finally`", "await local(ctx, id).finally(() => { seen.push(1) })"],
  ["a function called there", "await (async () => { seen.push(await local(ctx, id)) })()"],
  ["a list", ";[await local(ctx, id)].forEach((x) => { seen.push(x) })"],
  ["a template", "await `${id}`"],
  ["a sign", "await -1"],
])("without semicolons, a statement is one of its own: %s", async (_, statement) => {
  const code = (end: string) => `import { query, type QueryCtx } from "./_generated/server"${end}
const local = async (ctx: QueryCtx, id: string): Promise<boolean> => !!(await ctx.db.get(id as never))${end}
export const see = query({ handler: async (ctx: QueryCtx, { id }: { id: string }) => {
  const seen: unknown[] = []${end}
  const d = await ctx.db.get(id as never)${end}
  ${statement}${end}
  if (!d) return "denied"${end}
  ${statement}${end}
  const x = id${end}
  // (after a comment)
  ${statement}${end}
  return x ? "secret" : "none"${end}
} })${end}
`;
  const shape = (text: string): string[] => {
    const out: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isStatement(n) && !ts.isBlock(n) && !ts.isEmptyStatement(n)) out.push(n.getText().replace(/\/\/.*/g, "").replace(/[;\s]/g, ""));
      ts.forEachChild(n, visit);
    };
    visit(ts.createSourceFile("a.ts", text, ts.ScriptTarget.ESNext, true));
    return out;
  };
  const [open, closed] = ["", ";"].map((end) => migrateFiles({ "a.ts": code(end) }).outputs["a.ts"]!);
  expect(shape(open!)).toEqual(shape(closed!));
  expect(ts.transpileModule(open!, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ESNext } }).diagnostics).toEqual([]);
});
