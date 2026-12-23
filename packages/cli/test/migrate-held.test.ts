// `ember migrate convex` (#238 item 6) on promises held before they are awaited: `const p = load(ctx)` ... `await p`,
// and arrays of them. In Convex the load starts at the call and answers at the await; synchronous, both happen at the
// call. Each way the two can differ has its case where the function converts, or is rewritten to the same behavior, and
// its case where it stays as it was with a manual item: (a) a test for "was it started", (b) a `try` around only one of
// the two, (c) a write in between that a later step of the load reads, (d) a caught `Promise.all` of writes.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, rootsJson, type MigrateResult } from "../src/migrate/index.ts";
import { load, runConvex, runEmber, unchecked } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const HEAD = `import { query, mutation, type QueryCtx, type MutationCtx } from "./_generated/server";
type Id<T extends string> = string & { __tableName: T };
type Item = { _id: Id<"items">; ownerId: Id<"owners">; name: string };
async function item(ctx: QueryCtx, id: Id<"items">): Promise<Item | null> {
  return await ctx.db.get(id);
}
async function sure(ctx: QueryCtx, id: Id<"items">): Promise<Item> {
  const d = await ctx.db.get(id);
  if (!d) throw new Error("no item");
  return d as Item;
}
async function owner(ctx: QueryCtx, id: Id<"items">): Promise<string> {
  const d = await sure(ctx, id);
  const o = await ctx.db.get(d.ownerId);
  return o.name;
}
`;
const HEAD_LINES = HEAD.split("\n").length - 1;
let seq = 0;
/** Converts a handler with this body (its first line is line `HEAD_LINES + 3`, L1 below). */
function run(kind: "query" | "mutation", body: string, before = "") {
  const text = `${HEAD}${before}export const f = ${kind}({
  handler: async (ctx, { ids, id }: { ids: Id<"items">[]; id: Id<"items"> }) => {
${body}
  },
});
`;
  const dir = join(TMP, `migrate-held-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), text);
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  const out = unchecked(r.outputs["a.ts"] ?? text);
  const at = out.indexOf("export const f = ");
  const manual = r.findings.filter((x) => x.severity === "manual");
  // What the handler became, and the reason it did not.
  return { r, manual, handler: out.slice(at), head: out.slice(0, at), why: manual.find((x) => x.code === "async-handler")?.message ?? "" };
}
const L1 = HEAD_LINES + 3;
const converted = (body: string) => `  handler: (ctx, { ids, id }: { ids: Id<"items">[]; id: Id<"items"> }) => {\n${body}\n  },`;
const kept = (body: string) => `  handler: async (ctx, { ids, id }: { ids: Id<"items">[]; id: Id<"items"> }) => {\n${body}\n  },`;

describe("a. a held promise tested for whether it was started", () => {
  it.each([
    ["a conditional", '    const p = id ? item(ctx, id) : null;\n    return p ? await p : "none";', '    const p = id ? item(ctx, id) : undefined;\n    return p !== undefined ? p : "none";'],
    ["if (!p), with a declared type", '    const p: Promise<Item | null> | null = id ? item(ctx, id) : null;\n    if (!p) return "none";\n    return await p;', '    const p: Item | null | undefined = id ? item(ctx, id) : undefined;\n    if (p === undefined) return "none";\n    return (p ?? null);'],
    ["compared with null", '    const p = id ? item(ctx, id) : null;\n    if (p === null || !!p) return 1;\n    return { p: await p };', "    const p = id ? item(ctx, id) : undefined;\n    if (p === undefined || !(p === undefined)) return 1;\n    return { p: (p ?? null) };"],
    ["undefined already, compared with ===", "    const p = id ? item(ctx, id) : undefined;\n    if (p === undefined) return 1;\n    return await p;", "    const p = id ? item(ctx, id) : undefined;\n    if (p === undefined) return 1;\n    return p;"],
    ["undefined already, tested for truth", "    const p = id ? item(ctx, id) : undefined;\n    return p && ids.length ? [await p] : [];", undefined],
    ["a read of the database, where Convex's types do not resolve", "    const p = id ? ctx.db.get(id) : null;\n    return p ? await p : 0;", "    const p = id ? ctx.db.get(id) : undefined;\n    return p !== undefined ? p : 0;"],
    ["a result that is always an object needs nothing", "    const p = id ? sure(ctx, id) : null;\n    return p ? await p : 0;", "    const p = id ? sure(ctx, id) : null;\n    return p ? p : 0;"],
  ])("%s: a document that is null still counts as started", (_, body, want) => {
    const { manual, handler } = run("query", body);
    expect(manual).toEqual([]);
    expect(handler).toContain(converted(want ?? "    const p = id ? item(ctx, id) : undefined;\n    return p !== undefined && ids.length ? [p] : [];"));
  });

  it.each([
    ["another variable, which may hold nothing", "    const q = id ? maybe(ctx, id) : undefined;\n    const p = ids.length ? q : undefined;\n    if (q) await q;\n    return p ? await p : 0;", "its type includes `undefined`"],
    ["a value that may be empty or not", '    const p = id ? maybe(ctx, id) : ids[0];\n    return p ? await p : 0;', "its type includes `undefined`"],
    ["tested under another name", "    const p = id ? item(ctx, id) : null;\n    const q = p;\n    return q ? await q : 0;", "it has another name"],
  ])("negative: %s: manual, naming the replacement", (_, body, why) => {
    const { why: message, handler } = run("query", body, "async function maybe(ctx: QueryCtx, id: Id<\"items\">): Promise<Item | undefined> {\n  return (await ctx.db.get(id)) ?? undefined;\n}\nasync function loose(ctx: QueryCtx, id: Id<\"items\">): Promise<any> {\n  return await ctx.db.get(id);\n}\n");
    expect(handler).toContain(kept(body));
    expect(message).toContain(why);
    expect(message).toContain("Test what decides whether to load it instead, or start it as `undefined` and compare with `=== undefined`");
  });

  const LOADS = `async function maybe(ctx: QueryCtx, id: Id<"items">): Promise<Item | undefined> {
  return (await ctx.db.get(id)) ?? undefined;
}
async function given(ctx: QueryCtx, id: Id<"items">): Promise<any> {
  const d = await ctx.db.get(id);
  if (!d) return null;
  return d.name === "none" ? null : { name: d.name };
}
async function loose(ctx: QueryCtx, id: Id<"items">): Promise<any> {
  const d = await ctx.db.get(id);
  return d && d.name;
}
`;
  it.each<[string, string, string]>([
    ["no type, but its function returns an object or null", "    const p = ids.length ? given(ctx, id) : null;\n    return p ? await p : 0;", "    const p = ids.length ? given(ctx, id) : undefined;\n    return p !== undefined ? p : 0;"],
    ["the result can be undefined", "    const p = ids.length ? maybe(ctx, id) : null;\n    return p ? await p : 0;", "    const p = ids.length ? { value: maybe(ctx, id) } : null;\n    return p ? p.value : 0;"],
    ["the result has no known type", "    const p = ids.length ? loose(ctx, id) : null;\n    return p ? await p : 0;", "    const p = ids.length ? { value: loose(ctx, id) } : null;\n    return p ? p.value : 0;"],
    ["read where it may not have been started", "    const p = ids.length ? loose(ctx, id) : null;\n    const n = p ? 1 : 2;\n    return [n, await p];", "    const p = ids.length ? { value: loose(ctx, id) } : null;\n    const n = p ? 1 : 2;\n    return [n, (p ? p.value : null)];"],
    ["it starts as null and as undefined", "    const p = ids.length ? maybe(ctx, id) : id ? null : undefined;\n    return p ? await p : 0;", "    const p = ids.length ? { value: maybe(ctx, id) } : id ? null : undefined;\n    return p ? p.value : 0;"],
    ["a test for the empty value it never holds", "    const p = ids.length ? item(ctx, id) : null;\n    return p === undefined ? 0 : await p;", "    const p = ids.length ? { value: item(ctx, id) } : null;\n    return p === undefined ? 0 : (p ? p.value : null);"],
    ["a declared type, `??` and `&&`", "    const p: Promise<Item | undefined> | undefined = ids.length ? maybe(ctx, id) : undefined;\n    const n = p && (await p);\n    return [n, await (p ?? item(ctx, id))];", "    const p: { value: Item | undefined } | undefined = ids.length ? { value: maybe(ctx, id) } : undefined;\n    const n = p && p.value;\n    return [n, (p ? p.value : item(ctx, id))];"],
    ["a `let`, filled when it is asked for", "    let p: Promise<Item | undefined> | undefined;\n    const get = () => (p ??= maybe(ctx, id));\n    if (ids.length) await get();\n    return [p ? 1 : 0, await get()];", "    let p: { value: Item | undefined } | undefined;\n    const get = () => (p ??= { value: maybe(ctx, id) }).value;\n    if (ids.length) get();\n    return [p ? 1 : 0, get()];"],
    ["the left side of &&, whichever empty value it is", '    const n = ids.length && maybe(ctx, id);\n    return [n ? await n : "none", await n];', '    const n = ids.length && { value: maybe(ctx, id) };\n    return [n ? n.value : "none", (n ? n.value : n)];'],
    ["another start that is no load", '    const p = ids.length ? maybe(ctx, id) : "";\n    return p ? await p : 0;', '    const p = ids.length ? { value: maybe(ctx, id) } : "";\n    return p ? p.value : 0;'],
    ["a list, or a Promise of nothing, where nothing is loaded", "    const p = ids.length ? maybe(ctx, id) : Promise.resolve(undefined);\n    return p ? [await p] : 0;", "    const p = ids.length ? { value: maybe(ctx, id) } : { value: undefined };\n    return p ? [p.value] : 0;"],
    ["a `.then` where it was started", "    const p = ids.length ? maybe(ctx, id) : null;\n    return p ? await p.then((d) => [d?.name]) : 0;", "    const p = ids.length ? { value: maybe(ctx, id) } : null;\n    return p ? ((d) => [d?.name])(p.value) : 0;"],
    ["casts", "    const p = (ids.length ? (maybe(ctx, id) as Promise<any>) : undefined) as Promise<any> | undefined;\n    return p ? [await p] : 0;", "    const p = (ids.length ? { value: (maybe(ctx, id) as any) } : undefined) as { value: any } | undefined;\n    return p ? [p.value] : 0;"],
    ["`ReturnType<typeof load>`", "    let p: ReturnType<typeof maybe> | undefined;\n    if (ids.length) p = maybe(ctx, id);\n    return p ? [await p] : 0;", "    let p: { value: ReturnType<typeof maybe> } | undefined;\n    if (ids.length) p = { value: maybe(ctx, id) };\n    return p ? [p.value] : 0;"],
  ])("a result that can be empty in more ways (%s): the readable form where it says the same, else a box", async (_, body, want) => {
    const { manual, handler, r } = run("query", body, LOADS);
    expect(manual).toEqual([]);
    expect(handler).toContain(converted(want));
    const before = load(`${HEAD}${LOADS}export const f = query({\n${kept(body)}\n});`, "f");
    const after = load(r.outputs["a.ts"]!, "f");
    const rows = { items: [{ _id: "items:1", _creationTime: 1, name: "a" }, { _id: "items:2", _creationTime: 2, name: "none" }] };
    for (const id of ["items:1", "items:2", "items:9"])
      for (const ids of [[], [id]]) expect(runEmber(after, { ids, id }, rows)).toEqual(await runConvex(before, { ids, id }, rows));
  });

  it("does not take `normalizeId`, or a query not run yet, for a Promise", () => {
    const body = '    const p = ctx.db.normalizeId("items", id);\n    if (!p) return null;\n    const q = ctx.db.query("items");\n    return AWAIT ctx.db.get(p);';
    expect(run("query", body.replace("AWAIT", "await")).handler).toContain(converted(body.replace("AWAIT ", "")));
    // Nor where its type is unknown (no `_generated` to resolve).
    const any = body.replace("normalizeId(", "normalizeId<any>(");
    const r = run("query", any.replace("AWAIT", "await"));
    expect(r.why).toBe("");
    expect(r.handler).toContain("if (!p) return null;");
  });
});

describe("b. a try around the await and not the call, or the other way around", () => {
  it.each([
    ["a try elsewhere", '    const p = item(ctx, id);\n    const d = await p;\n    try {\n      JSON.parse("{}");\n    } catch {}\n    return d;'],
  ])("%s: converts", (_, body) => {
    const { manual, handler } = run("query", body);
    expect(manual).toEqual([]);
    expect(handler).not.toMatch(/async|await/);
  });

  it.each([
    ["the await alone in a try", "    const p = item(ctx, id);\n    try {\n      return await p;\n    } catch {\n      return null;\n    }", `\`p\`, which the call at line ${L1} starts, with the \`try\` of line ${L1 + 1} around the await and not the call`],
    ["a finally counts", '    const p = item(ctx, id);\n    try {\n      return await p;\n    } finally {\n      console.log("done");\n    }', "around the await and not the call"],
    [".catch on it later", "    const p = item(ctx, id);\n    return await p.catch(() => null);", `whose \`.catch\` handler is at line ${L1 + 1}`],
    ["an array of them", "    const ps = ids.map((x) => item(ctx, x));\n    try {\n      return await Promise.all(ps);\n    } catch {\n      return [];\n    }", "around the await and not the call"],
    ["one pushed in", "    const ps: Promise<Item | null>[] = [];\n    ps.push(item(ctx, id));\n    try {\n      return await Promise.all(ps);\n    } catch {\n      return [];\n    }", `which the call at line ${L1 + 1} starts`],
    ["awaited under another name", "    const p = item(ctx, id);\n    const q = p;\n    try {\n      return await q;\n    } catch {\n      return null;\n    }", "around the await and not the call"],
    ["an array awaited under another name", "    const ps = [item(ctx, id)];\n    const all = ps;\n    try {\n      return await Promise.all(all);\n    } catch {\n      return [];\n    }", "around the await and not the call"],
    ["awaited in a function called in a try", "    const p = item(ctx, id);\n    const get = async () => await p;\n    try {\n      return await get();\n    } catch {\n      return null;\n    }", "a function inside awaits"],
  ])("negative: %s: manual", (_, body, why) => {
    const { why: message, handler } = run("query", body);
    // (A `.catch()` waits for a Promise still.)
    expect(handler).toContain(kept(body.includes("p.catch(") ? body.replace("item(ctx, id)", "(async () => item(ctx, id))()") : body));
    expect(message).toContain(why);
    expect(message).toContain("put the call where its result is awaited");
  });
});

