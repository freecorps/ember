// `ember migrate convex` on the components with a `/convex` entry (#239): what is not followed, or is not as in Convex, is an item for a
// person. (The review of the change: each of these converted with nothing said, and failed, or did something else, as it ran.)
import { describe, expect, test } from "vitest";
import { api, check, convert, load } from "./component-app.ts";

const HEAD = `import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { action, internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { v } from "convex/values";
`;
/** The lines of a file, after `HEAD` and the lines given, by a name for each; and which of them have an item of a code. */
function lines(head: string, all: Readonly<Record<string, string>>): { text: string; hit: (found: readonly string[], file: string, code: string) => string[] } {
  const from = head.split("\n").length;
  const names = Object.keys(all);
  if (Object.values(all).some((x) => x.includes("\n"))) throw new Error("one line each");
  return {
    text: `${head}${Object.values(all).join("\n")}\n`,
    hit: (found, file, code) => [...new Set(found.filter((m) => m.startsWith(`${file}:`) && m.includes(` ${code}: `)).map((m) => names[Number(m.slice(file.length + 1, m.indexOf(" "))) - from] ?? m))].sort(),
  };
}
const MOVE = `async (ctx: any) => { await ctx.db.insert("notes", { text: "x" }); }`;

describe("a function that a component runs in a mutation or a query", () => {
  const KIT = `import { Migrations } from "@convex-dev/migrations";
import { RateLimiter } from "@convex-dev/rate-limiter";
import { Workpool } from "@convex-dev/workpool";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
export const moves = new Migrations<DataModel>(components.migrations);
export const makeMoves = () => new Migrations<DataModel>(components.migrations);
export const kit = { moves: new Migrations<DataModel>(components.migrations), limiter: new RateLimiter(components.rateLimiter, { ask: { kind: "token bucket", rate: 1, period: 1000 } }) };
export class Jobs { static moves = new Migrations<DataModel>(components.migrations); }
export const pools = [new Workpool(components.noticePool, {})];
export const pool = pools[0]!;
`;
  const spec = `{ table: "loans", migrateOne: ${MOVE} }`;
  const followed = {
    direct: `export const direct = moves.define(${spec});`,
    alias: `const m = moves; export const alias = m.define(${spec});`,
    bracket: `export const bracket = moves["define"](${spec});`,
  };
  const lost = {
    subclass: `class Fixes extends Migrations<DataModel> {} const fixes = new Fixes(components.migrations); export const subclass = fixes.define(${spec});`,
    factory: `export const factory = makeMoves().define(${spec});`,
    member: `export const member = kit.moves.define(${spec});`,
    hook: `export const { getRateLimit } = kit.limiter.hookAPI("ask", { key: async (ctx) => (await ctx.auth.getUserIdentity())!.subject });`,
    field: `export const field = Jobs.moves.define(${spec});`,
    either: `const e = (null as any) ?? new Migrations(components.migrations); export const either = e.define(${spec});`,
    index: `export const index = pools[0]!.defineOnComplete({ handler: ${MOVE} });`,
    parameter: `const done = (p: Workpool) => p.defineOnComplete({ handler: ${MOVE} }); export const parameter = done(pool);`,
    bound: `const define = moves.define.bind(moves); export const bound = define(${spec});`,
    taken: `const { define: own } = moves; export const taken = own(${spec});`,
    dynamic: `const how = "define" as const; export const dynamic = moves[how](${spec});`,
    changed: `let late = new Migrations(components.migrations); export const changed = late.define(${spec});`,
    key: `const K = "migrateOne"; export const key = moves.define({ table: "loans", [K]: ${MOVE} } as any);`,
    after: `const more = { migrateOne: ${MOVE} }; export const after = moves.define({ table: "loans", migrateOne: async () => {}, ...more } as any);`,
    fixed: `class Steps { static async late(ctx: any) { await ctx.db.insert("notes", { text: "x" }); } } export const fixed = moves.define({ table: "loans", migrateOne: Steps.late });`,
    ended: `class Ends { async done(ctx: any) { await ctx.db.insert("notes", { text: "x" }); } } const ends = new Ends(); export const ended = pool.defineOnComplete({ handler: ends.done });`,
    given: `const o: any = JSON.parse("{}"); export const given = kit.moves.define(o);`,
  };
  /** Not of a component: they have the names alone. */
  const others = {
    shelf: `const shelf = { define: (o: object) => o }; export const own = shelf.define({ table: "loans" });`,
    word: `const words = { define: (word: string) => word }; export const meaning = words.define("loan");`,
  };
  const file = lines(`${HEAD}import { Migrations } from "@convex-dev/migrations";\nimport { Workpool } from "@convex-dev/workpool";\nimport { Jobs, kit, makeMoves, moves, pool, pools } from "./kit";\n`, { ...followed, ...lost, ...others });
  const a = convert("callbacks-forms", { "kit.ts": KIT, "a.ts": file.text });

  test("is an item where its instance is not followed, or it may be another one", () => {
    expect(file.hit(a.manual, "a.ts", "unread-handler")).toEqual(Object.keys(lost).sort());
    expect(a.manual.find((m) => m.includes("makeMoves()"))).toContain("call the method on that `const`, or take `async` and `await` out of it by hand");
  });
  test("is synchronous where it is: also by a second name", () => {
    for (const line of a.out("a.ts").split("\n").filter((l) => new RegExp(`export const (${Object.keys(followed).join("|")}) `).test(l))) expect(line).not.toMatch(/async|await/);
    expect(a.out("a.ts")).toContain(`export const alias = m.define({ table: "loans", migrateOne: (ctx: any) =>`);
  });
  test("an app without the components has no such item", () => {
    const { manual } = convert("callbacks-none", { "a.ts": `import { mutation } from "./_generated/server";\nimport { registry } from "./registry";\nexport const a = registry.define({ migrateOne: async () => 1 });\nexport const b = mutation({ args: {}, handler: async () => null });\n`, "registry.ts": "export const registry = { define: (o: object) => o };\n" }, null);
    expect(manual).toEqual([]);
  });
});

