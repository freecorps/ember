// What a converted suite does with functions that became synchronous (#242, test-sync.ts): a Promise that is none now, mocks that
// give one, `_handler`, and Better Auth's triggers called by hand.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { migrateClient } from "../src/migrate-client/index.ts";
import { migrateConvex, verifyMigration } from "../src/migrate/index.ts";
import { exportsOf } from "../src/migrate/test-files.ts";
import { TMP } from "./helpers.ts";
import { COMPILER, PROJECT, put, runSuite } from "./suites.ts";

const root = join(TMP, `migrate-test-sync-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const APP = {
  "schema.ts": 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ notes: defineTable({ text: v.string() }) });\n',
  "prices.ts": `import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
export async function total(ctx: QueryCtx, tax?: number): Promise<number> {
  const rows = await ctx.db.query("notes").collect();
  if (!rows.length) throw new Error("empty");
  return rows.length + (tax ?? 0);
}
export const quote = async (ctx: QueryCtx, id: Id<"notes">) => (await ctx.db.get(id))?.text ?? "none";
export function plain(ctx: QueryCtx, id: Id<"notes">) {
  return ctx.db.get(id);
}
export async function ask(url: string): Promise<string> {
  return (await fetch(url)).text();
}
export function open(url: string) {
  return ask(url);
}
export const via = (url: string, how = ask) => how(url);
export const add = async (ctx: MutationCtx, text: string) => await ctx.db.insert("notes", { text });
`,
  "orders.ts": `import { v } from "convex/values";
import { action, httpAction, mutation, query } from "./_generated/server";
import { add, ask, open, plain, quote, total } from "./prices";
export const list = query({ args: { id: v.id("notes") }, handler: async (ctx, { id }) => [await total(ctx), await quote(ctx, id), await plain(ctx, id)] });
export const send = mutation({ args: { text: v.string() }, handler: async (ctx, { text }) => await add(ctx, text) });
export const fetchIt = action({ args: {}, handler: async () => [await ask("https://x.test"), await open("https://y.test")] });
export const hook = httpAction(async () => new Response("ok"));
`,
};
let n = 0;
/** What becomes of a test, without its imports, and its items. */
function one(test: string, files: Record<string, string> = {}, head = HEAD) {
  const dir = join(root, `one${n++}`, "convex");
  put(dir, { ...APP, ...files, "a.test.ts": head + test });
  const r = migrateConvex({ src: dir, dryRun: true });
  const own = r.findings.filter((f) => f.file === "a.test.ts");
  return { r, out: (r.outputs["a.test.ts"] ?? head + test).slice(head.length), items: own.map((f) => `${f.line - head.split("\n").length + 1} ${f.severity} ${f.code}`), messages: own.map((f) => f.message) };
}
const HEAD = 'import { add, ask, open, plain, quote, total } from "./prices";\nimport * as prices from "./prices";\nimport { hook, list, send } from "./orders";\n';
/** Lines that become others, or stay. */
const lines = (cases: ReadonlyArray<readonly [was: string, is?: string]>, files?: Record<string, string>) => {
  const { out, items } = one(cases.map(([was]) => `${was}\n`).join(""), files);
  expect(out.split("\n").slice(0, -1)).toEqual(cases.flatMap(([was, is]) => (is ?? was).split("\n")));
  expect(items).toEqual([]);
};

it("the app converts as this file expects", () => {
  const { r } = one("");
  expect(r.outputs["prices.ts"]).toContain("export function total(");
  expect(r.outputs["prices.ts"]).toContain("export const quote = (ctx");
  expect(r.outputs["prices.ts"]).toContain("export async function ask(");
});

describe("a call at the place of a Promise", () => {
  it("then, catch and finally; of an async function, of a Promise, and of what is no function of the app, nothing changes", () => {
    lines([
      ["await total(ctx).catch(() => 0);", "await (async () => total(ctx))().catch(() => 0);"],
      ["await prices.total(ctx).then((x) => x + 1).catch(() => 0);", "await (async () => prices.total(ctx))().then((x) => x + 1).catch(() => 0);"],
      ["const e = await (total(ctx) as Promise<number>).catch((x) => x);", "const e = await ((async () => total(ctx))() as Promise<number>).catch((x) => x);"],
      ['await t.run(async (ctx) => ctx.db.query("notes").collect().then((rows) => rows.length));', 'await t.run(async (ctx) => (async () => ctx.db.query("notes").collect())().then((rows) => rows.length));'],
      ["await t.run(({ db }) => db.get(id).then((x) => x));", "await t.run(({ db }) => (async () => db.get(id))().then((x) => x));"],
      ["plain(ctx, id).finally(done);", "(async () => plain(ctx, id))().finally(done);"],
      ["await ask(url).catch(() => 0);"],
      ["await t.query(api.orders.list, {}).catch(() => 0);"],
      ["await fetch(url).then((r) => r.text());"],
      ["await Promise.resolve(total(ctx)).then(f);"],
      ["const x = await total(ctx); expect(await total(ctx)).toBe(1);"],
    ]);
  });

  it("expect(...).rejects and .resolves, by a name too, and assert.rejects", () => {
    lines([
      ['await expect(total(ctx)).rejects.toThrow("empty");', 'await expect((async () => total(ctx))()).rejects.toThrow("empty");'],
      ["await expect.soft(total(ctx)).resolves.not.toBe(1);", "await expect.soft((async () => total(ctx))()).resolves.not.toBe(1);"],
      ["await expect(() => total(ctx)).rejects.toThrow();", "await expect(async () => total(ctx)).rejects.toThrow();"],
      ["await expect(async () => total(ctx)).rejects.toThrow();"],
      ["const p = total(ctx);\nawait expect(p).rejects.toThrow();", "const p = (async () => total(ctx))();\nawait expect(p).rejects.toThrow();"],
      ["await assert.rejects(total(ctx), /empty/);", "await assert.rejects((async () => total(ctx))(), /empty/);"],
      ["expect(() => total(ctx)).toThrow();"],
      ["expect(total(ctx)).toBe(1);"],
      ["await expect(t.mutation(api.orders.send, {})).rejects.toThrow();"],
      ["const run = () => total(ctx);\nawait expect(run()).rejects.toThrow();", "const run = () => total(ctx);\nawait expect((async () => run())()).rejects.toThrow();"],
      ["const go = async () => total(ctx);\nawait expect(go()).rejects.toThrow();"],
      ["await expect(Promise.all([total(ctx), 1])).rejects.toThrow();", "await expect((async () => Promise.all([total(ctx), 1]))()).rejects.toThrow();"],
    ]);
  });

  it("lists of Promises", () => {
    lines([
      ["await Promise.allSettled([total(ctx), ask(url)]);", "await Promise.allSettled([(async () => total(ctx))(), ask(url)]);"],
      ["await Promise.allSettled(ids.map((id) => quote(ctx, id)));", "await Promise.allSettled(ids.map(async (id) => quote(ctx, id)));"],
      ["const all = ids.map((id) => {\n  return quote(ctx, id);\n});\nawait Promise.any([...all]);", "const all = ids.map(async (id) => {\n  return quote(ctx, id);\n});\nawait Promise.any([...all]);"],
      ["await Promise.all([total(ctx), total(ctx)]);"],
      ["await Promise.all(ids.map((id) => quote(ctx, id))).catch(f);", "await (async () => Promise.all(ids.map((id) => quote(ctx, id))))().catch(f);"],
    ]);
  });

  it("what it awaits is awaited outside, as before: its own error is not the Promise's", () => {
    lines([
      ["await expect(quote(ctx, await seed(t))).rejects.toThrow();", "await expect((async (given) => quote(ctx, given))(await seed(t))).rejects.toThrow();"],
      ["await quote(await c(), await (send as any)._handler(ctx, {})).catch(f);", "await (async (given1, given2) => quote(given1, given2))(await c(), await (send as any).handler(ctx, {})).catch(f);"],
    ]);
    const { out, items, messages } = one("await quote(ctx, x ? await seed(t) : id).catch(f);\n");
    expect([out, items]).toEqual(["await quote(ctx, x ? await seed(t) : id).catch(f);\n", ["1 manual test-promise"]]);
    expect(messages[0]).toContain("write `(async () => ...)()` around it");
  });

  it("the name that it gives is one that the test does not have", () => {
    lines([["const given = 1, given_ = 2;\nawait quote(ctx, await seed(t, given)).catch(f);", "const given = 1, given_ = 2;\nawait (async (given__) => quote(ctx, given__))(await seed(t, given)).catch(f);"]]);
  });

  it("a name that hides the import is no function of the app; a statement without a semicolon before it stays one", () => {
    lines([
      ["function f(total: any) { return total(ctx).catch(g); }"],
      ["{ const total = async () => 1; await total().catch(g); }"],
      ["const a = 1\nplain(ctx, id).catch(g)", "const a = 1\n;(async () => plain(ctx, id))().catch(g)"],
    ]);
  });

  it("a name that is set twice is an item, one that is set later is not", () => {
    lines([["let p;\np = total(ctx);\nawait expect(p).rejects.toThrow();", "let p;\np = (async () => total(ctx))();\nawait expect(p).rejects.toThrow();"]]);
    expect(one("let p = total(ctx);\np = total(ctx);\nawait expect(p).rejects.toThrow();\n").items).toEqual(["3 manual test-promise"]);
  });

  it("a module that is imported in the test", () => {
    lines([
      ['const { total: sum } = await import("./prices");\nawait expect(sum(ctx)).rejects.toThrow();', 'const { total: sum } = await import("./prices");\nawait expect((async () => sum(ctx))()).rejects.toThrow();'],
      ['const m = await vi.importActual<typeof prices>("./prices");\nawait m.total(ctx).catch(f);\nawait m.ask(url).catch(f);', 'const m = await vi.importActual<typeof prices>("./prices");\nawait (async () => m.total(ctx))().catch(f);\nawait m.ask(url).catch(f);'],
    ]);
  });
});

describe("mocks of functions that became synchronous", () => {
  it("a factory", () => {
    lines([
      [
        'vi.mock("./prices", async (importOriginal) => {\n  const actual = await importOriginal<typeof prices>();\n  return {\n    ...actual,\n    total: vi.fn(async () => 3),\n    quote: async (ctx: any, id: any) => (await actual.quote(ctx, id)) + "!",\n    async plain() { return null; },\n    ask: vi.fn(async () => "x"),\n    add: vi.fn().mockResolvedValue("id").mockRejectedValueOnce(new Error("no")),\n  };\n});',
        'vi.mock("./prices", async (importOriginal) => {\n  const actual = await importOriginal<typeof prices>();\n  return {\n    ...actual,\n    total: vi.fn(() => 3),\n    quote: (ctx: any, id: any) => (actual.quote(ctx, id)) + "!",\n    plain() { return null; },\n    ask: vi.fn(async () => "x"),\n    add: vi.fn().mockReturnValue("id").mockImplementationOnce(() => { throw new Error("no"); }),\n  };\n});',
      ],
    ]);
  });

  it("what it awaits is there already: a member of the ctx, and a function of the test that awaits only that", () => {
    const metrics = (was: boolean) => {
      const [a, w] = was ? ["async ", "await "] : ["", ""];
      return `const used = ${a}(ctx: any)${was ? ": Promise<number>" : ": number"} => {\n  const m = ${w}ctx.meta?.getTransactionMetrics?.();\n  return m?.bytesRead.used ?? 0;\n};\nvi.mock("./prices", async (original) => {\n  const actual = await original<typeof prices>();\n  return { ...actual, total: ${a}(...args: any[]) => { const x = ${w}(args[0] as any).meta?.getTransactionMetrics?.(); const y = ${w}used(args[0]); const r = ${w}(actual.total as any)(...args); return r + x.a + y; } };\n});`;
    };
    lines([[metrics(true), metrics(false)]]);
    // Used in another way, or one that waits for something, or hands on a Promise: as it was, with an item for the mock.
    const mock = 'vi.spyOn(prices, "total").mockImplementation(async (ctx) => { await used(ctx); return 1; });\n';
    for (const used of [
      "const used = async (ctx: any) => { await ctx.meta.getTransactionMetrics(); return 1; };\nused(c).then(f);\n",
      "const used = async (ctx: any) => { await ctx.meta.getTransactionMetrics(); return 1; };\nrows.map(used);\n",
      "const used = async (ctx: any) => { await gate; return 1; };\n",
      "const used = async (ctx: any) => { const p = load(ctx); return p; };\n",
      "const used = async (ctx: any) => load(ctx);\n",
      "const used = async (ctx: any, p: any) => p;\n",
      "const used = async (ctx: any): Promise<number> => (ctx ? used(null) : 1);\n",
      "const used = (ctx: any) => ctx.other();\n",
      "let used = async (ctx: any) => 1;\nused = async () => gate;\n",
    ]) {
      const { out, items } = one(used + mock);
      expect(out, used).toBe(used + mock);
      expect(items.map((i) => i.replace(/^\d+ /, "")), used).toEqual(["manual test-mock"]);
    }
  });

  it("a function that comes after a generic arrow, which is no element in a .ts file", () => {
    const pick = "export const pick = <T>(a: T | undefined, b: T) => a ?? b;\n";
    const text = 'import { pick, total as sum } from "./prices";\nvi.spyOn(prices, "total").mockResolvedValue(1);\n';
    const { r, out, items } = one(text, { "prices.ts": APP["prices.ts"].replace("export async function total", `${pick}export async function total`) });
    expect([out, items]).toEqual([text.replace("mockResolvedValue", "mockReturnValue"), []]);
    expect(r.findings.filter((f) => f.code === "test-import")).toEqual([]);
    expect(exportsOf(`${pick}export const last = 1;`)).toEqual(new Set(["pick", "last"]));
    expect(exportsOf("export const A = () => <p>one</p>;\nexport const last = 1;")).toEqual(new Set(["A", "last"]));
  });

  it("handles that a factory hands on", () => {
    lines([
      [
        'const mocks = vi.hoisted(() => ({ total: vi.fn(async (): Promise<number> => 1), ask: vi.fn(async () => "x"), other: vi.fn(async () => 2) }));\nconst addMock = vi.fn();\nvi.mock("./prices", () => ({ total: mocks.total, ask: mocks.ask, add: (...args: any[]) => addMock(...args) }));\nmocks.total.mockResolvedValueOnce(2);\nmocks.ask.mockResolvedValueOnce("y");\nmocks.other.mockResolvedValueOnce(4);\naddMock.mockRejectedValue(new Error("no"));\naddMock.mockImplementationOnce(async (ctx, text) => text);',
        'const mocks = vi.hoisted(() => ({ total: vi.fn((): number => 1), ask: vi.fn(async () => "x"), other: vi.fn(async () => 2) }));\nconst addMock = vi.fn();\nvi.mock("./prices", () => ({ total: mocks.total, ask: mocks.ask, add: (...args: any[]) => addMock(...args) }));\nmocks.total.mockReturnValueOnce(2);\nmocks.ask.mockResolvedValueOnce("y");\nmocks.other.mockResolvedValueOnce(4);\naddMock.mockImplementation(() => { throw new Error("no"); });\naddMock.mockImplementationOnce((ctx, text) => text);',
      ],
      [
        'const { sum } = vi.hoisted(() => ({ sum: vi.fn() }));\nvi.doMock("./prices", () => ({ total: sum }));\nsum.mockResolvedValue(1);',
        'const { sum } = vi.hoisted(() => ({ sum: vi.fn() }));\nvi.doMock("./prices", () => ({ total: sum }));\nsum.mockReturnValue(1);',
      ],
    ]);
  });

  it("vi.spyOn and vi.mocked", () => {
    lines([
      ['vi.spyOn(prices, "total").mockResolvedValue(1);', 'vi.spyOn(prices, "total").mockReturnValue(1);'],
      ['const spy = vi.spyOn(prices, "quote");\nspy.mockImplementation(async () => "x");', 'const spy = vi.spyOn(prices, "quote");\nspy.mockImplementation(() => "x");'],
      ['vi.spyOn(prices, "ask").mockResolvedValue("x");'],
      ['vi.spyOn(prices, "open").mockResolvedValue("x");'],
      ["vi.mocked(total).mockResolvedValue(1);", "vi.mocked(total).mockReturnValue(1);"],
      ["vi.mocked(prices).total.mockRejectedValueOnce(e);", "vi.mocked(prices).total.mockImplementationOnce(() => { throw e; });"],
      ["vi.mocked(prices.total).mockReturnValue(Promise.resolve(1));", "vi.mocked(prices.total).mockReturnValue(1);"],
      ["(total as any).mockImplementation(() => Promise.resolve({ a: 1 }));", "(total as any).mockImplementation(() => ({ a: 1 }));"],
      ["(total as any).mockImplementation(() => Promise.reject(e));", "(total as any).mockImplementation(() => { throw e; });"],
      ["(total as any).mockResolvedValue();", "(total as any).mockReturnValue(undefined);"],
    ]);
  });

  it("one that cannot give its value at once is an item, and stays; so is one of a function that says neither", () => {
    const text = 'vi.spyOn(prices, "total").mockImplementation(async () => { await gate; return 1; });\nvi.spyOn(prices, "total").mockReturnValue(new Promise(() => {}));\nvi.spyOn(prices, "total").mockImplementation(async () => fetch(url));\nvi.spyOn(prices, "via").mockResolvedValue("x");\nvi.spyOn(prices, "via").mockImplementation(async () => "x");\nvi.spyOn(prices, "total").mockImplementation(async () => { for await (const x of rows) use(x); return 1; });\n';
    const { out, items, messages } = one(text);
    expect([out, items]).toEqual([text, ["1 manual test-mock", "2 manual test-mock", "3 manual test-mock", "4 review test-mock", "5 review test-mock", "6 manual test-mock"]]);
    expect(messages[0]).toContain("it awaits `gate`");
    expect(messages[5]).toContain("it awaits `rows`");
  });
});

describe("_handler", () => {
  it("is handler, and its call is one that may give a value", () => {
    lines([
      ["await (send as any)._handler(ctx, {});", "await (send as any).handler(ctx, {});"],
      ['await expect((send as any)["_handler"](ctx, {})).rejects.toThrow();', 'await expect((async () => (send as any)["handler"](ctx, {}))()).rejects.toThrow();'],
      ["const run = (list as unknown as { _handler: (ctx: any, args: any) => Promise<number> })._handler;\nawait run(ctx, {}).catch(f);", "const run = (list as unknown as { handler: (ctx: any, args: any) => Promise<number> }).handler;\nawait (async () => run(ctx, {}))().catch(f);"],
      ["const res = await (hook as any)._handler(ctx, new Request(url));", "const res = await (hook as any).handler(ctx, new Request(url));"],
      ["const call = (fn: any, ...args: any[]) => fn._handler(...args);", "const call = (fn: any, ...args: any[]) => fn.handler(...args);"],
    ]);
  });

  it("a ctx made by hand gives values", () => {
    lines([
      [
        'const ctx = { db: { get: vi.fn().mockResolvedValue(null), query: () => ({ withIndex: () => ({ unique: async () => null }) }) }, auth: { getUserIdentity: async () => null }, runQuery: vi.fn(async () => 1) };',
        'const ctx = { db: { get: vi.fn().mockReturnValue(null), query: () => ({ withIndex: () => ({ unique: () => null }) }) }, auth: { getUserIdentity: () => null }, runQuery: vi.fn(() => 1) };',
      ],
      ["const actionCtx = { runQuery: vi.fn(async () => 1), auth: { getUserIdentity: async () => null } };"],
    ]);
  });

  it("another thing with that name stays", () => {
    const own = "const fake = { _handler: async () => 1 };\nawait fake._handler();\nawait (send as any)._handler(ctx, {});\n";
    expect([one(own).out, one(own).items]).toEqual([own, ["2 manual test-handler", "3 manual test-handler"]]);
    const { out, items } = one("emitter._handler();\n", {}, 'import { emitter } from "some-package";\n');
    expect([out, items]).toEqual(["emitter._handler();\n", ["1 manual test-handler"]]);
  });
});

describe("a trigger of Better Auth called by hand", () => {
  const AUTH = {
    "auth.ts": 'import { createClient } from "@convex-dev/better-auth";\nimport { components, internal } from "./_generated/api";\nexport const authComponent = createClient(components.betterAuth, { authFunctions: internal.auth, triggers: { user: { onCreate: async (ctx: any, doc: any) => {} } } });\nexport const { onCreate, onUpdate, onDelete } = authComponent.triggersApi();\n',
  };
  const head = 'import { internal } from "./_generated/api";\n';

  it("goes where the statement is only that call, and with it the imports that nothing else uses", () => {
    const { r } = one('await t.mutation(internal.auth.onCreate, { model: "user", doc: { _id: id } });\nexpect(1).toBe(1);\n', AUTH, head);
    expect(r.outputs["a.test.ts"]).toBe("expect(1).toBe(1);\n");
    expect(r.findings.filter((f) => f.file === "a.test.ts").map((f) => `${f.line} ${f.severity} ${f.code}`)).toEqual(["2 review auth-trigger"]);
    const { out, items } = one("it(\"a\", async () => {\n  await t.withIdentity({ subject: a }).mutation(internal.auth.onUpdate, { model: \"user\", newDoc, oldDoc });\n  await t.mutation(internal.auth.other, {});\n});\n", AUTH, head);
    expect(out).toBe('it("a", async () => {\n  await t.mutation(internal.auth.other, {});\n});\n');
    expect(items).toEqual(["2 review auth-trigger"]);
  });

  it("stays, with its item, where something else is done with it", () => {
    const text = 'const x = await t.mutation(internal.auth.onCreate, {});\nawait t.mutation(internal.auth.onCreate, { doc: await seed(t) });\nif (a) await t.mutation(internal.auth.onCreate, {});\nawait expect(t.mutation(internal.auth.onDelete, {})).rejects.toThrow();\n';
    const { out, items } = one(text, AUTH, head);
    expect([out, items]).toEqual([text, ["1 manual auth-trigger", "2 manual auth-trigger", "3 manual auth-trigger", "4 manual auth-trigger"]]);
  });
});

it("a test beside the functions, by `ember migrate convex-client`: what is synchronous is read from both folders", () => {
  const dir = join(root, "beside");
  const text = 'import { convexTest } from "convex-test";\nimport { ask, total } from "../convex/prices";\nimport { make } from "../convex/test.setup";\nvi.mock("../convex/prices", () => ({ total: vi.fn(async () => 1), ask: async () => "x" }));\nawait expect(total(ctx)).rejects.toThrow();\nawait expect(ask(url)).rejects.toThrow();\nawait expect(make(ctx)).rejects.toThrow();\n';
  put(dir, {
    "package.json": '{ "name": "app", "dependencies": { "convex": "1.52.0" } }',
    ...Object.fromEntries(Object.entries(APP).map(([f, t]) => [`convex/${f}`, t])),
    "convex/test.setup.ts": 'import { convexTest } from "convex-test";\nexport const make = (x: any) => convexTest(x);\n',
    "tests/a.test.ts": text,
  });
  migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  put(dir, { "ember/_generated/api.ts": "export const api = {};\n" });
  // (The files below TMP are ignored by the repository's git, and the command asks git which there are.)
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const r = migrateClient({ cwd: dir, src: ["tests"], force: true });
  expect(r.findings.filter((f) => f.file.startsWith("tests/")).map((f) => f.code)).toEqual(["convex-test"]);
  expect(readFileSync(join(dir, "tests/a.test.ts"), "utf8").split("\n").slice(3, -1)).toEqual([
    'vi.mock("../ember/prices", () => ({ total: vi.fn(() => 1), ask: async () => "x" }));',
    "await expect((async () => total(ctx))()).rejects.toThrow();",
    "await expect(ask(url)).rejects.toThrow();",
    "await expect(make(ctx)).rejects.toThrow();",
  ]);
});

it("a suite with all of it type-checks, and passes on Ember", async () => {
  const dir = join(root, "suite");
  put(dir, {
    ...PROJECT,
    ...Object.fromEntries(Object.entries(APP).map(([f, text]) => [`convex/${f}`, text])),
    "convex/direct.test.ts": `/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import schema from "./schema";
import { add, plain, quote, total } from "./prices";
import { list } from "./orders";

const modules = import.meta.glob("./**/*.ts");
const seed = async (t: ReturnType<typeof setup>) => await t.run(async (ctx) => await add(ctx, "a"));
const setup = () => convexTest(schema, modules);

test("at the place of a Promise", async () => {
  const t = setup();
  expect(await t.run(async (ctx) => await total(ctx).catch((e: Error) => e.message))).toBe("empty");
  await t.run(async (ctx) => {
    await expect(total(ctx)).rejects.toThrow("empty");
    const late = total(ctx);
    await expect(late).rejects.toThrow("empty");
    await expect(() => total(ctx)).rejects.toThrow("empty");
    expect((await Promise.allSettled([1, 2].map((tax) => total(ctx, tax)))).map((r) => r.status)).toEqual(["rejected", "rejected"]);
  });
  const id = await seed(t);
  await t.run(async (ctx) => {
    await expect(total(ctx, 1)).resolves.toBe(2);
    await expect(quote(ctx, await add(ctx, "b"))).resolves.toBe("b");
    expect(await plain(ctx, id).then((x) => x?.text)).toBe("a");
  });
  expect(await t.run(async (ctx) => ctx.db.query("notes").collect().then((rows) => rows.length))).toBe(2);
});

test("the handler, with a ctx made by hand", async () => {
  const rows = { collect: async () => [1, 2], first: async () => null };
  const ctx = { db: { query: () => rows, get: async () => ({ text: "mine" }) } };
  expect(await (list as any)._handler(ctx, { id: "x" })).toEqual([2, "mine", { text: "mine" }]);
  await expect((list as any)._handler({ db: { ...ctx.db, query: () => ({ collect: async () => [] }) } }, {})).rejects.toThrow("empty");
});
`,
    "convex/mocked.test.ts": `/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { beforeEach, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import * as prices from "./prices";

const mocks = vi.hoisted(() => ({ total: vi.fn(async (): Promise<number> => 7), ask: vi.fn(async (url: string) => url) }));
vi.mock("./prices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prices")>()),
  total: mocks.total,
  ask: mocks.ask,
  open: async (url: string) => url,
}));
beforeEach(() => void mocks.total.mockResolvedValueOnce(8));