describe("c. a write between the call and the await", () => {
  it.each([
    ["a write after the await", '    const p = owner(ctx, id);\n    const o = await p;\n    await ctx.db.insert("owners", { name: o });\n    return await p;'],
  ])("%s: converts", (_, body) => {
    const { manual, handler } = run("mutation", body);
    expect(manual).toEqual([]);
    expect(handler).not.toMatch(/async|await/);
  });

  it.each([
    ["a table a later step reads", '    const p = owner(ctx, id);\n    await ctx.db.insert("owners", { name: "x" });\n    return await p;', `\`p\`, started at line ${L1} and still running at line ${L1 + 1}, where \`ctx.db.insert("owners", { name: "x" })\` writes \`owners\`, which a later step of it reads`],
    ["by the type of the id", '    const p = owner(ctx, id);\n    await ctx.db.patch(ids[0]!.length ? ("o" as Id<"owners">) : ("o" as Id<"owners">), {});\n    return await p;', "writes `owners`"],
    ["by an id of no known table", '    const p = owner(ctx, id);\n    await ctx.db.delete(JSON.parse("1"));\n    return await p;', "writes `owners`"],
    ["in a helper", "    const p = owner(ctx, id);\n    await touch(ctx);\n    return await p;", "where `touch(ctx)` writes `owners`"],
    ["in a function the analysis cannot follow", "    const p = owner(ctx, id);\n    await ctx.runMutation(ids as never);\n    return await p;", "where `ctx.runMutation(ids as never)` writes `owners`"],
    ["later in a loop around the push", '    const ps: Promise<string>[] = [];\n    for (const x of ids) {\n      ps.push(owner(ctx, x));\n      await ctx.db.insert("owners", {});\n    }\n    return await Promise.all(ps);', "`ps`, started at line"],
    ["earlier in a loop around the push (the next turn)", '    const ps: Promise<string>[] = [];\n    for (const x of ids) {\n      await ctx.db.insert("owners", {});\n      ps.push(owner(ctx, x));\n    }\n    return await Promise.all(ps);', "writes `owners`"],
    ["the load writes what is read in between", '    const p = tidy(ctx, id);\n    const all = await ctx.db.query("owners").collect();\n    await p;\n    return all;', "uses `owners`, which a later step of it writes"],
  ])("negative: %s: manual", (_, body, why) => {
    const before = 'async function touch(ctx: MutationCtx) {\n  await ctx.db.insert("owners", {});\n}\nasync function tidy(ctx: MutationCtx, id: Id<"items">) {\n  await ctx.db.get(id);\n  await ctx.db.insert("owners", {});\n}\n';
    const { why: message, handler } = run("mutation", body, before);
    const lines = before.split("\n").length - 1;
    expect(handler).toContain(kept(body));
    expect(message.replace(/line (\d+)/g, (_m, n: string) => `line ${Number(n) - lines}`)).toContain(why);
    expect(message).toContain("put the call before or after that line, whichever you mean");
  });

  it("a trigger writes other tables: any write counts", () => {
    const trig = 'import { Triggers } from "convex-helpers/server/triggers";\nconst triggers = new Triggers();\ntriggers.register("logs", async (ctx, change) => {\n  await ctx.db.insert("owners", {});\n});\n';
    const { why } = run("mutation", '    const p = owner(ctx, id);\n    await ctx.db.insert("logs", {});\n    return await p;', trig);
    expect(why).toContain("writes `owners`");
  });
});