describe("items of one list that call a component", () => {
  const LIMITER = `${HEAD}import { RateLimiter } from "@convex-dev/rate-limiter";
import { Workpool } from "@convex-dev/workpool";
const limiter = new RateLimiter(components.rateLimiter, { ask: { kind: "fixed window", rate: 1, period: 60000, start: 0 } });
const pool = new Workpool(components.noticePool, {});
const take = async (ctx: MutationCtx) => (await limiter.limit(ctx, "ask")).ok;
const named = async (ctx: MutationCtx, key: string) => (await limiter.limit(ctx, "ask", { key })).ok;
const slow = async (ctx: MutationCtx, k: string) => { if (k === "a") await ctx.db.query("notes").first(); return take(ctx); };
export const note = internalMutation({ args: { text: v.string() }, handler: async (ctx, { text }) => { await ctx.db.insert("notes", { text }); } });
export const noted = internalMutation({ args: { workId: v.string(), context: v.optional(v.any()), result: v.any() }, handler: async () => {} });
`;
  const over = (name: string, body: string) => `export const ${name} = mutation({ args: {}, handler: async (ctx) => await Promise.all(["a", "b"].map(async (k): Promise<unknown> => ${body})) });`;
  const byTurns = {
    twice: over("twice", `{ if (!(await limiter.check(ctx, "ask")).ok) return "busy"; return (await limiter.limit(ctx, "ask")).ok ? "took" : "late"; }`),
    uneven: over("uneven", `{ if (k === "a") await ctx.db.query("notes").first(); return (await limiter.limit(ctx, "ask")).ok; }`),
    helped: over("helped", `await slow(ctx, k)`),
    looped: over("looped", `{ let n = 0; for (const _ of [1, 2]) if (await take(ctx)) n++; return n; }`),
    caught: over("caught", `{ try { await ctx.db.query("notes").first(); } catch { return null; } return (await limiter.limit(ctx, "ask")).ok; }`),
    skipped: over("skipped", `{ const n = k === "a" && (await ctx.db.query("notes").first()); return [n, (await limiter.limit(ctx, "ask")).ok]; }`),
    // (A wait in the arguments of the call itself, of the helper that makes it, as a default; and a jump over one.)
    argument: over("argument", `(await limiter.limit(ctx, "ask", { key: k === "a" ? (await ctx.db.query("notes").first())?.text : k })).ok`),
    handed: over("handed", `await named(ctx, k === "b" ? k : ((await ctx.db.query("notes").first())?.text ?? "b"))`),
    defaulted: over("defaulted", `{ const { text = (await ctx.db.query("notes").first())?.text ?? "b" } = k === "a" ? {} : { text: k }; return (await limiter.limit(ctx, "ask", { key: text })).ok; }`),
    jumped: over("jumped", `{ find: { if (k === "b") break find; await ctx.db.query("notes").first(); } return (await limiter.limit(ctx, "ask")).ok; }`),
    chained: over("chained", `{ (k === "a" ? [k] : undefined)?.push((await ctx.db.query("notes").first())?.text ?? ""); return (await limiter.limit(ctx, "ask")).ok; }`),
    enqueued: over("enqueued", `await pool.enqueueMutation(ctx, internal.a.note, { text: k }, k === "a" ? { onComplete: internal.a.noted } : {})`),
  };
  const even = {
    once: over("once", `(await limiter.limit(ctx, "ask")).ok`),
    whole: over("whole", `limiter.limit(ctx, "ask")`),
    after: over("after", `{ const n = await ctx.db.query("notes").first(); if (n) return null; return (await limiter.limit(ctx, "ask")).ok; }`),
    given: over("given", `await take(ctx)`),
    always: over("always", `(await limiter.limit(ctx, "ask", { key: (await ctx.db.query("notes").first())?.text ?? k })).ok`),
    chosen: over("chosen", `{ if ((await ctx.db.query("notes").first()) && k === "a") return null; const names = [\`${"$"}{(await ctx.db.query("notes").first())?.text}\`]; return names.length ? (await limiter.limit(ctx, "ask", { key: "chosen" })).ok : null; }`),
    alike: over("alike", `await pool.enqueueMutation(ctx, internal.a.note, { text: k }, { onComplete: internal.a.noted })`),
  };
  const file = lines(LIMITER, { ...byTurns, ...even });
  const a = convert("lists", { "a.ts": file.text });

  test("are one to review where they go on by turns, and none where each has one call after as many waits", () => {
    expect(a.manual).toEqual([]);
    // (In a helper, the item is at the call there.)
    expect([...new Set(a.review.map((m) => /parallel-writes: (\w+)/.exec(m)?.[1]).filter(Boolean))].sort()).toEqual(Object.keys(byTurns).sort());
    expect(a.review.find((m) => m.includes(" parallel-writes: twice"))).toContain("calls @convex-dev/rate-limiter more than once, or after a wait that not all of them have (`limiter.limit(ctx, \"ask\")`)");
  });
  test("those with no item do what they did", async () => {
    expect((await check(a.dir)).diagnostics).toEqual([]);
    const t = await load(a.dir, ["a"]);
    for (const name of ["once", "always", "chosen"]) expect(await t.mutation(api.a[name], {}), name).toEqual(name === "always" ? [true, true] : [true, false]);
  });
  test("two enqueues beside each other keep their order only when both wait as often", () => {
    const two = lines(LIMITER, Object.fromEntries(Object.entries({
      alike: ["{ onComplete: internal.a.noted }", "{ context: 1, onComplete: internal.a.noted }"],
      plain: ["{ runAfter: 5 }", ""],
      nulls: ["{ onComplete: null }", "{}"],
      onlyOne: ["{ onComplete: internal.a.noted }", ""],
      unread: ["o", "o"],
    }).map(([name, given]) => [name, `export const ${name} = mutation({ args: { o: v.any() }, handler: async (ctx, { o }) => { await Promise.all([${given.map((g, i) => `pool.enqueueMutation(ctx, internal.a.note, { text: "${i}" }${g && `, ${g}`})`).join(", ")}]); } });`]).concat([
      ["handle", `export const handle = mutation({ args: { f: v.any() }, handler: async (ctx, { f }) => { await Promise.all([pool.enqueueMutation(ctx, f, {}), pool.enqueueMutation(ctx, internal.a.note, { text: "" })]); } });`],
    ])));
    expect(two.hit(convert("enqueues", { "a.ts": two.text }).manual, "a.ts", "async-handler")).toEqual(["handle", "onlyOne", "unread"]);
  });
});

