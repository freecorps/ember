// `ember migrate convex` on an app that uses the components with a `/convex` entry (#239): imports, `convex.config.ts`, and calls that
// are followed as the app's own helpers are. The converted app is type-checked against the real entries, and run.
import { anyApi, type AppDefinition, type GenericShards, type GenericTables, type SchemaDefinition } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { migrateConvex, verifyMigration } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `migrate-components-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({
  loans: defineTable({ book: v.string(), reader: v.string(), late: v.optional(v.boolean()) }),
  notes: defineTable({ text: v.string() }),
});
`;
const CONFIG = `import { defineApp } from "convex/server";
import workpool from "@convex-dev/workpool/convex.config";
import rateLimiter from "@convex-dev/rate-limiter/convex.config";
import migrations from "@convex-dev/migrations/convex.config.js";
import agent from "@convex-dev/agent/convex.config";

const app = defineApp();
app.use(workpool, { name: "noticePool" });
app.use(workpool, { name: "scanPool" });
app.use(rateLimiter);
app.use(migrations);
app.use(agent);

export default app;
`;

/** Converts an app of the files given. */
function convert(name: string, files: Record<string, string>, config = CONFIG) {
  const dir = join(root, name);
  const all: Record<string, string> = {
    "convex/schema.ts": SCHEMA,
    "convex/convex.config.ts": config,
    "ember.json": JSON.stringify({ project: "library", compatibilityDate: "2026-10-01", environments: { prod: {} } }),
    ...Object.fromEntries(Object.entries(files).map(([f, text]) => [`convex/${f}`, text])),
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  const manual = r.findings.filter((f) => f.severity === "manual").map((f) => `${f.file}:${f.line} ${f.code}: ${f.message}`);
  return { r, dir, manual, out: (f: string) => r.outputs[f] ?? "" };
}
/** Codegen, and the type check against the entries' own sources. */
const check = (dir: string) => verifyMigration(join(dir, "ember"), { root: dir, compilerOptions: { customConditions: ["@freecorps/ember-source"] } });
async function load(dir: string, modules: readonly string[]) {
  const from = async (f: string) => (await import(pathToFileURL(join(dir, "ember", f)).href)) as Record<string, unknown>;
  return emberTest({
    schema: (await from("schema.ts")).default as SchemaDefinition<GenericTables, GenericShards>,
    app: (await from("ember.config.ts")).default as AppDefinition,
    modules: Object.fromEntries(await Promise.all(modules.map(async (m) => [m, await from(`${m}.ts`)] as const))),
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = anyApi as any;

const FILES = {
  "limits.ts": `import { MINUTE, RateLimiter, type RateLimitConfig } from "@convex-dev/rate-limiter";
import { components } from "./_generated/api";
import type { MutationCtx } from "./_generated/server";

const perReader: RateLimitConfig = { kind: "fixed window", rate: 2, period: MINUTE, start: 0 };
export const limiter = new RateLimiter(components.rateLimiter, { borrow: perReader, renew: { kind: "fixed window", rate: 1, period: MINUTE, start: 0 } });

export async function mayBorrow(ctx: MutationCtx, reader: string) {
  const { ok } = await limiter.limit(ctx, "borrow", { key: reader });
  return ok;
}
`,
  "pools.ts": `import { vOnCompleteArgs, Workpool, type WorkId } from "@convex-dev/workpool";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { internalMutation, type ActionCtx, type MutationCtx } from "./_generated/server";

export const notices = new Workpool(components.noticePool, { maxParallelism: 5 });
const scans = new Workpool(components.scanPool, {});

/** Queries and mutations call it, and actions too. */
export async function notify(ctx: MutationCtx | ActionCtx, text: string): Promise<WorkId> {
  const id = await notices.enqueueMutation(ctx, internal.pools.note, { text }, { onComplete: internal.pools.noted, context: { text } });
  return id;
}
export async function scanAll(ctx: MutationCtx, books: string[]) {
  return await Promise.all(books.map((book) => scans.enqueueMutation(ctx, internal.pools.note, { text: book })));
}
export const note = internalMutation({ args: { text: v.string() }, handler: async (ctx, { text }) => { await ctx.db.insert("notes", { text }); } });
export const noted = internalMutation({
  args: vOnCompleteArgs(v.object({ text: v.string() })),
  handler: async (ctx, { context, result }) => { await ctx.db.insert("notes", { text: \`\${context.text}: \${result.kind}\` }); },
});
export const swept = notices.defineOnComplete({
  context: v.object({ text: v.string() }),
  handler: async (ctx, { context }) => { await ctx.db.insert("notes", { text: context.text }); },
});
`,
  "loans.ts": `import { isRateLimitError } from "@convex-dev/rate-limiter";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation, mutation, query } from "./_generated/server";
import { limiter, mayBorrow } from "./limits";
import { notices, notify, scanAll } from "./pools";

export const borrow = mutation({
  args: { book: v.string(), reader: v.string() },
  handler: async (ctx, { book, reader }) => {
    if (!(await mayBorrow(ctx, reader))) return null;
    const id = await ctx.db.insert("loans", { book, reader });
    await notify(ctx, \`\${reader} has \${book}\`);
    return id;
  },
});
export const renew = mutation({
  args: { reader: v.string() },
  handler: async (ctx, { reader }) => {
    await ctx.db.insert("notes", { text: "asked" });
    try {
      await limiter.limit(ctx, "renew", { key: reader, throws: true });
    } catch (e) {
      if (!isRateLimitError(e)) throw e;
      return "later";
    }
    return "renewed";
  },
});
export const both = mutation({
  args: { reader: v.string() },
  handler: async (ctx, { reader }) => {
    const [a, b, id] = await Promise.all([limiter.limit(ctx, "borrow", { key: reader }), limiter.limit(ctx, "renew", { key: reader }), ctx.db.insert("notes", { text: reader })]);
    return [a.ok, b.ok, (await ctx.db.get(id))?.text];
  },
});
export const left = query({
  args: { reader: v.string() },
  handler: async (ctx, { reader }) => {
    const { ok } = await limiter.check(ctx, "renew", { key: reader });
    return ok;
  },
});
export const scan = mutation({ args: { books: v.array(v.string()) }, handler: async (ctx, { books }) => (await scanAll(ctx, books)).length });
export const record = internalMutation({ args: { text: v.string() }, handler: async (ctx, { text }) => { await ctx.db.insert("notes", { text }); } });
export const remind = action({
  args: { reader: v.string() },
  handler: async (ctx, { reader }) => {
    const { ok } = await limiter.limit(ctx, "borrow", { key: reader });
    const id = await notify(ctx, \`remind \${reader}\`);
    const status = await notices.status(ctx, id);
    await ctx.runMutation(internal.loans.record, { text: \`\${ok} \${typeof id} \${status.state}\` });
    return ok;
  },
});
`,
  "fixes.ts": `import { Migrations } from "@convex-dev/migrations";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { internalMutation, mutation, query } from "./_generated/server";

export const migrations = new Migrations<DataModel>(components.migrations, { internalMutation });
export const markLate = migrations.define({
  table: "loans",
  migrateOne: async (ctx, loan) => {
    const note = await ctx.db.query("notes").first();
    if (loan.late === undefined) await ctx.db.patch(loan._id, { late: note !== null });
  },
});
export const run = migrations.runner(internal.fixes.markLate);
export const start = mutation({ args: {}, handler: async (ctx) => { const s = await migrations.runOne(ctx, internal.fixes.markLate); return s.state; } });
export const status = query({ args: {}, handler: async (ctx) => (await migrations.getStatus(ctx, { limit: 5 })).map((m) => m.name) });
`,
  "chat.ts": `import { createThread, listMessages, saveMessage } from "@convex-dev/agent";
import { vMessage } from "@convex-dev/agent/validators";
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { components } from "./_generated/api";
import { mutation, query, type MutationCtx } from "./_generated/server";

const say = async (ctx: MutationCtx, threadId: string, prompt: string) => {
  const { messageId } = await saveMessage(ctx, components.agent, { threadId, prompt });
  return messageId;
};
export const ask = mutation({
  args: { text: v.string() },
  handler: async (ctx, { text }) => {
    const threadId = await createThread(ctx, components.agent, { title: text });
    await say(ctx, threadId, text);
    return threadId;
  },
});
export const add = mutation({ args: { threadId: v.string(), message: vMessage }, handler: async (ctx, { threadId, message }) => { await saveMessage(ctx, components.agent, { threadId, message }); } });
export const list = query({
  args: { threadId: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const messages = await listMessages(ctx, components.agent, args);
    return messages.page.length;
  },
});
`,
};

describe("an app of the four components", () => {
  let a: ReturnType<typeof convert>;
  let v: Awaited<ReturnType<typeof check>>;
  beforeAll(async () => {
    a = convert("library", FILES);
    v = await check(a.dir); // (its codegen is what "it runs" needs)
  });
  test("nothing is left for a person", () => {
    expect(a.manual).toEqual([]);
    expect(a.r.sync.blocked).toBe(0);
  });
  test("each install is in ember.config.ts, and the README to read is named once for each package", () => {
    expect(a.out("ember.config.ts")).toContain(`export default defineApp()
  .use(workpool, { name: "noticePool" })
  .use(workpool, { name: "scanPool" })
  .use(rateLimiter)
  .use(migrations)
  .use(agent);`);
    const read = a.r.findings.filter((f) => f.code === "component-entry").map((f) => f.message);
    expect(read.map((m) => /^@convex-dev\/\S+ is \S+ now/.exec(m)?.[0])).toEqual([
      "@convex-dev/agent is @freecorps/ember-agent/convex now",
      "@convex-dev/migrations is @freecorps/ember-migrations/convex now",
      "@convex-dev/rate-limiter is @freecorps/ember-rate-limit/convex now",
      "@convex-dev/workpool is @freecorps/ember-workpool/convex now",
    ]);
    for (const m of read) expect(m).toMatch(/packages\/[\w-]+#coming-from-convex/);
  });
  test("no import of a Convex component is left, with its types and its subpaths", () => {
    for (const [f, text] of Object.entries(a.r.outputs)) expect(text, f).not.toMatch(/@convex-dev/);
    expect(a.out("pools.ts")).toContain('import { vOnCompleteArgs, Workpool, type WorkId } from "@freecorps/ember-workpool/convex";');
    expect(a.out("chat.ts")).toContain('import { vMessage } from "@freecorps/ember-agent/convex";');
  });
  test("a helper that awaits one is synchronous; one that actions call too has a copy, and they keep the original", () => {
    expect(a.out("limits.ts")).toContain("export function mayBorrow(ctx: MutationCtx, reader: string)");
    expect(a.out("pools.ts")).toContain("export async function notify(ctx: MutationCtx | ActionCtx");
    expect(a.out("pools.ts")).toContain("export function notifySync(ctx: MutationCtx");
    expect(a.out("loans.ts")).toContain("const { ok } = await limiter.limit(ctx");
    expect(a.out("loans.ts")).toContain("const id = await notify(ctx, `remind");
    // (Elsewhere the ctx may be an action's, which the entry answers with a Promise.)
    expect(a.out("limits.ts")).toContain("syncValue(limiter.limit(ctx");
  });
  test("what a component calls back is synchronous", () => {
    expect(a.out("fixes.ts")).toContain("migrateOne: (ctx, loan) => {");
    expect(a.out("pools.ts")).toContain("handler: (ctx, { context }) => {");
  });
  test("it has the types of the real entries", () => {
    expect({ error: v.codegenError, warnings: v.codegenWarnings, types: v.diagnostics }).toEqual({ error: undefined, warnings: [], types: [] });
  });
  test("it runs", async () => {
    const t = await load(a.dir, ["limits", "pools", "loans", "fixes", "chat"]);
    const notes = () => t.run((ctx) => (ctx.db.query("notes" as never).collect() as Array<{ text: string }>).map((n) => n.text).sort());
    expect(await t.mutation(api.loans.borrow, { book: "Emma", reader: "ana" })).toEqual(expect.any(String));
    // The third of a minute is refused.
    await t.mutation(api.loans.borrow, { book: "Dom Casmurro", reader: "ana" });
    expect(await t.mutation(api.loans.borrow, { book: "Persuasion", reader: "ana" })).toBeNull();
    await t.finishScheduled();
    expect(await notes()).toEqual(["ana has Dom Casmurro", "ana has Dom Casmurro: success", "ana has Emma", "ana has Emma: success"]);
    // A limit that throws and is caught undoes its own transaction, and nothing else.
    expect(await t.query(api.loans.left, { reader: "ana" })).toBe(true);
    expect([await t.mutation(api.loans.renew, { reader: "ana" }), await t.mutation(api.loans.renew, { reader: "ana" })]).toEqual(["renewed", "later"]);
    expect((await notes()).filter((n) => n === "asked")).toHaveLength(2);
    expect(await t.query(api.loans.left, { reader: "ana" })).toBe(false);
    // Two of them started together, beside a write.
    expect([await t.mutation(api.loans.both, { reader: "bia" }), await t.mutation(api.loans.both, { reader: "bia" })]).toEqual([[true, true, "bia"], [true, false, "bia"]]);
    expect(await t.mutation(api.loans.scan, { books: ["a", "b", "c"] })).toBe(3);
    // In an action, each is a Promise.
    expect(await t.action(api.loans.remind, { reader: "caio" })).toBe(true);
    expect(await notes()).toContain("true string pending");
    await t.finishScheduled();
    expect(await t.mutation(api.fixes.start, {})).toMatch(/^(success|inProgress)$/);
    await t.finishScheduled();
    expect(await t.run((ctx) => (ctx.db.query("loans" as never).collect() as Array<{ late?: boolean }>).map((x) => x.late))).toEqual([true, true]);
    expect(await t.query(api.fixes.status, {})).toEqual(["fixes:markLate"]);
    const threadId = await t.mutation(api.chat.ask, { text: "Where is it?" });
    await t.mutation(api.chat.add, { threadId, message: { role: "assistant", content: "On the shelf." } });
    expect(await t.query(api.chat.list, { threadId, paginationOpts: { numItems: 10, cursor: null } })).toBe(2);
  });
});

describe("what is left for a person", () => {
  const only = (manual: string[], code: string) => manual.filter((m) => m.includes(` ${code}: `)).map((m) => m.split(` ${code}: `)[0]! + " " + (/`[^`]+`/.exec(m)?.[0] ?? ""));

  test("a name the entry does not have, and only that one", () => {
    const { manual, out } = convert("missing", {
      "chat.ts": `import { Agent, saveMessage, cloneTheThread, type NoSuchType } from "@convex-dev/agent";
import * as pools from "@convex-dev/workpool";
import { components } from "./_generated/api";
import { mutation } from "./_generated/server";
export const helper = new Agent(components.agent, { name: "Helper", languageModel: null as any });
export const pool = new pools.Workpool(components.noticePool, {});
export type Kept = NoSuchType;
export const save = mutation({ args: {}, handler: async (ctx) => { await saveMessage(ctx, components.agent, { threadId: "t", prompt: "x" }); } });
export const clone = mutation({ args: {}, handler: async (ctx) => { await cloneTheThread(ctx, components.agent, {}); } });
export const wipe = mutation({ args: {}, handler: async (ctx) => { await helper.wipeEverything(ctx, {}); } });
export const other = pools.noSuchThing;
export { Workpool, noSuchExport } from "@convex-dev/workpool";
`,
    });
    expect(only(manual, "convex-component")).toEqual(["chat.ts:1 `cloneTheThread`", "chat.ts:1 `NoSuchType`", "chat.ts:10 `Agent.wipeEverything`", "chat.ts:11 `pools.noSuchThing`", "chat.ts:12 `noSuchExport`"]);
    expect(only(manual, "async-handler").map((m) => m.split(" ")[0])).toEqual(["chat.ts:9", "chat.ts:10"]);
    expect(manual.join("\n")).toContain("@freecorps/ember-agent/convex has no `cloneTheThread`");
    const text = out("chat.ts");
    expect(text).toContain('import { cloneTheThread, type NoSuchType } from "@convex-dev/agent";');
    expect(text).toMatch(/import \{ Agent, saveMessage \} from "@freecorps\/ember-agent\/convex";/);
    expect(text).toContain('import * as pools from "@freecorps/ember-workpool/convex";');
    expect(text).toContain("handler: (ctx) => { saveMessage(ctx, components.agent");
  });

  test("the default export, of the package itself only", () => {
    const { manual, out } = convert("default", {
      "limits.ts": `import Limiter, { MINUTE } from "@convex-dev/rate-limiter";
import setup from "@convex-dev/rate-limiter/test";
import { components } from "./_generated/api";
import { mutation } from "./_generated/server";
const limiter = new Limiter(components.rateLimiter, { ask: { kind: "token bucket", rate: 1, period: MINUTE } });
export const ask = mutation({ args: {}, handler: async (ctx) => (await limiter.limit(ctx, "ask")).ok });
export const used = setup;
`,
    });
    expect(manual).toEqual([expect.stringContaining("limits.ts:2 convex-component: `default` of @convex-dev/rate-limiter/test")]);
    expect(out("limits.ts")).toContain('import Limiter, { MINUTE } from "@freecorps/ember-rate-limit/convex";');
    expect(out("limits.ts")).toContain('handler: (ctx) => limiter.limit(ctx, "ask").ok');
  });

  test("installs: a component Ember has not, an option, a name that is not read, one that may not run", () => {
    const { manual, out } = convert(
      "installs",
      {},
      `import { defineApp } from "convex/server";
import { v } from "convex/values";
import workpool from "@convex-dev/workpool/convex.config";
import rateLimiter from "@convex-dev/rate-limiter/convex.config";
import migrations from "@convex-dev/migrations/convex.config";
import agent from "@convex-dev/agent/convex.config";
import atlas from "@convex-dev/atlas/convex.config";
const app = defineApp({ env: { SHELF: v.string() } });
app.use(workpool, { name: "scanPool", httpPrefix: "/scan" });
app.use(rateLimiter, { name: process.env.LIMITER });
if (process.env.FIX) app.use(migrations);
app.use(agent);
app.use(atlas);
export default app;
`,
    );
    expect(manual.map((m) => m.slice(0, 90))).toEqual([
      expect.stringContaining("convex.config.ts:1 convex-config: Convex components: install Ember components"),
      expect.stringContaining("convex.config.ts:9 convex-config: @convex-dev/workpool is installed with `httpPrefix`"),
      expect.stringContaining("convex.config.ts:10 convex-config: @convex-dev/rate-limiter is installed with options"),
      expect.stringContaining("convex.config.ts:11 convex-config: @convex-dev/migrations is not installed by a statement"),
    ]);
    expect(out("ember.config.ts")).toMatch(/env: \{ SHELF: v\.string\(\) \},\n\}\)\n {2}\.use\(workpool, \{ name: "scanPool" \}\)\n {2}\.use\(agent\);/);
  });

  test("a function of the component that Ember's has not", () => {
    const { manual } = convert("functions", {
      "a.ts": `import { components } from "./_generated/api";
import { mutation } from "./_generated/server";
export const reset = mutation({ args: {}, handler: async (ctx) => { await ctx.runMutation(components.rateLimiter.lib.resetRateLimit, { name: "a" }); } });
export const clear = mutation({ args: {}, handler: async (ctx) => { await ctx.runMutation(components.rateLimiter.lib.clearShelf, {}); } });
`,
    });
    expect(manual).toEqual([expect.stringContaining("a.ts:4 convex-component: `components.rateLimiter.lib.clearShelf`")]);
  });

  test("a call for an action, one with a part of a ctx, and an instance that is not followed", () => {
    const { r, manual } = convert("blocked", {
      "a.ts": `import { Agent } from "@convex-dev/agent";
import { RateLimiter } from "@convex-dev/rate-limiter";
import { components } from "./_generated/api";
import { mutation, type MutationCtx } from "./_generated/server";
const guide = new Agent(components.agent, { name: "Guide", languageModel: null as any });
const limiter = new RateLimiter(components.rateLimiter, { ask: { kind: "token bucket", rate: 1, period: 1000 } });
const tools = { limiter };
export const write = mutation({ args: {}, handler: async (ctx) => (await guide.generateText(ctx as any, {}, { prompt: "x" })).text });
export const part = mutation({ args: {}, handler: async (ctx) => (await limiter.limit({ runMutation: ctx.runMutation } as MutationCtx, "ask")).ok });
export const held = mutation({ args: {}, handler: async (ctx) => (await tools.limiter.limit(ctx, "ask")).ok });
`,
    });
    const why = (line: number) => manual.find((m) => m.startsWith(`a.ts:${line} async-handler`)) ?? "";
    expect(why(8)).toContain("`Agent.generateText` of @freecorps/ember-agent/convex is for an action");
    expect(why(9)).toContain("is not given a whole `ctx`");
    expect(why(10)).toContain("tools.limiter.limit");
    expect(r.sync.handlers).toBe(0);
  });

  test("a callback that is not seen, or that waits for I/O", () => {
    const { manual } = convert("callbacks", {
      "a.ts": `import { Migrations } from "@convex-dev/migrations";
import { Workpool } from "@convex-dev/workpool";
import { components } from "./_generated/api";
import { stamp } from "stamps";
const migrations = new Migrations(components.migrations);
const pool = new Workpool(components.noticePool, {});
const shared = { table: "loans", migrateOne: async (ctx: any) => { await ctx.db.insert("notes", { text: "x" }); } };
export const spread = migrations.define({ ...shared } as any);
export const unseen = migrations.define({ table: "loans", migrateOne: stamp });
export const waits = pool.defineOnComplete({ handler: async (ctx) => { await fetch("https://library.test"); await ctx.db.insert("notes", { text: "x" }); } });
`,
    });
    expect(only(manual, "unread-handler").map((m) => m.split(" ")[0])).toEqual(["a.ts:8", "a.ts:9"]);
    expect(manual.find((m) => m.startsWith("a.ts:10 async-handler"))).toContain("fetch");
  });

  test("a batch of a pool whose failure is caught", () => {
    const { manual } = convert("batch", {
      "a.ts": `import { Workpool } from "@convex-dev/workpool";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { internalMutation, mutation } from "./_generated/server";
const pool = new Workpool(components.noticePool, {});
export const note = internalMutation({ args: { text: v.string() }, handler: async (ctx, { text }) => { await ctx.db.insert("notes", { text }); } });
export const caught = mutation({ args: { all: v.array(v.object({ text: v.string() })) }, handler: async (ctx, { all }) => {
  try {
    await pool.enqueueMutationBatch(ctx, internal.a.note, all);
  } catch { return "no"; }
  return "yes";
} });
export const few = mutation({ args: {}, handler: async (ctx) => {
  try {
    await pool.enqueueMutationBatch(ctx, internal.a.note, [{ text: "a" }, { text: "b" }]);
  } catch { return "no"; }
  return "yes";
} });
export const free = mutation({ args: { all: v.array(v.object({ text: v.string() })) }, handler: async (ctx, { all }) => { await pool.enqueueMutationBatch(ctx, internal.a.note, all); } });
`,
    });
    expect(only(manual, "component-batch").map((m) => m.split(" ")[0])).toEqual(["a.ts:9"]);
  });
});
