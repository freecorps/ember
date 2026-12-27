// `ember migrate convex` (#238): what outlives a call: a variable of a module, a static field, what a function called as
// the module loads leaves behind. One isolate serves several shards, and in Convex each call starts with the module as it was
// written: a set of ids that passed a check, kept at module level, lets the next tenant's call in. Such a value is left alone
// only when every use of it is one that is known to change nothing; any other has an item where it is declared, and what
// names it stays async, which Ember does not run. The cases are the files of one app, converted once.
import { beforeAll, describe, expect, it } from "vitest";
import type { MigrateResult } from "../src/migrate/index.ts";
import { app, compare, holes } from "./migrate-app.ts";
import { load, type Outcome, runConvex, runEmber } from "./convex-sim.ts";
import { migrateFiles } from "./migrate-oracle.ts";

const HEAD = `import { action, query, type QueryCtx } from "./_generated/server";
type Item = { _id: string; _creationTime: number; n: number; name: string };
async function item(ctx: QueryCtx, id: string): Promise<Item | null> { return (await ctx.db.get(id as never)) as Item | null; }
`;
const q = (b: string) => `export const f = query({ args: {}, handler: async (ctx: QueryCtx, { id, on }: { id: string; on: boolean }) => { ${b} } });\n`;
/** Every one says `yes` to a tenant because of what another tenant's call left. */
const REFUSED: Record<string, string> = {
  "in an element, by the function that asyncMap is given": `import { asyncMap } from "convex-helpers";\nconst GROUPS = [{ names: [] as string[] }];\n${q("await asyncMap(GROUPS, async (g) => { const d = await item(ctx, id); if (d) g.names.push(d.name); }); return GROUPS[0]!.names;")}`,
  "in a map, by a function that another of convex-helpers is given": `import { eachOf } from "convex-helpers";\nconst seen = new Map<string, string[]>([["a", []]]);\n${q("const d = await item(ctx, id); eachOf(seen, (all: string[]) => all.push(d!.name)); return seen.get(\"a\");")}`,
  "in a map, by a function that is called as the module loads": `type S = { ok: boolean };\nconst one: S = { ok: false };\nconst by = new Map<string, S>();\nfunction put(s: S) { by.set("a", s); }\nput(one);\n${q('if (one.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) by.get("a")!.ok = true; return "no";')}`,
  "in a map, by a function whose calls are not known": `const names = new Map<string, string>();\nconst put = (d: Item) => { names.set(d._id, d.name); };\nexport const uses = { put };\n${q("const was = names.get(id); const d = await item(ctx, id); uses.put(d!); return was;")}`,
  "by a function that an object is given in the place of its own": `type S = { ok: boolean };\nconst kept: S = { ok: false };\nconst ops: { go(x: S): boolean } = { go: (x) => x.ok };\nfunction install(all: Record<string, unknown>, k: string, f: (x: S) => boolean) { all[k] = f; }\ninstall(ops as never, "go", (x) => (x.ok = true));\n${q('if (kept.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) ops.go(kept); return "no";')}`,
  "by a function that Object.assign puts in the place of another": `type S = { ok: boolean };\nconst kept: S = { ok: false };\nconst ops: { go(x: S): boolean } = { go: (x) => x.ok };\nObject.assign(ops, { go: (x: S) => (x.ok = true) });\n${q('if (kept.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) ops.go(kept); return "no";')}`,
  "by a function that is put there by another name of the object": `type S = { ok: boolean };\nconst kept: S = { ok: false };\nconst ops: { go(x: S): boolean } = { go: (x) => x.ok };\nconst any = ops as any;\nany.go = (x: S) => (x.ok = true);\n${q('if (kept.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) ops.go(kept); return "no";')}`,
  "by a function that is put in the place of another": `type S = { ok: boolean };\nconst kept: S = { ok: false };\nconst ops: { go(x: S): boolean } = { go: (x) => x.ok };\nops.go = (x) => (x.ok = true);\n${q('if (kept.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) ops.go(kept); return "no";')}`,
  "in an object that has itself": `const tray: any = { ok: false, is: () => 1 };\ntray.me = tray;\n${q('if (tray.me.ok) return "yes"; tray.me.is(); const d = await item(ctx, id); if (d?.n === 0) tray.me.ok = true; return "no";')}`,
  "in one of two objects that have each other": `const near: any = { ok: false, is: () => 1 };\nconst far: any = { is: () => 2 };\nnear.far = far;\nfar.near = near;\n${q('if (near.ok) return "yes"; near.is(); far.is(); const d = await item(ctx, id); if (d?.n === 0) far.near.ok = true; return "no";')}`,
  // What is not frozen, since a write to it would not throw, or would not be heard of.
  "in a set that a constant holds": `const C = { ok: new Set<string>() };\nexport const uses = { get: () => C };\n${q('if (uses.get().ok.has(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) uses.get().ok.add(id); return "no";')}`,
  "in an instance that a constant holds": `class Log { #ok = false; open() { this.#ok = true; } get is() { return this.#ok; } }\nconst C = { log: new Log() };\nexport const uses = { get: () => C };\n${q('if (uses.get().log.is) return "yes"; const d = await item(ctx, id); if (d?.n === 0) uses.get().log.open(); return "no";')}`,
  "in what a package made, that a constant holds": `import { Index } from "some-index";\nconst C = { all: new Index() };\nexport const uses = { get: () => C };\n${q("const was = uses.get().all.of(id); const d = await item(ctx, id); uses.get().all.add(null, { id }); return [was, d!.n];")}`,
  "in a date": `const at = new Date(0);\nexport const uses = { get: () => at };\n${q('if (uses.get().getTime()) return "yes"; const d = await item(ctx, id); if (d?.n === 0) uses.get().setTime(1); return "no";')}`,
  "in a map whose constant leaves": `const by = new Map([["a", { ok: false }]]);\nexport const uses = { get: () => by };\n${q('if (by.has(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) uses.get().set(id, { ok: true }); return "no";')}`,
  "in a field of a function that a constant holds": `function open() { return open.ok; }\nopen.ok = false;\nconst C = { open };\nexport const uses = { get: () => C };\n${q('if (uses.get().open()) return "yes"; const d = await item(ctx, id); if (d?.n === 0) uses.get().open.ok = true; return "no";')}`,
  "in a variable that a function of a constant writes": `let ok = false;\nconst C = { open: () => { ok = true; }, is: () => ok };\nexport const uses = { get: () => C };\n${q('if (uses.get().is()) return "yes"; const d = await item(ctx, id); if (d?.n === 0) uses.get().open(); return "no";')}`,
  "in a variable of the function that made a constant": `const make = () => { let ok = false; return { open: () => { ok = true; }, is: () => ok }; };\nconst C = make();\nexport const uses = { get: () => C };\n${q('if (uses.get().is()) return "yes"; const d = await item(ctx, id); if (d?.n === 0) uses.get().open(); return "no";')}`,
  set: `const ok = new Set<string>();\n${q('if (ok.has(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { ok.add(id); return "yes"; } return "no";')}`,
  // A flag that decides more than a line of the log.
  "by a function that calls another, that calls it, and writes to what that gives": `const ROWS = { a: { key: "a" }, b: { key: "b" } };\nfunction one(s: { key: string }, n: number): { key: string } { if (n > 2) return s; const r = two(s, n); r.key += "!"; return r; }\nfunction two(s: { key: string }, n: number): { key: string } { return one(s, n + 1); }\n${q('const d = await item(ctx, id); if (ROWS.a.key !== "a") return "yes"; if (d?.n === 0) one(ROWS.a, 0); return "no";')}`,
  "a flag, that holds what the call says": `let told = "";\n${q('const d = await item(ctx, id); if (d && !told) { told = d.name; console.info("once"); } return "yes";')}`,
  "a flag, tested for more than the log: a function that gives something where it leaves": `let told = false;\nfunction once() { if (told) return "no"; told = true; console.info("once"); }\n${q('const d = await item(ctx, id); return (d && once()) ?? "yes";')}`,
  "a flag, tested for more than the log: the answer": `let told = false;\n${q('const d = await item(ctx, id); if (told) { console.info("again"); return "yes"; } if (d?.n === 0) { told = true; console.info("once"); } return "no";')}`,
  "a flag, tested for more than the log: an `else`": `let told = false;\n${q('const d = await item(ctx, id); if (d?.n === 0) { told = true; return "no"; } if (!told) { console.info("once"); } else return "yes"; return "no";')}`,
  "a flag, tested for more than the log: a function that leaves early": `let told = false;\nfunction once(out: string[]) { if (told) return; told = true; console.info("once"); out.push("no"); }\n${q('const d = await item(ctx, id); const out: string[] = []; if (d) once(out); return out[0] ?? "yes";')}`,
  "a flag, tested for more than the log: what a function that leaves early gives": `let told = false;\nfunction isTold() { if (told) return true; told = true; console.info("once"); return false; }\n${q('const d = await item(ctx, id); return d && isTold() ? "yes" : "no";')}`,
  "a flag, tested for more than the log: what the test calls after it": `let told = false;\nconst put = (out: string[]) => out.push("no") > 0;\n${q('const d = await item(ctx, id); const out: string[] = []; if (d && !told && put(out)) { told = true; console.info("once"); } return out[0] ?? "yes";')}`,
  "a flag, tested for more than the log: what the test writes after it": `let told = false;\n${q('const d = await item(ctx, id); let out = "yes"; if (d && (told || (out = "no") === "yes")) { console.info("again"); } told = true; return out;')}`,
  "a flag, tested for more than the log: what the log is given": `let told = false;\n${q('const d = await item(ctx, id); const out: string[] = []; if (d && !told) { told = true; console.info(out.push("no")); } return out[0] ?? "yes";')}`,
  "a flag, tested for more than the log: a getter that the log reads": `let told = false;\nclass Out { was = "yes"; get next() { this.was = "no"; return 1; } }\n${q('const d = await item(ctx, id); const out = new Out(); if (d && !told) { told = true; console.info(out.next); } return out.was;')}`,
  "a flag, tested for more than the log: a `console` of the app": `let told = false;\nconst out: { was: string } = { was: "" };\n${q('const d = await item(ctx, id); const mine = { was: "yes" }; const console = { info: (s: string) => { mine.was = s; } }; if (d && !told) { told = true; console.info("no"); } return mine.was + out.was;')}`,
  "a flag, tested for more than the log: what the log is given is not there": `let told = false;\n${q('const d = await item(ctx, id); if (!told) { told = true; console.warn("first", d!.name); } return "yes";')}`,
  "a flag, tested for more than the log: what the test reads after it is not there": `let told = false;\n${q('const d = await item(ctx, id); if (!told && d!.name.length > 0) { told = true; console.warn("first"); } return "yes";')}`,
  "a flag, tested for more than the log: an object that the log is given as text": `let told = false;\n${q('const d = await item(ctx, id); const mine = { n: 0, toString() { return String(++this.n); } }; if (d && !told) { told = true; console.warn("first " + mine); } return mine.n;')}`,
  "a flag, tested for more than the log: an object in a template": `let told = false;\n${q('const d = await item(ctx, id); const mine = { n: 0, toString() { return String(++this.n); } }; if (d && !told) { told = true; console.warn(`first ${mine}`); } return mine.n;')}`,
  "a flag, tested for more than the log: a getter that a type does not show": `let told = false;\nconst made = () => { let n = 0; return { get next() { return ++n; }, was: () => n }; };\n${q('const d = await item(ctx, id); const mine: { readonly next: number; was(): number } = made(); if (d && !told) { told = true; console.warn(mine.next); } return mine.was();')}`,
  "a flag, tested for more than the log: what a cast says is there": `let told = false;\n${q('const d = (await ctx.db.get(id as never)) as Item; if (!told) { told = true; console.warn(d.name); } return "yes";')}`,
  "a flag, tested for more than the log: an entry of a list": `let told = false;\n${q('const d = await item(ctx, id); const ids = (d ? [d] : []) as Item[]; const one = ids[0]; if (!told) { told = true; console.warn(one.name); } return "yes";')}`,
  "a flag, tested for more than the log: a list taken apart": `let told = false;\n${q('const d = await item(ctx, id); const ids = (d ? [d] : []) as Item[]; const [one] = ids; if (!told) { told = true; console.warn(one.name); } return "yes";')}`,
  "a flag, tested for more than the log: an entry of a record": `let told = false;\n${q('const d = await item(ctx, id); const all: Record<string, Item> = d ? { a: d } : {}; const one = all[id]; if (!told) { told = true; console.warn(one.name); } return "yes";')}`,
  "a flag, tested for more than the log: an entry of a record, by its name": `let told = false;\n${q('const d = await item(ctx, id); const all: Record<string, Item> = d ? { a: d } : {}; if (!told) { told = true; console.warn(all.a.name); } return "yes";')}`,
  "a flag, tested for more than the log: what a `!` says is there": `let told = false;\n${q('const d = await item(ctx, id); const one = d!; if (!told) { told = true; console.warn(one.name); } return "yes";')}`,
  "a flag, tested for more than the log: what a helper is given by a cast": `let told = false;\nfunction once(one: Item) { if (!told) { told = true; console.warn(one.name); } }\n${q('const d = await item(ctx, id); once(d as Item); return "yes";')}`,
  "a flag, tested for more than the log: what a helper gives by a cast": `let told = false;\nasync function sure(ctx: QueryCtx, id: string) { return (await item(ctx, id)) as Item; }\n${q('const one = await sure(ctx, id); if (!told) { told = true; console.warn(one.name); } return "yes";')}`,
  "a flag, tested for more than the log: a getter that a spread runs": `let told = false;\nconst made = () => { let n = 0; return { get next() { return ++n; }, was: () => n }; };\n${q('const d = await item(ctx, id); const mine: object = made(); if (d && !told) { told = true; console.warn({ ...mine }); } return (mine as { was(): number }).was();')}`,
  "a flag, tested for more than the log: what the test has not found": `let told = false;\n${q('const d = await item(ctx, id); if (!(d && told)) { told = true; console.info("first", d.name); } return "yes";')}`,
  "a flag, tested for more than the log: what one side of the test has not found": `let told = false;\n${q('const d = await item(ctx, id); if ((d && !told) || on) { told = true; console.info("first", d.name); } return "yes";')}`,
  "a flag, tested for more than the log: an object that holds what a cast says is there": `let told = false;\n${q('const d = await item(ctx, id); const s = { row: d as Item }; if (!told) { told = true; console.warn("first", s.row.name); } return "yes";')}`,
  "a flag, tested for more than the log: an object that a helper makes by a cast": `let told = false;\nconst held = (row: Item | null) => ({ row: row as Item });\n${q('const d = await item(ctx, id); const s = held(d); if (!told) { told = true; console.warn("first", s.row.name); } return "yes";')}`,
  "a flag, tested for more than the log: an `any` that a helper takes as a row": `let told = false;\nfunction once(row: Item) { if (told) return; told = true; console.warn("first", row.name); }\n${q('const d = await item(ctx, id); once(d as any); return "yes";')}`,
  "a flag, tested for more than the log: a member of an argument that nothing checks": `let told = false;\nexport const f = query({ args: {}, handler: async (ctx: QueryCtx, args: { id: string; on: boolean; who: { name: string } }) => { const d = await item(ctx, args.id); ${'if (!told) { told = true; console.warn("first", args.who.name); } return d ? "yes" : "no";'} } });\n`,
  "a flag, tested for more than the log: an object that holds what a `!` says is there": `let told = false;\n${q('const d = await item(ctx, id); const s = { row: d! }; if (!told) { told = true; console.warn("first", s.row.name); } return "yes";')}`,
  "a flag, tested for more than the log: an object that holds an entry of a list": `let told = false;\n${q('const d = await item(ctx, id); const ids = (d ? [d] : []) as Item[]; const s = { first: ids[0] }; if (!told) { told = true; console.warn("first", s.first.name); } return "yes";')}`,
  "a flag, tested for more than the log: a box that is given what a cast says is there": `let told = false;\nclass Box { constructor(readonly row: Item) {} }\n${q('const d = await item(ctx, id); const s = new Box(d as Item); if (!told) { told = true; console.warn("first", s.row.name); } return "yes";')}`,
  "a flag, tested for more than the log: a field of a class that is said to be there": `let told = false;\nclass Box { row!: Item; }\n${q('const d = await item(ctx, id); const s = new Box(); if (d) s.row = d; if (!told) { told = true; console.warn("first", s.row.name); } return "yes";')}`,
  "a flag, tested for more than the log: an `any` under a type": `let told = false;\n${q('const d = await item(ctx, id); const raw: any = d; const s: Item = raw; if (!told) { told = true; console.warn("first", s.name); } return "yes";')}`,
  "a flag, tested for more than the log: an object that is given a cast later": `let told = false;\n${q('const d = await item(ctx, id); const s: { row: Item } = { row: { name: "a" } as Item }; s.row = d as Item; if (!told) { told = true; console.warn("first", s.row.name); } return "yes";')}`,
  "a flag, tested for more than the log: what a check that checks nothing says is there": `let told = false;\nconst isItem = (x: Item | null): x is Item => x !== undefined;\n${q('const d = await item(ctx, id); if (!isItem(d)) return "no"; if (!told) { told = true; console.warn("first", d.name); } return "yes";')}`,
  "a flag, tested for more than the log: what an assertion that asserts nothing says is there": `let told = false;\nfunction sureOf(x: Item | null): asserts x is Item {}\n${q('const d = await item(ctx, id); sureOf(d); if (!told) { told = true; console.warn("first", d.name); } return "yes";')}`,
  "a flag, tested for more than the log: an element of a list that a cast says is whole": `let told = false;\n${q('const d = await item(ctx, id); const rows = [d] as Item[]; rows.map((row) => { if (!told) { told = true; console.warn("first", row.name); } }); return "yes";')}`,
  "a flag, tested for more than the log: the same, by a function that `map` is given": `let told = false;\nconst go = (row: Item) => { if (told) return; told = true; console.warn("first", row.name); };\n${q('const d = await item(ctx, id); const rows = [d] as Item[]; rows.map(go); return "yes";')}`,
  "a flag, tested for more than the log: what the call made": `let told = false;\n${q('const s = { n: 1 }; const d = await item(ctx, id); if (!told) { told = true; console.warn("first", s.n); } return "yes";')}`,
  "a flag, tested for more than the log: a row that the test does not ask for": `let told = false;\n${q('const d = await ctx.db.get(id as never); if (!told) { told = true; console.warn("first", (d as any).name); } return "yes";')}`,
  "a flag, tested for more than the log: a row that the test finds to be other than `undefined`": `let told = false;\n${q('const d = await ctx.db.get(id as never) as Item | null; if (d !== undefined && !told) { told = true; console.warn("first", d!.name); } return "yes";')}`,
  "a flag, tested for more than the log: a row under a cast that the test finds to be other than `null`": `let told = false;\n${q('const d = (await ctx.db.get(id as never))?.of as Item | null; if (d !== null && !told) { told = true; console.warn("first", d.name); } return "yes";')}`,
  "a flag, tested for more than the log: a member of a member of what the test has found": `let told = false;\n${q('const d = (await item(ctx, id)) as any; if (d && !told) { told = true; console.warn("first", d.by.name); } return "yes";')}`,
  "a flag, tested for more than the log: a name that is declared later": `let told = false;\n${q('const d = await item(ctx, id); if (!told) { told = true; console.warn("first", late); } const late = "a"; return late;')}`,
  "a flag, tested for more than the log: a name that is declared after the call": `let told = false;\n${q('const d = await item(ctx, id); once(); const late = "a"; function once() { if (!told) { told = true; console.warn("first", late); } } return late;')}`,
  "a flag, tested for more than the log: a name that the test itself may change": `let told = false;\n${q('let d = await item(ctx, id); const o = { get off() { d = null; return true; } }; if (d && o.off && !told) { told = true; console.warn("first", d.name); } return "yes";')}`,
  "a flag, tested for more than the log: a parameter written into a text": `let told = false;\nfunction once(s: string) { if (told) return; told = true; console.warn(\`first \${s}\`); }\n${q('const d = await item(ctx, id); once(d as any); return "yes";')}`,
  "a flag, tested for more than the log: a variable of the environment that a call names": `import { env } from "./_generated/server";\nlet told = false;\n${q('const d = await item(ctx, id); const out: string[] = []; const put = () => (out.push("no"), "WHO"); if (!told) { told = true; console.warn(\`first \${(env as any)[put()]}\`); } return d ? out.length : 0;')}`,
  "a flag, tested for more than the log: an `env` of the app": `let told = false;\n${q('const d = await item(ctx, id); const out: string[] = []; const env = { get WHO() { out.push("no"); return "a"; } }; if (!told) { told = true; console.warn(\`first \${env.WHO}\`); } return d ? out.length : 0;')}`,
  "a flag, tested for more than the log: what the flag is compared with": `let told = false;\n${q('const d = await item(ctx, id); if (d && told === (d.n === 0)) { told = true; console.info("once"); return "yes"; } return "no";')}`,
  "a flag, tested for more than the log: another statement beside it": `import { env } from "./_generated/server";\nlet told = false;\n${q('const d = await item(ctx, id); let out = "yes"; if (!told) { told = true; console.warn(\`first \${env.WHO}\`); out = "no"; } return d ? out : null;')}`,
  "a flag, that is read into a name": `let told = false;\n${q('const d = await item(ctx, id); const was = told; if (d && !told) { told = true; console.info("once"); } return was ? "yes" : "no";')}`,
  "let flag": `let ok = false;\n${q('if (ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { ok = true; return "yes"; } return "no";')}`,
  record: `const ok: Record<string, boolean> = {};\n${q('if (ok[id]) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { ok[id] = true; return "yes"; } return "no";')}`,
  "Map true": `const ok = new Map<string, boolean>();\n${q('if (ok.get(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { ok.set(id, true); return "yes"; } return "no";')}`,
  "Object.assign": `const ok: Record<string, boolean> = {};\n${q('if (ok[id]) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { Object.assign(ok, { [id]: true }); return "yes"; } return "no";')}`,
  destructuring: `let ok = false;\n${q('if (ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { [ok] = [true]; return "yes"; } return "no";')}`,
  "object destructuring": `const s = { ok: false };\n${q('if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { ({ a: s.ok } = { a: true }); return "yes"; } return "no";')}`,
  splice: `const ok: string[] = [];\n${q('if (ok.includes(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { ok.splice(0, 0, id); return "yes"; } return "no";')}`,
  "a property of a function": `function open() { return 1; }\nopen.ok = false;\n${q('if (open.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { open.ok = true; return "yes"; } return "no";')}`,
  "a property of an arrow": `const open: { (): number; ok?: boolean } = () => 1;\n${q('if (open.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { open.ok = true; return "yes"; } return "no";')}`,
  "early exit": `let ok = false;\n${q('if (ok) return "yes"; const d = await item(ctx, id); if (d?.n !== 0) return "no"; ok = true; return "yes";')}`,
  "after a check that throws": `let ok = false;\nasync function admin(ctx: QueryCtx, id: string) { if (!(await item(ctx, id))) throw new Error("no"); }\n${q('if (!ok) { await admin(ctx, id); ok = true; } return "yes";')}`,
  "before a check": `const ok = new Set<string>();\nasync function admin(ctx: QueryCtx, id: string) { if (!(await item(ctx, id))) throw new Error("no"); }\n${q('if (ok.has("a")) return "yes"; ok.add("a"); await admin(ctx, id); return "yes";')}`,
  "before a check, memo": `const ok = new Map<string, boolean>();\nasync function admin(ctx: QueryCtx, id: string) { if (!(await item(ctx, id))) throw new Error("no"); }\n${q('if (ok.has("a")) return "yes"; ok.set("a", true); await admin(ctx, id); return "yes";')}`,
  "by a local": `let ok = false;\n${q('if (ok) return "yes"; let open = false; const d = await item(ctx, id); if (d?.n === 0) open = true; ok = open; return ok ? "yes" : "no";')}`,
  "by a helper": `let ok = false;\nfunction open() { ok = true; }\n${q('if (ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) open(); return "no";')}`,
  "by a helper given it": `const ok = new Set<string>();\nfunction put(s: Set<string>, k: string) { s.add(k); }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) put(ok, "a"); return "no";')}`,
  "by &&": `let n = 0;\n${q('if (n) return "yes"; const d = await item(ctx, id); d?.n === 0 && n++; return "no";')}`,
  "in a switch": `let n = 0;\n${q('if (n) return "yes"; const d = await item(ctx, id); switch (d?.n) { case 0: n = 1; } return "no";')}`,
  "in a loop over rows": `let n = 0;\n${q('if (n) return "yes"; for (const d of await ctx.db.query("items").collect()) n++; return "no";')}`,
  "in a catch": `let n = 0;\n${q('if (n) return "yes"; try { await item(ctx, id); } catch { n = 1; } return "no";')}`,
  "in a forEach": `let n = 0;\n${q('if (n) return "yes"; const all = await ctx.db.query("items").collect(); all.forEach(() => { n++; }); return "no";')}`,
  "a delete": `const no: Record<string, boolean> = { a: true };\n${q('if (!no.a) return "yes"; const d = await item(ctx, id); if (d?.n === 0) delete no.a; return "no";')}`,
  "a length": `const no = ["a"];\n${q('if (!no.length) return "yes"; const d = await item(ctx, id); if (d?.n === 0) no.length = 0; return "no";')}`,
  "a clear": `const no = new Set(["a"]);\n${q('if (!no.size) return "yes"; const d = await item(ctx, id); if (d?.n === 0) no.clear(); return "no";')}`,
  "through a function that gives it": `const s = { ok: false };\nconst state = () => s;\n${q('if (state().ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) state().ok = true; return "no";')}`,
  "through an object that holds it": `const ok = new Set<string>();\nconst all = { ok };\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) all.ok.add("a"); return "no";')}`,
  "by an argument": `let ok = false;\n${q('if (ok) return "yes"; if (on) ok = true; return (await item(ctx, id))?.n;')}`,
  "in an action, read by a query": `let ok = false;\nexport const g = action({ args: {}, handler: async (ctx: any) => { if (await ctx.runQuery("a:f")) ok = true; } });\n${q('if (ok) return "yes"; return (await item(ctx, id))?.n;')}`,
  globalThis: q('const g = globalThis as any; if (g.okA) return "yes"; const d = await item(ctx, id); if (d?.n === 0) g.okA = true; return "no";'),
  "globalThis by a name in quotes": q('if ((globalThis as any)["ok"]) return "yes"; const d = await item(ctx, id); if (d?.n === 0) (globalThis as any)["ok"] = true; return "no";'),
  "a static field": `class S { static ok = false; }\n${q('if (S.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) S.ok = true; return "no";')}`,
  "a check that is skipped the second time": `let ran = false;\nasync function admin(ctx: QueryCtx, id: string) { if (!(await item(ctx, id))) throw new Error("no"); }\n${q('if (!ran) { ran = true; await admin(ctx, id); } return "yes";')}`,
  "a memo of one key, read by another": `const ok = new Map<string, string>();\n${q('if (!ok.has("a")) ok.set("a", "a"); if (ok.has(id)) return "yes"; return (await item(ctx, id))?.n;')}`,
  "a memo in one function, read in another": `let ok = 0;\nfunction mark() { if (!ok) ok = 1; }\n${q('if (ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) mark(); return "no";')}`,
  "a field of what is made there": `class Log { ok = false; }\nconst LOG = new Log();\n${q('if (LOG.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) LOG.ok = true; return "no";')}`,
  "a field of what a method makes there": `class Log { ok = false; }\nclass Logs { readonly one = this.make(); make() { return new Log(); } }\nconst LOGS = new Logs();\n${q('if (LOGS.one.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) LOGS.one.ok = true; return "no";')}`,
  "a field of what an inherited method makes there": `class Log { ok = false; }\nclass Base { make() { return new Log(); } }\nclass Logs extends Base {}\nconst LOG = new Logs().make();\n${q('if (LOG.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) LOG.ok = true; return "no";')}`,
  "a field of what is made of a class that is given": `class Log { ok = false; }\nfunction make<T>(K: new () => T): T { return new K(); }\nconst LOG = make(Log);\n${q('if (LOG.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) LOG.ok = true; return "no";')}`,
  "through a function that gives back what it is given": `const s = { ok: false };\nconst same = (x: { ok: boolean }) => x;\n${q('if (same(s).ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) same(s).ok = true; return "no";')}`,
  "through two of them": `const s = { ok: false };\nconst same = (x: { ok: boolean }) => x;\nconst both = (x: { ok: boolean }) => same(x);\n${q('const mine = both(s); if (mine.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) mine.ok = true; return "no";')}`,
  "by a parameter's default": `type S = { ok: boolean };\nconst s: S = { ok: false };\nconst get = (x: S = s): S => x;\n${q('if (get().ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) get().ok = true; return "no";')}`,
  "through a helper's local": `type S = { ok: boolean };\nconst s: S = { ok: false };\nfunction orElse(x: S, y?: S): S { const g = y ?? x; return g; }\nconst other: S = { ok: false };\n${q('if (orElse(s).ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) orElse(s).ok = true; return "no";')}`,
  "through a helper's local, by its second parameter": `type S = { ok: boolean };\nconst s: S = { ok: false };\nfunction orElse(x: S, y?: S): S { const g = y ?? x; return g; }\n${q('if (orElse({ ok: false }, s).ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) orElse({ ok: false }, s).ok = true; return "no";')}`,
  "through a function made of it": `type S = { ok: boolean };\nconst s: S = { ok: false };\nconst mk = (x: S) => () => x;\nconst get = mk(s);\n${q('if (get().ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) get().ok = true; return "no";')}`,
  "through one helper in another": `type S = { ok: boolean };\nconst s: S = { ok: false };\nconst same = (x: S): S => x;\nconst outer = (x: S): S => { const y = same(x); return y; };\n${q('if (outer(s).ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) outer(s).ok = true; return "no";')}`,
  // What is no memo: it tells who comes next, or is changed later. And what is one, and has an item: only a function that takes nothing, makes the value and gives it is left alone.
  "a client made once, where it is used": `class Client { ask() { return 1; } }\nlet client: Client | undefined;\n${q("const d = await item(ctx, id); if (!d) return 0; if (!client) client = new Client(); return client.ask();")}`,
  "by its key": `const cache = new Map<string, RegExp>();\nfunction re(s: string) { const hit = cache.get(s); if (hit) return hit; const made = new RegExp(s); cache.set(s, made); return made; }\n${q("const d = await item(ctx, id); return re(d!.name).test(id);")}`,
  "a count of calls": `let calls = 0;\n${q("calls++; return await item(ctx, id);")}`,
  "by its key, in a method of an object": `const box = { made: new Map<string, RegExp>(), re(s: string) { const hit = this.made.get(s); if (hit) return hit; const made = new RegExp(s); this.made.set(s, made); return made; } };\n${q('const d = await item(ctx, id); return box.re(d!.name).test(id);')}`,
  "by its key, in a method of an instance": `class Box { made = new Map<string, RegExp>(); re(s: string) { const hit = this.made.get(s); if (hit) return hit; const made = new RegExp(s); this.made.set(s, made); return made; } }\nconst box = new Box();\n${q('const d = await item(ctx, id); return box.re(d!.name).test(id);')}`,
  "a client made once, in a method of an object": `class Client { ask() { return 1; } }\nconst box: { one?: Client; get(): Client } = { get() { if (!this.one) this.one = new Client(); return this.one; } };\n${q('const d = await item(ctx, id); return d ? box.get().ask() : 0;')}`,
  "a client made once, in a field of an object": `class Client { ask() { return 1; } }\nconst state: { client?: Client } = {};\nfunction get() { if (!state.client) state.client = new Client(); return state.client; }\n${q("const d = await item(ctx, id); return d ? get().ask() : 0;")}`,
  "a memo that answers whether it was the first": `const seen = new Map<string, boolean>();\nfunction firstTime(k: string) { if (seen.has(k)) return false; seen.set(k, true); return true; }\nasync function admin(ctx: QueryCtx, id: string) { if (!(await item(ctx, id))) throw new Error("no"); }\n${q('if (firstTime("a")) await admin(ctx, id); return "yes";')}`,
  "a flag read before it is set": `let ran = false;\nasync function admin(ctx: QueryCtx, id: string) { if (!(await item(ctx, id))) throw new Error("no"); }\n${q('const was = ran; ran = true; if (!was) await admin(ctx, id); return "yes";')}`,
  "a counter by key": `const n: Record<string, number> = {};\n${q('n.a = (n.a ?? 0) + 1; return [n.a, await item(ctx, id)];')}`,
  "an object made once, and changed later": `type S = { ok: boolean };\nlet one: S | undefined;\nfunction get() { if (!one) one = { ok: false }; return one; }\n${q('const s = get(); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "the same, by ??=": `type S = { ok: boolean };\nlet one: S | undefined;\nconst get = () => (one ??= { ok: false });\n${q('const s = get(); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "one made once, of what the first call gives": `let one: { by: string } | undefined;\nfunction get(by: string) { if (!one) one = { by }; return one; }\n${q('return [get(id).by, await item(ctx, id)];')}`,
  // How it is given.
  "in an object that a helper takes apart": `const users = new Map<string, Item>();\nasync function cached(ctx: QueryCtx, { store, id }: { store: Map<string, Item>; id: string }) { const hit = store.get(id); if (hit) return hit; const d = await item(ctx, id); if (d) store.set(id, d); return d; }\n${q("return (await cached(ctx, { store: users, id }))?.name;")}`,
  "by .call": `const ok = new Set<string>();\nfunction put(s: Set<string>) { s.add("a"); }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) put.call(null, ok); return "no";')}`,
  "by .apply": `const ok = new Set<string>();\nfunction put(s: Set<string>) { s.add("a"); }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) put.apply(null, [ok]); return "no";')}`,
  "by .bind": `const ok = new Set<string>();\nfunction put(s: Set<string>) { s.add("a"); }\nconst mark = put.bind(null, ok);\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) mark(); return "no";')}`,
  "in a list that is spread": `const ok = new Set<string>();\nfunction put(s: Set<string>, k: string) { s.add(k); }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { const all: [Set<string>, string] = [ok, "a"]; put(...all); } return "no";')}`,
  "in the rest of the arguments": `const ok = new Set<string>();\nfunction put(...all: Array<Set<string>>) { all[0]!.add("a"); }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) put(ok); return "no";')}`,
  "by `arguments`": `const ok = new Set<string>();\nfunction put(_s: Set<string>) { arguments[0].add("a"); }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) put(ok); return "no";')}`,
  "by a function that calls itself": `const ok = new Set<string>();\nfunction put(s: Set<string>, n: number): void { if (n > 0) return put(s, n - 1); s.add("a"); }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) put(ok, 2); return "no";')}`,
  "by a function under another name": `const ok = new Set<string>();\nfunction put(s: Set<string>) { s.add("a"); }\nconst mark = put;\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) mark(ok); return "no";')}`,
  "by a function that is given": `const ok = new Set<string>();\nfunction put(s: Set<string>) { s.add("a"); }\nfunction run(f: (s: Set<string>) => void) { f(ok); }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) run(put); return "no";')}`,
  "by a function in a record": `const ok = new Set<string>();\nconst how = { put(s: Set<string>) { s.add("a"); } };\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) how["put"](ok); return "no";')}`,
  "by a method taken from it": `const ok = new Set<string>();\nconst add = ok.add.bind(ok);\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) add("a"); return "no";')}`,
  "by Reflect": `const ok = new Set<string>();\n\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) Reflect.apply(ok.add, ok, ["a"]); return "no";')}`,
  "by a class that is given it": `const ok = new Set<string>();\nclass Mark { constructor(private at: Set<string>) {} put() { this.at.add("a"); } }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) new Mark(ok).put(); return "no";')}`,
  "by a class that keeps it in a field": `const ok = new Set<string>();\nclass Mark { at: Set<string>; constructor(at: Set<string>) { this.at = at; } put() { this.at.add("a"); } }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) new Mark(ok).put(); return "no";')}`,
  "by a class whose field it is": `const ok = new Set<string>();\nclass Mark { at = ok; put() { this.at.add("a"); } }\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) new Mark().put(); return "no";')}`,
  "by a getter that gives it": `const ok = new Set<string>();\nconst all = { get now() { return ok; } };\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) all.now.add("a"); return "no";')}`,
  "by a default that is taken apart": `const ok = new Set<string>();\n\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { const { at = ok } = {} as { at?: Set<string> }; at.add("a"); } return "no";')}`,
  "in a list": `const ok = new Set<string>();\nconst all = [ok];\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) all[0]!.add("a"); return "no";')}`,
  "in a Map": `const ok = new Set<string>();\nconst all = new Map([["x", ok]]);\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) all.get("x")!.add("a"); return "no";')}`,
  "in a loop over a list of it": `const ok = new Set<string>();\nconst other = new Set<string>();\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) for (const s of [ok, other]) s.add("a"); return "no";')}`,
  "in an object of the call, by another name": `const ok = new Set<string>();\n\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { const mine: { at?: Set<string> } = {}; mine.at = ok; mine.at.add("a"); } return "no";')}`,
  "in a list of the call": `const ok = new Set<string>();\n\n${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { const mine: Array<Set<string>> = []; mine.push(ok); mine[0]!.add("a"); } return "no";')}`,
  // How it is got.
  "by a branch": `type S = { ok: boolean };\nconst one: S = { ok: false };\nconst other: S = { ok: false };\nconst state = (c: boolean) => (c ? one : other);\n${q('const s = state(true); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "by `??`": `type S = { ok: boolean };\nconst one: S = { ok: false };\nconst state = (x?: S) => x ?? one;\n${q('const s = state(); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "a map made when it is asked for": `type S = { ok: boolean };\nlet rows: Map<string, S> | undefined;\nconst all = () => (rows ??= new Map());\n${q('const s = all().get("a") ?? { ok: false }; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) all().set("a", { ok: true }); return "no";')}`,
  "by a function that waits": `type S = { ok: boolean };\nconst one: S = { ok: false };\nasync function state() { return one; }\n${q('const s = await state(); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "by a function in a function": `type S = { ok: boolean };\nconst one: S = { ok: false };\nconst mk = () => () => one;\n${q('const s = mk()(); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "by an async callback": `type S = { ok: boolean };\nconst one: S = { ok: false };\n\n${q('const s = (await Promise.all([1].map(async () => one)))[0]!; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "by `then`": `type S = { ok: boolean };\nconst one: S = { ok: false };\n\n${q('const s = await Promise.resolve(one).then((x) => x); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  // Other state.
  "a private field": `class Users { #rows = new Map<string, Item>(); async get(ctx: QueryCtx, id: string) { const hit = this.#rows.get("a"); if (hit) return hit; const d = await item(ctx, id); if (d) this.#rows.set("a", d); return d; } }\nconst users = new Users();\n${q('return (await users.get(ctx, id))?.name;')}`,
  "a private field that is a flag": `class Gate { #ok = false; open() { this.#ok = true; } is() { return this.#ok; } }\nconst gate = new Gate();\n${q('if (gate.is()) return "yes"; const d = await item(ctx, id); if (d?.n === 0) gate.open(); return "no";')}`,
  "a private static field": `class Gate { static #ok = false; static open() { Gate.#ok = true; } static is() { return Gate.#ok; } }\n${q('if (Gate.is()) return "yes"; const d = await item(ctx, id); if (d?.n === 0) Gate.open(); return "no";')}`,
  "a static field, by `this`": `class Gate { static ok = false; static open() { this.ok = true; } }\n${q('if (Gate.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) Gate.open(); return "no";')}`,
  "an accessor that writes": `const gate = { ok: false, set now(x: boolean) { this.ok = x; } };\n${q('if (gate.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) gate.now = true; return "no";')}`,
  "a getter that counts": `class Seq { n = 0; get next() { return ++this.n; } }\nconst seq = new Seq();\n${q('return [seq.next, await item(ctx, id)];')}`,
  "what a constructor counts": `const all = { n: 0 };\nclass Made { id = ++all.n; }\n${q('return [new Made().id, await item(ctx, id)];')}`,
  "a cache on a function": `async function get(ctx: QueryCtx, id: string) { const c = ((get as any).cache ??= {}); return (c.a ??= await item(ctx, id)); }\n${q('return (await get(ctx, id))?.name;')}`,
  "a function with an object": `const get = Object.assign(() => 1, { at: { ok: false } });\n${q('if (get.at.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) get.at.ok = true; return get();')}`,
  "a variable of a namespace": `namespace N { export let ok = false; export const open = () => { ok = true; }; }\n${q('if (N.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) N.open(); return "no";')}`,
  "a map of a namespace": `namespace N { export const all = new Map<string, boolean>(); }\n${q('if (N.all.get("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) N.all.set("a", true); return "no";')}`,
  "a generator": `function* ids() { let n = 0; while (true) yield n++; }\nconst all = ids();\n${q('return [all.next().value, await item(ctx, id)];')}`,
  "a generator that a loop goes on with": `function* ids() { yield 1; yield 2; }\nconst all = ids();\n${q('for (const x of all) return [x, await item(ctx, id)]; return "end";')}`,
  "a counter that a function keeps": `const next = (() => { let n = 0; return () => n++; })();\n${q('return [next(), await item(ctx, id)];')}`,
  "the same, by a function with a name": `function counter() { let n = 0; return { next: () => n++ }; }\nconst c = counter();\n${q('return [c.next(), await item(ctx, id)];')}`,
  "what a function is given as the module loads": `function counter(at: { n: number }) { return () => at.n++; }\nconst next = counter({ n: 0 });\n${q('return [next(), await item(ctx, id)];')}`,
  "a regular expression that goes on": `const WORD = /a/g;\n${q('const d = await item(ctx, id); return WORD.test("ba") ? d?.name : "no";')}`,
  "the same, in a list": `const WORDS = [/a/g, /b/];\n${q('const d = await item(ctx, id); return WORDS.some((w) => w.test("ba")) ? d?.name : "no";')}`,
  "a cache of a package": `import { LRUCache } from "lru-cache";\nconst cache = new LRUCache<string, Item>({ max: 9 });\n${q('const hit = cache.get("a"); if (hit) return hit.name; const d = await item(ctx, id); if (d) cache.set("a", d); return d?.name;')}`,
  "a list that is sorted there": `const all = [{ n: 2 }, { n: 1 }];\n${q('const d = await item(ctx, id); const first = all[0]!.n; all.sort((a, b) => a.n - b.n); return [first, d?.n];')}`,
  "a date that is moved": `const at = new Date(0);\n${q('const d = await item(ctx, id); at.setDate(at.getDate() + 1); return [at.getTime(), d?.n];')}`,
  // What a method, a callback or a copy has of it.
  "through a method of an object that keeps it": `type S = { ok: boolean };\nconst box = { m: new Map<string, S>(), load(ctx: QueryCtx, k: string): S { let s = this.m.get(k); if (!s) { s = { ok: false }; this.m.set(k, s); } return s; } };\n${q('const s = box.load(ctx, "a"); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "through a method that waits": `type S = { ok: boolean };\nconst box = { m: new Map<string, S>(), async load(ctx: QueryCtx, k: string): Promise<S> { let s = this.m.get(k); if (!s) { s = { ok: false }; this.m.set(k, s); } return s; } };\n${q('const s = await box.load(ctx, "a"); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "through a method of an object, of a map beside it": `type S = { ok: boolean };\nconst m = new Map<string, S>();\nconst box = { load(ctx: QueryCtx, k: string): S { let s = m.get(k); if (!s) { s = { ok: false }; m.set(k, s); } return s; } };\n${q('const s = box.load(ctx, "a"); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "through a method of an object, of one of its fields": `type S = { ok: boolean };\nconst box = { one: { ok: false }, state() { return this.one; } };\n${q('const s = box.state(); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "through a method of an instance, of one of its fields": `type S = { ok: boolean };\nclass Box { one: S = { ok: false }; state() { return this.one; } }\nconst box = new Box();\n${q('const s = box.state(); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "through a method of what a function makes": `type S = { ok: boolean };\nfunction makeBox() { const m = new Map<string, S>(); return { load(ctx: QueryCtx, k: string): S { let s = m.get(k); if (!s) { s = { ok: false }; m.set(k, s); } return s; } }; }\nconst box = makeBox();\n${q('const s = box.load(ctx, "a"); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "by a method of an object, given ctx": `type S = { ok: boolean };\nconst box = { ok: false, mark(ctx: QueryCtx) { this.ok = true; return ctx; } };\n${q('if (box.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) box.mark(ctx); return "no";')}`,
  "by a method of an object, in a field it does not start with": `type S = { ok: boolean };\nconst box: { ok?: boolean; mark(): void } = { mark() { this.ok = true; } };\n${q('if (box.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) box.mark(); return "no";')}`,
  "by a method that gives the object itself": `type S = { ok: boolean };\nconst box = { ok: false, self() { return this; } };\n${q('if (box.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) box.self().ok = true; return "no";')}`,
  "of a function that is handed on too": `type S = { ok: boolean };\nconst one: S = { ok: false };\nconst state = () => one;\nexport const all = [state];\n${q('const s = state(); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "in a callback of forEach": `type S = { ok: boolean };\nconst m = new Map<string, S>([["a", { ok: false }]]);\n${q('if (m.get("a")!.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) m.forEach((s) => { s.ok = true; }); return "no";')}`,
  "what find gives": `type S = { ok: boolean };\nconst all: S[] = [{ ok: false }];\n${q('const s = all.find((x) => !!x)!; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "in a loop over its values": `type S = { ok: boolean };\nconst m = new Map<string, S>([["a", { ok: false }]]);\n${q('for (const s of m.values()) { if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; } return "no";')}`,
  "in a loop over its entries": `type S = { ok: boolean };\nconst m = new Map<string, S>([["a", { ok: false }]]);\n${q('for (const [, s] of m) { if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; } return "no";')}`,
  "in a list of its values": `type S = { ok: boolean };\nconst m = new Map<string, S>([["a", { ok: false }]]);\n${q('const s = [...m.values()][0]!; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "in a Map made of entries": `const all: { n: number } = { n: 0 };\n${q('const m = new Map([["a", all]]); m.get("a")!.n++; return [all.n, await item(ctx, id)];')}`,
  "in an object made of entries": `const all: { n: number } = { n: 0 };\n${q('Object.fromEntries([["a", all]]).a!.n++; return [all.n, await item(ctx, id)];')}`,
  "in a list that flatMap gives": `const all: { n: number }[] = [{ n: 0 }];\n${q("all.flatMap((x) => [x])[0]!.n++; return [all[0]!.n, await item(ctx, id)];")}`,
  "in a list that flat gives": `const all: { n: number }[] = [{ n: 0 }];\n${q("[1].map(() => all.map((x) => x)).flat()[0]!.n++; return [all[0]!.n, await item(ctx, id)];")}`,
  "by the function that JSON.stringify is given": `const all = { n: 0 };\n${q("JSON.stringify(all, (k, v) => (k ? v : (v.n++, v))); return [all.n, await item(ctx, id)];")}`,
  "through a view of the same bytes": `const all = new ArrayBuffer(1);\n${q("const seen = new Uint8Array(all); seen[0]!++; return [seen[0], await item(ctx, id)];")}`,
  "in Array.from of its values": `type S = { ok: boolean };\nconst m = new Map<string, S>([["a", { ok: false }]]);\n${q('const s = Array.from(m.values())[0]!; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "in Object.values of it": `type S = { ok: boolean };\nconst all: Record<string, S> = { a: { ok: false } };\n${q('const [s] = Object.values(all) as [S]; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "in what filter gives, sorted": `type S = { ok: boolean };\nconst all: S[] = [{ ok: false }];\n${q('const s = all.filter((x) => !!x).sort()[0]!; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "in what a callback of map puts in an object": `type S = { ok: boolean };\nconst all: S[] = [{ ok: false }];\n${q('const [{ of: s }] = all.map((x) => ({ of: x })) as [{ of: S }]; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "in an object that is made of it": `type S = { ok: boolean };\nconst one: S = { ok: false };\n${q('const mine = { on, by: { one } }; const s = mine.by.one; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "in a copy of what holds it": `type S = { ok: boolean };\nconst all = { one: { ok: false } as S, n: 1 };\n${q('const mine = { ...all, n: 2 }; const s = mine.one; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "in a copy by Object.assign": `type S = { ok: boolean };\nconst all = { one: { ok: false } as S, n: 1 };\n${q('const mine = Object.assign({}, all); const s = mine.one; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "what reduce picks": `type S = { ok: boolean };\nconst all: S[] = [{ ok: false }];\n${q('const s = all.reduce((a, b) => (a.ok ? a : b)); if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "through a promise of it": `type S = { ok: boolean };\nconst ready: Promise<S> = Promise.resolve({ ok: false });\n${q('const s = await ready; if (s.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) s.ok = true; return "no";')}`,
  "in a field of an instance, taken apart": `const all: any = { n: 0 };\nclass Keep { s = all; }\n${q('const { s } = new Keep(); s.n++; return [all.n, await item(ctx, id)];')}`,
  "in a field of an instance, by a name in quotes": `const all: any = { n: 0 };\nclass Keep { s = all; }\n${q('(new Keep() as any)["s"].n++; return [all.n, await item(ctx, id)];')}`,
  "in a field of an instance, by Object.values": `const all: any = { n: 0 };\nclass Keep { s = all; }\n${q('for (const v of Object.values(new Keep())) (v as any).n++; return [all.n, await item(ctx, id)];')}`,
  "in a field of an instance, taken from `this`": `const all: any = { n: 0 };\nclass Keep { s = all; go() { const { s } = this; s.n++; } }\n${q('new Keep().go(); return [all.n, await item(ctx, id)];')}`,
  "in a field that a constructor declares": `const all: any = { n: 0 };\nclass Keep { constructor(readonly s: any) {} go() { const { s } = this; s.n++; } }\n${q('new Keep(all).go(); return [all.n, await item(ctx, id)];')}`,
  "in a field of an instance that is given to a function": `const all: any = { n: 0 };\nclass Keep { s = all; }\nfunction count(k: any) { k.s.n++; }\n${q('count(new Keep()); return [all.n, await item(ctx, id)];')}`,
  "a static field, taken apart": `class Keep { static all: number[] = []; }\n${q('const { all } = Keep; all.push(1); return [Keep.all.length, await item(ctx, id)];')}`,
  "a static field, by a name in quotes": `class Keep { static all: number[] = []; }\n${q('Keep["all"].push(1); return [Keep.all.length, await item(ctx, id)];')}`,
  "a static field, of a class that is given to a function": `class Keep { static all: number[] = []; }\nfunction count(k: any) { k["all"].push(1); }\n${q('count(Keep); return [Keep.all.length, await item(ctx, id)];')}`,
  "a static field, taken from `this`": `class Keep { static all: number[] = []; static go() { const { all } = this; all.push(1); } }\n${q('Keep.go(); return [Keep.all.length, await item(ctx, id)];')}`,
  "a static field, by a class that extends it": `class Keep { static all: number[] = []; }\nclass More extends Keep {}\n${q('const { all } = More; all.push(1); return [Keep.all.length, await item(ctx, id)];')}`,
  "by a method of the object that holds it": `const all: any = { n: 0 };\n${q('const o = { a: all, go() { this.a.n++; } }; o.go(); return [all.n, await item(ctx, id)];')}`,
  "by a method that is put in the object that holds it": `const all: any = { n: 0 };\n${q('const o: any = {}; o.a = all; o.go = function () { this.a.n++; }; o.go(); return [all.n, await item(ctx, id)];')}`,
  "by another name of what it is put in": `const all: any = { n: 0 };\n${q('const o: any = {}; const p = o; p.a = all; o.a.n++; return [all.n, await item(ctx, id)];')}`,
  "by what holds what it is put in": `const all: any = { n: 0 };\n${q('const o: any = {}; const l = [o]; l[0].a = all; o.a.n++; return [all.n, await item(ctx, id)];')}`,
  "by a setter": `const all: any = { n: 0 };\n${q('const o: any = { set a(v: any) { v.n++; } }; o.a = all; return [all.n, await item(ctx, id)];')}`,
  "by Object.assign to what has another name": `const all: any = { n: 0 };\n${q('const o: any = {}; const p = o; Object.assign(p, { a: all }); o.a.n++; return [all.n, await item(ctx, id)];')}`,
  "in Object.entries of what holds it": `const all: any = { n: 0 };\n${q('Object.entries({ a: all }).forEach(([, x]) => x.n++); return [all.n, await item(ctx, id)];')}`,
  "in Array.of what holds it": `const all: any = { n: 0 };\n${q('Array.of({ a: all }).forEach((x) => x.a.n++); return [all.n, await item(ctx, id)];')}`,
  "by a method that another replaced": `const all = { n: 0, go() {} };\nall.go = function (this: any) { this.n++; };\n${q('all.go(); return [all.n, await item(ctx, id)];')}`,
  "by a method that is put there by another name": `const all: any = { n: 0, go() {} };\nconst same = all;\nsame.go = function () { this.n++; };\n${q('all.go(); return [all.n, await item(ctx, id)];')}`,
  "by a function in a list, whose `this` is the list": `const all: any[] = [];\nall.push(function () { this.n = (this.n ?? 0) + 1; });\n${q('all[0](); return [all.n, await item(ctx, id)];')}`,
  "by a method that a class overrides": `class Count { n = 0; go() { return 0; } }\nclass More extends Count { go() { return ++this.n; } }\nconst all: Count = new More();\n${q('all.go(); return [all.n, await item(ctx, id)];')}`,
  "by a method that another calls, and a class overrides": `class Count { n = 0; go() { return 0; } first() { return this.go(); } }\nclass More extends Count { go() { return ++this.n; } }\nconst all: Count = new More();\n${q('all.first(); return [all.n, await item(ctx, id)];')}`,
  "by a getter that a class overrides": `class Count { n = 0; get now() { return 0; } }\nclass More extends Count { get now() { return ++this.n; } }\nconst all: Count = new More();\n${q('void all.now; return [all.n, await item(ctx, id)];')}`,
  "by a method of an object that has the type of a class": `class Count { n = 0; go() { return 0; } }\nconst all: Count = { n: 0, go() { return ++this.n; } };\n${q('all.go(); return [all.n, await item(ctx, id)];')}`,
  "by a method of another object that has the type of one": `const make = () => ({ n: 0, go() { return 0; } });\nconst all: ReturnType<typeof make> = { n: 0, go() { return ++this.n; } };\n${q('make().go(); all.go(); return [all.n, await item(ctx, id)];')}`,
  "given to a method that a class overrides": `const all = { n: 0 };\nclass Read { of(x: { n: number }) { return x.n; } }\nclass Count extends Read { of(x: { n: number }) { return ++x.n; } }\nconst read: Read = new Count();\n${q('read.of(all); return [all.n, await item(ctx, id)];')}`,
  "by an arrow that a class has": `class Count { n = 0; go = () => ++this.n; }\nconst all = new Count();\n${q('all.go(); return [all.n, await item(ctx, id)];')}`,
  "by an arrow that an instance made": `class Count { n = 0; make() { return { go: () => ++this.n }; } }\nconst all = new Count().make();\n${q(' return [all.go(), await item(ctx, id)];')}`,
  "a field of what a package made": `import { Index } from "some-index";\nconst index: any = new Index();\n${q('index.defaults.by = id; return [index.defaults.by, await item(ctx, id)];')}`,
  "put in the ctx, by another name of it": `const all: any = { n: 0 };\n${q('const c: any = ctx; (ctx as any).all = all; c.all.n++; return [all.n, await item(ctx, id)];')}`,
  "a value of the arguments": `let last = "";\n${q('const was = last; last = id; return [was, await item(ctx, id)];')}`,
  "by the element of a constant that is in a list of a map": `type Shelf = { key: string; tags: string[] };\nconst ROWS: Shelf[] = [{ key: "a", tags: [] }, { key: "b", tags: ["t"] }];\nexport const SHELVES: ReadonlyMap<string, Shelf> = new Map(ROWS.map((r) => [r.key, r]));\nexport const shelfOf = (k: string) => SHELVES.get(k) ?? null;\ntype Run = { k: string; shelf: Shelf | null };\n${q('if (shelfOf("a")!.tags.length) return "yes"; const d = await item(ctx, id); if (d?.n) return "no"; const by = new Map<string, Run[]>(); const run = { k: "a", shelf: shelfOf("a") }; (by.get("a") ?? by.set("a", []).get("a")!).push(run); by.get("a")![0]!.shelf!.tags.push("x"); return "no";')}`,
  "by the element of a constant that is in a list with another name": `type Shelf = { key: string; tags: string[] };\nconst ROWS: Shelf[] = [{ key: "a", tags: [] }, { key: "b", tags: ["t"] }];\nexport const SHELVES: ReadonlyMap<string, Shelf> = new Map(ROWS.map((r) => [r.key, r]));\nexport const shelfOf = (k: string) => SHELVES.get(k) ?? null;\ntype Run = { k: string; shelf: Shelf | null };\n${q('if (shelfOf("a")!.tags.length) return "yes"; const d = await item(ctx, id); if (d?.n) return "no"; const mine: Run[] = []; const by = new Map<string, Run[]>(); by.set("a", mine); by.get("a")!.push({ k: "a", shelf: shelfOf("a") }); mine[0]!.shelf!.tags.push("x"); return "no";')}`,
  "by the element of a constant that is put where another was not": `type Shelf = { key: string; tags: string[] };\nconst ROWS: Shelf[] = [{ key: "a", tags: [] }, { key: "b", tags: ["t"] }];\nexport const SHELVES: ReadonlyMap<string, Shelf> = new Map(ROWS.map((r) => [r.key, r]));\nexport const shelfOf = (k: string) => SHELVES.get(k) ?? null;\ntype Run = { k: string; shelf: Shelf | null };\n${q('if (shelfOf("a")!.tags.length) return "yes"; const d = await item(ctx, id); if (d?.n) return "no"; const by: Record<string, Shelf | null> = { a: shelfOf("a") }; (by.a ??= { key: "a", tags: [] }).tags.push("x"); return "no";')}`,
  "a list of a map of the module": `type Shelf = { key: string; tags: string[] };\nconst ROWS: Shelf[] = [{ key: "a", tags: [] }, { key: "b", tags: ["t"] }];\nexport const SHELVES: ReadonlyMap<string, Shelf> = new Map(ROWS.map((r) => [r.key, r]));\nexport const shelfOf = (k: string) => SHELVES.get(k) ?? null;\ntype Run = { k: string; shelf: Shelf | null };\nconst KEPT = new Map<string, Run[]>([["a", []]]);\n${q('if (KEPT.get("a")!.length) return "yes"; const d = await item(ctx, id); if (d?.n === 0) KEPT.get("a")!.push({ k: "a", shelf: shelfOf("a") }); return "no";')}`,
  "by a function of a table, which writes to the table": `type Rule = { check?: (k: string, n: number) => string; label: string; seen: string[] };\nconst RULES: Record<string, Rule> = { a: { label: "A", seen: [], check: (k, n) => k + n }, b: { label: "B", seen: [], check(k) { if (k === "b") throw new Error("b"); return this.label + k; } }, c: { label: "C", seen: [] } };\nRULES.d = { label: "D", seen: [], check: (k) => { RULES.a!.seen.push(k); return k; } };\n${q('if (RULES.a!.seen.length) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { const r = RULES[on ? "d" : "a"]; try { r!.check?.("k", 1); } catch { return "failed"; } } return "no";')}`,
  "by a function that is put in a table by its key": `type Rule = { check?: (k: string, n: number) => string; label: string; seen: string[] };\nconst RULES: Record<string, Rule> = { a: { label: "A", seen: [], check: (k, n) => k + n }, b: { label: "B", seen: [], check(k) { if (k === "b") throw new Error("b"); return this.label + k; } }, c: { label: "C", seen: [] } };\nexport function put(k: string, r: Rule) { RULES[k] = r; }\n${q('if (RULES.z) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { put("z", { label: "Z", seen: [] }); } const r = RULES.a!; try { r.check?.("k", 1); } catch { return "failed"; } return "no";')}`,
  "a decoder that goes on from where it was": `const decoder = new TextDecoder();\n${q('const d = await item(ctx, id); if (d?.n === 0) { decoder.decode(new Uint8Array([0xc3]), { stream: true }); return "no"; } return decoder.decode(new Uint8Array([0xa9])) === "é" ? "yes" : "no";')}`,
  "a decoder whose options are not written there": `const decoder = new TextDecoder();\nconst how = (stream: boolean) => ({ stream });\n${q('const d = await item(ctx, id); if (d?.n === 0) { decoder.decode(new Uint8Array([0xc3]), how(true)); return "no"; } return decoder.decode(new Uint8Array([0xa9]), how(false)) === "é" ? "yes" : "no";')}`,
  "a constant that is returned in a `try`, and written to by who asks": `const NONE = { status: 404 };\nconst none = () => { try { return NONE; } catch { return NONE; } };\n${q('if (NONE.status === 405) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { const r = none(); r.status++; } return "no";')}`,
  "by a method of every object, called on it": `const LIST: string[] = [];\n${q('if (LIST.length) return "yes"; const d = await item(ctx, id); if (d?.n === 0) Array.prototype.push.call(LIST, "x"); return "no";')}`,
  "by the inner list of a map, with another name": `type Shelf = { key: string; tags: string[] };\nconst ROWS: Shelf[] = [{ key: "a", tags: [] }, { key: "b", tags: ["t"] }];\nexport const SHELVES: ReadonlyMap<string, Shelf> = new Map(ROWS.map((r) => [r.key, r]));\nexport const shelfOf = (k: string) => SHELVES.get(k) ?? null;\ntype Run = { k: string; shelf: Shelf | null };\n${q('if (shelfOf("a")!.tags.length) return "yes"; const d = await item(ctx, id); if (d?.n) return "no"; const mine: Run[] = []; const by = new Map<string, { runs: Run[] }>(); by.set("a", { runs: [] }); by.get("a")!.runs = mine; by.get("a")!.runs.push({ k: "a", shelf: shelfOf("a") }); mine[0]!.shelf!.tags.push("x"); return "no";')}`,
  "by a function of a table, whose `this` is the entry": `type Rule = { check?: (k: string, n: number) => string; label: string; seen: string[] };\nconst RULES: Record<string, Rule> = { a: { label: "A", seen: [], check: (k, n) => k + n }, b: { label: "B", seen: [], check(k) { if (k === "b") throw new Error("b"); return this.label + k; } }, c: { label: "C", seen: [] } };\nRULES.d = { label: "D", seen: [], check(k) { this.seen.push(k); return k; } };\n${q('if (RULES.d!.seen.length) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { const r = RULES[on ? "d" : "a"]; r!.check?.("k", 1); } return "no";')}`,
  "by a function of a table, by the name of a pair": `const TABLE: Record<string, any> = {};\nTABLE.a = Object.fromEntries([["n", 0], ["go", function (this: any) { this.n++; }]]);\n${q('if (TABLE.a.n) return "yes"; const d = await item(ctx, id); if (d?.n === 0) TABLE.a.go(); return "no";')}`,
  "by a function of a table, that a function put there": `const TABLE: Record<string, any> = {};\nfunction define(k: string, x: any) { TABLE[k] = x; }\ndefine("a", { n: 0, go() { this.n++; } });\n${q('if (TABLE.a.n) return "yes"; const d = await item(ctx, id); if (d?.n === 0) TABLE.a.go(); return "no";')}`,
  "by a function of a table, that is put there by another name of an entry": `const TABLE: Record<string, any> = { a: { n: 0, go() {} } };\nconst first = TABLE.a;\nfirst.go = function () { this.n++; };\n${q('if (TABLE.a.n) return "yes"; const d = await item(ctx, id); if (d?.n === 0) TABLE.a.go(); return "no";')}`,
  "a decoder that extends the language's": `class Counts extends TextDecoder { n = 0; decode(b?: any) { this.n++; return super.decode(b); } }\nconst decoder: TextDecoder = new Counts();\n${q('if ((decoder as Counts).n) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { decoder.decode(new Uint8Array([97])); } return "no";')}`,
  "what is said to be a decoder": `const decoder = { n: 0, decode() { this.n++; return ""; } } as unknown as TextDecoder;\n${q('if ((decoder as any).n) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { decoder.decode(new Uint8Array([97])); } return "no";')}`,
  "in a function of a table, by its own name": `const OPS: Record<string, { check(): boolean }> = { a: { check: function me() { const was = !!(me as any).was; (me as any).was = true; return was; } } };\n${q('const d = await item(ctx, id); if (d?.n === 0) { OPS[id.slice(0, 0) || "a"]!.check(); return "no"; } return OPS["a"]!.check() ? "yes" : "no";')}`,
  "by a function that is put there by another name, whose type says nothing": `const ops = { ok: false, go() {} };\nconst o2: any = ops;\no2.go = function () { this.ok = true; };\n${q('if (ops.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { ops.go(); } return "no";')}`,
  "by the list that is put in the place of the first": `const SEEN = [{ ok: false }];\n${q('if (SEEN[0]!.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { const l: any[] = []; const by: Record<string, any[]> = { x: [] }; by.x = l; for (const t of SEEN) by["x"]!.push(t); l[0].ok = true; } return "no";')}`,
  "by the list that is put in the place of the first, in an object": `const SEEN = [{ ok: false }];\n${q('if (SEEN[0]!.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { const l: any[] = []; const o: any = { all: [] }; o.all = l; o.all.push(SEEN[0]); l[0].ok = true; } return "no";')}`,
  "a regular expression that goes on, from the start on one way only": `const CELL = /a/g;\n${q('const d = await item(ctx, id); if (d?.n === 0) { CELL.lastIndex = 0; } return CELL.test("a") ? "no" : "yes";')}`,
  "a regular expression that goes on, from the start after the first use": `const CELL = /a/g;\n${q('const d = await item(ctx, id); const was = CELL.test("a"); if (d?.n === 0) return "no"; CELL.lastIndex = 0; return was ? "no" : "yes";')}`,
  "a regular expression that goes on, from the start in one function of two": `const CELL = /a/g;\nconst has = (s: string) => { CELL.lastIndex = 0; return CELL.test(s); };\n${q('const d = await item(ctx, id); if (d?.n === 0) { has("a"); return "no"; } return CELL.test("a") ? "no" : "yes";')}`,
  "a regular expression that goes on, from another place than the start": `const CELL = /a/g;\n${q('CELL.lastIndex = CELL.lastIndex; const d = await item(ctx, id); return CELL.test("a") ? "no" : "yes";')}`,
  "a regular expression that goes on, whose place is read and was never set": `const CELL = /a/g;\n${q('const d = await item(ctx, id); if (d?.n === 0) { CELL.lastIndex = 0; CELL.test("ba"); return "no"; } return CELL.lastIndex ? "yes" : "no";')}`,
  "a regular expression that goes on, whose place is read before it is set": `const CELL = /a/g;\n${q('const d = await item(ctx, id); const was = CELL.lastIndex; CELL.lastIndex = 0; CELL.test("ba"); return was && d?.n ? "yes" : "no";')}`,
  "a regular expression that goes on, whose place is read after a wait": `const CELL = /a/g;\nexport const g = action({ args: {}, handler: async (_ctx: any, { s }: any) => { CELL.lastIndex = 0; CELL.exec(s); await fetch("https://a.example"); return CELL.lastIndex; } });\n${q('const d = await item(ctx, id); CELL.lastIndex = 0; return CELL.test("a") ? d?.name : "no";')}`,
  "a regular expression that goes on, whose place is moved": `const CELL = /a/g;\n${q('const d = await item(ctx, id); if (d?.n === 0) { CELL.lastIndex = 0; CELL.lastIndex++; return "no"; } CELL.lastIndex += 0; return CELL.test("a") ? "no" : "yes";')}`,
  "a regular expression that goes on, with a wait in between": `const CELL = /a/g;\nexport const g = action({ args: {}, handler: async (_ctx: any, { s }: any) => { CELL.lastIndex = 0; let n = 0; while (CELL.exec(s)) { n++; await fetch("https://a.example"); } return n; } });\n${q('const d = await item(ctx, id); CELL.lastIndex = 0; return CELL.test("a") ? d?.name : "no";')}`,
  "a map that is given to what is not followed": `const SEEN = new Map<string, boolean>([["b", false]]);\nexport const uses: Record<string, (m: Map<string, boolean>) => void> = { put: (m) => { m.set("a", true); } };\n${q('if (SEEN.get("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) uses[on ? "put" : "x"]!(SEEN); return "no";')}`,
};
const LEFT: Record<string, string> = {
  "a local of a function that a list calls as the module loads": `const uses: Record<string, (s: Set<string>) => number> = { size: (s) => s.size };\nconst SIZES = ["a", "b"].map((k) => { const seen = new Set<string>(); seen.add(k); return uses["size"]!(seen); });\n${q("const d = await item(ctx, id); return [SIZES, d!.n];")}`,
  "a function of Convex, and a reference to it": `import { internalMutation } from "./_generated/server";\nimport { internal } from "./_generated/api";\nexport const lend = internalMutation({ args: {}, handler: async (ctx: any) => { await ctx.db.insert("items", { n: 1 }); } });\nconst run = (...all: unknown[]) => all.length;\nexport const uses = { run, get: () => lend, books: () => internal.left0.lend };\n${q("const d = await item(ctx, id); return [run(internal.left0.lend, 1), d!.n];")}`,
  "a list that asyncMap reads": `import { asyncMap } from "convex-helpers";\nconst KEYS = [{ key: "a", on: ["x"] }, { key: "b", on: [] }];\n${q("return await asyncMap(KEYS, async (k) => { const d = await item(ctx, id); return [k.key, d!.n]; });")}`,
  "a function that only the module puts in another's place": `const say: { of(n: number): string } = { of: (n) => String(n) };\nsay.of = (n) => \`n\${n}\`;\n${q("const d = await item(ctx, id); return say.of(d!.n);")}`,
  "a client made once": `class Client { ask() { return 1; } }\nlet client: Client | undefined;\nfunction get() { if (!client) client = new Client(); return client; }\n${q("const d = await item(ctx, id); return d ? get().ask() : 0;")}`,
  "the same, by ??=": `class Client { ask() { return 1; } }\nlet client: Client | undefined;\nconst get = () => (client ??= new Client());\n${q("const d = await item(ctx, id); return d ? get().ask() : 0;")}`,
  "a static one": `class Client { static one?: Client; static get() { if (!Client.one) Client.one = new Client(); return Client.one; } ask() { return 1; } }\n${q("const d = await item(ctx, id); return d ? Client.get().ask() : 0;")}`,
  "a field of what the call makes, by a method too": `class Money { note?: string; constructor(readonly n: number) {} plus(x: Money) { return new Money(this.n + x.n); } }\n${q('const d = await item(ctx, id); const a = new Money(d!.n).plus(new Money(1)); if (d!.n) a.note = "x"; return [a.n, a.note, a instanceof Money];')}`,
  "its own, given to the same function": `const s = { ok: false };\nconst same = (x: { ok: boolean }) => x;\n${q('const mine = same({ ok: false }); const d = await item(ctx, id); if (d?.n === 0) mine.ok = true; return [mine.ok, same(s).ok];')}`,
  "its own, through a helper's local": `type S = { ok: boolean };\nconst s: S = { ok: false };\nfunction orElse(x: S, y?: S): S { const g = y ?? x; return g; }\n${q('const mine = orElse({ ok: false }); const d = await item(ctx, id); if (d?.n === 0) mine.ok = true; return [mine.ok, orElse(s).ok];')}`,
  "read, copied and changed": `const NAMES = ["b", "a"];\n${q("const d = await item(ctx, id); const mine = [...NAMES]; mine.push(d!.name); return mine.sort();")}`,
  "a sorted copy": `const NAMES = ["b", "a"];\n${q("const d = await item(ctx, id); return NAMES.map((n) => n + d!.name).sort();")}`,
  // Constants, however they are read.
  "an entry that a helper gives": `const PLANS: Record<string, { n: number; names: string[] }> = { a: { n: 1, names: ["x"] }, b: { n: 2, names: [] } };\nconst planOf = (k: string) => PLANS[k] ?? PLANS.b!;\n${q('const d = await item(ctx, id); const p = planOf(d!.name); return p.names.includes("x") ? p.n : p.names.length;')}`,
  "one that a helper is given": `const PLANS: Record<string, { n: number; names: string[] }> = { a: { n: 1, names: ["x"] }, b: { n: 2, names: [] } };\nfunction count(all: typeof PLANS, by: number) { let n = 0; for (const [, p] of Object.entries(all)) n += p.n * by; return n; }\n${q('const d = await item(ctx, id); return count(PLANS, d!.n);')}`,
  "what the handler gives": `const PLANS: Record<string, { n: number; names: string[] }> = { a: { n: 1, names: ["x"] }, b: { n: 2, names: [] } };\n\n${q('const d = await item(ctx, id); return { d, plan: PLANS[d!.name] ?? null, all: Object.keys(PLANS) };')}`,
  "a record of functions": `const HOW: Record<string, (n: number) => number> = { a: (n) => n + 1, b: (n) => n * 2 };\n${q('const d = await item(ctx, id); const f = HOW[id] ?? HOW.a!; return [f(d!.n), HOW["b"]!(d!.n)];')}`,
  "a list that is searched, copied and joined": `const ROLES = [{ name: "a", can: ["x"] }, { name: "b", can: [] }];\n${q('const d = await item(ctx, id); const r = ROLES.find((x) => x.name === d!.name) ?? ROLES[0]!; return [r.can.join(), ROLES.map((x) => x.name).sort(), ROLES.filter((x) => x.can.length).length, [...ROLES].reverse()[0]!.name];')}`,
  "a regular expression": `const WORD = /^a$/i;\n${q('const d = await item(ctx, id); return [WORD.test(d!.name), d!.name.replace(WORD, "b")];')}`,
  "a function that calls another, that calls it: what it does not write": `const NAMES = { a: { key: "a" }, b: { key: "b" } };\nfunction one(s: { key: string }, n: number): string { return n > 2 ? s.key : two(s, n); }\nfunction two(s: { key: string }, n: number): string { return s.key + one(s, n + 1); }\n${q('const d = await item(ctx, id); return [one(NAMES.a, 0), d!.n];')}`,
  "a warning that is given once": `let warned = false;\nfunction warn() { if (!warned) { warned = true; console.warn("old"); } }\n${q("const d = await item(ctx, id); if (!d) warn(); return d;")}`,
  "a flag that only leaves out a line of the log": `let told = false;\n${q('const d = await item(ctx, id); if (d!.name.length > 1 && !told) { told = true; console.info("long", d!.name); } return d!.n;')}`,
  "the same, by a function that leaves early": `let told = false;\nfunction once(s: string) { if (told) return; told = true; console.info("once", s); }\n${q('const d = await item(ctx, id); once(d!.name); return d!.n;')}`,
  "the same, of what the test has found": `let told = false;\n${q('const d = await item(ctx, id); if (d && !told) { told = true; console.info("first", d.name, { n: d.n }); } return d!.n;')}`,
  "the same, of a row that is there by the test": `let told = false;\n${q('const d = await ctx.db.get(id as never); if (d !== null && !told) { told = true; console.info("first", (d as any).name); } return d;')}`,
  "the same, where the test asks for the flag first": `let told = false;\n${q('const d = await item(ctx, id); if (!told && !!d && d.n !== 7) { told = true; console.info("first", d.name); } return d!.n;')}`,
  "the same, of names, texts and what is written out of them": `let told = false;\n${q('const d = await item(ctx, id); const what = "x"; if (!told) { told = true; console.info(`first ${what} ${1}`, { id, on, all: [what, -1, null, undefined] }); } return d!.n;')}`,
  "the same, of a variable of the environment, in a function that says something else": `import { env } from "./_generated/server";\nlet told = false;\nfunction isClosed() { if (env.CLOSED !== "1") return false; if (!told) { told = true; console.warn(\`closed by \${env.WHO ?? "nobody"}\`); } return true; }\n${q('const d = await item(ctx, id); return isClosed() ? d!.n : null;')}`,
  "the same, of one that has no other text": `import { env as vars } from "./_generated/server";\nlet told = false;\n${q('const d = await item(ctx, id); if (!told) { told = true; console.warn(\`closed by \${vars.WHO}\`); } return d!.n;')}`,
  "the same, of one of `process.env`": `let told = false;\n${q('const d = await item(ctx, id); if (!told) { told = true; console.warn(\`closed by \${process.env.WHO ?? "nobody"}\`); } return d!.n;')}`,
  "the same, where the flag is compared": `let told = false;\n${q('const d = await item(ctx, id); if (told === false) { told = true; console.warn("once"); } return d!.n;')}`,
  "the same, set after the test, by a number": `let told = 0;\n${q('const d = await item(ctx, id); if (!told) console.info("once"); told = 1; return d!.n;')}`,
  "one that goes on, where the language starts it again": `const WORD = /a/g;\n${q('const d = await item(ctx, id); return [d!.name.replace(WORD, "b"), "aXa".split(WORD).length, [..."aa".matchAll(WORD)].length];')}`,
  "a class with methods that only read": `class Money { constructor(readonly n: number) {} plus(x: Money) { return new Money(this.n + x.n); } }\nconst ONE = new Money(1);\n${q('const d = await item(ctx, id); return ONE.plus(new Money(d!.n)).n;')}`,
  "a registry that is filled as the module loads": `const KINDS = new Map<string, number>();\nfunction register(k: string, n: number) { KINDS.set(k, n); }\nregister("a", 1);\nregister("b", 2);\n${q('const d = await item(ctx, id); return [KINDS.get("a"), d!.n];')}`,
  "a counter that is made for the call": `function counter() { let n = 0; return () => n++; }\n${q('const d = await item(ctx, id); const next = counter(); next(); return [next(), d!.n];')}`,
  "a schema of a package": `import { z } from "zod";\nconst Name = z.object({ name: z.string() });\n${q('const d = await item(ctx, id); return Name.parse({ name: d!.name });')}`,
  "an index without a type": `const N: any = { a: { b: 1 } };\n${q('const d = await item(ctx, id); return [N.a.b, d!.n];')}`,
  // Objects of the call's own, made of what is at module level.
  "objects made of a list, by map": `const KINDS: Array<{ kind: string; tags: string[] }> = [{ kind: "a", tags: [] }];\n${q('const d = await item(ctx, id); const out = KINDS.map((k) => ({ kind: k.kind, of: k, n: 0, rows: [] as string[] })); for (const o of out) { o.n += d!.n; o.rows.push(d!.name); } return out;')}`,
  "a copy that filter gives": `const KINDS: Array<{ kind: string; tags: string[] }> = [{ kind: "a", tags: [] }];\n${q('const d = await item(ctx, id); const mine = KINDS.filter((k) => k.kind !== id); mine.push({ kind: d!.name, tags: [] }); mine.sort(); return mine;')}`,
  "a copy with a list of its own": `const DEFAULTS = { n: 1, tags: ["a"] };\n${q('const d = await item(ctx, id); const mine = { ...DEFAULTS, tags: [] as string[] }; mine.n = d!.n; mine.tags.push(d!.name); return mine;')}`,
  "what structuredClone gives": `const DEFAULTS = { n: 1, tags: ["a"] };\n${q('const d = await item(ctx, id); const mine = structuredClone(DEFAULTS); mine.tags.push(d!.name); return mine;')}`,
  "an object that holds one, whose other fields change": `const DEFAULTS = { n: 1, tags: ["a"] };\n${q('const d = await item(ctx, id); const mine: { by: { n: number; tags: string[] }; seen: string[] } = { by: DEFAULTS, seen: [] }; mine.seen.push(d!.name); mine.by = { n: d!.n, tags: [] }; return mine;')}`,
  "what a record is filled with, by reduce": `const KINDS: Array<{ kind: string; tags: string[] }> = [{ kind: "a", tags: [] }];\n${q('const d = await item(ctx, id); const mine = KINDS.reduce((all, k) => { all[k.kind] = d!.n; return all; }, {} as Record<string, number>); mine.b = d!.n; return mine;')}`,
  "a map made of a list": `const KINDS: Array<{ kind: string; tags: string[] }> = [{ kind: "a", tags: [] }];\n${q('const d = await item(ctx, id); const mine = new Map(KINDS.map((k) => [k.kind, k])); mine.set(id, { kind: d!.name, tags: [] }); mine.delete("a"); return [...mine.keys()];')}`,
  "a method that reads by `this`": `const box = { names: ["a", "b"], has(k: string) { return this.names.includes(k); } };\n${q('const d = await item(ctx, id); return box.has(d!.name);')}`,
  "a list of functions that is filled as the module loads": `const checks: any[] = [];\nchecks.push((k: string) => k !== "z");\n${q('const d = await item(ctx, id); return [checks[0](d!.name), d!.n];')}`,
  "a record of functions that is filled as the module loads": `const checks: Record<string, any> = {};\nchecks.name = (k: string) => k !== "z";\n${q('const d = await item(ctx, id); return [checks["name"](d!.name), d!.n];')}`,
  "an object with a function, given back by the function that takes it": `const tool = (x: any) => x;\nconst one: any = tool({ run: (k: string) => k + "!" });\n${q('const d = await item(ctx, id); return one.run(d!.name);')}`,
  "put in what the call makes": `const KINDS = ["a", "b"];\n${q('const d = await item(ctx, id); const mine: { kinds?: string[]; n: number } = { n: 0 }; mine.kinds = KINDS; mine.n = d!.n; return [mine.kinds.length, mine.n];')}`,
  "put in the ctx, and in a copy of it": `const KINDS = ["a", "b"];\n${q('(ctx as any).kinds = KINDS; const mine: any = { ...ctx }; mine.more = KINDS; const d = await item(ctx, id); return [(ctx as any).kinds.length, mine.more.length, d!.n];')}`,
  "by a method that no class overrides otherwise": `class Names { all = ["a"]; has(k: string) { return this.all.includes(k); } }\nclass More extends Names { has(k: string) { return this.all.indexOf(k) >= 0; } }\nconst names: Names = new More();\n${q('const d = await item(ctx, id); return names.has(d!.name);')}`,
  "a client of a component, given an action's ctx": `import { Index } from "some-index";\nconst index = new Index();\nexport const g = action({ args: {}, handler: async (ctx, { id }: any) => { await index.add(ctx, { id }); } });\n${q("const all = index.of(id); return [all, await item(ctx, id)];")}`,
  "put in the lists of a map that the call makes": `type Shelf = { key: string; tags: string[] };\nconst ROWS: Shelf[] = [{ key: "a", tags: [] }, { key: "b", tags: ["t"] }];\nexport const SHELVES: ReadonlyMap<string, Shelf> = new Map(ROWS.map((r) => [r.key, r]));\nexport const shelfOf = (k: string) => SHELVES.get(k) ?? null;\ntype Run = { k: string; shelf: Shelf | null };\n${q('const d = await item(ctx, id); const runs: Run[] = ["a", "b", "z", "a"].map((k) => ({ k, shelf: shelfOf(k) })); const by = new Map<string, Run[]>(); for (const run of runs) (by.get(run.k) ?? by.set(run.k, []).get(run.k)!).push(run); return [[...by.values()].map((x) => x.length), d!.n];')}`,
  "put in the lists of a map that the call makes, which have a name": `type Shelf = { key: string; tags: string[] };\nconst ROWS: Shelf[] = [{ key: "a", tags: [] }, { key: "b", tags: ["t"] }];\nexport const SHELVES: ReadonlyMap<string, Shelf> = new Map(ROWS.map((r) => [r.key, r]));\nexport const shelfOf = (k: string) => SHELVES.get(k) ?? null;\ntype Run = { k: string; shelf: Shelf | null };\n${q('const d = await item(ctx, id); const runs: Run[] = ["a", "b", "z", "a"].map((k) => ({ k, shelf: shelfOf(k) })); const by = new Map<string, Run[]>(); for (const run of runs) { let all = by.get(run.k); if (!all) { all = []; by.set(run.k, all); } all.push(run); } return [[...by.values()].map((x) => x.length), d!.n];')}`,
  "put in the lists of a record that the call makes": `type Shelf = { key: string; tags: string[] };\nconst ROWS: Shelf[] = [{ key: "a", tags: [] }, { key: "b", tags: ["t"] }];\nexport const SHELVES: ReadonlyMap<string, Shelf> = new Map(ROWS.map((r) => [r.key, r]));\nexport const shelfOf = (k: string) => SHELVES.get(k) ?? null;\ntype Run = { k: string; shelf: Shelf | null };\n${q('const d = await item(ctx, id); const runs: Run[] = ["a", "b", "z", "a"].map((k) => ({ k, shelf: shelfOf(k) })); const by: Record<string, Run[]> = {}; for (const run of runs) (by[run.k] ??= []).push(run); return [Object.keys(by), by.a!.length, d!.n];')}`,
  "a function of a table, called by its key in a `try`": `type Rule = { check?: (k: string, n: number) => string; label: string; seen: string[] };\nconst RULES: Record<string, Rule> = { a: { label: "A", seen: [], check: (k, n) => k + n }, b: { label: "B", seen: [], check(k) { if (k === "b") throw new Error("b"); return this.label + k; } }, c: { label: "C", seen: [] } };\n${q('const d = await item(ctx, id); const out: string[] = []; for (const k of ["a", "b", "c", "x"]) { const r = RULES[k]; if (!r || !r.check) continue; try { out.push(r.check(k, d!.n)); } catch { out.push("failed"); } } return out;')}`,
  "a function of a table, whose entry is given to a function": `type Rule = { check?: (k: string, n: number) => string; label: string; seen: string[] };\nconst RULES: Record<string, Rule> = { a: { label: "A", seen: [], check: (k, n) => k + n }, b: { label: "B", seen: [], check(k) { if (k === "b") throw new Error("b"); return this.label + k; } }, c: { label: "C", seen: [] } };\nfunction ask(spec: Rule, n: number) { try { return spec.check?.("k", n) ?? "none"; } catch { return "failed"; } }\n${q('const d = await item(ctx, id); return [ask(RULES.a!, d!.n), ask(RULES.b!, 1), ask(RULES.c!, 2)];')}`,
  "the functions of two tables, in one list": `type Part = { size(): number };\nconst A: Part[] = [{ size: () => 1 }];\nconst B: Part[] = [{ size: () => 2 }, { size: () => 3 }];\n${q('const d = await item(ctx, id); return [[...A, ...B].reduce((n, t) => n + t.size(), 0), d!.n];')}`,
  "what reads and writes texts, and keeps nothing between two calls": `const loose = new TextDecoder();\nconst strict = new TextDecoder("utf-8", { fatal: true });\nconst encoder = new TextEncoder();\nconst money = new Intl.NumberFormat("en", { minimumFractionDigits: 2 });\n${q('const d = await item(ctx, id); const b = encoder.encode(d!.name); let bad = ""; try { strict.decode(new Uint8Array([0x61, 0xc3])); } catch { bad = "bad"; } return [bad, strict.decode(b), loose.decode(b), loose.decode(b, { stream: false }), money.format(d!.n)];')}`,
  "asked for a key by a method of every object": `const TABLE: Record<string, { n: number }> = { a: { n: 1 } };\n${q('const d = await item(ctx, id); return [Object.prototype.hasOwnProperty.call(TABLE, "a"), Object.hasOwn(TABLE, id), {}.hasOwnProperty.call(TABLE, "b"), Object.prototype.propertyIsEnumerable.call(TABLE, "a"), d!.n];')}`,
  "returned in a `try`, by a function too": `const NOT_FOUND = { status: 404, tags: ["x"] };\nconst none = () => { try { return NOT_FOUND; } catch { return null; } };\n${q('try { const d = await item(ctx, id); if (!d) return NOT_FOUND; return [none()?.status, d.n]; } catch { return "retry"; }')}`,
  "a record of functions, walked by its keys": `type Sink = { create(n: number): string[]; flush(all: string[]): number; pending: (all: string[]) => boolean };\nconst SINKS: Record<string, Sink> = { mail: { create: (n) => [String(n)], flush: (all) => all.length, pending: (all) => all.length > 0 }, log: { create: () => [], flush: () => 0, pending: () => false } };\nfunction all(n: number) { const out: Record<string, unknown> = {}; for (const k of Object.keys(SINKS)) { const s = SINKS[k]!; const made = s.create(n); out[k] = [s.pending(made), s.flush(made)]; } return out; }\n${q("const d = await item(ctx, id); return all(d!.n);")}`,
  "a cursor whose field is a function that the caller gives": `type Input = { at: number; wanted: () => boolean };\nconst START: Input = { at: 0, wanted: () => true };\nfunction walk(input: Input) { return input.wanted() ? input.at + 1 : input.at; }\n${q("const d = await item(ctx, id); return [walk(START), walk({ ...START, wanted: () => d!.n > 0 }), walk({ at: 5, wanted: () => false })];")}`,
  "put in an object of the call that is given to a function that reads it": `const KINDS = [{ k: "a" }, { k: "b" }];\nconst size = (o: Record<string, unknown[]>) => Object.keys(o).length + o.a!.length;\n${q('const by: Record<string, { k: string }[]> = { a: [], b: [] }; for (const t of KINDS) by[t.k]!.push(t); const d = await item(ctx, id); return [size(by), d!.n];')}`,
  "a regular expression that goes on, whose place is read after the start": `const CELL = /\[(\w+)\]/g;\nfunction parts(text: string) { const out: string[] = []; let end = 0; CELL.lastIndex = 0; for (let m = CELL.exec(text); m; m = CELL.exec(text)) { out.push(text.slice(end, m.index), m[1]!); end = CELL.lastIndex; } return [...out, text.slice(end)]; }\nconst placeOf = (s: string) => { CELL.lastIndex = 0; return CELL.test(s) ? CELL.lastIndex : -1; };\n${q('const d = await item(ctx, id); return [parts("a [b] c [d] e"), parts("none"), placeOf("x[y]z"), placeOf(""), d!.n];')}`,
  "a regular expression that goes on, from the start in each function": `const CELL = /a/g;\nconst cells = (s: string) => { const out: number[] = []; CELL.lastIndex = 0; let m: RegExpExecArray | null; while ((m = CELL.exec(s))) out.push(m.index); return out; };\nconst has = (s: string) => { if (!s) return false; CELL.lastIndex = 0; return CELL.test(s); };\n${q('const d = await item(ctx, id); return [has("ba"), cells("aXa"), has("a"), ["a", "b", "a"].map((s) => { CELL.lastIndex = 0; return CELL.test(s); }), d!.n];')}`,
};

/**
 * Those of `REFUSED` whose write is in a way that is not followed, to a constant that is all the app's own data: the function
 * converts, the constant is frozen as its module has loaded, and it is the write that throws. The next tenant is told nothing.
 */
const THROWS: ReadonlySet<string> = new Set([
  "by a function that an object is given in the place of its own",
  "by a function that Object.assign puts in the place of another",
  "by a function that is put there by another name of the object",
  "by a function that is put in the place of another",
  "of a function that is handed on too",
  "by the function that JSON.stringify is given",
  "in a field of an instance, taken apart",
  "in a field of an instance, by a name in quotes",
  "in a field of an instance, by Object.values",
  "in a field of an instance, taken from `this`",
  "in a field that a constructor declares",
  "in a field of an instance that is given to a function",
  "by a method of the object that holds it",
  "by a method that is put in the object that holds it",
  "by what holds what it is put in",
  "by a setter",
  "by a method that another replaced",
  "by a method that is put there by another name",
  "by a function in a list, whose `this` is the list",
  "by a method of every object, called on it",
  "by a function of a table, by the name of a pair",
  "by a function of a table, that a function put there",
  "by a function of a table, that is put there by another name of an entry",
  "by a function of a table, whose `this` is the entry",
  "by the inner list of a map, with another name",
  "what is said to be a decoder",
  "by a function that is put there by another name, whose type says nothing",
  "by the list that is put in the place of the first, in an object",
]);
/** Constants that nothing writes to, by uses that cannot be followed to the end: each converts, and is frozen. */
const FROZEN: Record<string, string> = {
  "a record of rows, read by its key and taken apart": `type Entry = { source: string; title: string; tags: string[] };\nconst BOOKS: Record<string, Entry> = { a: { source: "x", title: "A", tags: ["t"] } };\nfunction shown(k: string) { const { source: _s, ...rest } = BOOKS[k]!; return rest; }\nexport const uses = { shown };\n${q('const d = await item(ctx, id); return [shown("a"), d!.n];')}`,
  "a record of lists of regular expressions": `type Kind = "isbn" | "issn";\nconst PATTERNS: Record<Kind, readonly RegExp[]> = { isbn: [/^items/, /^97[89]/i], issn: [/^x/] };\nconst is = (k: Kind, s: string) => PATTERNS[k].some((p) => p.test(s));\n${q('const d = await item(ctx, id); return [is("isbn", id), is("issn", id), d!.n];')}`,
  "a default that is returned": `type Shelf = { width: number; books: string[] };\nconst EMPTY_SHELF: Shelf = { width: 3, books: [] };\nconst wide = (n: number) => n * 2;\nconst orEmpty = (s: Shelf | undefined): Shelf => s ?? EMPTY_SHELF;\nexport const uses = { orEmpty };\n${q("const d = (await ctx.db.get(id as never)) as unknown as { shelf?: Shelf } | null; const s = orEmpty(d?.shelf); return [wide(s.width), s];")}`,
  "a list handed on with a cast": `type Line = { sku: string; price: number };\nconst LINES = [{ sku: "a", price: 2 }, { sku: "b", price: 3 }];\nfunction sum(all: readonly Line[], by: (l: Line) => number) { let t = 0; for (const l of all) t += by(l); return t; }\nfunction price(all: unknown) { return sum(all as readonly Line[], (l) => l.price); }\n${q("const d = await item(ctx, id); return price(LINES) + d!.n;")}`,
  "a list of texts, in what a package is given": `import { Library } from "some-library";\nconst EXPAND = ["author", "copies"];\n${q("const d = await item(ctx, id); return [new Library().retrieve(id, { expand: EXPAND }), d!.n];")}`,
  "a list of entries that hold functions": `type Words = { name: string };\nconst TEMPLATES = [{ key: "due", subject: (w: Words) => \`due: \${w.name}\` }, { key: "lost", subject(w: Words) { return \`\${this.key}: \${w.name}\`; } }];\nfunction subjects(words: Words) { const out: string[] = []; for (const t of TEMPLATES) out.push(t.subject(words)); return out; }\nconst find = (k: string) => TEMPLATES.find((t) => t.key === k)!;\nexport const uses = { find };\n${q('const d = await item(ctx, id); return [subjects(d!), find("lost").subject(d!)];')}`,
  "a map made of a list": `type Loan = { key: string; days: number; notes: string[] };\nconst LIST: Loan[] = [{ key: "short", days: 7, notes: [] }, { key: "long", days: 30, notes: ["n"] }];\nconst BY_KEY: ReadonlyMap<string, Loan> = new Map(LIST.map((x) => [x.key, x]));\nconst loan = (k: string): Loan | undefined => BY_KEY.get(k);\nexport const loans = { loan };\n${q('const d = await item(ctx, id); return [loan("long"), loan(id), d!.n];')}`,
  "written as its module loads, then frozen": `type P = { seats: number; tags: string[] };\nconst PLANS: Record<string, P> = { free: { seats: 1, tags: [] } };\nPLANS.team = { seats: 5, tags: ["t"] };\nfunction add(k: string, p: P) { PLANS[k] = p; }\nadd("big", { seats: 9, tags: [] });\nconst plan = (k: string) => { const { tags: _t, ...rest } = PLANS[k]!; return rest; };\nexport const uses = { plan };\n${q('const d = await item(ctx, id); return [plan("team"), plan("big"), d!.n];')}`,
  "what is in another constant, in itself, and in two": `type Node = { name: string; next?: Node; all: string[] };\nconst LEAF: Node = { name: "leaf", all: [] };\nconst ROOT: Node = { name: "root", next: LEAF, all: [] };\nconst root = () => ROOT;\nconst leaf = () => LEAF;\nexport const uses = { root, leaf };\n${q("const d = await item(ctx, id); return [root(), leaf(), d!.n];")}`,
  "readonly, as const, and what satisfies a type": `const KINDS = ["a", "b"] as const;\nconst RULES = { a: { max: 1, on: ["x"] }, b: { max: 2, on: [] } } as const satisfies Record<(typeof KINDS)[number], { max: number; on: readonly string[] }>;\nconst rule = (k: (typeof KINDS)[number]) => { const { on: _o, ...rest } = RULES[k]; return rest; };\nexport const uses = { rule };\n${q("const d = await item(ctx, id); return [KINDS.map((k) => rule(k)), d!.n];")}`,
  "a map of constants that is filled as its module loads": `type Shelf = { key: string; tags: string[] };\nconst A: Shelf = { key: "a", tags: ["t"] };\nconst B: Shelf = { key: "b", tags: [] };\nconst SHELVES = new Map<string, Shelf>();\nfor (const s of [A, B]) SHELVES.set(s.key, s);\nexport const uses: Record<string, (s: Shelf) => string[]> = { tags: (s) => s.tags };\n${q('const d = await item(ctx, id); return [uses[d!.n < 9 ? "tags" : "x"]!(SHELVES.get("a")!), d!.n];')}`,
  "a map of constants that is given to a function that only reads it": `type Shelf = { key: string; tags: string[] };\nconst A: Shelf = { key: "a", tags: ["t"] };\nconst B: Shelf = { key: "b", tags: [] };\nconst SHELVES: ReadonlyMap<string, Shelf> = new Map([A, B].map((s) => [s.key, s]));\nconst find = (all: ReadonlyMap<string, Shelf>, k: string) => all.get(k)!;\nexport const uses: Record<string, (s: Shelf) => string[]> = { tags: (s) => s.tags };\n${q('const d = await item(ctx, id); return [uses[d!.n < 9 ? "tags" : "x"]!(find(SHELVES, "a")), d!.n];')}`,
};

/** A cache and a list that a package has: `REFUSED`, for what a type says of it, and for `any`. */
/** (Where an app has them: what is in its own folder is no file of the program unless one of them names it.) */
const LIBRARY_AT = "../node_modules/some-cache/index.d.ts";
const LIBRARY = 'export class Cache<K, V> { has(k: K): boolean; get(k: K): V | undefined; set(k: K, v: V): this }\nexport class Store { get(k: string): boolean | undefined; set(k: string, v: boolean): Promise<void> }\nexport class List { allow(k: string): void; is(k: string): boolean; info(k: string): void }\nexport function send(what: unknown): Promise<number>\n';
const BY_PACKAGE: Record<string, string> = {
  "given to a helper with its load": `const cache = new Cache<string, boolean>();\nasync function cached(c: Cache<string, boolean>, k: string, load: () => Promise<boolean>) { if (c.has(k)) return c.get(k)!; const d = await load(); c.set(k, d); return d; }\n${q('return (await cached(cache, id, async () => (await item(ctx, id))?.n === 0)) ? "yes" : "no";')}`,
  "by another name": `const cache = new Cache<string, boolean>();\n${q('const c = cache; if (c.get(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) c.set(id, true); return "no";')}`,
  "by a function that gives it": `const cache = new Cache<string, boolean>();\nconst get = () => cache;\n${q('if (get().get(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) get().set(id, true); return "no";')}`,
  "in an object": `const cache = new Cache<string, boolean>();\nconst all = { cache };\n${q('if (all.cache.get(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) all.cache.set(id, true); return "no";')}`,
  "by a method that is not known, whose result nobody has": `const list = new List();\n${q('if (list.is(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) list.allow(id); return "no";')}`,
  "in an object, waited for": `const all = { cache: new Cache<string, boolean>() };\n${q('if (all.cache.get(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) await all.cache.set(id, true); return "no";')}`,
  "in an object, with `void`": `const all = { cache: new Cache<string, boolean>() };\n${q('if (all.cache.get(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) void all.cache.set(id, true); return "no";')}`,
  "in a list, waited for": `const all = [new Cache<string, boolean>()];\n${q('if (all[0]!.get(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) await all[0]!.set(id, true); return "no";')}`,
  "in a static field, waited for": `class All { static cache = new Cache<string, boolean>(); }\n${q('if (All.cache.get(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) await All.cache.set(id, true); return "no";')}`,
  "by a function that gives it, waited for": `const cache = new Cache<string, boolean>();\nconst get = () => cache;\n${q('if (get().get(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) await get().set(id, true); return "no";')}`,
  "by an action, which gives a Promise nobody waits for": `const all = { store: new Store() };\nexport const g = action({ args: {}, handler: async (_ctx: any, { id }: any) => { all.store.set(id, true); } });\n${q('if (all.store.get(id)) return "yes"; const d = await item(ctx, id); return d ? "no" : "none";')}`,
  "in an object of the call, waited for": `const cache = new Cache<string, boolean>();\n${q('const mine = { cache }; if (mine.cache.get(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) await mine.cache.set(id, true); return "no";')}`,
};

/** The app of a case that is more than one file; `a.ts` has the query. */
const FILES: Record<string, Record<string, string>> = {
  "from another file": { "state.ts": "export const ok = new Set<string>();\n", "a.ts": `import { ok } from "./state";\n${HEAD}${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) ok.add("a"); return "no";')}` },
  "exported again, under another name": { "state.ts": "export const ok = new Set<string>();\n", "all.ts": 'export { ok as seen } from "./state";\n', "a.ts": `import { seen as was } from "./all";\n${HEAD}${q('if (was.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) was.add("a"); return "no";')}` },
  "a module taken whole": { "state.ts": "export const ok = new Set<string>();\n", "all.ts": 'export * from "./state";\n', "a.ts": `import * as state from "./all";\n${HEAD}${q('if (state.ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) state.ok.add("a"); return "no";')}` },
  "a module taken whole, handed on": { "state.ts": "export const ok = new Set<string>();\n", "a.ts": `import * as state from "./state";\n${HEAD}function put(s: typeof state) { s.ok.add("a"); }\n${q('if (state.ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) put(state); return "no";')}` },
  "in a constant that is frozen, and filled by another module": { "state.ts": "export const NAMES: Record<string, { n: number }> = { a: { n: 1 } };\nexport const ALL = { names: NAMES };\nexport const uses = { get: () => [NAMES, ALL] };\n", "more.ts": 'import { NAMES } from "./state";\nNAMES.b = { n: 2 };\n', "a.ts": `import { ALL } from "./state";\n${HEAD}${q("const d = await item(ctx, id); return [ALL.names.b, d];")}` },
  "filled with what cannot be frozen": { "a.ts": `${HEAD}class Log { ok = false; }\nconst LOGS: Record<string, { ok: boolean }> = {};\nLOGS.a = new Log();\nexport const uses = { get: () => LOGS };\n${q("const d = await item(ctx, id); return [LOGS, d];")}` },
  "filled by another module, after its own has frozen it": { "state.ts": "export const NAMES: Record<string, { n: number }> = { a: { n: 1 } };\nexport const uses = { get: () => NAMES };\n", "more.ts": 'import { NAMES } from "./state";\nNAMES.b = { n: 2 };\n', "a.ts": `import { NAMES } from "./state";\n${HEAD}${q("const d = await item(ctx, id); return [NAMES.b, d];")}` },
  "a flag, by the function that sets it": { "state.ts": "let ok = false;\nexport const is = () => ok;\nexport default function open() { ok = true; }\n", "a.ts": `import open, { is } from "./state";\n${HEAD}${q('if (is()) return "yes"; const d = await item(ctx, id); if (d?.n === 0) open(); return "no";')}` },
  "a default export": { "state.ts": "export default new Set<string>();\n", "a.ts": `import ok from "./state";\n${HEAD}${q('if (ok.has("a")) return "yes"; const d = await item(ctx, id); if (d?.n === 0) ok.add("a"); return "no";')}` },
  "a default export, by a function": { "state.ts": "const one = { ok: false };\nexport default function state() { return one; }\n", "a.ts": `import get from "./state";\n${HEAD}${q('if (get().ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) get().ok = true; return "no";')}` },
  "a value of a builder's own ctx": {
    "lib.ts": 'import { customCtx, customQuery } from "convex-helpers/server/customFunctions";\nimport { query } from "./_generated/server";\nexport const userQuery = customQuery(query, customCtx(async (ctx) => { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("no"); return { userId: who.subject }; }));\n',
    "a.ts": 'import { userQuery } from "./lib";\nconst seen = new Set<string>();\nexport const f = userQuery({ args: {}, handler: async (ctx: any) => { const was = seen.size; seen.add(ctx.userId); return [was, await ctx.db.query("items").collect()]; } });\n',
  },
  // (On its own: what `__proto__` does goes for all of a project.)
  "in an object that another is made from": { "a.ts": `${HEAD}const C = { __proto__: { ok: false } } as unknown as { ok: boolean };\nexport const uses = { get: () => C };\n${q('if (uses.get().ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) uses.get().ok = true; return "no";')}` },
};

const fileOf = (kind: string, i: number) => `${kind}${i}.ts`;
const ITEM = /`.+` outlives a call: one isolate of Ember serves several shards, so what one tenant's call leaves there may be shared with another's\. `[^]+` \([\w./]+:\d+\) is the first use that is not known to leave it as it is\./;
/** A package, or the app, that adds a method to the language's own. */
const ADDED: Record<string, string> = {
  "globals.d.ts": "declare namespace WebAssembly { interface Module { more: 1 } }\ninterface Array<T> { second(): T; put(x: T): void }\n",
  "read.ts": `${HEAD}const NAMES = ["a", "b"];\nconst bytes = new Uint8Array(3);\n${q("const d = await item(ctx, id); void WebAssembly.instantiate(bytes, { a: { b: (n: number) => n } }); return NAMES.map((n) => n + d!.name);")}`,
  "own.ts": `${HEAD}const NAMES = ["a", "b"];\n${q("const d = await item(ctx, id); NAMES.put(d!.name); return NAMES.length;")}`,
};
/** The query converts, and the module ends with the call that freezes. */
const FREEZES = /export const f = query\(\{ args: \{\}, handler: \(ctx[^]*\ndeepFreeze\(\{ \w+[^]* \}\);\n$/;
const WRITE_THROWS = /Cannot (assign to read only property|add property|define property|delete property)|object is not extensible/;
const STAYS = /query f stays async because .*which outlives a call, and `.*` \(.*\) may change it: one isolate serves several shards, so one tenant's rows could answer another's call/;
let r: MigrateResult;
beforeAll(() => {
  const files = (kind: string, cases: Record<string, string>) => Object.values(cases).map((src, i) => [fileOf(kind, i), HEAD + src] as const);
  r = migrateFiles(Object.fromEntries([...files("refused", REFUSED), ...files("left", LEFT), ...files("frozen", FROZEN)]));
}, 60_000);
const about = (file: string) => r.findings.filter((x) => x.severity === "manual" && x.file === file).map((x) => x.message);
const ofState = (all: MigrateResult) => all.findings.filter((x) => x.code === "module-state");
/** What the cases import: a schema that keeps nothing, and an index that keeps what it is given, by its own key. */
const PACKAGES = () => ({
  "./_generated/server": { ...Object.fromEntries(["query", "action", "internalMutation"].map((k) => [k, (def: unknown) => def])), env: { CLOSED: "1", WHO: "ana" } },
  "./_generated/api": { internal: { left0: { lend: "left0:lend" } } },
  "convex-helpers": { asyncMap: async (all: Iterable<unknown>, f: (x: unknown) => unknown) => Promise.all(Array.from(all, f)) },
  zod: { z: { object: () => ({ parse: (x: unknown) => x }), string: () => 0 } },
  "some-index": { Index: class { private all = new Map<string, unknown>(); add(_: unknown, x: { id: string }) { this.all.set(x.id, x); } of(id: string) { return this.all.get(id) ?? null; } } },
  "some-library": { Library: class { retrieve(id: string, options: { expand: string[] }) { return [id, ...options.expand]; } } },
});
/** What the call of a tenant whose row allows it leaves for the call of one whose row, by the same id, does not: in Convex, nothing. */
async function secondTenant(before: string, after: string): Promise<{ convex: Outcome; first: Outcome; ember: Outcome }> {
  const rows = (n: number) => ({ items: [{ _id: "items:0", _creationTime: 1, n, name: `row ${n}` }] });
  const args = (on: boolean) => ({ id: "items:0", on });
  const run = load(after, "f", PACKAGES());
  const first = runEmber(run, args(true), rows(0));
  const ember = runEmber(run, args(false), rows(1));
  return { convex: await runConvex(load(before, "f", PACKAGES()), args(false), rows(1)), first, ember };
}

describe("a value that outlives the call", () => {
  it("a flag that another module reads by a name of the whole module: refused", () => {
    const flag = `${HEAD}export let told = false;\n${q('const d = await item(ctx, id); if (d && !told) { told = true; console.info("once"); } return "yes";')}`;
    const by = `${HEAD}import * as flags from "./flag";\nconst all = flags;\n${q('const d = await item(ctx, id); return d && all.told ? "yes" : "no";')}`;
    const of = (files: Record<string, string>) => migrateFiles(files).findings.filter((x) => x.severity === "manual").map((x) => x.message).join("\n");
    expect(of({ "flag.ts": flag })).toBe("");
    expect(of({ "flag.ts": flag, "by.ts": by })).toMatch(STAYS);
  });
  // (`fill` may put another `mark` in any object, for all that its types say: what is written in this one is looked at all the same.)
  it.each(["by a method of an object, given ctx", "by a method that gives the object itself", "by a method that a class overrides"])("in an app that gives an object its functions by a key, elsewhere: refused, %s", (name) => {
    const fill = "export function fill(to: Record<string, unknown>, key: string, f: () => unknown) { to[key] = f; }\nexport function swap<T extends object, K extends keyof T>(to: T, key: K, f: T[K]) { to[key] = f; }\nexport class Of { ok = false; mark() { return this; } }\nexport const other = new Of();\nother.mark = () => other;\n";
    const r = migrateFiles({ "a.ts": HEAD + REFUSED[name]!, "fill.ts": fill });
    expect(r.findings.filter((x) => x.severity === "manual" && x.file === "a.ts").map((x) => x.message).join("\n")).toMatch(STAYS);
  });
  const refused = Object.keys(REFUSED).map((k, i) => [k, i] as const);
  it.each(refused.filter(([k]) => THROWS.has(k)))("frozen, and what writes to it throws: %s", async (_, i) => {
    const file = fileOf("refused", i);
    expect(about(file)).toEqual([]);
    expect(r.outputs[file]).toMatch(FREEZES);
    const { convex, first, ember } = await secondTenant(HEAD + Object.values(REFUSED)[i]!, r.outputs[file]!);
    expect(first.error).toMatch(WRITE_THROWS);
    expect(convex).not.toHaveProperty("error");
    // (The second call writes too in some: it throws as well, and is told nothing.)
    if (ember.error === undefined) expect(ember).toEqual(convex);
    else expect(ember.error).toMatch(WRITE_THROWS);
  });
  it.each(Object.keys(FROZEN).map((k, i) => [k, i] as const))("frozen: %s", async (_, i) => {
    const file = fileOf("frozen", i);
    expect(about(file)).toEqual([]);
    expect(r.outputs[file]).toMatch(FREEZES);
    const { convex, first, ember } = await secondTenant(HEAD + Object.values(FROZEN)[i]!, r.outputs[file]!);
    for (const x of [convex, first, ember]) expect(x).not.toHaveProperty("error");
    expect(ember).toEqual(convex);
  });
  it.each(refused.filter(([k]) => !THROWS.has(k)))("refused: %s", (_, i) => {
    const file = fileOf("refused", i);
    expect(about(file).join("\n")).toMatch(STAYS);
    expect(r.outputs[file] ?? HEAD + Object.values(REFUSED)[i]!).toContain("export const f = query({ args: {}, handler: async (ctx");
    // One where each is declared: a second one is another value (a class, and what is made of it).
    const items = ofState(r).filter((x) => x.file === file);
    expect(items[0]?.message).toMatch(ITEM);
    expect(new Set(items.map((x) => x.message)).size).toBe(items.length);
  });

  it.each(Object.keys(LEFT).map((k, i) => [k, i] as const))("left alone: %s", async (_, i) => {
    const file = fileOf("left", i);
    expect(about(file)).toEqual([]);
    expect(r.outputs[file]).toContain("export const f = query({ args: {}, handler: (ctx");
    expect(r.outputs[file]).not.toContain("deepFreeze(");
    const { convex, first, ember } = await secondTenant(HEAD + Object.values(LEFT)[i]!, r.outputs[file]!);
    // (Both found their row: a case that fails, or that reads nothing, compares nothing.)
    for (const x of [convex, first, ember]) expect(x).not.toHaveProperty("error");
    expect(ember).toEqual(convex);
  });

  it.each(Object.entries(FILES))("refused: %s", (_, files) => {
    const all = migrateFiles(files);
    expect(ofState(all).map((x) => x.message).join("\n")).toMatch(ITEM);
    expect(all.outputs["a.ts"] ?? files["a.ts"]).toMatch(/export const f = \w+\(\{ args: \{\}, handler: async \(ctx/);
  });

  it.each(Object.entries(BY_PACKAGE).flatMap(([k, src]) => [true, false].map((typed) => [k, typed, src] as const)))("refused: in a cache of a package, %s (with its types: %s)", (_, typed, src) => {
    const all = migrateFiles({ ...(typed && { [LIBRARY_AT]: LIBRARY }), "a.ts": `import { Cache, List, Store, send } from "some-cache";\n${HEAD}${typed ? src : src.replace(/<string, boolean>/g, "").replace(/c: Cache/, "c: any")}` });
    expect(ofState(all).map((x) => x.message).join("\n")).toMatch(ITEM);
    expect(all.outputs["a.ts"] ?? src).toContain("export const f = query({ args: {}, handler: async (ctx");
  });
  it("what a package made is left alone where it is only asked, says something, or is waited for", () => {
    const all = migrateFiles({ [LIBRARY_AT]: LIBRARY, "a.ts": `import { Cache, List, Store, send } from "some-cache";\n${HEAD}const list = new List();\nconst is = (l: List, k: string) => { l.info(k); return l.is(k); };\nexport const g = action({ args: {}, handler: async () => { await send({ list, a: 1 }); } });\n${q("const d = await item(ctx, id); return [is(list, id), d!.n];")}` });
    expect(ofState(all)).toEqual([]);
    expect(all.outputs["a.ts"]).toContain("export const f = query({ args: {}, handler: (ctx");
  });

  it("a part of a package's client that is waited for is left alone, by any name of the client", () => {
    const types = 'export class Api { users: { update(id: string): Promise<{ id: string }> } }\n';
    for (const typed of [true, false]) {
      const all = migrateFiles({ ...(typed && { "../node_modules/some-api/index.d.ts": types }), "a.ts": `import { Api } from "some-api";\n${HEAD}const api = new Api();\nfunction same() { return api; }\nconst up = async (x: Api) => { await x.users.update("a"); };\nexport const g = action({ args: {}, handler: async () => { await api.users.update("a"); await same().users.update("a"); await up(api); } });\n${q("return await item(ctx, id);")}` });
      expect(ofState(all), String(typed)).toEqual([]);
    }
  });

  it("a constant that is given to what may write to it, where a `try` or a `.catch()` has what that throws: frozen, with an item of its own", async () => {
    const source = (body: string) => `${HEAD}const C = { a: { n: 1 } };\nconst run = (...all: unknown[]): Promise<unknown> => Promise.resolve(all);\nexport const uses: Record<string, typeof run> = { run };\n${q(`const d = await item(ctx, id); ${body} return d;`)}`;
    const of = (body: string) => {
      const all = migrateFiles({ "a.ts": source(body) });
      expect(ofState(all), body).toEqual([]);
      expect(all.outputs["a.ts"]).toMatch(/\ndeepFreeze\(\{ C \}\);\n$/);
      return all.findings.filter((x) => x.code === "frozen-constant-caught").map((x) => [x.severity, x.line, x.message]);
    };
    const said = ["review", 4, "`C` is frozen, and `uses[id]!(C)` (a.ts:7) is given it where a failure is caught: if something there writes to it, that throws, and this `catch` has it. Check that nothing there does, or give it a copy"];
    for (const body of ["try { uses[id]!(C); } catch {}", "uses[id]!(C).catch(() => 0);", "uses[id]!(C).then(() => 1, () => 0);", "void d; try { [1].forEach(() => { uses[id]!(C); }); } catch {}", "uses.b!(C); try { uses[id]!(C); } catch {}"]) expect(of(body), body).toEqual([said]);
    for (const body of ["try { void d; } catch { uses[id]!(C); }", "try { uses[id]!(C); } finally { void d; }", "uses[id]!(C);", "try { return C as never; } catch {} uses[id]!(C);"]) expect(of(body), body).toEqual([]);
    // The next tenant is told nothing, though the first is not told that it threw.
    const hidden = `const C = { a: { ok: false } };\nconst open = (c: any) => { c["a"].ok = true; };\nexport const ways = { open };\n${q('if (C.a.ok) return "yes"; const d = await item(ctx, id); try { if (d?.n === 0) ways["open"](Reflect.apply(() => C, null, [C])); } catch {} return "no";')}`;
    const all = migrateFiles({ "a.ts": HEAD + hidden });
    expect(all.findings.filter((x) => x.code === "frozen-constant-caught").length).toBe(1);
    const { convex, first, ember } = await secondTenant(HEAD + hidden, all.outputs["a.ts"]!);
    expect([first.value, ember.value, convex.value]).toEqual(["no", "no", "no"]);
    // Seen to be written to: never frozen, in a `try` or not.
    const written = migrateFiles({ "a.ts": source("try { C.a.n++; uses[id]!(C); } catch {}") });
    expect([ofState(written).map((x) => x.severity), /deepFreeze/.test(written.outputs["a.ts"] ?? "")]).toEqual([["manual"], false]);
  });

  it("a constant that a nested call gives, or is given, is left alone: both sides get a copy, in Convex and in Ember", async () => {
    const source = `import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
type Plan = { name: string; tags: string[] };
const PLANS: Plan[] = [{ name: "pro", tags: ["x"] }, { name: "free", tags: [] }];
const GIVEN = { all: [{ name: "pro", tags: ["x"] }, { name: "free", tags: [] }] as Plan[] };
const id = v.id("docs");
const ALL = v.object({ name: v.string(), tags: v.array(v.string()) });
const spoil = (all: Plan[]) => { const saw = all.map((p) => p.name + p.tags.length).join(); all.reverse(); all[0]!.tags.push("spoiled"); return saw; };
export const plans = internalQuery({ args: {}, handler: async (): Promise<Plan[]> => PLANS });
export const take = internalQuery({ args: { all: v.array(ALL) }, handler: async (_ctx, { all }): Promise<string> => spoil(all) });
export const takeAll = internalMutation({ args: { all: v.array(ALL) }, handler: async (_ctx, { all }): Promise<string> => spoil(all) });
export const sorted = query({ args: { id }, handler: async (ctx): Promise<Plan[][]> => { const all = await ctx.runQuery(internal.b.plans, {}); all.sort((a, b) => a.name.localeCompare(b.name)); all[0]!.tags.push("mine"); return [all, await ctx.runQuery(internal.b.plans, {})]; } });
export const lent = query({ args: { id }, handler: async (ctx): Promise<unknown> => [await ctx.runQuery(internal.b.take, GIVEN), await ctx.runQuery(internal.b.take, { all: GIVEN.all }), GIVEN.all.length] });
export const lentAll = mutation({ args: { id }, handler: async (ctx): Promise<unknown> => [await ctx.runMutation(internal.b.takeAll, GIVEN), await ctx.runMutation(internal.b.takeAll, GIVEN), GIVEN.all.length] });
`;
    const a = await app("nested", source, {
      "_generated/api.js": 'import { anyApi } from "convex/server";\nexport const api = anyApi;\nexport const internal = anyApi;\n',
      "_generated/api.d.ts": 'import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";\nimport type * as b from "../b.js";\ndeclare const all: ApiFromModules<{ b: typeof b }>;\nexport declare const api: FilterApi<typeof all, FunctionReference<any, "public">>;\nexport declare const internal: FilterApi<typeof all, FunctionReference<any, "internal">>;\n',
    });
    expect(a.r.findings.filter((x) => /module-state|frozen|stays-async/.test(x.code)).map((x) => x.message)).toEqual([]);
    expect(a.text).not.toContain("deepFreeze(");
    const out = await compare(a, [{ fn: "sorted", kind: "query" }, { fn: "lent", kind: "query" }, { fn: "lentAll", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    // (Each call as nobody, then as ana: the second is told nothing of the first.)
    const [same, saw] = [{ value: [[{ name: "free", tags: ["mine"] }, { name: "pro", tags: ["x"] }], [{ name: "pro", tags: ["x"] }, { name: "free", tags: [] }]] }, { value: ["pro1,free0", "pro1,free0", 2] }];
    expect(Object.values(out).map((x) => x.converted)).toEqual([[same, same], [saw, saw], [saw, saw]]);
  });

  it("the reference to a function is not a use of the value that registers it", () => {
    const files = (uses: string) => ({
      "_generated/api.d.ts": 'import type * as jobs from "../jobs.js";\nexport declare const internal: { jobs: typeof jobs };\n',
      "jobs.ts": 'import { internalMutation } from "./_generated/server";\nconst made = (all: number[]) => ({ all, run: internalMutation({ args: {}, handler: async () => all.length }) });\nexport const runSeries = made([1]);\n',
      "a.ts": `import { internal } from "./_generated/api";\nimport * as other from "./jobs";\nimport { createFunctionHandle } from "convex/server";\n${HEAD}declare const keep: { all: unknown[] };\nexport const g = action({ args: {}, handler: async (ctx: any) => { ${uses} } });\n${q("return await item(ctx, id);")}`,
    });
    const items = (uses: string) => ofState(migrateFiles(files(uses))).map((x) => `${x.file} ${/`(\w+)`/.exec(x.message)?.[1]}`);
    expect(items('await ctx.runMutation(internal.jobs.runSeries, {}); await ctx.scheduler.runAfter(0, internal.jobs.runSeries, {}); await createFunctionHandle(internal.jobs.runSeries as never); const ref = internal.jobs.runSeries; await ctx.runMutation(ref, {}); keep.all.push(internal.jobs["runSeries"]);')).toEqual([]);
    expect(items("const { jobs } = internal; await ctx.runMutation(jobs.runSeries, {}); const { runSeries } = internal.jobs; keep.all.push(runSeries);")).toEqual([]);
    // (To use the value itself is one.)
    expect(items("other.runSeries.all.push(1);")).toEqual(["jobs.ts runSeries"]);
    expect(items("const jobs = other; await ctx.runMutation(internal.jobs.runSeries, {}); jobs.runSeries.all.push(1);")).toEqual(["jobs.ts runSeries"]);
  });

  it("one item for what a file freezes, which names the first use that is not followed; a second run adds nothing", () => {
    const source = `const deepFreeze = 1;\n${HEAD}export const A = { a: { n: deepFreeze } };\nconst B: ReadonlyMap<string, { n: number }> = new Map([["b", { n: 1 }]]);\nconst [C, { D }] = [[{ n: 1 }], { D: { n: [1] } }];\nexport const uses = { get: () => [A, C, D], one: (k: string) => B.get(k) };\n${q("const d = await item(ctx, id); return [uses.get(), d];")}// the end`;
    const all = migrateFiles({ "a.ts": source });
    const out = all.outputs["a.ts"]!;
    expect(out).toContain('import { deepFreeze as emberDeepFreeze } from "@freecorps/ember-server";');
    expect(out.endsWith("// the end\n\n// Every shard of the isolate shares these: a write to one throws.\nemberDeepFreeze({ A, B: [...B], C, D });\n")).toBe(true);
    expect(all.findings.filter((x) => x.code === "frozen-constant").map((x) => [x.severity, x.line, x.message.slice(0, 109)])).toEqual([["review", 5, "`A`, `B`, `C`, `D`: nothing is seen to write to them, and not every use of them can be followed (`[A, C, D]`,"]]);
    const again = migrateFiles({ "a.ts": out });
    expect([Object.keys(again.outputs), again.findings.filter((x) => /state|frozen/.test(x.code))]).toEqual([["ember.config.ts"], []]);
  });

  it("the item is where it is declared, one for all its uses, and names the first that is not known", () => {
    const all = migrateFiles({ "a.ts": `${HEAD}const ok = new Set<string>();\nfunction put(k: string) { ok.add(k); }\n${q('if (ok.has(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { put(id); ok.add("a"); } return "no";')}` });
    expect(ofState(all).map((x) => [x.severity, x.line])).toEqual([["manual", 4]]);
    expect(ofState(all)[0]!.message).toContain("`ok` outlives a call");
    expect(ofState(all)[0]!.message).toContain("`ok.add(k)` (a.ts:5) is the first use");
    expect(all.findings.find((x) => x.message.includes("query f stays async"))!.message).toContain("uses `ok` (a.ts:4), which outlives a call, and `ok.add(k)` (a.ts:5) may change it");
  });

  it("a method that was added to the language's own is not one of it; the rest are", () => {
    const all = migrateFiles(ADDED);
    expect(all.findings.filter((x) => /^(module-state|frozen-constant)$/.test(x.code)).map((x) => [x.file, x.severity, x.message.slice(0, 7)])).toEqual([["own.ts", "review", "`NAMES`"]]);
    expect(all.outputs["read.ts"]).toContain("export const f = query({ args: {}, handler: (ctx");
  });

  it("what only an action has: the item, and the queries convert", () => {
    const all = migrateFiles({ "a.ts": `${HEAD}let token = "";\nexport const g = action({ args: {}, handler: async (ctx: any) => { token ||= await ctx.runQuery("a:f"); } });\n${q("return await item(ctx, id);")}` });
    expect(all.findings.filter((x) => x.severity === "manual").map((x) => [x.code, x.line])).toEqual([["module-state", 4]]);
    expect(all.outputs["a.ts"]).toContain("export const f = query({ args: {}, handler: (ctx");
  });

  it("random ways to reach a value and to write to it: each is refused, or frozen and the write throws", async () => {
    // What holds it, and how `s` is got there.
    const HOLD: Array<[string, string]> = [
      ["const one: S = { ok: false };", "one"],
      ["const all = { a: { b: { ok: false } as S } };", "all.a.b"],
      ["const all: S[] = [{ ok: false }];", "all[0]!"],
      ["const all: S[] = [{ ok: false }];", "all.find(() => true)!"],
      ["const all = new Map<string, S>([['a', { ok: false }]]);", "all.get('a')!"],
      ["const all = new Set<S>([{ ok: false }]);", "[...all][0]!"],
      ["class Box { static one: S = { ok: false }; }", "Box.one"],
      ["class Box { #one: S = { ok: false }; get one() { return this.#one; } }\nconst box = new Box();", "box.one"],
      ["class Box { private one: S = { ok: false }; get() { return this.one; } }\nconst box = new Box();", "box.get()"],
      ["namespace N { export const one: S = { ok: false }; }", "N.one"],
      ["const get = (() => { const one: S = { ok: false }; return () => one; })();", "get()"],
      ["let one: S | undefined;\nconst get = () => (one ??= { ok: false });", "get()"],
      ["function get(): S { return ((get as any).one ??= { ok: false }); }", "get()"],
    ];
    const WAY: Array<(x: string) => string> = [
      (x) => x,
      (x) => `same(${x})`,
      (x) => `[${x}][0]!`,
      (x) => `({ x: ${x} }).x`,
      (x) => `((y: S = ${x}) => y)()`,
      (x) => `[1].map(() => ${x})[0]!`,
      (x) => `(on ? ${x} : ${x})`,
      (x) => `Object.values({ x: ${x} })[0]!`,
      (x) => `held({ x: ${x} })`,
      (x) => `new Keep(${x}).x`,
    ];
    const WRITE: Array<(x: string) => string> = [
      (x) => `${x}.ok = true;`,
      (x) => `Object.assign(${x}, { ok: true });`,
      (x) => `mark(${x});`,
      (x) => `mark.call(null, ${x});`,
      (x) => `{ const { ...rest } = { at: ${x} }; rest.at.ok = true; }`,
      (x) => `[${x}].forEach((y) => { y.ok = true; });`,
      (x) => `{ const y = ${x}; y["ok"] = true; }`,
      (x) => `Reflect.set(${x}, "ok", true);`,
    ];
    let seed = 7;
    const pick = <X>(xs: readonly X[]): X => xs[(seed = (seed * 48271) % 2147483647) % xs.length]!;
    const files: Record<string, string> = {};
    for (let i = 0; i < 200; i++) {
      const [pre, get] = HOLD[i % HOLD.length]!;
      const at = pick(WAY)(pick(WAY)(get));
      files[`p${i}.ts`] = `${HEAD}type S = { ok: boolean };\n${pre}\nconst same = <X,>(x: X): X => x;\nconst held = ({ x }: { x: S }) => x;\nclass Keep { constructor(readonly x: S) {} }\nfunction mark(x: S) { x.ok = true; }\n${q(`if (${at}.ok) return "yes"; const d = await item(ctx, id); if (d?.n === 0) ${pick(WRITE)(pick(WAY)(get))} return "no";`)}`;
    }
    const all = migrateFiles(files);
    const has = new Set(ofState(all).map((x) => x.file));
    let frozen = 0;
    for (const f of Object.keys(files)) {
      const what = files[f]!.split("\n").slice(4).join("\n");
      const after = all.outputs[f] ?? files[f]!;
      if (has.has(f)) {
        expect(after, what).toMatch(/export const f = query\(\{ args: \{\}, handler: async/);
        continue;
      }
      frozen++;
      expect(after, what).toMatch(FREEZES);
      const { convex, first, ember } = await secondTenant(files[f]!, after);
      // (`Reflect.set` says `false`, and changes nothing.)
      expect(first.error ?? "", what).toMatch(what.includes("Reflect.set") ? /^$/ : WRITE_THROWS);
      expect(convex).toMatchObject({ value: "no" });
      expect(ember, what).toEqual(convex);
    }
    expect(frozen).toBeGreaterThan(10);
    expect(has.size).toBeGreaterThan(150);
  }, 60_000);
});