describe("options", () => {
  const TOP = `${HEAD}import { Agent, createTool, fetchContextWithPrompt, listMessages, saveMessage } from "@convex-dev/agent";
import { Migrations } from "@convex-dev/migrations";
import { HOUR, MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { Workpool } from "@convex-dev/workpool";
declare const model: any;
declare const outside: any;
const limits = { ask: { kind: "token bucket", rate: 10, period: MINUTE } } as const;
const sizes = { notices: 4 };
const guide = new Agent(components.agent, { name: "Guide", languageModel: model });
const pool = new Workpool(components.noticePool, {});
`;
  const limiter = (o: string) => `new RateLimiter(components.rateLimiter, ${o});`;
  const say = (o: string) => `(ctx: MutationCtx, threadId: string) => saveMessage(ctx, components.agent, ${o});`;
  const wrong = {
    shards: limiter(`{ ask: { kind: "token bucket", rate: 1000, period: MINUTE, shards: 10 } }`),
    updates: limiter(`{ ask: { ...limits.ask, applyUpdates: "asynchronously" } }`),
    noRate: limiter(`{ ask: { kind: "token bucket", rate: -1, period: MINUTE } }`),
    anyLimits: limiter(`outside`),
    mutated: [`const late: any = { ask: { kind: "token bucket", rate: 1, period: 1 } }; late.ask.shards = 4;`, limiter("late")],
    embeddings: `new Agent(components.agent, { name: "Guide", languageModel: model, embeddingModel: model });`,
    hook: `new Agent(components.agent, { name: "Guide", languageModel: model, onSaveMessages: async () => {} });`,
    spread: `new Agent(components.agent, { name: "Guide", ...outside });`,
    search: `new Agent(components.agent, { name: "Guide", languageModel: model, contextOptions: { searchOptions: { limit: 3, vectorSearch: true } } });`,
    member: [`const own = { ask: { kind: "fixed window", rate: 1, period: MINUTE, shards: 3 } } as const;`, limiter("{ ask: own.ask }")],
    paused: `new Workpool(components.noticePool, { maxParallelism: 0 });`,
    fromEnv: `new Workpool(components.noticePool, { maxParallelism: Number(process.env.JOBS) });`,
    files: say(`{ threadId, prompt: "x", metadata: { fileIds: ["f"] } }`),
    typed: `(ctx: MutationCtx, o: { threadId: string; prompt: string; pendingMessageId?: string }) => saveMessage(ctx, components.agent, o);`,
    method: `(ctx: MutationCtx, threadId: string) => guide.saveMessage(ctx, { threadId, prompt: "x", idempotencyKey: "k" });`,
    thread: `async (ctx: any) => { const { thread } = await guide.continueThread(ctx, { threadId: "t" }); await thread.streamText({ prompt: "x" }, { contextOptions: { searchOptions: { limit: 3, vectorSearch: true } } }); };`,
    model: `(ctx: any) => fetchContextWithPrompt(ctx, components.agent, { userId: "u", threadId: "t", prompt: "x", embeddingModel: model });`,
    batch: `new Migrations(components.migrations, { defaultBatchSize: 9000 });`,
  };
  const right = {
    plain: limiter(`{ ask: { kind: "token bucket", rate: 5 * 2, period: 2 * HOUR, capacity: 20, shards: 1 }, late: { ...limits.ask } }`),
    held: limiter(`limits`),
    parts: `new Workpool(components.noticePool, { maxParallelism: sizes.notices * 2 });`,
    whole: `new Workpool(components.noticePool, { maxParallelism: 10, retryActionsByDefault: true, defaultRetryBehavior: { maxAttempts: 3, initialBackoffMs: 100, base: 2 }, logLevel: "INFO" });`,
    enqueue: `(ctx: MutationCtx, o: any) => pool.enqueueMutation(ctx, outside, {}, o);`,
    list: `(ctx: any, o: any) => listMessages(ctx, components.agent, o);`,
    kept: say(`{ threadId, prompt: "x", agentName: "Guide", metadata: { status: "success" } }`),
    maybe: say(`{ threadId, prompt: "x", ...(threadId ? { userId: "u" } : {}) }`),
    tool: `createTool({ description: "x", inputSchema: outside, needsApproval: false, execute: async () => "" });`,
    approval: `createTool({ description: "x", inputSchema: outside, needsApproval: async () => true, execute: async () => "" });`,
    policy: `async (ctx: any) => { const { thread } = await guide.continueThread(ctx, { threadId: "t" }); await thread.streamText({ prompt: "x", toolApproval: { lend: "user-approval" } } as any); };`,
    stream: `async (ctx: any) => { const { thread } = await guide.continueThread(ctx, { threadId: "t" }); await thread.streamText({ prompt: "x" }, { saveStreamDeltas: true }); };`,
  };
  /** `[what comes before it, the value]` */
  const named = (all: Record<string, string | string[]>) => Object.fromEntries(Object.entries(all).map(([k, x]) => [k, typeof x === "string" ? `export const ${k} = ${x}` : `${x[0]} export const ${k} = ${x[1]}`]));
  const file = lines(TOP, { ...named(wrong), ...named(right) });
  const a = convert("options-forms", { "a.ts": file.text });

  test("that the entry refuses, or that cannot be read, are items; the others none", () => {
    expect(file.hit(a.manual, "a.ts", "convex-component")).toEqual(Object.keys(wrong).sort());
    const of = (x: string) => a.manual.find((m) => m.includes(x)) ?? "";
    expect(of("shards: 10")).toContain("`shards: 10` of `RateLimiter` (@convex-dev/rate-limiter): @freecorps/ember-rate-limit/convex takes only `1`");
    expect(of("`embeddingModel` of `Agent`")).toContain("@freecorps/ember-agent/convex does not take it");
    expect(of("maxParallelism: 0")).toContain("takes a whole number from 1 to 1000");
    expect(of("maxParallelism: Number")).toContain("is not read here, and @freecorps/ember-workpool/convex takes a whole number from 1 to 1000");
  });
});