test("a function of the app that is mocked", async () => {
  const t = convexTest(schema, import.meta.glob("./**/*.ts"));
  const id = await t.mutation(api.orders.send, { text: "a" });
  const quote = vi.spyOn(prices, "quote").mockResolvedValue("q");
  expect(await t.query(api.orders.list, { id })).toMatchObject([8, "q", { text: "a" }]);
  mocks.total.mockRejectedValueOnce(new Error("no"));
  await expect(t.query(api.orders.list, { id })).rejects.toThrow("no");
  mocks.total.mockImplementationOnce(() => Promise.resolve(9));
  quote.mockRestore();
  expect(await t.query(api.orders.list, { id })).toMatchObject([9, "a", { text: "a" }]);
  expect(await t.action(api.orders.fetchIt, {})).toEqual(["https://x.test", "https://y.test"]);
});
`,
  });
  const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  expect(r.findings.filter((f) => f.file.includes("test") && f.code !== "convex-test").map((f) => `${f.file}:${f.line} ${f.severity} ${f.code}`)).toEqual([]);
  const v = await verifyMigration(join(dir, "ember"), { root: dir, compilerOptions: COMPILER });
  expect([v.codegenError, v.diagnostics]).toEqual([undefined, []]);
  expect(await runSuite(dir)).toEqual({ passed: 3, failed: [] });
});
