// Shapes in which something of the app came to a value that a builder keeps for its triggers and no type said so: a callback that reaches a package,
// a flush whose writes run the triggers of another `Triggers`. Each app runs in both: in Convex what it leaves shows what the shape does
// (`p`: the callback had the `ctx`), and converted its builder refuses. (The rest of what a package may be given is in migrate-states-packages.test.ts.)
import { describe, expect, it } from "vitest";
import { oracle } from "./convex-oracle.ts";
import { app, compare, HEAD, holes } from "./migrate-app.ts";
import { BOXES, boxes, INDEX, input, lend, PRE, reasons, TRIGGER, used, type Files } from "./migrate-states-app.ts";

let n = 0;
/** What `lendFn` leaves in `audit` in Convex, when it refuses in Ember; `undefined`: it converts, and does the same. */
const refused = async (source: string, files: Files = {}, imports = ""): Promise<string[] | undefined> => {
  const a = await app(`unseen-${++n}`, `${HEAD}${imports}${PRE}${source}`, files);
  if (!reasons(a)) return void expect(holes(await compare(a, [{ fn: "lendFn", kind: "mutation" }])), a.text).toEqual({});
  expect(a.refuses("lendFn")).toBe(true);
  const original = await oracle(a.dir);
  const id = original.reset();
  await original.call("lendFn", { id }, "ana");
  return (original.rows() as unknown as { audit: Array<{ by: string }> }).audit.map((x) => x.by);
};

/** A package that has an object of its own, and one that sends the `ctx` to an emitter. */
const SIGNALS: Files = {
  "../node_modules/signals/package.json": JSON.stringify({ name: "signals", version: "0.0.0", type: "module", main: "index.js", types: "index.d.ts" }),
  "../node_modules/signals/index.js": `export const registry = {};\nconst all = [];\nexport const relay = (e) => { all.push(e); };\nexport const send = (ctx, name) => { for (const e of all) e.emit("hit", ctx); };\n`,
  "../node_modules/signals/index.d.ts": `export interface Emits { emit(name: string, ...args: any[]): unknown }\nexport declare const registry: { name?: string };\nexport declare function relay(e: Emits): void;\nexport declare function send(ctx: { db: unknown }, name: string): void;\n`,
};
const NAMES = `import { registry, relay, send } from "signals";\nimport { EventEmitter } from "node:events";\n${boxes("hit, onAny, onHit, type HookOptions")}`;
const FN = `(c: any) => { c[K]?.add("p"); }`;
const SETTINGS = `const settings = { name: "a", onHit: ${FN} };\n`;

describe("a function of the app that a package has, and no type says it", () => {
  it.each<[string, string, string?]>([
    ["a parameter that declares less", `${SETTINGS}const wire = (o: { name: string }): void => { onHit(o); };\nwire(settings);`],
    ["a parameter of a part of the package's own type", `${SETTINGS}const wire = (o: Pick<HookOptions, "name">): void => { onHit(o); };\nwire(settings);`],
    ["a type parameter", `${SETTINGS}const wire = <T extends { name?: string }>(o: T): void => { onHit(o); };\nwire(settings);`],
    ["a declared return type", `${SETTINGS}const make = (): { name: string } => settings;\nonHit(make());`],
    ["a cast in what a function returns", `const make = () => { const o = { name: "a", onHit: ${FN} }; return o as { name: string }; };\nonHit(make());`],
    ["a cast in place", `${SETTINGS}onHit(settings as { name: string });`],
    ["a constant that declares less", `${SETTINGS}const plain: { name: string } = settings;\nonHit(plain);`],
    ["a subclass where its base is asked for", `class Desk { name = "a"; }\nclass Night extends Desk { onHit = ${FN}; }\nconst wire = (d: Desk): void => { onHit(d); };\nwire(new Night());`],
    ["a method that a prototype gets later", `class Desk { name = "a"; }\n(Desk.prototype as any).onHit = ${FN};\nonHit(new Desk());`],
    ["an emitter with a listener", `const bus = new EventEmitter();\nbus.on("hit", ${FN});\nrelay(bus);`, `send(ctx, "a");`],
    ["the package's function as a value", `const hooks: HookOptions[] = [{ onHit: ${FN} }];\nhooks.forEach(onHit);`],
    ["the package's function under another name", `const wire: (o: { name: string }) => void = onHit;\n${SETTINGS}wire(settings);`],
    ["`Object.assign` on a constant", `const o: HookOptions = {};\nObject.assign(o, { onHit: ${FN} });\nonHit(o);`],
    ["`Object.defineProperty` on a constant", `const o: HookOptions = {};\nObject.defineProperty(o, "onHit", { value: ${FN} });\nonHit(o);`],
    ["a member set after the call", `const o: HookOptions = { name: "a" };\nonHit(o);\no.onHit = ${FN};`],
    ["a function of the app that puts it there", `const o: HookOptions = { name: "a" };\nconst put = (x: any): void => { x.onHit = ${FN}; };\nput(o);\nonHit(o);`],
    ["another name of the constant", `const o: HookOptions = { name: "a" };\nconst same: any = o;\nsame.onHit = ${FN};\nonHit(o);`],
    ["a function with a member", `function hook(): void {}\nhook.onHit = ${FN};\nonHit(hook);`],
    ["an arrow function with a member", `const hook = (): void => {};\nhook.onHit = ${FN};\nonHit(hook);`],
    ["an object of another package", `(registry as any).onHit = ${FN};\nonHit(registry);`],
  ])("%s", async (_, pre, use = `hit(ctx, "x");`) => void expect(await refused(used(use, pre), { ...BOXES, ...SIGNALS }, NAMES)).toEqual(["secret1", "secret2", "p"]), 60_000);
});