describe("a limit that the app works out for each call", () => {
  const TOP = `${HEAD}import { DAY, HOUR, RateLimiter, type RateLimitConfig } from "@convex-dev/rate-limiter";
const limiter = new RateLimiter(components.rateLimiter);
import { shardsOf, sizeOf, type Plan } from "./plans";
const planOf = async (ctx: MutationCtx, name: string): Promise<Plan> => ((await ctx.db.query("notes").first())?.text === "free for all" ? plans.paid! : plans[name]!);
const plans: Record<string, Plan> = { free: { loans: 0, days: 1, kind: "x" }, paid: { loans: 2, days: 1, kind: "x" } };
declare const outside: any;
function loansPerDay(plan: Plan): RateLimitConfig { return { kind: "fixed window", rate: plan.loans, period: DAY }; }
const limits = { perDay(plan: Plan): RateLimitConfig { return { kind: "fixed window", rate: plan.loans, period: DAY }; } };
const wide = { kind: "fixed window", rate: 1, period: DAY, shards: 4 } as const;
let turned = loansPerDay; export const turn = () => { turned = () => ({ kind: "fixed window", rate: 1, period: DAY, shards: 4 }) as never; };
`;
  const PLANS = `import { DAY, type RateLimitConfig } from "@convex-dev/rate-limiter";
export type Plan = { loans: number; days: number; kind: string; size?: number };
export function sizeOf(plan: Plan) { return { kind: "token bucket", rate: plan.loans, period: DAY, capacity: plan.loans } as const; }
export function shardsOf(plan: Plan): RateLimitConfig { return { kind: "token bucket", rate: plan.loans, period: DAY, shards: 4 }; }
`;
  /** `[what comes before it, the config]` */
  const call = (name: string, x: string | string[]) => {
    const [before, config] = typeof x === "string" ? ["", x] : x;
    return `${before} export const ${name} = mutation({ args: { plan: v.string(), count: v.optional(v.number()) }, handler: async (ctx, a) => { const plan = plans[a.plan]!; const r = await limiter.limit(ctx, "${name}", { key: a.plan, count: a.count, reserve: true, throws: false, config: ${config} }); return r.ok ? (r.retryAfter ?? 0) : null; } });`;
  };
  const right = {
    direct: `loansPerDay(plan)`,
    inline: `{ kind: "token bucket", rate: plan.loans, period: plan.days * DAY }`,
    arrow: [`const perHour = (plan: Plan) => ({ kind: "token bucket" as const, rate: plan.loans * 2, period: HOUR, shards: 1 as const });`, `perHour(plan)`],
    either: [`function byKind(plan: Plan): RateLimitConfig { if (plan.days > 1) { return { kind: "token bucket", rate: plan.loans, period: DAY }; } return { kind: "fixed window", rate: 5, period: DAY, capacity: 5 }; }`, `byKind(plan)`],
    over: [`const doubled = (plan: Plan): RateLimitConfig => ({ ...loansPerDay(plan), rate: plan.loans * 2 });`, `doubled(plan)`],
    spread: `{ ...loansPerDay(plan), capacity: 3 }`,
    sized: [`function withSize(plan: Plan): RateLimitConfig { return { kind: "token bucket", rate: plan.loans, period: DAY, capacity: plan.size }; }`, `withSize(plan)`],
    elsewhere: `sizeOf(plan)`,
    awaited: `sizeOf(await planOf(ctx, a.plan))`,
    held: `config`,
  };
  const heldBy = (text: string) => text.replace("const r =", "const config = loansPerDay(await planOf(ctx, a.plan)); if (!(await limiter.check(ctx, \"held\", { key: a.plan, count: a.count, reserve: true, config })).ok) return null; const r =");
  // (Each is an item where it is: at the call, or at what the function has in its return.)
  const wrong = {
    shards: [`function sharded(plan: Plan): any { return { kind: "fixed window", rate: plan.loans, period: DAY, shards: 4 }; }`, `sharded(plan)`],
    capacity: `{ kind: "token bucket", rate: plan.loans, period: DAY, capacity: outside.size }`,
    negative: `{ kind: "token bucket", rate: plan.loans, period: DAY, capacity: -1 }`,
    kind: [`function ofKind(plan: Plan): any { return { kind: plan.kind, rate: plan.loans, period: DAY }; }`, `ofKind(plan)`],
    asserted: [`function named(plan: Plan) { return { kind: plan.kind as "fixed window", rate: outside.rate as number, period: DAY }; }`, `named(plan)`],
    unknown: [`function more(o: any): RateLimitConfig { return { kind: "fixed window", rate: 1, period: DAY, ...o }; }`, `more(outside)`],
    typed: [`function rest(o: Partial<RateLimitConfig>): any { return { kind: "fixed window", rate: 1, period: DAY, ...o }; }`, `rest(outside)`],
    back: [`function same(o: RateLimitConfig): RateLimitConfig { return o; }`, `same(wide as never)`],
    narrow: [`function thin(o: { kind: "fixed window"; rate: number; period: number }) { return o; }`, `thin(wide)`],
    half: [`function maybe(plan: Plan): any { if (plan.days > 1) return outside; return { kind: "fixed window", rate: 1, period: DAY }; }`, `maybe(plan)`],
    none: [`function gone(plan: Plan): any { if (plan.days > 1) return; return { kind: "fixed window", rate: 1, period: DAY }; }`, `gone(plan)`],
    later: [`async function soon(plan: Plan): Promise<any> { return { kind: "fixed window", rate: plan.loans, period: DAY }; }`, `await soon(plan)`],
    replaced: `turned(plan)`,
    member: `limits.perDay(plan)`,
    given: `((f: (plan: Plan) => RateLimitConfig) => f(plan))(loansPerDay)`,
    changed: `changed`,
    asIs: `changed2 as RateLimitConfig`,
  };
  const all = Object.fromEntries(Object.entries({ ...right, ...wrong }).map(([k, x]) => [k, call(k, x)]));
  all.held = heldBy(all.held!);
  all.changed = all.changed!.replace("const r =", `const changed: any = loansPerDay(plan); changed.shards = 4; const r =`);
  all.asIs = all.asIs!.replace("const r =", `const changed2 = outside; const r =`);
  const file = lines(TOP, all);
  const a = convert("made-limits", { "a.ts": `${file.text}${call("sharded2", "shardsOf(plan)")}\n`, "plans.ts": PLANS });

  test("is read in the function that makes it; what is not all seen is an item", () => {
    expect(file.hit(a.manual, "a.ts", "convex-component")).toEqual(Object.keys(wrong).sort());
    const of = (x: string) => a.manual.filter((m) => m.includes(x));
    expect(of("`shards: 4` of `RateLimiter.limit`")).toHaveLength(2);
    // (In the function, in its own file.)
    expect(a.manual.filter((m) => m.startsWith("plans.ts:"))).toEqual([expect.stringMatching(/^plans\.ts:4 convex-component: `shards: 4` of `RateLimiter\.limit`/)]);
    expect(of("`capacity: outside.size` of")[0]).toContain("is not read here, and @freecorps/ember-rate-limit/convex takes a number from 0 up");
  });
  test("is taken by the entry as it is, also of a plan that has none", async () => {
    const b = convert("made-limits-run", { "a.ts": `${TOP.replace(/^(declare|let) .*\n/gm, "").replace("shardsOf, ", "")}${Object.keys(right).map((k) => all[k]).join("\n")}\n`, "plans.ts": PLANS.replace(/^.* shardsOf.*\n/m, "") });
    expect(b.manual).toEqual([]);
    expect((await check(b.dir)).diagnostics).toEqual([]);
    const t = await load(b.dir, ["a"]);
    for (const name of ["direct", "held", "awaited"]) {
      const take = (plan: string, count?: number) => t.mutation(api.a[name], { plan, ...(count === undefined ? {} : { count }) });
      expect([await take("paid"), await take("paid"), await take("paid")].map((x) => x === 0), name).toEqual([true, true, false]);
      expect(await take("free", 0), name).toBe(0);
      expect(await take("free"), name).toBe(Infinity);
    }
  });
});