describe("d. a Promise.all of writes whose failure is caught", () => {
  const WIPE = 'async function wipe(ctx: MutationCtx, ids: Id<"items">[]) {\n  await Promise.all(ids.map((x) => ctx.db.delete(x)));\n}\n';
  it.each([
    ["not caught", "    await Promise.all(ids.map((x) => ctx.db.delete(x)));", ""],
    ["elements that only read", "    try {\n      await Promise.all(ids.map((x) => ctx.db.get(x)));\n    } catch {\n      return 0;\n    }", ""],
    ["a helper no caller catches", "    await wipe(ctx, ids);", WIPE],
    ["caught per element", "    await Promise.all(\n      ids.map(async (x) => {\n        try {\n          await ctx.db.delete(x);\n        } catch {}\n      }),\n    );", ""],
  ])("%s: converts", (_, body, before) => {
    const { manual, handler } = run("mutation", body, before);
    expect(manual).toEqual([]);
    expect(handler).not.toMatch(/async|await|Promise/);
  });

  /** The converted handler against the original, on rows some of which are missing (their delete or patch fails). */
  const same = async (body: string, before: string, out: string) => {
    const was = load(`${HEAD}${before}export const f = mutation({\n${kept(body)}\n});`, "f");
    const is = load(out, "f");
    const rows = { items: ["a", "b", "c", "d"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name, ownerId: "owners:1" })), owners: [{ _id: "owners:1", _creationTime: 0, name: "o" }], logs: [] };
    for (const ids of [["items:a", "items:b", "items:c"], ["items:x", "items:b", "items:c"], ["items:a", "items:x", "items:c", "items:y"], ["items:b", "items:x"], []])
      expect(runEmber(is, { ids, id: "items:x" }, rows)).toEqual(await runConvex(was, { ids, id: "items:x" }, rows));
  };
  const IDS = "ids.map((x) => ctx.db.delete(x))";
  it.each<[string, string, string, string?]>([
    ["a catch that goes on", `    try {\n      await Promise.all(${IDS});\n    } catch {\n      return 0;\n    }`, "    try {\n      runAll(ids.map((x) => () => ctx.db.delete(x)));\n    } catch {\n      return 0;\n    }"],
    ["a catch that logs the error", `    try {\n      await Promise.all(${IDS});\n    } catch (e) {\n      console.log("wipe", String(e).length);\n    }\n    return (await ctx.db.query("items").collect()).length;`, '    try {\n      runAll(ids.map((x) => () => ctx.db.delete(x)));\n    } catch (e) {\n      console.log("wipe", String(e).length);\n    }\n    return ctx.db.query("items").collect().length;'],
    ["a catch that keeps the error, of elements that only write", `    try {\n      await Promise.all(${IDS});\n    } catch (e) {\n      return (e as Error).message;\n    }`, "    try {\n      runAll(ids.map((x) => () => ctx.db.delete(x)));\n    } catch (e) {\n      return (e as Error).message;\n    }"],
    ["a catch that rethrows only sometimes", `    try {\n      await Promise.all(${IDS});\n    } catch (e) {\n      if (ids.length > 3) throw e;\n    }`, "    try {\n      runAll(ids.map((x) => () => ctx.db.delete(x)));\n    } catch (e) {\n      if (ids.length > 3) throw e;\n    }"],
    ["rethrown into another catch", `    try {\n      try {\n        await Promise.all(${IDS});\n      } catch (e) {\n        throw e;\n      }\n    } catch {}`, "    try {\n      try {\n        runAll(ids.map((x) => () => ctx.db.delete(x)));\n      } catch (e) {\n        throw e;\n      }\n    } catch {}"],
    ["a .catch", `    return await Promise.all(${IDS}).catch(() => null);`, "    return (() => { try { return runAll(ids.map((x) => () => ctx.db.delete(x))); } catch { return (() => null)(); } })();"],
    ["a list, one of them a spread", '    try {\n      return (await Promise.all([ctx.db.delete(id), ...ids.map((x) => ctx.db.delete(x)), ctx.db.insert("logs", { n: 1 })])).length;\n    } catch {}', '    try {\n      return (runAll([() => ctx.db.delete(id), ...ids.map((x) => () => ctx.db.delete(x)), () => ctx.db.insert("logs", { n: 1 })])).length;\n    } catch {}'],
    ["a finally that returns over it", `    try {\n      await Promise.all(${IDS});\n    } finally {\n      return 1;\n    }`, "    try {\n      runAll(ids.map((x) => () => ctx.db.delete(x)));\n    } finally {\n      return 1;\n    }"],
    ["a block callback that goes on to another table", '    try {\n      await Promise.all(ids.map(async (x) => {\n        const d = await ctx.db.get(x);\n        if (!d) throw new Error("gone");\n        await ctx.db.insert("logs", { x });\n        await ctx.db.delete(x);\n      }));\n    } catch {\n      await ctx.db.patch("owners:1" as Id<"owners">, { failed: true });\n    }', '    try {\n      runAll(ids.map((x) => () => {\n        const d = ctx.db.get(x);\n        if (!d) throw new Error("gone");\n        ctx.db.insert("logs", { x });\n        ctx.db.delete(x);\n      }));\n    } catch {\n      ctx.db.patch("owners:1" as Id<"owners">, { failed: true });\n    }'],
    ["a callback by name", "    const drop = async (x: Id<\"items\">) => await ctx.db.delete(x);\n    try {\n      await Promise.all(ids.map(drop));\n    } catch {}", "    const drop = (x: Id<\"items\">) => ctx.db.delete(x);\n    try {\n      runAll(ids.map((x) => () => drop(x)));\n    } catch {}"],
    ["a function that runs what it is given in its try", "    await quiet(() => wipe(ctx, ids));", "    quiet(() => wipe(ctx, ids));", `${WIPE}async function quiet(run: () => Promise<void>) {\n  try {\n    await run();\n  } catch {}\n}\n`],
    ["caught in a caller", "    try {\n      await wipe(ctx, ids);\n    } catch {\n      return 0;\n    }", "    try {\n      wipe(ctx, ids);\n    } catch {\n      return 0;\n    }", WIPE],
  ])("%s: runAll runs every element, as Convex does", async (_, body, want, before = "") => {
    const { manual, handler, r } = run("mutation", body, before);
    expect(manual).toEqual([]);
    expect(handler).toContain(converted(want));
    const out = r.outputs["a.ts"]!;
    expect(unchecked(out)).toContain('import { runAll } from "@freecorps/ember-server";');
    if (before) expect(unchecked(out)).toContain("  runAll(ids.map((x) => () => ctx.db.delete(x)));");
    await same(body, before, out);
  });

  it("an element that waits for something first: manual", () => {
    const { manual } = run("mutation", "    try {\n      await Promise.all([ctx.db.delete(id), ctx.db.delete((await ctx.db.get(id))!._id)]);\n    } catch {}");
    expect(manual.map((x) => x.message).join()).toMatch(/awaits something before it starts/);
  });

  it.each<[string, string, RegExp, string?]>([
    ["elements that count what they did", "    let n = 0;\n    try {\n      await Promise.all(ids.map(async (x) => {\n        await ctx.db.delete(x);\n        n++;\n      }));\n    } catch {}\n    return n;", /an element changes `n\+\+` \(line \d+\)/],
    ["elements that list what they did", '    const done: string[] = [];\n    try {\n      await Promise.all(ids.map(async (x) => {\n        await ctx.db.delete(x);\n        done.push(x);\n      }));\n    } catch {}\n    return done;', /an element changes `done\.push`/],
    ["elements that count what they did in a function", "    let n = 0;\n    const bump = () => {\n      n++;\n    };\n    try {\n      await Promise.all(ids.map(async (x) => {\n        await ctx.db.delete(x);\n        bump();\n      }));\n    } catch {}\n    return n;", /an element changes `n\+\+`/],
    ["an element that throws before it is a Promise", '    try {\n      await Promise.all(ids.map((x) => {\n        if (x === id) throw new Error("mine");\n        return ctx.db.delete(x);\n      }));\n    } catch {}', /an element may throw before it is a Promise \(a\.ts:\d+\)/],
    ["a callback that takes the list", "    const drop = (x: Id<\"items\">, i: number, all: Id<\"items\">[]) => ctx.db.delete(all[all.length - 1 - i]!);\n    try {\n      await Promise.all(ids.map(drop));\n    } catch {}", /its callback `drop` takes the list/],
    ["an array filled before, under another name", "    const ps: Promise<void>[] = [];\n    for (const x of ids) ps.push(ctx.db.delete(x));\n    const all = ps;\n    try {\n      await Promise.all(all);\n    } catch {}", /`all` is not made there\. Make the list inside the `Promise\.all`/],
    ["one that started before", '    try {\n      const p = ctx.db.delete(id);\n      await Promise.all([p, ctx.db.insert("logs", {})]);\n    } catch {}', /`p` started before it/],
    ["the Promise handed to a function that may catch it", "    await quiet(wipe(ctx, ids));", /is handed it, and may catch the failure where the analysis does not look/, `${WIPE}async function quiet(p: Promise<void>) {\n  try {\n    await p;\n  } catch {}\n}\n`],
  ])("negative: %s: manual", (_, body, reason, before = "") => {
    const { manual, handler } = run("mutation", body, before);
    expect(handler).toContain(kept(body));
    const why = manual.map((x) => x.message).join("\n");
    expect(why).toMatch(/(is|may be) caught at a\.ts:/);
    expect(why).toMatch(reason);
    expect(why).toContain("Catch per element, inside the callback, or rethrow");
  });

  it.each<[string, string, string?]>([
    ["an element that goes on in a table the catch uses", '    try {\n      await Promise.all(ids.map(async (x) => {\n        await ctx.db.delete(x);\n        await ctx.db.insert("logs", { x });\n      }));\n    } catch {\n      await ctx.db.insert("logs", { failed: true });\n    }'],
    ["the same, further on", '    try {\n      await Promise.all(ids.map(async (x) => {\n        await ctx.db.delete(x);\n        await ctx.db.insert("logs", { x });\n      }));\n    } catch {}\n    return (await ctx.db.query("logs").collect()).length;'],
    ["the same, in a loop around it", '    for (const id of ids)\n      try {\n        await Promise.all(ids.map(async (x) => {\n          await ctx.db.get(id);\n          await ctx.db.insert("logs", { x });\n        }));\n      } catch {}'],
    ["the same, in the caller", "    try {\n      await wipe(ctx, ids);\n    } catch {}\n    return (await ctx.db.query(\"logs\").collect()).length;", 'async function wipe(ctx: MutationCtx, ids: Id<"items">[]) {\n  await Promise.all(ids.map(async (x) => {\n    await ctx.db.delete(x);\n    await ctx.db.insert("logs", { x });\n  }));\n}\n'],
    ["a catch that keeps an error that may not be the first in time", '    try {\n      await Promise.all(ids.map(async (x) => {\n        if (x === id) throw new Error("mine");\n        await ctx.db.delete(x);\n      }));\n    } catch (e) {\n      return String(e);\n    }'],
  ])("%s: runAll, for a person to read", async (_, body, before = "") => {
    const { manual, r } = run("mutation", body, before);
    expect(manual).toEqual([]);
    const out = r.outputs["a.ts"]!;
    expect(out).toContain("runAll(ids.map((x) => () => {");
    const review = r.findings.filter((x) => x.code === "run-all");
    expect(review.map((x) => x.severity)).toEqual(["review"]);
    expect(review[0]!.message).toMatch(/its failure is caught at a\.ts:\d+ and what the other elements write stays\. In Convex the elements still running went on beside the code after the `catch`, in no order to rely on; `runAll` ends every one of them before the `catch` runs, and the error it gets is the first in the order of the list/);
    // The same rows, in the order `runAll` makes them.
    const was = load(`${HEAD}${before}export const f = mutation({\n${kept(body)}\n});`, "f");
    const is = load(out, "f");
    const rows = { items: ["a", "b", "c"].map((name, i) => ({ _id: `items:${name}`, _creationTime: i, name, ownerId: "owners:1" })), owners: [], logs: [] };
    const sorted = (o: Awaited<ReturnType<typeof runConvex>>) => Object.entries(o.rows).map(([t, list]) => [t, list.map((x) => JSON.stringify({ ...x, _id: 0, _creationTime: 0 })).sort()]);
    for (const ids of [["items:a", "items:b"], ["items:x", "items:b", "items:c"], ["items:a", "items:x", "items:y"]])
      expect(sorted(runEmber(is, { ids, id: "items:x" }, rows))).toEqual(sorted(await runConvex(was, { ids, id: "items:x" }, rows)));
  });

  it("no review where nothing can tell; a trigger is no place that catches", () => {
    const one = run("mutation", `    try {\n      await Promise.all(${IDS});\n    } catch {}`);
    expect(one.r.findings.filter((x) => x.code === "run-all")).toEqual([]);
    const { r } = run("mutation", "    await ctx.db.delete(id);", 'import { Triggers } from "convex-helpers/server/triggers";\nimport type { DataModel } from "./_generated/dataModel";\nconst triggers = new Triggers<DataModel>();\ntriggers.register("items", async (ctx, change) => {\n  const rows = await ctx.db.query("logs").collect();\n  await Promise.all(rows.map((x) => ctx.db.delete(x._id)));\n});\n');
    expect(JSON.stringify(r.outputs)).not.toContain("runAll");
    expect(r.findings.filter((x) => /caught at/.test(x.message))).toEqual([]);
  });

  it("negative: caught in a caller: the helper stays, and is the root its callers name", () => {
    const { r, head, manual } = run("mutation", "    try {\n      await wipe(ctx, ids);\n    } catch {\n      return 0;\n    }", WIPE.replace("  await Promise.all(ids.map((x) => ctx.db.delete(x)));", "  const ps = ids.map((x) => ctx.db.delete(x));\n  await Promise.all(ps);"));
    expect(head).toContain("async function wipe");
    expect(manual.map((x) => x.code)).toEqual(["async-helper", "async-handler"]);
    const root = (JSON.parse(rootsJson(r)) as { roots: Array<{ kind: string; items: unknown[]; unblocks: number }> }).roots.find((x) => x.kind === "held-promise")!;
    expect(root.items).toHaveLength(1);
    expect(root.unblocks).toBe(2);
  });
});

