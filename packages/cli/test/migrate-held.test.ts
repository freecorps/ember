// `ember migrate convex` (#238 item 6) on promises held before they are awaited: `const p = load(ctx)` ... `await p`,
// and arrays of them. In Convex the load starts at the call and answers at the await; synchronous, both happen at the
// call. Each way the two can differ has its case where the function converts, or is rewritten to the same behavior, and
// its case where it stays as it was with a manual item: (a) a test for "was it started", (b) a `try` around only one of
// the two, (c) a write in between that a later step of the load reads, (d) a caught `Promise.all` of writes.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
function run(kind: "query" | "mutation", body: string, before = "", files: Record<string, string> = {}) {
  const text = `${HEAD}${before}export const f = ${kind}({
  handler: async (ctx, { ids, id }: { ids: Id<"items">[]; id: Id<"items"> }) => {
${body}
  },
});
`;
  const dir = join(TMP, `migrate-held-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), text);
  for (const [path, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), code);
  }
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
/** Whatever is asked of it, or done before it is awaited: nothing shows that it is the same, so it stays, with an item. */
function stays(kind: "query" | "mutation", body: string, before = "", left = body) {
  const { why, handler } = run(kind, body, before);
  // (A `.catch()` waits for a Promise still.)
  expect(handler).toContain(kept(left.includes("p.catch(") ? left.replace("item(ctx, id)", "(async () => item(ctx, id))()") : left));
  return why;
}

describe("a. a held promise tested for whether it was started", () => {
  it.each<[string, string]>([
    ["a conditional", '    const p = id ? item(ctx, id) : null;\n    return p ? await p : "none";'],
    ["if (!p), with a declared type", '    const p: Promise<Item | null> | null = id ? item(ctx, id) : null;\n    if (!p) return "none";\n    return await p;'],
    ["compared with null", "    const p = id ? item(ctx, id) : null;\n    if (p === null || !!p) return 1;\n    return { p: await p };"],
    ["undefined already, compared with ===", "    const p = id ? item(ctx, id) : undefined;\n    if (p === undefined) return 1;\n    return await p;"],
    ["undefined already, tested for truth", "    const p = id ? item(ctx, id) : undefined;\n    return p && ids.length ? [await p] : [];"],
    ["a read of the database, where Convex's types do not resolve", "    const p = id ? ctx.db.get(id) : null;\n    return p ? await p : 0;"],
    ["a result that is always an object needs nothing", "    const p = id ? sure(ctx, id) : null;\n    return p ? await p : 0;"],
    ["another variable, which may hold nothing", "    const q = id ? maybe(ctx, id) : undefined;\n    const p = ids.length ? q : undefined;\n    if (q) await q;\n    return p ? await p : 0;"],
    ["a value that may be empty or not", "    const p = id ? maybe(ctx, id) : ids[0];\n    return p ? await p : 0;"],
    ["tested under another name", "    const p = id ? item(ctx, id) : null;\n    const q = p;\n    return q ? await q : 0;"],
    ["no type, but its function returns an object or null", "    const p = ids.length ? given(ctx, id) : null;\n    return p ? await p : 0;"],
    ["the result can be undefined", "    const p = ids.length ? maybe(ctx, id) : null;\n    return p ? await p : 0;"],
    ["the result has no known type", "    const p = ids.length ? loose(ctx, id) : null;\n    return p ? await p : 0;"],
    ["read where it may not have been started", "    const p = ids.length ? loose(ctx, id) : null;\n    const n = p ? 1 : 2;\n    return [n, await p];"],
    ["it starts as null and as undefined", "    const p = ids.length ? maybe(ctx, id) : id ? null : undefined;\n    return p ? await p : 0;"],
    ["a test for the empty value it never holds", "    const p = ids.length ? item(ctx, id) : null;\n    return p === undefined ? 0 : await p;"],
    ["a declared type, `??` and `&&`", "    const p: Promise<Item | undefined> | undefined = ids.length ? maybe(ctx, id) : undefined;\n    const n = p && (await p);\n    return [n, await (p ?? item(ctx, id))];"],
    ["a `let`, filled when it is asked for", "    let p: Promise<Item | undefined> | undefined;\n    const get = () => (p ??= maybe(ctx, id));\n    if (ids.length) await get();\n    return [p ? 1 : 0, await get()];"],
    ["the left side of &&, whichever empty value it is", '    const n = ids.length && maybe(ctx, id);\n    return [n ? await n : "none", await n];'],
    ["another start that is no load", '    const p = ids.length ? maybe(ctx, id) : "";\n    return p ? await p : 0;'],
    ["a list, or a Promise of nothing, where nothing is loaded", "    const p = ids.length ? maybe(ctx, id) : Promise.resolve(undefined);\n    return p ? [await p] : 0;"],
    ["a `.then` where it was started", "    const p = ids.length ? maybe(ctx, id) : null;\n    return p ? await p.then((d) => [d?.name]) : 0;"],
    ["`ReturnType<typeof load>`", "    let p: ReturnType<typeof maybe> | undefined;\n    if (ids.length) p = maybe(ctx, id);\n    return p ? [await p] : 0;"],
  ])("%s: stays", (_, body) => {
    expect(stays("query", body, LOADS)).toMatch(/without waiting for|awaits `p`/);
  });
  it("casts: stays, and `tsc` takes both: `maybe` gives an `Item | undefined` now, which is no `Promise<any>`", () => {
    const body = "    const p = (ids.length ? (maybe(ctx, id) as Promise<any>) : undefined) as Promise<any> | undefined;\n    return p ? [await p] : 0;";
    expect(stays("query", body, LOADS, body.replace("maybe(ctx, id) as Promise<any>", "maybe(ctx, id) as any"))).toMatch(/without waiting for/);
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

  it.each<[string, string]>([
    ["the await alone in a try", "    const p = item(ctx, id);\n    try {\n      return await p;\n    } catch {\n      return null;\n    }"],
    ["a finally counts", '    const p = item(ctx, id);\n    try {\n      return await p;\n    } finally {\n      console.log("done");\n    }'],
    [".catch on it later", "    const p = item(ctx, id);\n    return await p.catch(() => null);"],
    ["an array of them", "    const ps = ids.map((x) => item(ctx, x));\n    try {\n      return await Promise.all(ps);\n    } catch {\n      return [];\n    }"],
    ["one pushed in", "    const ps: Promise<Item | null>[] = [];\n    ps.push(item(ctx, id));\n    try {\n      return await Promise.all(ps);\n    } catch {\n      return [];\n    }"],
    ["awaited under another name", "    const p = item(ctx, id);\n    const q = p;\n    try {\n      return await q;\n    } catch {\n      return null;\n    }"],
    ["an array awaited under another name", "    const ps = [item(ctx, id)];\n    const all = ps;\n    try {\n      return await Promise.all(all);\n    } catch {\n      return [];\n    }"],
    ["awaited in a function called in a try", "    const p = item(ctx, id);\n    const get = async () => await p;\n    try {\n      return await get();\n    } catch {\n      return null;\n    }"],
  ])("negative: %s: stays", (_, body) => {
    expect(stays("query", body)).not.toBe("");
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

  it.each<[string, string]>([
    ["a table a later step reads", '    const p = owner(ctx, id);\n    await ctx.db.insert("owners", { name: "x" });\n    return await p;'],
    ["by the type of the id", '    const p = owner(ctx, id);\n    await ctx.db.patch(ids[0]!.length ? ("o" as Id<"owners">) : ("o" as Id<"owners">), {});\n    return await p;'],
    ["by an id of no known table", '    const p = owner(ctx, id);\n    await ctx.db.delete(JSON.parse("1"));\n    return await p;'],
    ["in a helper", "    const p = owner(ctx, id);\n    await touch(ctx);\n    return await p;"],
    ["in a function the analysis cannot follow", "    const p = owner(ctx, id);\n    await ctx.runMutation(ids as never);\n    return await p;"],
    ["later in a loop around the push", '    const ps: Promise<string>[] = [];\n    for (const x of ids) {\n      ps.push(owner(ctx, x));\n      await ctx.db.insert("owners", {});\n    }\n    return await Promise.all(ps);'],
    ["earlier in a loop around the push (the next turn)", '    const ps: Promise<string>[] = [];\n    for (const x of ids) {\n      await ctx.db.insert("owners", {});\n      ps.push(owner(ctx, x));\n    }\n    return await Promise.all(ps);'],
    ["the load writes what is read in between", '    const p = tidy(ctx, id);\n    const all = await ctx.db.query("owners").collect();\n    await p;\n    return all;'],
  ])("negative: %s: stays", (_, body) => {
    const before = 'async function touch(ctx: MutationCtx) {\n  await ctx.db.insert("owners", {});\n}\nasync function tidy(ctx: MutationCtx, id: Id<"items">) {\n  await ctx.db.get(id);\n  await ctx.db.insert("owners", {});\n}\n';
    expect(stays("mutation", body, before)).not.toBe("");
  });

  it("a trigger writes other tables: any write counts", () => {
    const trig = 'import { Triggers } from "convex-helpers/server/triggers";\nconst triggers = new Triggers();\ntriggers.register("logs", async (ctx, change) => {\n  await ctx.db.insert("owners", {});\n});\n';
    expect(stays("mutation", '    const p = owner(ctx, id);\n    await ctx.db.insert("logs", {});\n    return await p;', trig)).not.toBe("");
  });
});

describe("d. a Promise.all of writes whose failure is caught", () => {
  const ONCE = `class Once {
  reads = 0;
  constructor(readonly id: Id<"items">) {}
  get v() {
    if (this.reads++) throw new Error("read twice");
    return this.id;
  }
}
`;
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

  // What an element gives is made before there is a Promise.
  const KEYED = '    try {\n      await Promise.all(ids.map((x) => ctx.db.insert("logs", { x: keyOf(x) })));\n    } catch {}';
  const keyOf = (form: string, more = "") => `${more}function keyOf(value: string) {\n  return value.trim().toLowerCase().normalize(${form}).replace(/[\\u0300-\\u036f]/g, "").replace(/\\s+/g, " ");\n}\n`;
  it.each(["", '"NFC"', '"NFD"', '"NFKC"', '"NFKD"'])("a text by `normalize(%s)`, which cannot fail: runAll", (form) => {
    const { manual, handler } = run("mutation", KEYED, keyOf(form));
    expect(manual).toEqual([]);
    expect(handler).toContain('runAll(ids.map((x) => () => ctx.db.insert("logs", { x: keyOf(x) })));');
  });
  it.each([
    ["another text", keyOf('"NFX" as "NFC"')],
    ["a variable", keyOf("FORM", 'const FORM: string = "NFC";\n')],
    ["what is given", keyOf("value")],
    ["two", keyOf('"NFC", value')],
    ["a list", keyOf('...(["NFC"] as const)')],
    ["a text, in a function that casts", keyOf('"NFC"').replace("value.trim()", "(value as string).trim()")],
    ["a text, in one that says `!`", keyOf('"NFC"').replace("value.trim()", "value!.trim()")],
    ["a text that may be anything", keyOf('"NFC"').replace("value: string", "value: any").replace("  return value", "  const text: string = value;\n  return text")],
    ["a text and one from outside that is not written there", keyOf('"NFC"', "const MARK = process.env.MARK!;\n").replace("value.trim()", "value.concat(MARK.trim())")],
    ["a text and one of a `let`", keyOf('"NFC"', 'let mark = "a";\n').replace("value.trim()", "value.concat(mark)")],
    ["a text, in one that throws", keyOf('"NFC"').replace("  return", '  if (!value) throw new Error("none");\n  return')],
  ])("a text by `normalize` of %s, which may fail: manual", (_, before) => {
    expect(run("mutation", KEYED, before).manual.map((x) => x.message).join()).toMatch(/an element may throw before it is a Promise \(`keyOf\(x\)`/);
  });

  it.each(["(x as string)", "x!", "...([x] as const)", "JSON.parse(x)", "ctx.auth"])("a function that cannot fail, given `%s`: manual", (given) => {
    expect(run("mutation", KEYED.replace("keyOf(x)", `keyOf(${given})`), keyOf("")).manual.map((x) => x.message).join()).toMatch(/an element may throw before it is a Promise/);
  });
  // (`TITLES[1].title` is not there, and only a cast says that it is.)
  const LOANS = `const TITLES = '[{"title":"a"},{},{"title":"c"}]';\n`;
  const over = (list: string, given = "loan.title", first = "") => `    ${first}\n${KEYED.replace("ids.map((x)", `${list}.map((loan)`).replace("keyOf(x)", `keyOf(${given})`)}`;
  const listed = (before: string, ...of: Parameters<typeof over>) => run("mutation", over(...of), `${LOANS}interface Loan { title: string; of?: { title: string } }\n${before}${keyOf("")}`);
  it.each<[string, string, ...Parameters<typeof over>]>([
    ["a list that a cast makes", "", "loans", "loan.title", "const loans = JSON.parse(TITLES) as { title: string }[];"],
    ["one written there", "", "(JSON.parse(TITLES) as Loan[])"],
    ["one with a type, of what may be anything", "", "loans", "loan.title", "const loans: Loan[] = JSON.parse(TITLES);"],
    ["one of a module", "const ALL = JSON.parse(TITLES) as Loan[];\n", "ALL"],
    ["one that a function gives", "const load = (): Loan[] => JSON.parse(TITLES);\n", "load()"],
    ["one that a function gives, by a name of its own", "function load() {\n  const all = JSON.parse(TITLES) as Loan[];\n  return all.filter((x) => x.of === undefined);\n}\n", "load()"],
    ["what is made of one", "", "loans", "loan.title", "const loans = (JSON.parse(TITLES) as Loan[]).map((x) => ({ title: x.title }));"],
    ["what is pushed", "", "loans", "loan.title", "const loans: Loan[] = [];\n    loans.push(JSON.parse(TITLES) as Loan);"],
    ["what is put in one later", "", "loans", "loan.title", 'const loans: Loan[] = [{ title: "a" }];\n    loans[0]!.title = JSON.parse(TITLES);'],
    ["what is spread", "", "[...(JSON.parse(TITLES) as Loan[])]"],
    ["a member by a pattern", "", "ids", "title", "const { title } = JSON.parse(TITLES) as Loan;"],
    ["one of a list by its place", "", "ids", "loans[1]!.title", 'const loans: Loan[] = [{ title: "a" }];'],
    ["one of a record by its name", "", "ids", "titles.none", 'const titles: Record<string, string> = { a: "a" };'],
    ["a `let`", "", "ids", "title", 'let title = "a";\n    if (ids.length) title = JSON.parse(TITLES);'],
  ])("a function that cannot fail, given a text of %s: manual", (_, before, ...of) => {
    const { why, handler } = listed(before, ...of);
    expect(why).toMatch(/an element may throw before it is a Promise \(`keyOf\(/);
    expect(handler).not.toContain("runAll(");
  });
  it("the same, of what a helper is given by a cast: manual", () => {
    const save = `async function save(ctx: MutationCtx, loans: Loan[]) {\n${over("loans").replaceAll("    ", "  ")}\n}\n`;
    const at = (given: string) => run("mutation", `    await save(ctx, ${given});`, `${LOANS}interface Loan { title: string }\n${keyOf("")}${save}`).manual.map((x) => x.message).join();
    expect(at("JSON.parse(TITLES) as Loan[]")).toMatch(/an element may throw before it is a Promise \(`keyOf\(loan\.title\)`/);
    expect(at("ids.map((x) => ({ title: x }))")).toBe("");
  });
  it.each<[string, string, ...Parameters<typeof over>]>([
    ["a list that is written there", "", '[{ title: "a" }]'],
    ["a list of a module", 'const ALL: Loan[] = [{ title: "a" }, { title: "b" }];\n', "ALL"],
    ["what is made of what the handler is given", "", "loans", "loan.title", "const loans = ids.map((x) => ({ title: x.trim() }));"],
    ["what is pushed", "", "loans", "loan.title", "const loans: Loan[] = [];\n    for (const x of ids) loans.push({ title: x });"],
    ["what a function gives", 'const load = (ids: string[]): Loan[] => ids.map((title) => ({ title }));\n', "load(ids)"],
  ])("a function that cannot fail, given a text of %s: runAll", (_, before, ...of) => {
    const { manual, handler } = listed(before, ...of);
    expect(manual).toEqual([]);
    expect(handler).toContain("runAll(");
  });
  it("a text by `padStart` of a width that is written there: runAll, but not of one that makes it too long", () => {
    const pad = (by: string) => run("mutation", KEYED, `const keyOf = (value: string) => value.${by};\n`).manual.map((x) => x.message).join();
    for (const by of ['padStart(8, "0")', "padEnd(10_000)"]) expect(pad(by)).toBe("");
    for (const by of ['padStart(1e10, "x")', "padEnd(536870889)", "padStart(value.length)"]) expect(pad(by)).toMatch(/an element may throw before it is a Promise \(`keyOf\(x\)`/);
  });
  it("what a text of the app is made of, by functions that cannot fail: runAll", () => {
    const more = 'const GAP = /\\s+/g;\nconst LONG = 40;\nconst clean = (text: string) => text.trim().replace(GAP, " ");\n';
    const before = `${more}function keyOf(value: string, end = "") {\n  const text = clean(value).normalize("NFC");\n  return text.slice(0, LONG) + end;\n}\n`;
    expect(run("mutation", KEYED.replace("keyOf(x)", 'keyOf(x, "a")'), before).manual).toEqual([]);
  });

  // `in` fails when what is on its right is no object.
  const LIST = 'const KINDS = [\n  { label: "Novel", days: 14 },\n  { label: "Atlas" },\n] as const;\n';
  const DAYS = '    try {\n      await Promise.all(KINDS.map((kind, at) => ctx.db.insert("kinds", { x: keyOf(kind.label), days: "days" in kind ? kind.days : undefined, at })));\n    } catch {}';
  const inKinds = (list: string, body = DAYS) => run("mutation", body, `${list}${keyOf('"NFKD"')}`);
  it("`in` of an object of a list that is written there: runAll", () => {
    for (const { manual, handler } of [inKinds(LIST), inKinds(LIST.replace("as const", "as const satisfies readonly { label: string }[]")), run("mutation", DAYS, `import { KINDS } from "./kinds";\n${keyOf("")}`, { "kinds.ts": `export ${LIST}` })]) {
      expect(manual).toEqual([]);
      expect(handler).toContain('runAll(KINDS.map((kind, at) => () => ctx.db.insert("kinds", {');
    }
  });
  it.each<[string, string, string?]>([
    ["a list that may be given another", LIST.replace(" as const", "")],
    ["a list that a cast makes", LIST.replace("as const", "as unknown as readonly { label: string; days?: number }[]")],
    ["a list with something else in it", LIST.replace("] as const", "  ...MORE,\n] as const").replace("const KINDS", "const MORE = JSON.parse('[1]') as readonly { label: string }[];\nconst KINDS")],
    ["a list with a text in it", LIST.replace("] as const", '  "Map" as unknown as { label: string },\n] as const')],
    ["a list that is a `let`", LIST.replace("const KINDS", "let KINDS")],
    ["what is given another", LIST, DAYS.replace('"days" in kind', '"days" in (kind = JSON.parse("1"))')],
    ["another object", LIST, DAYS.replace("in kind", 'in (JSON.parse("1") as object)')],
  ])("`in` of %s: manual", (_, list, body) => {
    const { why, handler } = inKinds(list, (body ?? DAYS).replace("keyOf(kind.label)", '"a"'));
    expect(why).toMatch(/an element may throw before it is a Promise \(`"days" in /);
    expect(handler).not.toContain("runAll(");
  });

  // `exec` and `test` keep a place in a regular expression with `g` or `y`, and in no other.
  const dates = (pattern: string) => `export const DAY = ${pattern};\nexport function parse(text: string) {\n  const m = DAY.exec(text);\n  return m ? m[0] : "none";\n}\n`;
  const PARSED = '    try {\n      await Promise.all(ids.map(async (x) => {\n        await ctx.db.insert("logs", { x: parse(x) });\n      }));\n    } catch {}';
  const PLACES: [string, string][] = [["the app", "./dates"], ["another package of the repository", "../shared/dates"]];
  it.each(PLACES)("a regular expression of %s with no `g` and no `y`, by `exec`: runAll", (_, from) => {
    for (const pattern of ["/^(\\d{4})-(\\d{2})$/", "/a/iu"]) {
      const { manual, handler } = run("mutation", PARSED, `import { parse } from "${from}";\n`, { [`${from}.ts`]: dates(pattern) });
      expect(manual).toEqual([]);
      expect(handler).toContain("runAll(");
    }
  });
  it.each(PLACES)("one of %s with `g` or `y`, or of which that is not known: manual", (_, from) => {
    for (const pattern of ["/a/g", "/a/y", "/a/giu", 'new RegExp("a", "g")', 'new RegExp("a")']) {
      const { why, handler } = run("mutation", PARSED, `import { parse } from "${from}";\n`, { [`${from}.ts`]: dates(pattern) });
      expect(why, pattern).toMatch(/an element changes|outlives a call|`DAY`/);
      expect(handler).not.toContain("runAll(");
    }
  });

  it("an element that waits for something first: manual", () => {
    const { manual } = run("mutation", "    try {\n      await Promise.all([ctx.db.delete(id), ctx.db.delete((await ctx.db.get(id))!._id)]);\n    } catch {}");
    expect(manual.map((x) => x.message).join()).toMatch(/awaits something before it starts/);
  });

  it.each<[string, string, RegExp, string?]>([
    ["elements that count what they did", "    let n = 0;\n    try {\n      await Promise.all(ids.map(async (x) => {\n        await ctx.db.delete(x);\n        n++;\n      }));\n    } catch {}\n    return n;", /an element changes `n\+\+` \(line \d+\)/],
    ["elements that list what they did", '    const done: string[] = [];\n    try {\n      await Promise.all(ids.map(async (x) => {\n        await ctx.db.delete(x);\n        done.push(x);\n      }));\n    } catch {}\n    return done;', /an element changes `done\.push`/],
    ["elements that count what they did in a function", "    let n = 0;\n    const bump = () => {\n      n++;\n    };\n    try {\n      await Promise.all(ids.map(async (x) => {\n        await ctx.db.delete(x);\n        bump();\n      }));\n    } catch {}\n    return n;", /an element changes `n\+\+`/],
    ["an element that throws before it is a Promise", '    try {\n      await Promise.all(ids.map((x) => {\n        if (x === id) throw new Error("mine");\n        return ctx.db.delete(x);\n      }));\n    } catch {}', /an element may throw before it is a Promise \(`if \(x === id\) throw new Error\("mine"\);`, a\.ts:\d+\)/],
    ["a getter that throws the second time", "    const once = new Once(id);\n    try {\n      await Promise.all([ctx.db.delete(ids[0]!), ctx.db.delete(once.v)]);\n    } catch {}", /an element changes `once\.v`/, ONCE],
    ["the same, behind a type that only names it", "    const once: { v: Id<\"items\"> } = new Once(id);\n    try {\n      await Promise.all([ctx.db.delete(ids[0]!), ctx.db.delete(once.v)]);\n    } catch {}", /an element changes `once\.v`/, ONCE],
    ["the same, by its key", "    const once = new Once(id);\n    try {\n      await Promise.all([ctx.db.delete(ids[0]!), ctx.db.delete(once[\"v\"])]);\n    } catch {}", /an element changes `once\["v"\]`/, ONCE],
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