describe("the answers to a tool call that waits for one", () => {
  const TOP = `${HEAD}import { Agent, type ToolCallApprovalDecision } from "@convex-dev/agent";
declare const model: any;
const guide = new Agent(components.agent, { name: "Guide", languageModel: model });
`;
  const ids = `args: { threadId: v.string(), approvalId: v.string() }`;
  const answers = {
    yes: `export const yes = mutation({ ${ids}, handler: async (ctx, a) => { const { messageId } = await guide.approveToolCall(ctx, a); await ctx.db.insert("notes", { text: messageId }); return messageId; } });`,
    no: `export const no = mutation({ ${ids}, handler: async (ctx, { threadId, approvalId }) => (await guide.denyToolCall(ctx, { threadId, approvalId, reason: "too dear" })).messageId });`,
    all: `const respond = async (ctx: MutationCtx, threadId: string, decisions: ToolCallApprovalDecision[]) => await guide.respondToToolCallApprovals(ctx, { threadId, decisions }); export const all = mutation({ ${ids}, handler: async (ctx, a) => { await respond(ctx, a.threadId, [{ approvalId: a.approvalId, approved: true }]); } });`,
  };
  const goesOn = {
    yesOn: `export const yesOn = mutation({ ${ids}, handler: async (ctx, a) => { await guide.approveToolCall(ctx, { ...a, generate: true }); } });`,
    noOn: `export const noOn = mutation({ ${ids}, handler: async (ctx, a) => { await guide.denyToolCall(ctx, { ...a, generate: { handler: internal.a.go } }); } });`,
    allOn: `export const allOn = mutation({ ${ids}, handler: async (ctx, { threadId, approvalId }) => { await guide.respondToToolCallApprovals(ctx, { threadId, decisions: [{ approvalId, approved: false }], generate: true }); } });`,
  };
  const file = lines(TOP, { ...answers, ...goesOn });
  const a = convert("approvals", { "a.ts": file.text });

  test("are synchronous, and of the types of the entry", async () => {
    for (const line of a.out("a.ts").split("\n").filter((l) => /export const (yes|no|all) /.test(l))) expect(line).not.toMatch(/async|await/);
    // (`generate` alone is an error: of each of its lines, and of no other.)
    const at = (l: string) => `a.ts:${a.out("a.ts").split("\n").findIndex((x) => x.startsWith(`export const ${l} `)) + 1}`;
    const { diagnostics } = await check(a.dir);
    expect(diagnostics.filter((d) => !d.includes("'./_generated/api'")).map((d) => /^a\.ts:\d+/.exec(d)?.[0])).toEqual(["yesOn", "noOn", "allOn"].map(at));
  });
  test("`generate`, which goes on by itself in Convex and is refused here, is an item", () => {
    expect(file.hit(a.manual, "a.ts", "convex-component")).toEqual(Object.keys(goesOn).sort());
    expect(a.manual.find((m) => m.includes("Agent.approveToolCall"))).toContain("`generate`");
  });
});

