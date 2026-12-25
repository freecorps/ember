// The error of a write whose trigger throws, caught (#645): in Convex the row stays, with what the triggers wrote, and in Ember that
// write is undone with all of it. Each app runs as it was written, under convex-helpers, and converted.
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, holes } from "./migrate-app.ts";

/** Notes each document of `docs`, and refuses one that is "bad" after that. */
const TRIGGER = `triggers.register("docs", async (ctx: any, change: any) => { await ctx.db.insert("audit", { by: "seen" }); if (change.newDoc?.body === "bad") throw new Error("refused"); });\n`;
const setup = (trigger = TRIGGER) => `const triggers = new Triggers<any>();\n${trigger}const guarded = customMutation(mutation, customCtx(triggers.wrapDB as any));\n`;
const PUT = `await ctx.db.insert("docs", { body: "bad" });`;
const helper = (body: string) => `const put = async (ctx: MutationCtx) => { ${body} };\n`;
const add = (body: string, by = "guarded") => `export const add = ${by}({ args: { id: v.id("docs") }, handler: async (ctx: any, args: any) => { ${body} return 1; } } as any);\n`;

const LEND = `const lendOne = async (body: string) => { await ctx.db.insert("docs", { body }); };`;
const ATTEMPT = `const attempt = async (f: () => Promise<any>) => { try { return await f(); } catch { return null; } };\n`;
const STEPS = `async function* steps(ctx: MutationCtx, list = ["bad"]) { for (const body of list) yield await ctx.db.insert("docs", { body }); }\n`;
const ITEM = /and the mutation go(es)? on\b/;
let n = 0;
const run = async (b: string, value?: unknown, files: Record<string, string> = {}) => {
  const a = await app(`caught-${++n}`, HEAD + b, files);
  const out = await compare(a, [{ fn: "add", kind: "mutation" }]);
  if (value !== undefined) expect(out.add!.original[1]).toEqual({ value });
  return { items: a.r.findings.filter((f) => ITEM.test(f.message)), differs: Object.keys(holes(out)).length > 0, all: a.r.findings };
};

