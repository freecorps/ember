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

const ITEM = /where its error is caught and the mutation goes on/;
let n = 0;
const run = async (b: string, value?: unknown) => {
  const a = await app(`caught-${++n}`, HEAD + b);
  const out = await compare(a, [{ fn: "add", kind: "mutation" }]);
  if (value !== undefined) expect(out.add!.original[1]).toEqual({ value });
  return { items: a.r.findings.filter((f) => ITEM.test(f.message)), differs: Object.keys(holes(out)).length > 0, all: a.r.findings };
};

describe("a write to a table with a trigger, whose error is caught", () => {
  it.each<[how: string, b: string, value?: unknown]>([
    ["a `catch` that goes on", setup() + add(`try { ${PUT} } catch {}`)],
    ["one that returns", setup() + add(`try { ${PUT} } catch { return 2; }`), 2],
    ["one that throws only sometimes", setup() + add(`try { ${PUT} } catch (e) { if (args.id === "x") throw e; }`)],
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
    ["with `wrapDB` in the handler", setup() + add(`try { await triggers.wrapDB(ctx).db.insert("docs", { body: "bad" }); } catch {}`, "mutation")],
  ])("has an item: %s", async (_, b, value = 1) => {
    const { items, differs } = await run(b, value);
    expect(differs).toBe(true);
    expect(items.map((f) => [f.code, f.severity])).toEqual([["trigger-builder", "manual"]]);
    expect(items[0]!.message).toMatch(/ writes to a table with a trigger \(.*`docs`.*\) .*: `add` \(b\.ts:\d+\)\. When a trigger throws there/);
  }, 60_000);

  it.each<[how: string, b: string, value?: unknown]>([
    ["nothing catches it", setup() + add(PUT)],
    ["a `catch` that throws again", setup() + add(`try { ${PUT} } catch (e) { throw e; }`)],
    ["a `.catch` that throws again", setup() + add(`await ctx.db.insert("docs", { body: "bad" }).catch((e: any) => { throw e; });`)],
    ["a `finally` alone", setup() + add(`try { ${PUT} } finally { await ctx.db.insert("audit", { by: "end" }); }`)],
    ["a table without a trigger", setup() + add(`try { await ctx.db.insert("audit", { by: "bad" }); } catch {}`), 1],
    ["the write is in the `catch`", setup() + add(`try { throw new Error("x"); } catch { await ctx.db.insert("docs", { body: "good" }); }`), 1],
    ["a write in the trigger", setup(`triggers.register("docs", async (ctx: any, { newDoc }: any) => { try { await ctx.db.insert("audit", { by: "of " + newDoc?.body }); } catch {} });\ntriggers.register("audit", async (ctx: any, { newDoc }: any) => { if (newDoc?.by === "of bad") throw new Error("no"); });\n`) + add(PUT)],
    ["the trigger catches it, as the item says", setup(TRIGGER.replace(`if (change`, `try { if (change`).replace(`"refused");`, `"refused"); } catch {}`)) + add(PUT), 1],
  ])("has none: %s", async (_, b, value) => {
    const { items, differs } = await run(b, value);
    expect(differs).toBe(false);
    expect(items).toEqual([]);
  }, 60_000);

  it("where a `ctx` goes out of sight, it may write", async () => {
    const { items, differs } = await run(`${setup()}${helper(PUT)}const ALL = new Map([["put", put]]);\n${add(`try { await (ALL.get("put") as any)(ctx); } catch {}`)}`, 1);
    expect(differs).toBe(true);
    expect(items.map((f) => f.message)).toEqual([expect.stringMatching(/ may write to a table with a trigger /)]);
  }, 60_000);
  it("a write that fired no trigger has the item that says so", async () => {
    const { items, all } = await run(setup() + add(`try { ${PUT} } catch {}`, "mutation"), 1);
    expect(items).toEqual([]);
    expect(all.find((f) => /without `wrapDB`/.test(f.message))?.message).toContain("`add` (b.ts:");
  }, 60_000);
});
