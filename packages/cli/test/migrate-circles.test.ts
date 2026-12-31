// Functions that are not `async` and give back what others give (#1174): what each of them hands on was looked for once for each way through
// them. What is kept of it now has to say the same as looking again each time, in circles too, where it depends on the way. So the rule as it
// was, which keeps nothing, is asked each question too, in apps that are made at random. A failure names its seeds: `EMBER_TEST_SEED=<seed>` makes
// only that one.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type ts from "typescript";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { Analysis, isAsync, type FnNode, type Klass } from "../src/migrate/analyze.ts";
import { migrateConvex } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";
import { analysisOf } from "./references-check.ts";

const root = join(TMP, `migrate-circles-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => void vi.restoreAllMocks());

const HEAD = `import { query, type QueryCtx } from "./_generated/server";
import { svc } from "acme-svc";
`;
const SERVER = `export type QueryCtx = { db: { get(id: string): Promise<unknown> } };
export declare const query: (def: { args?: object; handler: (ctx: QueryCtx, args: any) => unknown }) => unknown;
`;
const random = (seed: number): (() => number) => {
  let s = (seed * 7919 + 13) >>> 0;
  return () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) >>> 8) / 2 ** 24;
};
/** Three to seven functions that give back each other's answers, in the ways that are followed; one or two of them something of no known type, and some a Promise that stays one. */
function circle(seed: number): string {
  const r = random(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const all = <T,>(m: number, one: (i: number) => T): T[] => Array.from({ length: m }, (_, i) => one(i));
  const n = 3 + Math.floor(r() * 5);
  // (Beside a Promise that stays one, what a function hands on is lost, and what was kept until then may be of no use.)
  const [odd, stays] = [0.04 + r() * 0.15, r() < 0.3 ? 0 : 0.15];
  const leaf = () => (r() < odd * 4 ? "svc.load(x)" : r() < stays * 2 ? pick(["fetch(x)", "new Promise((ok) => ok(x))"]) : pick(["ctx.db.get(x)", "x"]));
  const call = () => (r() < 0.06 ? "RULES[x]!(ctx, x)" : `f${Math.floor(r() * n)}(ctx, x)`);
  const expr = (depth = 0): string => {
    const k = r();
    if (depth > 2 || k < 0.5) return r() < 0.8 ? call() : leaf();
    if (k < 0.5 + stays) return `(x ? ${call()} : fetch(x))`;
    if (k < 0.85) return `(x ? ${expr(depth + 1)} : ${expr(depth + 1)})`;
    if (k < 0.9) return `(${expr(depth + 1)} ${pick(["??", "||", "&&"])} ${expr(depth + 1)})`;
    if (k < 0.95) return `Promise.resolve(${expr(depth + 1)})`;
    return pick([`Promise.all([${expr(depth + 1)}, ${expr(depth + 1)}])`, `${call()}.then((y) => y)`]);
  };
  const fn = (i: number) => {
    const head = `${r() < 0.06 ? "async " : ""}function f${i}(ctx: QueryCtx, x: string)${pick(["", ": any", ": Promise<any>"])}`.replace(/^(async .*): any$/, "$1");
    if (r() < 0.25) return `${head} { let p = ${expr()}; if (x === "a") p = ${expr()}; return p; }`;
    return `${head} { ${all(Math.floor(r() * 3), (j) => `if (x === "${j}") return ${expr()}; `).join("")}return ${expr()}; }`;
  };
  return `${HEAD}${all(n, fn).join("\n")}
const RULES: Record<string, (ctx: QueryCtx, x: string) => Promise<any>> = { ${all(n, (i) => i).filter(() => r() < 0.5).map((i) => `r${i}: f${i} as any`).join(", ")} };
export const q = query({ args: {}, handler: async (ctx, { x }: { x: string }) => await f0(ctx, x) });
`;
}
function convert(files: Record<string, string>): { out: string | undefined; items: string[] } {
  const dir = join(root, "convex");
  mkdirSync(join(dir, "_generated"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  try {
    const { outputs, findings } = migrateConvex({ src: dir, dryRun: true });
    return { out: outputs["a.ts"], items: findings.filter((f) => f.severity === "manual").map((f) => f.message) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The parts of `Analysis` that the rule as it was is written with. */
interface Inside {
  typeless: boolean;
  handing: Set<FnNode>;
  asking: Set<FnNode>;
  loads: Map<unknown, unknown>;
  returnsOf(f: FnNode): ReadonlyArray<ts.Expression | null>;
  classify: Analysis["classify"];
  callsUnknown(n: ts.Node | undefined): boolean;
  useAsPromise(f: FnNode): unknown;
}
type Method = (this: Inside, ...args: never[]) => unknown;
/**
 * Converts, and asks each question that is put to `handsOn` and `asPromise` a second time, of the rule that keeps nothing: each function is looked at
 * again on each way, and only one that is looked at now counts as nothing. What each of the two said, where it is not the same.
 */
function askedTwice(files: Record<string, string>): { others: string[]; asked: number; found: number } {
  const own = Analysis.prototype as never as Record<string, Method>;
  const now = { handsOn: own.handsOn!, asPromise: own.asPromise!, besideUnknown: own.besideUnknown!, unasked: own.unasked! };
  const others: string[] = [];
  let [asked, found] = [0, 0];
  const say = (x: unknown): string => (!x ? String(x) : "k" in (x as object) ? `${(x as Klass).why} at ${(x as Klass).root?.at.pos}` : `${(x as ts.Node).getText()} at ${(x as ts.Node).pos}`);
  let isPlain = false;
  const put = (name: keyof typeof now, plain: Method, on = say): void => {
    vi.spyOn(own, name).mockImplementation(function (this: Inside, ...args: never[]) {
      if (isPlain) return plain.apply(this, args);
      const isTop = !this.handing.size && !this.asking.size;
      if (isTop) this.loads.clear();
      const is = now[name].apply(this, args);
      if (!isTop) return is;
      isPlain = true;
      this.loads.clear();
      try {
        const was = plain.apply(this, args);
        asked++;
        if (was) found++;
        if (on(is) !== on(was)) others.push(`${name} of ${((args as unknown[])[0] as ts.Node).getText().slice(0, 80)}: ${on(is)}, and not ${on(was)}`);
      } finally {
        isPlain = false;
      }
      return is;
    } as Method);
  };
  const once = <T,>(on: Set<FnNode>, f: FnNode, run: () => T): T | undefined => {
    if (on.has(f)) return undefined;
    on.add(f);
    try {
      return run();
    } finally {
      on.delete(f);
    }
  };
  const handsOn: Method = function (f: FnNode) {
    if (isAsync(f) || this.typeless) return undefined;
    return once(this.handing, f, () => {
      for (const r of this.returnsOf(f)) {
        const k = r && this.classify(r);
        if (k?.k === "unknown" && this.callsUnknown(k.root?.at)) return k;
      }
      return undefined;
    });
  };
  const asPromise: Method = function (f: FnNode) {
    return once(this.asking, f, () => this.useAsPromise(f));
  };
  put("handsOn", handsOn);
  put("asPromise", asPromise);
  // (Beside something unknown it only counts whether the other is a Promise.)
  const isPromise = (x: unknown): string => String((x as Klass).k === "promise");
  put(
    "besideUnknown",
    function (e: ts.Expression, depth: number) {
      return this.classify(e, depth);
    },
    isPromise,
  );
  put(
    "unasked",
    function (_call: unknown, run: () => Klass) {
      return run();
    },
    isPromise,
  );
  const { a } = analysisOf(() => convert(files));
  // (And of each function, whichever of them are synchronous: all, as in the first round, and then fewer.)
  const inside = a as never as Inside & Record<"handsOn" | "asPromise", (f: FnNode) => unknown>;
  const fns = [...a.candidates.keys()];
  const r = random(fns.length);
  for (const share of [1, 1, 0.95, 0.9, 0.85, 0.8, 0.7]) {
    a.sync.clear();
    fns.sort(() => r() - 0.5);
    for (const f of fns) if (r() < share) a.sync.add(f);
    for (const f of fns) for (const name of ["handsOn", "asPromise"] as const) inside[name](f);
  }
  return { others, asked, found };
}

/** By hand: what the ones made at random do not reach. Each says what of an answer may not be kept. */
const BY_HAND: Record<string, string> = {
  "found through one that is looked at now: `f` hands on `b` below `m`'s answer, and `a` when it is asked by `m`": `function t(ctx: QueryCtx, x: string): Promise<any> { if (x === "1") return (x ? f(ctx, x) : fetch(x)); return m(ctx, x); }
function f(ctx: QueryCtx, x: string): Promise<any> { if (x === "1") return m(ctx, x); return svc.a(x); }
function m(ctx: QueryCtx, x: string): Promise<any> { if (x === "1") return f(ctx, x); return svc.b(x); }`,
  "nothing, by way of one that was said to hand on nothing: `h` below `f`": `function t(ctx: QueryCtx, x: string): Promise<any> { if (x === "1") return (x ? f(ctx, x) : fetch(x)); return h(ctx, x); }
function f(ctx: QueryCtx, x: string): Promise<any> { if (x === "1") return g(ctx, x); if (x === "2") return h(ctx, x); return svc.a(x); }
function g(ctx: QueryCtx, x: string) { return f(ctx, x); }
function h(ctx: QueryCtx, x: string): Promise<any> { return g(ctx, x); }`,
  "nothing, while the `let` that it gives back is looked at": `function t(ctx: QueryCtx, x: string): Promise<any> {
  let p: any = ctx.db.get(x); let r: any = ctx.db.get(x);
  const load = (): Promise<any> => p;
  p = x ? load() : svc.a(x);
  r = load();
  if (x === "1") return (x ? p : fetch(x));
  return r;
}`,
  "found below another `let`, where a queue is not looked for": `function t(ctx: QueryCtx, x: string): Promise<any> {
  let p: Promise<any> = ctx.db.get(x); let r: any = ctx.db.get(x);
  const next = p.then((y) => y);
  p = next;
  if (x === "2") p = svc.b(x);
  const load = (): Promise<any> => p;
  r = load();
  if (x === "1") return (x ? r : fetch(x));
  return load();
}`,
  "found while the list that it waits for is looked at": `function t(ctx: QueryCtx, x: string): Promise<any> {
  const ps: Promise<any>[] = [];
  const more = (): Promise<any> => (x === "3" ? Promise.all(ps) : svc.b(x));
  ps.push(more());
  ps.push(fetch(x));
  if (x === "1") return (x ? Promise.all(ps) : fetch(x));
  return more();
}`,
};

describe("functions that give back each other's answers", () => {
  const only = process.env.EMBER_TEST_SEED;
  const PER = 25;
  const batches = only ? [[Number(only)]] : Array.from({ length: 8 }, (_, b) => Array.from({ length: PER }, (_x, i) => b * PER + i + 1));
  it.each(batches.map((seeds) => [seeds[0]!, seeds.at(-1)!, seeds] as const))("hand on what they do when each is looked at again on each way: seeds %i to %i", (_from, _to, seeds) => {
    const { others, asked, found } = askedTwice({ "_generated/server.d.ts": SERVER, ...Object.fromEntries(seeds.map((s) => [`s${s}.ts`, circle(s)])) });
    expect(others).toEqual([]);
    if (!only) expect([asked > 200, found > 20]).toEqual([true, true]);
  });
  it.each(only ? [] : Object.entries(BY_HAND))("keep no answer that was %s", (_what, text) => {
    const { others, found } = askedTwice({ "_generated/server.d.ts": SERVER, "a.ts": `${HEAD}${text}\nexport const q = query({ args: {}, handler: async (ctx, { x }: { x: string }) => await t(ctx, x) });\n` });
    expect(others).toEqual([]);
    expect(found).toBeGreaterThan(5);
  });
  // (Two that only give each other back, and a `.then` on one of them in a function that stays async: asked without an end, and the whole file was left out.)
  it("end where the two of them give nothing else", () => {
    const text = `${HEAD}function f(ctx: QueryCtx, x: string): Promise<any> { return g(ctx, x); }
function g(ctx: QueryCtx, x: string) { return f(ctx, x); }
function asks(ctx: QueryCtx, x: string): Promise<any> { if (x === "0") return fetch(x); if (x === "1") return g(ctx, x).then((y) => y); return ctx.db.get(x); }
export const loops = query({ args: {}, handler: async (ctx, { x }: { x: string }) => await asks(ctx, x) });
export const one = query({ args: {}, handler: async (ctx, { x }: { x: string }) => await ctx.db.get(x) });
`;
    const { out, items } = convert({ "_generated/server.d.ts": SERVER, "a.ts": text });
    expect(items).toEqual([expect.stringContaining("asks mixes database access and I/O"), expect.stringContaining("query loops stays async because it awaits `asks`")]);
    expect(out).toContain("handler: (ctx, { x }: { x: string }) => ctx.db.get(x)");
  });
});
