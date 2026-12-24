// The streams of convex-helpers (`stream`, `mergedStream`, `paginator`) → `ctx.db.query(...)` and `mergeStreams` (#240): each
// app here is run as it was written, under the real convex-helpers, and converted, in Ember's engine.
import { seededRandom } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { app, compare, holes, HEAD, type App, type Call } from "./migrate-app.ts";

const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({
  docs: defineTable({ body: v.string() }),
  audit: defineTable({ by: v.string() }),
  loans: defineTable({ reader: v.string(), state: v.string(), at: v.number(), n: v.number() })
    .index("by_reader", ["reader", "state", "at"]).index("by_state", ["state", "at"]).index("by_at", ["at"]),
  fines: defineTable({ reader: v.string(), at: v.number(), n: v.number() }).index("by_reader", ["reader", "at"]),
});
`;
const STREAMS = `import { mergedStream, stream } from "convex-helpers/server/stream";
import { paginator } from "convex-helpers/server/pagination";
import schema from "./schema";
const STATES = ["out", "late", "back"] as const;
const READERS = ["ana", "bo", "cy"];
const fill = async (ctx: MutationCtx) => {
  for (const d of await ctx.db.query("loans").collect()) await ctx.db.delete(d._id);
  for (const d of await ctx.db.query("fines").collect()) await ctx.db.delete(d._id);
  let x = 7;
  for (let n = 0; n < 40; n++) {
    x = (x * 31 + 11) % 97;
    await ctx.db.insert("loans", { reader: READERS[x % 3]!, state: STATES[(x >> 2) % 3]!, at: x % 7, n });
    if (n % 4 === 0) await ctx.db.insert("fines", { reader: READERS[(x + n) % 3]!, at: x % 5, n: 100 + n });
  }
};
const ns = (docs: Array<{ n: number }>) => docs.map((d) => d.n);
`;
/** Every page of a list, the empty ones too, read with the cursors it answers. */
const pages = (list: string, size: number) =>
  `const out: number[][] = []; let cursor: string | null = null; for (let k = 0; k < 60; k++) { const got: any = await ${list}.paginate({ numItems: ${size}, cursor }); out.push(ns(got.page)); if (got.isDone) return out; cursor = got.continueCursor; } return "no end";`;
const files = { "schema.ts": SCHEMA };
const run = (fns: Record<string, string>) => `${HEAD}${STREAMS}${Object.entries(fns).map(([name, body]) => `export const ${name} = mutation({ args: { id: v.id("docs") }, handler: async (ctx) => { await fill(ctx); ${body} } });\n`).join("")}`;
const calls = (fns: object): Call[] => Object.keys(fns).map((fn) => ({ fn, kind: "mutation" }));

/**
 * What the reads answer. (Each function writes its own rows first, in tables the harness does not compare.) A last page that is exactly
 * full is the one difference between their pages: under convex-helpers an empty one comes after it. `full` has who had one.
 */
const answers = async (a: App, fns: Record<string, string>) => {
  const out = await compare(a, calls(fns));
  const full: string[] = [];
  for (const [fn, x] of Object.entries(out)) {
    delete x.wrote;
    const size = Number(/numItems: (\d+)/.exec(fns[fn]!)?.[1]);
    const ends = x.original.map((y) => (y as { value?: unknown }).value).filter((got): got is unknown[][] => !!size && Array.isArray(got) && got.length > 1 && !got.at(-1)!.length && got.at(-2)!.length === size);
    for (const got of ends) got.pop();
    if (ends.length) full.push(fn);
  }
  return { out, full };
};
const manual = (a: Pick<App, "r">) => a.r.findings.filter((f) => f.severity === "manual");

describe("ember migrate convex: convex-helpers streams", () => {
  it("one stream, several merged, held in names, given by helpers, and read in pages", async () => {
    const loansIn = `STATES.map((s) => stream(ctx.db, schema).query("loans").withIndex("by_reader", (q) => q.eq("reader", "ana").eq("state", s)).order("desc"))`;
    const fns = {
      one: `return ns(await stream(ctx.db, schema).query("loans").withIndex("by_state", (q) => q.eq("state", "late").gte("at", 2)).order("desc").collect());`,
      paged: pages(`paginator(ctx.db, schema).query("loans").withIndex("by_at")`, 7),
      merged: `return ns(await mergedStream(${loansIn}, ["at"]).collect());`,
      mergedPages: pages(`mergedStream(${loansIn}, ["at"])`, 4),
      fullPages: pages(`paginator(ctx.db, schema).query("loans").withIndex("by_at")`, 8),
      first: `const m = mergedStream(${loansIn}, ["at"]); const d = await m.first(); return d?.n ?? null;`,
      some: `return ns(await mergedStream(${loansIn}, ["at"]).take(5));`,
      loop: `let sum = 0; for await (const d of mergedStream(${loansIn}, ["at"])) sum = sum * 3 % 1009 + d.n; return sum;`,
      held: `const db = stream(ctx.db, schema); const of = (reader: string) => db.query("loans").withIndex("by_reader", (q) => q.eq("reader", reader)); const list = [of("ana")]; list.push(of("bo")); return ns(await mergedStream(list, ["state", "at"]).collect());`,
      // Two tables, and an \`eq\` on part of the order.
      tables: `return ns(await mergedStream<any>([stream(ctx.db, schema).query("loans").withIndex("by_reader", (q) => q.eq("reader", "bo").eq("state", "out")), stream(ctx.db, schema).query("fines").withIndex("by_reader", (q) => q.eq("reader", "bo"))], ["at"]).collect());`,
      partly: `return ns(await mergedStream(STATES.map((s) => stream(ctx.db, schema).query("loans").withIndex("by_reader", (q) => q.eq("reader", "cy").eq("state", s).eq("at", 3))), ["at"]).collect());`,
      helped: `return ns(await loansOf(ctx, "cy").take(6));`,
      none: `return await mergedStream([], ["at"]).first();`,
    };
    const source = `${run(fns)}function loansOf(ctx: QueryCtx, reader: string) { return mergedStream(STATES.map((s) => stream(ctx.db, schema).query("loans").withIndex("by_reader", (q) => q.eq("reader", reader).eq("state", s))), ["at"]); }\n`;
    const a = await app("streams", source, files);
    const { out, full } = await answers(a, fns);
    // (Both refuse a merge of nothing, each in its words.)
    expect(out.none!.original[0]).toEqual({ error: "threw: Cannot union empty array of streams" });
    expect(out.none!.converted[0]).toMatchObject({ error: expect.stringContaining("mergeStreams takes a list of queries") });
    delete out.none;
    expect(holes(out)).toEqual({});
    expect(full).toEqual(["fullPages"]);
    for (const [fn, x] of Object.entries(out)) expect(x.original[1], fn).toHaveProperty("value");
    expect(JSON.stringify(out.merged!.original[1]).length).toBeGreaterThan(30);
    expect(manual(a)).toEqual([]);
    // Nothing of convex-helpers is left, nor the schema its streams were given.
    expect(a.text).not.toMatch(/convex-helpers|from "\.\/schema"|\bstream\(|mergedStream|paginator/);
    const items = a.r.findings.filter((f) => f.code === "merged-stream");
    expect(items.length).toBeGreaterThan(5);
    for (const text of ["exactly full has `isDone: true`", "no `pageStatus` nor `splitCursor`", "`take(0)` gives `[]`"]) expect(items[0]!.message).toContain(text);
  }, 60_000);

  it("random merges read as under convex-helpers", async () => {
    const rnd = seededRandom(Number(process.env.EMBER_BUILDERS_SEED ?? 240));
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const fns: Record<string, string> = {};
    for (let i = 0; i < 60; i++) {
      const order = pick(["asc", "desc"]);
      const bound = () => pick(["", "", `.gte("at", ${pick([0, 2, 4])})`, `.lt("at", ${pick([3, 5])})`, `.gt("at", 1).lte("at", 5)`]);
      const make = [
        () => `stream(ctx.db, schema).query("loans").withIndex("by_reader", (q) => q.eq("reader", "${pick(["ana", "bo"])}").eq("state", "${pick(["out", "late", "back"])}")${bound()}).order("${order}")`,
        () => `stream(ctx.db, schema).query("loans").withIndex("by_state", (q) => q.eq("state", "${pick(["out", "late"])}")${bound()}).order("${order}")`,
        () => `stream(ctx.db, schema).query("fines").withIndex("by_reader", (q) => q.eq("reader", "${pick(["ana", "bo", "cy"])}")${bound()}).order("${order}")`,
      ];
      // (One range per list: a document that two ranges have is the one difference, as Ember answers it once.)
      const ranges = new Map(Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => pick([make[0]!, make[2]!])()).map((x) => [/query\("\w+"\)|"reader", "\w+"|"state", "\w+"/g[Symbol.match](x)!.join(), x]));
      const merged = `mergedStream<any>([${(rnd() < 0.2 ? [make[1]!()] : [...ranges.values()]).join(", ")}], ["at"])`;
      fns[`r${i}`] = pick([
        `return ns(await ${merged}.collect());`,
        `return ns(await ${merged}.take(${pick([1, 3, 9])}));`,
        pages(merged, pick([1, 2, 5, 11])),
        `const m = ${merged}; const d = await m.first(); return d ? d.n : null;`,
      ]);
    }
    const a = await app("random-streams", run(fns), files);
    const { out, full } = await answers(a, fns);
    expect(full.length).toBeGreaterThan(0);
    expect(Object.fromEntries(Object.entries(holes(out)).map(([f, x]) => [fns[f], x]))).toEqual({});
    expect(Object.values(out).filter((x) => /\d/.test(JSON.stringify(x.converted[1]))).length).toBeGreaterThan(40);
    expect(manual(a)).toEqual([]);
  }, 120_000);

  it("the schema in parentheses or under a cast goes with its import", async () => {
    const fns = {
      cast: `return ns(await stream(ctx.db, schema as any).query("loans").withIndex("by_at").take(3) as any);`,
      parens: `return ns(await stream(ctx.db, (schema)).query("loans").withIndex("by_at").order("desc").take(3));`,
    };
    for (const [fn, body] of Object.entries(fns)) {
      const a = await app(`schema-${fn}`, run({ [fn]: body }), files);
      expect(manual(a), fn).toEqual([]);
      expect(a.text, fn).not.toMatch(/convex-helpers|from "\.\/schema"/);
      const { out } = await answers(a, { [fn]: body });
      expect(holes(out), fn).toEqual({});
      expect(out[fn]!.original[1], fn).toHaveProperty("value");
    }
  }, 60_000);

  it("what Ember's queries do not have, and a stream over another database, are left to port with an item", async () => {
    const fns = {
      distinct: `return ns(await stream(ctx.db, schema).query("loans").withIndex("by_reader").distinct(["reader"]).collect());`,
      filtered: `return ns(await mergedStream([stream(ctx.db, schema).query("loans").withIndex("by_at")], ["at"]).filterWith(async (d) => d.n > 3).take(2));`,
      mapped: `const q = stream(ctx.db, schema).query("loans").withIndex("by_at"); return await q.map(async (d) => d.n).collect();`,
      // What a query read is a list, and its \`map\` the language's.
      list: `const q = ctx.db.query("loans").withIndex("by_at"); const rows = await q.collect(); const late = (await ctx.db.query("loans").collect()).map((d) => d.n); return [...rows.map((d) => d.n), ...late, ...(await stream(ctx.db, schema).query("loans").withIndex("by_at").take(3)).map((d) => d.n)];`,
      other: `return ns(await stream(secured(ctx) as any, schema).query("loans").withIndex("by_at").collect());`,
    };
    const { r } = await app("left-streams", run(fns), files);
    const items = r.findings.filter((f) => f.severity === "manual" && f.code === "convex-helpers").map((f) => f.message);
    for (const name of ["distinct", "filterWith", "map"]) expect(items.filter((m) => m.includes(`\`.${name}()\``)), name).toHaveLength(1);
    expect(items.filter((m) => m.includes("convex-helpers `stream`"))).toHaveLength(1);
    expect(r.outputs["b.ts"]).toContain("stream(secured(ctx) as any, schema)");
  }, 60_000);

  // `.withIndex()` and `.order()` give a new stream there, and one may be read twice; an Ember query changes itself and is read once.
  const LOANS = `stream(ctx.db, schema).query("loans")`;
  const reused = {
    // Its own base in two orders, and two ranges of one table.
    orders: [`const q = ${LOANS}.withIndex("by_at"); const up = q.order("asc"), down = q.order("desc"); return ns(await (READERS.length > 2 ? up : down).take(4));`, "q"],
    ranges: [`const base = ${LOANS}; const ana = base.withIndex("by_reader", (q) => q.eq("reader", "ana")), bo = base.withIndex("by_reader", (q) => q.eq("reader", "bo")); return ns([...await ana.collect(), ...await bo.collect()]);`, "base"],
    twice: [`const m = mergedStream([${LOANS}.withIndex("by_at")], ["at"]); return [ns(await m.take(2)), ns(await m.take(3))];`, "m"],
    callback: [`const base = ${LOANS}; return ns(await mergedStream(READERS.map((r) => base.withIndex("by_reader", (q) => q.eq("reader", r))), ["state", "at"]).take(9));`, "base"],
    loop: [`const base = ${LOANS}; const out: number[] = []; for (const r of READERS) out.push(...ns(await base.withIndex("by_reader", (q) => q.eq("reader", r)).take(2))); return out;`, "base"],
    whiles: [`const base = ${LOANS}; const out: number[] = []; let k = 0; while (k++ < 2) out.push(...ns(await base.withIndex("by_at").take(k))); return out;`, "base"],
    // What a `for` begins with is one value for all its turns: read in its body, its condition or its step.
    forBody: [`const out: number[] = []; for (let base = ${LOANS}, k = 0; k < 2; k++) out.push(...ns(await base.withIndex("by_at").take(k + 1))); return out;`, "base"],
    forTest: [`const out: number[] = []; for (let base = ${LOANS}, k = 0; (await base.withIndex("by_at").take(k + 1)).length < 3; k++) out.push(k); return out;`, "base"],
    forStep: [`const out: number[] = []; for (let base = ${LOANS}, k = 0; k < 3; k += (await base.withIndex("by_at").take(1)).length) out.push(k); return out;`, "base"],
    list: [`const list = READERS.map((r) => ${LOANS}.withIndex("by_reader", (q) => q.eq("reader", r).eq("state", "out"))); return [ns(await mergedStream(list, ["at"]).take(2)), ns(await mergedStream(list, ["at"]).take(3))];`, "list"],
    bag: [`const by = { all: ${LOANS}.withIndex("by_at") }; return [ns(await by.all.take(2)), ns(await by.all.take(3))];`, "by"],
    untyped: [`const q: any = ${LOANS}; return [ns(await q.withIndex("by_reader", (x: any) => x.eq("reader", "ana")).collect()), ns(await q.withIndex("by_reader", (x: any) => x.eq("reader", "bo")).collect())];`, "q"],
    helped: [`const q = loansOf(ctx); return [ns(await q.order("desc").take(2)), ns(await q.order("asc").take(3))];`, "q"],
    given: [`return await bothOf(${LOANS}.withIndex("by_at"));`, "given"],
    loose: [`return anyOf(${LOANS}.withIndex("by_at"));`, "some"],
    apart: [`const { q } = { q: ${LOANS} }; return [ns(await q.withIndex("by_at").order("desc").take(1)), ns(await q.withIndex("by_at").take(1))];`, "q"],
  } satisfies Record<string, [string, string]>;
  const HELPERS = `function loansOf(ctx: QueryCtx) { return stream(ctx.db, schema).query("loans").withIndex("by_at"); }
type Loans = ReturnType<typeof loansOf>;
async function bothOf(given: Loans) { return [ns(await given.order("desc").take(2)), ns(await given.take(2))]; }
async function anyOf(some: any) { return [ns(await some.order("desc").take(2)), ns(await some.take(2))]; }
`;

  it("a stream that is used more than once, or where that may run again, is an item", async () => {
    const fns = Object.fromEntries(Object.entries(reused).map(([k, x]) => [k, x[0]]));
    const a = await app("reused-streams", run(fns) + HELPERS, files);
    const items = manual(a).filter((f) => f.code === "stream-reused").map((f) => /^`(\w+)`/.exec(f.message)?.[1]);
    expect(items.sort()).toEqual(Object.values(reused).map((x) => x[1]).sort());
    // (Four stay async too: what they await was not followed to a read.)
    expect(manual(a).filter((f) => f.code !== "stream-reused").map((f) => f.message.split(" stays async")[0])).toEqual(["mutation bag", "mutation given", "mutation loose", "mutation apart"]);
    // Each does differ (an answer or an error of its own), or its item is for nothing: the original reads all of them.
    const { out } = await answers(a, fns);
    for (const [fn, x] of Object.entries(out)) expect(x.original[1], fn).toHaveProperty("value");
    expect(Object.keys(holes(out)).sort()).toEqual(Object.keys(fns).sort());
  }, 60_000);

  it("a stream that is used once where it is made converts without one", async () => {
    const fns = {
      // In a branch, at the head of a loop, and in the callback or the loop that makes it.
      branch: `const up = ${LOANS}.withIndex("by_at"); return READERS.length > 2 ? ns(await up.take(4)) : [];`,
      head: `const q = ${LOANS}.withIndex("by_at"); const out: number[] = []; for await (const d of q) out.push(d.n); return out;`,
      inside: `const out: number[] = []; for (const r of READERS) { const q = ${LOANS}.withIndex("by_reader", (x) => x.eq("reader", r)); out.push(...ns(await q.take(2))); } return out;`,
      begin: `const out: number[] = []; for (let q = ${LOANS}.withIndex("by_at"), rows = await q.take(3), k = 0; k < rows.length; k++) out.push(rows[k]!.n); return out;`,
      made: `const db = stream(ctx.db, schema); const of = () => db.query("loans").withIndex("by_at"); return [ns(await of().order("desc").take(2)), ns(await of().take(2))];`,
      rows: `const rows = await ${LOANS}.withIndex("by_at").collect(); return [rows.length, ns(rows)];`,
      listed: `const list = [${LOANS}.withIndex("by_at")]; if (!list.length) return []; return ns(await mergedStream(list, ["at"]).take(5));`,
      plain: `const q = ctx.db.query("docs"); return [(await q.collect()).length];`,
    };
    const a = await app("streams-once", run(fns) + HELPERS.replace(/^async function .*\n/gm, ""), files);
    expect(manual(a)).toEqual([]);
    const { out } = await answers(a, fns);
    expect(holes(out)).toEqual({});
    for (const [fn, x] of Object.entries(out)) expect(x.original[1], fn).toHaveProperty("value");
  }, 60_000);

  it("a stream that one of several branches uses converts: how a direction is chosen", async () => {
    const fns = {
      either: `const q = ${LOANS}.withIndex("by_at"); return ns(await (READERS.length > 2 ? q.order("desc") : q.order("asc")).take(4));`,
      or: `const q = ${LOANS}.withIndex("by_at"); return ns(await (READERS.length > 3 ? q.order("desc") : q.order("asc")).take(4));`,
      changed: `let q: any = ${LOANS}.withIndex("by_at"); if (READERS.length > 2) q = q.order("desc"); return ns(await q.take(4));`,
      kept: `let q: any = ${LOANS}.withIndex("by_at"); if (READERS.length > 3) q = q.order("desc"); return ns(await q.take(4));`,
      early: `const q = ${LOANS}.withIndex("by_at"); if (READERS.length > 2) return ns(await q.order("desc").take(4)); return ns(await q.take(4));`,
      elses: `const q = ${LOANS}.withIndex("by_at"); if (READERS.length > 3) { return ns(await q.order("desc").take(4)); } else { return ns(await q.take(4)); }`,
    };
    const a = await app("streams-branches", run(fns), files);
    expect(manual(a)).toEqual([]);
    const { out } = await answers(a, fns);
    expect(holes(out)).toEqual({});
    for (const [fn, x] of Object.entries(out)) expect(x.original[1], fn).toHaveProperty("value");
  }, 60_000);

  it("the database of a stream that goes anywhere but `.query()` or a `const` is an item", async () => {
    const helpers = `type Db = QueryCtx["db"];
async function orders(db: Db) { const q = db.query("loans").withIndex("by_at"); const up = q.order("asc"), down = q.order("desc"); return ns(await (READERS.length > 2 ? up : down).take(4)); }
async function ranges(db: Db) { const base = db.query("loans"); const ana = base.withIndex("by_reader", (q) => q.eq("reader", "ana")), bo = base.withIndex("by_reader", (q) => q.eq("reader", "bo")); return [ns(await (READERS.length > 2 ? ana : bo).collect())]; }
async function inBag(bag: { db: Db }) { const q = bag.db.query("loans").withIndex("by_at"); const up = q.order("asc"), down = q.order("desc"); return ns(await (READERS.length > 2 ? up : down).take(4)); }
async function inCtx(ctx: QueryCtx) { const q = ctx.db.query("loans").withIndex("by_at"); const up = q.order("asc"), down = q.order("desc"); return ns(await (READERS.length > 2 ? up : down).take(4)); }
const dbOf = (ctx: QueryCtx) => stream(ctx.db, schema);
class Desk { db: Db; constructor(db: Db) { this.db = db; } }
`;
    const fns = {
      argument: `return await orders(stream(ctx.db, schema) as any);`,
      twoRanges: `return await ranges(stream(ctx.db, schema) as any);`,
      member: `return await inBag({ db: stream(ctx.db, schema) as any });`,
      ctxOf: `return await inCtx({ ...ctx, db: stream(ctx.db, schema) } as unknown as QueryCtx);`,
      named: `const db = stream(ctx.db, schema); return await orders(db as any);`,
      short: `const db: any = stream(ctx.db, schema); return await inBag({ db });`,
      returned: `const q = dbOf(ctx).query("loans").withIndex("by_at"); return ns(await q.take(2));`,
      classed: `const desk = new Desk(stream(ctx.db, schema) as any); return ns(await desk.db.query("loans").withIndex("by_at").take(2));`,
      lets: `let db: any = stream(ctx.db, schema); return ns(await db.query("loans").withIndex("by_at").take(2));`,
    };
    const a = await app("stream-dbs", run(fns) + helpers, files);
    const lines = a.text.length ? run(fns).split("\n") : [];
    const at = manual(a).filter((f) => f.code === "stream-reused").map((f) => /export const (\w+)/.exec(lines[f.line - 1] ?? "")?.[1] ?? "dbOf");
    expect(at.sort()).toEqual(["dbOf", ...Object.keys(fns).filter((k) => k !== "returned")].sort());
    // The four that the review had: a wrong answer each, and with no word of it before.
    const { out } = await answers(a, fns);
    for (const fn of ["argument", "twoRanges", "member", "ctxOf"]) expect(Object.keys(holes(out)), fn).toContain(fn);
  }, 60_000);

  it("a merge of what is no index range is an item: `mergeStreams` refuses it", async () => {
    const of = (r: string) => `${LOANS}.withIndex("by_reader", (q) => q.eq("reader", "${r}"))`;
    const fns = {
      nested: `return ns(await mergedStream([mergedStream([${of("ana")}, ${of("bo")}], ["state", "at"]), ${of("cy")}], ["state", "at"]).take(9));`,
      named: `const two = mergedStream([${of("ana")}, ${of("bo")}], ["state", "at"]); return ns(await mergedStream([two, ${of("cy")}], ["state", "at"]).take(9));`,
      untyped: `const two: any = mergedStream([${of("ana")}, ${of("bo")}], ["state", "at"]); return ns(await mergedStream<any>([two, ${of("cy")}], ["state", "at"]).take(9));`,
      listed: `const list = READERS.map((r) => mergedStream([${LOANS}.withIndex("by_reader", (q) => q.eq("reader", r))], ["state", "at"])); return ns(await mergedStream(list, ["state", "at"]).take(9));`,
    };
    const a = await app("nested-merges", run(fns), files);
    expect(manual(a).map((f) => f.code)).toEqual(Object.keys(fns).map(() => "merged-stream"));
    const { out } = await answers(a, fns);
    for (const [fn, x] of Object.entries(out)) {
      expect(x.original[1], fn).toHaveProperty("value");
      expect(x.converted[1], fn).toMatchObject({ error: expect.stringContaining("is not a query") });
    }
  }, 60_000);
});