it("a load that stays a Promise is the reason named, not how it is held", () => {
  const { why } = run("query", "    const p = mail();\n    try {\n      return await p;\n    } catch {\n      return null;\n    }", 'async function mail() {\n  return await fetch("https://mail.test");\n}\n');
  expect(why).toContain("`mail` (a.ts:");
  expect(why).not.toContain("put the call where");
});

// What nothing above has against it, and stays all the same: started.ts has a short list of what is known to leave no trace
// between a call and what waits for it, and any call may fail (migrate-started.test.ts).
describe("held, in a way that is not on the list", () => {
  it.each<[string, string, string]>([
    ["put in a list", "query", "    const ps: Promise<Item | null>[] = [];\n    const p = ids.length ? item(ctx, id) : undefined;\n    if (p) ps.push(p);\n    const all = await Promise.all(ps);\n    return [all.length, p ? await p : 0];"],
    ["both in the same try", "query", "    try {\n      const p = item(ctx, id);\n      return await p;\n    } catch {\n      return null;\n    }"],
    ["awaited before the try, then again inside it", "query", "    const p = item(ctx, id);\n    await p;\n    try {\n      return await p;\n    } catch {\n      return null;\n    }"],
    ["a load of one step (Convex issued it at the call)", "mutation", '    const p = item(ctx, id);\n    await ctx.db.patch(id, { name: "x" });\n    return await p;'],
    ["a table the later steps do not read", "mutation", '    const p = owner(ctx, id);\n    await ctx.db.insert("logs", {});\n    return await p;'],
    ["the table of its first step only", "mutation", '    const p = owner(ctx, id);\n    await ctx.db.patch(id, { name: "x" });\n    return await p;'],
    ["a call that cannot reach the database", "mutation", "    const p = owner(ctx, id);\n    console.log(JSON.stringify(ids));\n    return await p;"],
    ["a catch that rethrows", "mutation", '    try {\n      await Promise.all(ids.map((x) => ctx.db.delete(x)));\n    } catch (e) {\n      if (ids.length) throw new Error("many");\n      else throw e;\n    }'],
    ["only the first element writes (nothing after it to miss)", "mutation", "    try {\n      await Promise.all([ctx.db.delete(id), ctx.db.get(id)]);\n    } catch {\n      return 0;\n    }"],
  ])("%s: stays, with an item", (_, kind, body) => {
    const { manual, handler } = run(kind as "query", body);
    expect(manual).toHaveLength(1);
    expect(handler).toContain(kept(body));
  });
});

it("code that is synchronous already is left alone: the output converts to itself", () => {
  const body = "    const d = ctx.db.get(id);\n    if (!d) return null;\n    ctx.db.patch(id, { n: 1 });\n    return d;";
  const text = `import { mutation } from "./_generated/server";\nexport const f = mutation((ctx, { id }) => {\n${body}\n});\n`;
  const dir = join(TMP, `migrate-held-${process.pid}-same`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), text);
  // (An app that was converted imports Ember somewhere.)
  writeFileSync(join(dir, "v.ts"), 'import { v } from "@freecorps/ember-server";\nexport const key = v.string();\n');
  writeFileSync(join(dir, "../package.json"), "{}");
  try {
    const r = migrateConvex({ src: dir, dryRun: true });
    expect(r.outputs["a.ts"] ?? text).toContain(body);
    expect(r.findings.filter((x) => x.severity === "manual")).toEqual([]);
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
});