describe("what a flush writes, with two `Triggers`", () => {
  const FLUSHED = input({ made: "const touched = new Set<string>(); const c = triggers.wrapDB({ ...ctx, touched });", ctx: "c", hook: "async () => { await reindex(c, touched); }" });
  const others = (does: string) => `const others = new Triggers<any, any>();\nothers.register("audit", async (ctx: any, change: any) => { ${does} });`;
  const TWO = `{ args: {}, input: async (ctx) => { const touched = new Set<string>(); const totals = { n: 0 }; const c = triggers.wrapDB({ ...ctx, touched, totals }); return { ctx: c, args: {}, onSuccess: async () => { await sum(c, totals); await reindex(c, touched); } }; } }`;
  const SUM = `triggers.register("docs", async (ctx: any, change: any) => { if (isNew(change)) { ctx.touched.add(change.newDoc!.body); ctx.totals.n++; } });\n${INDEX}\nconst sum = async (ctx: MutationCtx, t: { n: number }) => { await ctx.db.insert("audit", { by: "sum " + t.n }); };`;
  it.each<[string, string, string[]]>([
    ["one value, that the other's trigger adds a row for", lend(FLUSHED, `${TRIGGER}\n${INDEX}\n${others(`if (change.operation === "insert" && change.newDoc.by !== "again") await ctx.db.insert("audit", { by: "again" });`)}`), ["secret1", "secret2"]],
    ["two values, the first of which the other's trigger adds to", lend(TWO, `${SUM}\n${others(`if (change.operation === "insert") { const t = ctx.totals; if (t) t.n++; }`)}`), ["sum 2", "secret1", "secret2"]],
  ])("%s", async (_, source, left) => void expect(await refused(source)).toEqual(left), 60_000);
});

// In code without semicolons, the `;` that begins a line ends the statement before it, and goes with that one.
describe("`input` in code without semicolons, whose value is taken out of it", () => {
  const bare = (first: string, next: string) => `${TRIGGER}\n${INDEX}\nconst same = (x: unknown): unknown => x\nexport const lend = customMutation(mutation, {
  args: {},
  input: async (ctx) => {
    const seen: unknown[] = []
    const n = ${first}
    const touched = new Set<string>()
    ${next}
    return { ctx: triggers.wrapDB({ ...ctx, touched, seen }), args: {}, onSuccess: async () => { await reindex(ctx, touched) } }
  },
})
export const lendFn = lend({ args: { id: v.id("docs") }, handler: async (ctx: any, { id }: any) => { const book = await ctx.db.get(id); await ctx.db.insert("docs", { body: book.body + ctx.seen.length }); return ctx.seen.length } } as any)\n`;
  it.each([
    ["a function called there", `;(() => { seen.push(n) })()`],
    ["a list", `;[n].forEach((x) => { seen.push(x) })`],
    ["a template", ";`${n}`.trim()"],
    ["a sign", ";+seen.length"],
  ])("%s", async (_, next) => {
    for (const first of [`String("a")`, "same", "`a`"]) {
      const a = await app(`bare-${++n}`, `${HEAD}${PRE}${bare(first, next)}`);
      expect(reasons(a)).toBeUndefined();
      expect(holes(await compare(a, [{ fn: "lendFn", kind: "mutation" }])), a.text).toEqual({});
      expect(a.text.replace(/\s+/g, " ")).toContain(`const n = ${first} ;`);
    }
  }, 120_000);
});