describe("the component itself", () => {
  const run = (kind: "runQuery" | "runMutation", ref: string, args = "{}") => `async (ctx: any, id: any) => await ctx.${kind}(${ref}, ${args});`;
  const wrong = {
    status: run("runQuery", "components.noticePool.lib.status", "{ id }"),
    paged: `async (ctx: any, { paginationOpts }: { paginationOpts: Page & { token: string } }) => await ctx.runQuery(components.agent.threads.listThreadsByUserId, { paginationOpts });`,
    level: run("runMutation", "components.noticePool.lib.cancel", `{ id, logLevel: "INFO" }`),
    limit: run("runMutation", "components.noticePool.lib.cancelAll", "{ limit: 10 }"),
    args: run("runMutation", "components.noticePool.lib.cancel", "id"),
    search: run("runQuery", "components.agent.messages.searchMessages", "{}"),
    config: run("runMutation", "components.noticePool.config.update", "{ maxParallelism: 5 }"),
    module: `components.rateLimiter.lib;`,
    bracket: run("runMutation", `components["rateLimiter"].lib.rateLimit`),
    handed: `async (tell: (c: unknown) => void) => tell(components.agent);`,
    all: `components;`,
    named: `components.noticePool;`,
  };
  // (As Convex's own type of `paginationOpts`, whose `id` its client alone gives.)
  const PAGE = "interface Page { numItems: number; cursor: string | null; endCursor?: string | null; id?: number; maximumRowsRead?: number }\n";
  const right = {
    cancel: run("runMutation", "components.noticePool.lib.cancel", "{ id }"),
    cancelAll: run("runMutation", "components.noticePool.lib.cancelAll", "{}"),
    reset: run("runMutation", "components.rateLimiter.lib.resetRateLimit", `{ name: "ask" }`),
    thread: run("runQuery", "components.agent.threads.getThread", `{ threadId: "t" }`),
    list: run("runQuery", "components.agent.messages.listMessagesByThreadId", `{ threadId: "t", order: "desc", paginationOpts: { cursor: null, numItems: 5 } }`),
    page: `async (ctx: any, { paginationOpts }: { paginationOpts: Page }) => await ctx.runQuery(components.agent.threads.listThreadsByUserId, { userId: "u", paginationOpts });`,
    later: `async (ctx: any, id: any) => ctx.scheduler.runAfter(0, components.noticePool.lib.cancel, { id });`,
    made: `new Workpool(components.noticePool, {});`,
  };
  const file = lines(`${HEAD}import { Workpool } from "@convex-dev/workpool";\n${PAGE}`, { ...Object.fromEntries([...Object.entries(wrong), ...Object.entries(right)].map(([k, x]) => [k, `export const ${k} = ${x}`])), pattern: `const { rateLimiter } = components; export const pattern = rateLimiter;` });
  const { manual } = convert("functions-forms", { "a.ts": file.text });

  test("a function that has not Convex's arguments and result, or a use that is not its whole path, is an item", () => {
    expect(file.hit(manual, "a.ts", "convex-component")).toEqual([...Object.keys(wrong), "pattern"].sort());
    expect(manual.find((m) => m.includes("lib.status"))).toContain("has no such function, or one with other arguments or another result");
    expect(manual.find((m) => m.includes("`logLevel`"))).toContain("the option `logLevel` of `components.noticePool.lib.cancel`");
  });
});