describe("a write to a table with a trigger, whose error is caught", () => {
  it.each<[how: string, b: string, value?: unknown]>([
    ["a `catch` that goes on", setup() + add(`try { ${PUT} } catch {}`)],
    ["one that returns", setup() + add(`try { ${PUT} } catch { return 2; }`), 2],
    ["one that throws only sometimes", setup() + add(`try { ${PUT} } catch (e) { if (args.id === "x") throw e; }`)],
    ["one that calls what always throws by a cast only", setup() + `const fail = ((e: unknown) => void e) as unknown as (e: unknown) => never;\n` + add(`try { ${PUT} } catch (e) { fail(e); }`)],
    ["one that calls what always throws by an interface only", setup() + `interface Errors { fail(e: unknown): never }\nconst errors = { fail: (e: unknown) => void e } as Errors;\n` + add(`try { ${PUT} } catch (e) { errors.fail(e); }`)],
    ["`.catch` with one that always throws by a cast only", setup() + `const fail = ((e: unknown) => void e) as unknown as (e: unknown) => never;\n` + add(`await ctx.db.insert("docs", { body: "bad" }).catch((e: any) => { fail(e); });`)],
    ["`.catch`", setup() + add(`await ctx.db.insert("docs", { body: "bad" }).catch(() => null);`)],
    ["the second function of `then`", setup() + add(`await ctx.db.insert("docs", { body: "bad" }).then(() => 1, () => 2);`)],
    ["`Promise.allSettled`", setup() + add(`await Promise.allSettled([ctx.db.insert("docs", { body: "bad" })]);`)],
    ["a `finally` that returns", setup() + add(`try { ${PUT} } finally { return 3; }`), 3],
    ["one that throws again, in another", setup() + add(`try { try { ${PUT} } catch (e) { throw e; } } catch {}`)],
    ["in a helper, caught where it is called", setup() + helper(PUT) + add(`try { await put(ctx); } catch {}`)],
    ["in a helper that catches", setup() + helper(`try { ${PUT} } catch {}`) + add(`await put(ctx);`)],
    ["a patch", setup() + add(`try { await ctx.db.patch(args.id, { body: "bad" }); } catch {}`)],
    ["of a trigger that throws first", setup(`triggers.register("docs", async (ctx: any, { newDoc }: any) => { if (newDoc?.body === "bad") throw new Error("no"); });\n`) + add(`try { ${PUT} } catch {}`)],
    ["of a trigger of what the trigger writes", setup(`triggers.register("docs", async (ctx: any, { newDoc }: any) => { await ctx.db.insert("audit", { by: "of " + newDoc?.body }); });\ntriggers.register("audit", async (ctx: any, { newDoc }: any) => { if (newDoc?.by === "of bad") throw new Error("no"); });\n`) + add(`try { ${PUT} } catch {}`)],
    ["by a closure, in a loop", setup() + add(`${LEND} for (const b of ["good", "bad"]) { try { await lendOne(b); } catch { continue; } }`)],
    ["by a function declared in the handler", setup() + add(`async function lendOne() { ${PUT} } try { await lendOne(); } catch {}`)],
    ["by a closure with `.catch`", setup() + add(`${LEND} await lendOne("bad").catch(() => null);`)],
    ["by a closure that another calls", setup() + add(`${LEND} const both = async () => { await lendOne("good"); await lendOne("bad"); }; try { await both(); } catch {}`)],
    ["by a closure given to a helper that catches", setup() + ATTEMPT + add(`await attempt(() => ctx.db.insert("docs", { body: "bad" }));`)],
    ["by one that a helper tries again", setup() + `const retry = async (f: () => Promise<any>) => { for (let i = 0; i < 2; i++) { try { return await f(); } catch (e) { if (i > 5) throw e; } } return null; };\n` + add(`await retry(async () => { ${PUT} });`)],
    ["by a member of what a function made", setup() + `const repoOf = (ctx: MutationCtx) => ({ put: async () => { ${PUT} } });\n` + add(`const repo = repoOf(ctx); try { await repo.put(); } catch {}`)],
    ["by a closure given to `map`", setup() + add(`${LEND} try { await Promise.all(["good", "bad"].map(lendOne)); } catch {}`)],
    ["by a closure in `map`, whose Promises have a name", setup() + add(`const all = ["bad"].map(async (body) => { await ctx.db.insert("docs", { body }); }); try { await Promise.all(all); } catch {}`)],
    ["by a generator that has a name", setup() + STEPS + add(`const it = steps(ctx); try { for await (const x of it) void x; } catch {}`)],
    ["by one that is read by hand", setup() + STEPS + add(`const it = steps(ctx); try { await it.next(); } catch {}`)],
    ["by one of the handler", setup() + add(`async function* own() { ${PUT} yield 1; } const it = own(); try { for await (const x of it) void x; } catch {}`)],
    ["by one that another hands on", setup() + STEPS + `async function* all(ctx: MutationCtx) { const it = steps(ctx); yield* it; }\nconst typed = (ctx: MutationCtx): AsyncIterable<unknown> => all(ctx);\n` + add(`const it = typed(ctx); try { for await (const x of it) void x; } catch {}`)],
    ["by one that yields the Promise", setup() + add(`async function* own() { yield ctx.db.insert("docs", { body: "bad" }); } const it = own(); try { for await (const x of it) void x; } catch {}`)],
    ["in the function of a builder over the one that wraps", setup() + `const over = customMutation(guarded, customCtx(async (ctx: any) => { try { ${PUT} } catch {} return {}; }) as any);\n` + add("", "over"), 1],
    ["in the function of a builder that wraps", setup() + `const over = customMutation(mutation, customCtx(async (ctx: any) => { const own = triggers.wrapDB(ctx); try { await own.db.insert("docs", { body: "bad" }); } catch {} return {}; }) as any);\n` + add("", "over"), 1],
    ["by a Promise with a member of its own", setup() + `const start = (ctx: MutationCtx): Promise<unknown> & { label?: string } => (async () => { ${PUT} })();\n` + add(`const s = start(ctx); try { await s; } catch {}`)],
    ["with `wrapDB` in the handler", setup() + add(`try { await triggers.wrapDB(ctx).db.insert("docs", { body: "bad" }); } catch {}`, "mutation")],
  ])("has an item: %s", async (_, b, value = 1) => {
    const { items, differs } = await run(b, value);
    expect(differs).toBe(true);
    expect(items.map((f) => [f.code, f.severity])).toEqual([["trigger-builder", "manual"]]);
    expect(items[0]!.message).toMatch(/ writes to a table with a trigger \(.*`docs`.*\) .*: `(add|over)` \(b\.ts:\d+\)\. When a trigger throws there/);
  }, 60_000);

  it.each<[how: string, b: string, value?: unknown]>([
    ["nothing catches it", setup() + add(PUT)],
    ["nor what calls the closure", setup() + add(`${LEND} try { args.id.toString(); } catch {} await lendOne("bad");`)],
    ["nor what it is given to", setup() + `const twice = async (f: () => Promise<any>) => { await f(); return await f(); };\n` + add(`try { args.id.toString(); } catch {} await twice(() => ctx.db.insert("docs", { body: "bad" }));`)],
    ["nor where its Promises are awaited", setup() + add(`try { args.id.toString(); } catch {} await Promise.all(["bad"].map((body) => ctx.db.insert("docs", { body })));`)],
    ["nor where a generator is read", setup() + add(`async function* own() { ${PUT} yield 1; } const it = own(); const all: any[] = []; try { args.id.toString(); } catch {} for await (const x of it) all.push(x);`)],
    ["another call of the helper is caught", setup() + ATTEMPT + add(`await attempt(async () => null); ${PUT}`)],
    ["a mutation that this one runs", setup() + `export const inner = guarded({ args: {}, handler: async (ctx: any) => { ${PUT} return 1; } } as any);\n` + `import { anyApi } from "convex/server";\n` + add(`try { await ctx.runMutation(anyApi.b.inner, {}); } catch {}`), 1],
    ["a `catch` that calls what always throws", setup() + `function fail(e: unknown): never { throw e; }\n` + add(`try { ${PUT} } catch (e) { fail(e); }`)],
    ["a `catch` that calls what calls what always throws", setup() + `function fail(e: unknown): never { throw e; }\nfunction refuse(e: unknown): never { console.warn("no"); fail(e); }\n` + add(`try { ${PUT} } catch (e) { refuse(e); }`)],
    ["a `switch` that throws in the end", setup() + add(`try { ${PUT} } catch (e) { switch (args.id) { case "x": default: throw e; } }`)],
    ["a `catch` that throws again", setup() + add(`try { ${PUT} } catch (e) { throw e; }`)],
    ["a `.catch` that throws again", setup() + add(`await ctx.db.insert("docs", { body: "bad" }).catch((e: any) => { throw e; });`)],
    ["a `finally` alone", setup() + add(`try { ${PUT} } finally { await ctx.db.insert("audit", { by: "end" }); }`)],
    ["a table without a trigger", setup() + add(`try { await ctx.db.insert("audit", { by: "bad" }); } catch {}`), 1],
    ["the write is in the `catch`", setup() + add(`try { throw new Error("x"); } catch { await ctx.db.insert("docs", { body: "good" }); }`), 1],
    ["a write in the trigger", setup(`triggers.register("docs", async (ctx: any, { newDoc }: any) => { try { await ctx.db.insert("audit", { by: "of " + newDoc?.body }); } catch {} });\ntriggers.register("audit", async (ctx: any, { newDoc }: any) => { if (newDoc?.by === "of bad") throw new Error("no"); });\n`) + add(PUT)],
    ["the trigger catches it", setup(TRIGGER.replace(`if (change`, `try { if (change`).replace(`"refused");`, `"refused"); } catch {}`)) + add(PUT), 1],
  ])("has none: %s", async (_, b, value) => {
    const { items, differs } = await run(b, value);
    expect(differs).toBe(false);
    expect(items).toEqual([]);
  }, 60_000);

  it("where a `ctx` goes out of sight, it may write", async () => {
    const { items, differs } = await run(`${setup()}${helper(PUT)}const ALL = new Map([["put", put]]);\n${add(`try { await (ALL.get("put") as any)(ctx); } catch {}`)}`, 1);
    expect(differs).toBe(true);
    expect(items.map((f) => f.message)).toEqual([expect.stringMatching(/^a `ctx` that fires triggers goes where it is not followed .* may write to a table with a trigger /)]);
  }, 60_000);
  it("a write that fired no trigger has the item that says so", async () => {
    const { items, all } = await run(setup() + add(`try { ${PUT} } catch {}`, "mutation"), 1);
    expect(items).toEqual([]);
    expect(all.find((f) => /without `wrapDB`/.test(f.message))?.message).toContain("`add` (b.ts:");
  }, 60_000);
  it("in a helper of another file that catches", async () => {
    const { items, differs } = await run(`import { attempt } from "./attempt";\n${setup()}${add(`await attempt(() => ctx.db.insert("docs", { body: "bad" }));`)}`, 1, { "attempt.ts": `export ${ATTEMPT}` });
    expect(differs).toBe(true);
    expect(items.map((f) => f.message)).toEqual([expect.stringMatching(/is caught \(attempt\.ts:1\).*: `add` /)]);
  }, 60_000);
  it.each([
    ["a function", `await quietly(() => put(ctx));`],
    ["a class", `await new Job(() => put(ctx)).run();`],
    ["what it made", `await line.add(() => put(ctx));`],
    ["what the app made of it", `await own.add(async () => { await put(ctx); });`],
  ])("a package may catch it, in an app that never does: %s", async (_, body) => {
    const kit = "export const quietly = async (f) => { try { await f(); } catch {} };\nexport class Job { constructor(f) { this.f = f; } run() { return quietly(this.f); } }\nexport class Line { add(f) { return quietly(f); } }\nexport const line = new Line();\n";
    const files = { "../node_modules/line-up/package.json": JSON.stringify({ name: "line-up", version: "0.0.0", type: "module", main: "index.js" }), "../node_modules/line-up/index.js": kit };
    const { items, differs } = await run(`import { Job, Line, line, quietly } from "line-up";\nconst own = new Line();\n${setup()}${helper(PUT)}${add(body)}`, 1, files);
    expect(differs).toBe(true);
    expect(items).toMatchObject([{ severity: "manual", message: expect.stringContaining("its error goes where it is not followed") }]);
  }, 60_000);
  it.each([
    ["a class has it", `class Repo { ctx: any; constructor(ctx: any) { this.ctx = ctx; } async put() { await this.ctx.db.insert("docs", { body: "bad" }); } }\n`, `const repo = new Repo(ctx); try { await repo.put(); } catch {}`],
    ["a closure is kept", `const kept: any = {};\n`, `kept.put = async () => { ${PUT} }; try { await kept.put(); } catch {}`],
  ])("where it is not followed, it may: %s", async (_, before, body) => {
    const { items, differs } = await run(setup() + before + add(body), 1);
    expect(differs).toBe(true);
    expect(items).toHaveLength(1);
  }, 60_000);
});
