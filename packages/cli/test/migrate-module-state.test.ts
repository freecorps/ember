// `ember migrate convex` (#238): what a query or a mutation writes to a variable that outlives its call. One isolate serves
// several shards, and in Convex each call starts with the module as it was written: a set of ids that passed a check, kept at
// module level, lets the next tenant's call in. Such a write is refused (what touches the variable stays async, which Ember
// does not run) unless neither its value nor whether it is made can depend on the call, and nothing is told by it later.
// The cases are the files of one app, converted once.
import { beforeAll, describe, expect, it } from "vitest";
import type { MigrateResult } from "../src/migrate/index.ts";
import { migrateFiles } from "./migrate-oracle.ts";

const HEAD = `import { action, query, type QueryCtx } from "./_generated/server";
type Item = { _id: string; _creationTime: number; n: number; name: string };
async function item(ctx: QueryCtx, id: string): Promise<Item | null> { return (await ctx.db.get(id as never)) as Item | null; }
`;
const q = (b: string) => `export const f = query({ args: {}, handler: async (ctx: QueryCtx, { id, on }: { id: string; on: boolean }) => { ${b} } });\n`;
/** Every one says `yes` to a tenant because of what another tenant's call left. */
const REFUSED: Record<string, string> = {
  set: `const ok = new Set<string>();\n${q('if (ok.has(id)) return "yes"; const d = await item(ctx, id); if (d?.n === 0) { ok.add(id); return "yes"; } return "no";')}`,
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
  "a value of the arguments": `let last = "";\n${q('const was = last; last = id; return [was, await item(ctx, id)];')}`,
};
const LEFT: Record<string, string> = {
  "a client made once": `class Client { ask() { return 1; } }\nlet client: Client | undefined;\nfunction get() { if (!client) client = new Client(); return client; }\n${q("const d = await item(ctx, id); return d ? get().ask() : 0;")}`,
  "the same, by ??=": `class Client { ask() { return 1; } }\nlet client: Client | undefined;\nconst get = () => (client ??= new Client());\n${q("const d = await item(ctx, id); return d ? get().ask() : 0;")}`,
  "the same, inline": `class Client { ask() { return 1; } }\nlet client: Client | undefined;\n${q("const d = await item(ctx, id); if (!d) return 0; if (!client) client = new Client(); return client.ask();")}`,
  "a static one": `class Client { static one?: Client; static get() { if (!Client.one) Client.one = new Client(); return Client.one; } ask() { return 1; } }\n${q("const d = await item(ctx, id); return d ? Client.get().ask() : 0;")}`,
  "by its key": `const cache = new Map<string, RegExp>();\nfunction re(s: string) { const hit = cache.get(s); if (hit) return hit; const made = new RegExp(s); cache.set(s, made); return made; }\n${q("const d = await item(ctx, id); return re(d!.name).test(id);")}`,
  "a field of what the call makes, by a method too": `class Money { note?: string; constructor(readonly n: number) {} plus(x: Money) { return new Money(this.n + x.n); } }\n${q('const d = await item(ctx, id); const a = new Money(d!.n).plus(new Money(1)); if (d!.n) a.note = "x"; return [a.n, a.note, a instanceof Money];')}`,
  "its own, given to the same function": `const s = { ok: false };\nconst same = (x: { ok: boolean }) => x;\n${q('const mine = same({ ok: false }); const d = await item(ctx, id); if (d?.n === 0) mine.ok = true; return [mine.ok, same(s).ok];')}`,
  "its own, through a helper's local": `type S = { ok: boolean };\nconst s: S = { ok: false };\nfunction orElse(x: S, y?: S): S { const g = y ?? x; return g; }\n${q('const mine = orElse({ ok: false }); const d = await item(ctx, id); if (d?.n === 0) mine.ok = true; return [mine.ok, orElse(s).ok];')}`,
  "a count of calls": `let calls = 0;\n${q("calls++; return await item(ctx, id);")}`,
  "read, copied and changed": `const NAMES = ["b", "a"];\n${q("const d = await item(ctx, id); const mine = [...NAMES]; mine.push(d!.name); return mine.sort();")}`,
  "a sorted copy": `const NAMES = ["b", "a"];\n${q("const d = await item(ctx, id); return NAMES.map((n) => n + d!.name).sort();")}`,
  "a warning that is given once": `let warned = false;\nfunction warn() { if (!warned) { warned = true; console.warn("old"); } }\n${q("const d = await item(ctx, id); if (!d) warn(); return d;")}`,
  "in a field of an object": `class Client { ask() { return 1; } }\nconst state: { client?: Client } = {};\nfunction get() { if (!state.client) state.client = new Client(); return state.client; }\n${q("const d = await item(ctx, id); return d ? get().ask() : 0;")}`,
  "a client of a component, given an action's ctx": `import { Index } from "some-index";\nconst index = new Index();\nexport const g = action({ args: {}, handler: async (ctx, { id }: any) => { await index.add(ctx, { id }); } });\n${q("const all = index.of(id); return [all, await item(ctx, id)];")}`,
  "what only an action has": `let token = "";\nexport const g = action({ args: {}, handler: async (ctx: any) => { token ||= await ctx.runQuery("a:f"); } });\n${q("return await item(ctx, id);")}`,
};

const fileOf = (kind: string, i: number) => `${kind}${i}.ts`;
let r: MigrateResult;
beforeAll(() => {
  const files = (kind: string, cases: Record<string, string>) => Object.values(cases).map((src, i) => [fileOf(kind, i), HEAD + src] as const);
  r = migrateFiles(Object.fromEntries([...files("refused", REFUSED), ...files("left", LEFT)]));
}, 60_000);
const about = (file: string) => r.findings.filter((x) => x.severity === "manual" && x.file === file).map((x) => x.message);

describe("a write to what outlives the call", () => {
  it.each(Object.keys(REFUSED).map((k, i) => [k, i] as const))("refused: %s", (_, i) => {
    const file = fileOf("refused", i);
    expect(about(file).join("\n")).toMatch(/query f stays async because .*one isolate serves several shards, so one tenant's rows could answer another's call/);
    expect(r.outputs[file] ?? HEAD + Object.values(REFUSED)[i]!).toContain("export const f = query({ args: {}, handler: async (ctx");
  });

  it.each(Object.keys(LEFT).map((k, i) => [k, i] as const))("left alone: %s", (_, i) => {
    const file = fileOf("left", i);
    expect(about(file)).toEqual([]);
    expect(r.outputs[file]).toContain("export const f = query({ args: {}, handler: (ctx");
  });

  it("the item names what decides, and what is told", () => {
    const at = (k: string) => about(fileOf("refused", Object.keys(REFUSED).indexOf(k)))[0];
    expect(at("let flag")).toMatch(/uses `ok` \(refused1\.ts:4\), a module-level variable that is written where `d\?\.n === 0` \(refused1\.ts:5\) decides/);
    expect(at("before a check")).toMatch(/a module-level variable that an earlier call writes and `ok` \(.*\) reads/);
    expect(at("a value of the arguments")).toMatch(/a module-level variable that keeps what `id` \(.*\) read/);
  });
});