describe("the component under another name", () => {
  const ASKED = `import { query } from "./_generated/server";\nimport { v } from "convex/values";\n`;
  const ask = (from: string, name: string) => `${ASKED}${from}\nexport const state = query({ args: { id: v.string() }, handler: async (ctx, { id }) => await ctx.runQuery(${name}.noticePool.lib.status, { id }) });\n`;
  const { manual } = convert("other-names", {
    "own.ts": ask(`import { components as parts } from "./_generated/api";`, "parts"),
    "whole.ts": ask(`import * as gen from "./_generated/api";`, "gen.components"),
    // Through modules of the app.
    "on.ts": `export { components } from "./_generated/api";\nexport { components as parts } from "./_generated/api";\n`,
    "onOwn.ts": ask(`import { components } from "./on";`, "components"),
    "onNamed.ts": ask(`import { parts as p } from "./on";`, "p"),
    "star.ts": `export * from "./_generated/api";\n`,
    "onStar.ts": ask(`import { components } from "./star";`, "components"),
    "asDefault.ts": `export { components as default } from "./_generated/api";\n`,
    "onDefault.ts": ask(`import parts from "./asDefault";`, "parts"),
    // Handed on in a way that is not followed: an item there.
    "plain.ts": `import { components } from "./_generated/api";\nexport { components };\n`,
    "again.ts": `import { components } from "./_generated/api";\nexport { components as parts };\n`,
    "object.ts": `import { components } from "./_generated/api";\nexport const all = { components };\n`,
    "default.ts": `import { components } from "./_generated/api";\nexport default components;\n`,
    "space.ts": `export * as gen from "./_generated/api";\n`,
    "taken.ts": `import * as gen from "./_generated/api";\nexport const { components: parts } = gen;\n`,
    "loaded.ts": `export const parts = async () => (await import("./_generated/api")).components;\n`,
    // Another thing of that name, and the other names of the module.
    "others.ts": `import * as gen from "./_generated/api";\nimport { internal } from "./_generated/api";\nconst components = { noticePool: { lib: { status: 1 } } };\nexport const one = () => [components.noticePool.lib.status, gen.internal, internal];\nexport const two = (gen: { components: { noticePool: number } }) => gen.components.noticePool;\n`,
  });

  test("is followed, and where it is handed on it is an item", () => {
    const files = (what: string) => [...new Set(manual.filter((m) => m.includes(what)).map((m) => m.slice(0, m.indexOf(":"))))].sort();
    expect(files("has no such function")).toEqual(["onDefault.ts", "onNamed.ts", "onOwn.ts", "onStar.ts", "own.ts", "whole.ts"]);
    expect(files("what is read of it is not followed")).toEqual(["again.ts", "default.ts", "loaded.ts", "object.ts", "plain.ts", "space.ts", "taken.ts"]);
    expect(files("")).toHaveLength(13);
  });
});

describe("imports", () => {
  const a = convert("imports-forms", {
    "a.ts": `import { Workpool, cancelEverything } from "@convex-dev/workpool";
import Limiter, { MINUTE, nothingSuch, type NoType } from "@convex-dev/rate-limiter";
import { noneOfThem } from "@convex-dev/migrations";
import { components } from "./_generated/api";
export const pool = new Workpool(components.noticePool, {});
export const limiter = new Limiter(components.rateLimiter, { ask: { kind: "token bucket", rate: 1, period: MINUTE } });
`,
    "b.ts": `export * from "@convex-dev/workpool";
export * as limits from "@convex-dev/rate-limiter";
export { Workpool as Pool } from "@convex-dev/workpool";
export type Id = import("@convex-dev/workpool").WorkId;
export const lazy = async () => Object.keys(await import("@convex-dev/agent"));
`,
    "c.ts": `import Limiter, { noSuch } from "@convex-dev/rate-limiter";
export const c = [Limiter, noSuch];
`,
  });

  test("a name that the entry has not and nothing uses is dropped", async () => {
    expect(a.manual.filter((m) => m.startsWith("a.ts"))).toEqual([]);
    const text = a.out("a.ts");
    expect(text).toContain(`import { Workpool } from "@freecorps/ember-workpool/convex";`);
    expect(text).toContain(`import { default as Limiter, MINUTE } from "@freecorps/ember-rate-limit/convex";`);
    expect(text).not.toMatch(/cancelEverything|nothingSuch|NoType|noneOfThem|@convex-dev/);
  });
  test("one that is used is an item, also beside the default one, and that one goes on", () => {
    expect(a.manual.filter((m) => m.startsWith("c.ts"))).toEqual([expect.stringContaining("c.ts:1 convex-component: `noSuch`")]);
    expect(a.out("c.ts")).toContain(`import { default as Limiter } from "@freecorps/ember-rate-limit/convex";`);
  });
  test("all of a package handed on, and one that is loaded in another way, are items", () => {
    expect(a.manual.filter((m) => m.startsWith("b.ts")).map((m) => m.split(":")[1]!.split(" ")[0])).toEqual(["1", "2", "4", "5"]);
    expect(a.manual.find((m) => m.startsWith("b.ts:1 "))).toContain("hands on all of @convex-dev/workpool");
    expect(a.out("b.ts")).toContain(`export { Workpool as Pool } from "@freecorps/ember-workpool/convex";`);
  });
});

test("an install that is not `app.use(...)` is an item, also beside one that is", () => {
  const top = `import { defineApp } from "convex/server";\nimport agent from "@convex-dev/agent/convex.config";\nimport workpool from "@convex-dev/workpool/convex.config";\n`;
  const file = { "a.ts": `export const a = 1;\n` };
  const of = (name: string, body: string) => {
    const x = convert(`install-${name}`, file, `${top}${body}`);
    return { uses: [...x.out("ember.config.ts").matchAll(/\.use\((\w+)/g)].map((m) => m[1]).sort(), left: x.manual.filter((m) => m.includes(" convex-config: ")).length > 0 };
  };
  const wrong = {
    bound: `const app = defineApp();\napp.use(agent);\nconst add = app.use.bind(app);\nadd(workpool);\nexport default app;\n`,
    bracket: `const app = defineApp();\napp.use(agent);\napp["use"](workpool);\nexport default app;\n`,
    handed: `import { pools } from "./setup";\nconst app = defineApp();\napp.use(agent);\npools(app);\nexport default app;\n`,
    exported: `export const app = defineApp();\napp.use(agent);\nexport default app;\n`,
    made: `const make = defineApp;\nconst other = make();\nother.use(workpool);\nexport default defineApp().use(agent);\n`,
    held: `const app = defineApp();\napp.use(agent);\nconst all = { app };\nall.app.use(workpool);\nexport default app;\n`,
  };
  for (const [name, body] of Object.entries(wrong)) expect([name, of(name, body)]).toEqual([name, { uses: ["agent"], left: true }]);
  const right = {
    chain: `export default defineApp().use(agent).use(workpool);\n`,
    second: `const app = defineApp();\nconst all = app.use(agent);\nall.use(workpool);\nexport { app as default };\n`,
    cast: `const app = defineApp();\n(app as any).use(agent);\napp.use(workpool);\nexport default app satisfies object;\n`,
  };
  for (const [name, body] of Object.entries(right)) expect([name, of(name, body)]).toEqual([name, { uses: ["agent", "workpool"], left: false }]);
});
