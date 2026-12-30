// What `ember migrate convex` does where a value is another on Ember (#242): the file that `ctx.storage.get` gives (stored-blobs.ts), an
// `ArrayBuffer` in an answer (buffers.ts), code that knows what an id looks like (id-patterns.ts), and the
// actions that run later, at most once on Convex (run-once.ts).
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, MAX_LIMITS } from "@freecorps/ember-server";
import { migrateConvex, verifyMigration } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";
import { COMPILER, put } from "./suites.ts";

const root = join(TMP, `migrate-values-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));
const SCHEMA = 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ notes: defineTable({ text: v.string(), icon: v.optional(v.bytes()) }) });\n';
let n = 0;
const convert = (files: Record<string, string>, dryRun = true) => {
  const dir = join(root, `app${n++}`);
  put(join(dir, "convex"), { "schema.ts": SCHEMA, ...files });
  return { dir, r: migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember"), dryRun }) };
};

describe("ctx.storage.get(id)", () => {
  const HEAD = 'import { v } from "convex/values";\nimport { action, httpAction } from "./_generated/server";\ndeclare const go: (x: unknown) => Promise<void>;\n';
  const one = (body: string) => {
    const text = `${HEAD}export const run = action({ args: { id: v.id("_storage") }, handler: async (ctx, { id }) => { ${body} } });\n`;
    const out = convert({ "a.ts": text }).r.outputs["a.ts"]!;
    return out.slice(out.indexOf("=> { ") + 5, out.lastIndexOf(" } });"));
  };
  const BLOB = ".then((file) => file?.blob() ?? null)";

  it("stays where what is done with it is the same on a StoredFile", () => {
    for (const body of [
      "const f = await ctx.storage.get(id); if (!f) throw new Error(); return await f.text();",
      "const f = await ctx.storage.get(id); return f === null ? 0 : f.size;",
      "return await (await ctx.storage.get(id))!.arrayBuffer();",
      "return (await ctx.storage.get(id))?.size;",
      "const f = await ctx.storage.get(id); return f && (await f.text());",
      "for (const x of [id]) { const f = await ctx.storage.get(x); await go(await f!.text()); }",
      "await ctx.storage.get(id);",
    ]) expect(one(body), body).toBe(body);
  });

  it("is a Blob, as it was, where more is", () => {
    for (const body of [
      "const f = await ctx.storage.get(id); return f!.type;",
      "const f = await ctx.storage.get(id); await go(f!.slice(0, 10)); return 1;",
      "const f = await ctx.storage.get(id); await go(f); return 1;",
      "const f = await ctx.storage.get(id); await go({ f }); return 1;",
      "const f = (await ctx.storage.get(id)) ?? new Blob([]); return f.size;",
      "const { size } = (await ctx.storage.get(id))!; return size;",
      "let f = await ctx.storage.get(id); f = new Blob([]); return f.size;",
      "return await go(new Response(await ctx.storage.get(id)));",
      "const form = new FormData(); form.append(\"f\", (await ctx.storage.get(id))!); await go(form); return 1;",
      // (A StoredFile's bytes are read once.)
      "const f = await ctx.storage.get(id); await f!.text(); return (await f!.arrayBuffer()).byteLength;",
      "const f = await ctx.storage.get(id); for (const x of [1, 2]) await go([x, await f!.text()]); return 1;",
      "const f = await ctx.storage.get(id); await Promise.all([1, 2].map(async () => f!.text())); return 1;",
      "const read = (await ctx.storage.get(id))!.text; return typeof read;",
      "const all = await Promise.all([ctx.storage.get(id)]); return all[0]!.type;",
      "return await ctx.storage.get(id).then((b) => b!.type);",
    ]) expect(one(body), body).toBe(body.replace("ctx.storage.get(id)", `ctx.storage.get(id)${BLOB}`));
  });

  it("whatever the action calls its ctx; not of another storage", () => {
    const HELPERS = `import type { ActionCtx } from "./_generated/server";\nimport { action, httpAction } from "./_generated/server";\n`;
    /** (In how many pieces the call cuts what comes out.) */
    const pieces = (text: string) => convert({ "a.ts": `${HELPERS}${text}\n` }).r.outputs["a.ts"]?.split(BLOB).length ?? 1;
    for (const text of [
      "export const a = action(async (c, x: any) => (await c.storage.get(x.id))!.type);",
      "export const a = action({ handler: async ({ storage }, x: any) => (await storage.get(x.id))!.type });",
      "export const a = action({ async handler(ctx, x: any) { const { storage: files } = ctx; return (await files.get(x.id))!.type; } });",
      "export const a = action(async (ctx, x: any) => { const s = ctx.storage; return (await s.get(x.id))!.type; });",
      "export const a = httpAction(async (c, req) => new Response(await c.storage.get(req.url as any)));",
      "export const load = async (c: ActionCtx, id: any) => (await c.storage.get(id))!.type;",
      'export const load = async (c: Pick<ActionCtx, "storage">, id: any) => (await c.storage.get(id))!.type;',
      "export const load = async (ctx: any, id: any) => (await ctx.storage.get(id))!.type;",
    ]) expect(pieces(text), text).toBe(2);
    for (const text of [
      "export const load = async (kv: any, id: any) => (await kv.storage.get(id))!.type;",
      "interface State { storage: Map<string, Blob> }\nexport const load = (ctx: State, id: string) => ctx.storage.get(id)!.type;",
      "const storage = new Map<string, Blob>();\nexport const load = (id: string) => storage.get(id)!.type;",
    ]) expect(pieces(text), text).toBe(1);
  });

  it("the result type-checks", async () => {
    const text = `${HEAD}export const kind = action({ args: { id: v.id("_storage") }, handler: async (ctx, { id }): Promise<string> => {
  const file = await ctx.storage.get(id);
  if (!file) return "none";
  const form = new FormData();
  form.append("file", file, "name");
  await fetch("https://x.test", { method: "POST", body: form });
  return file.type;
} });
export const text = action({ args: { id: v.id("_storage") }, handler: async (ctx, { id }): Promise<string> => (await (await ctx.storage.get(id))?.text()) ?? "" });
export const serve = httpAction(async (ctx, req) => new Response(await ctx.storage.get(new URL(req.url).searchParams.get("id") as any)));
`;
    const { dir } = convert({ "a.ts": text }, false);
    expect(await verifyMigration(join(dir, "ember"), { compilerOptions: COMPILER })).toMatchObject({ diagnostics: [] });
  });
});

describe("an ArrayBuffer in an answer", () => {
  const HEAD = 'import { v } from "convex/values";\nimport { action, internalQuery, mutation, query } from "./_generated/server";\nimport type { Doc } from "./_generated/dataModel";\n';
  const items = (text: string) => convert({ "a.ts": HEAD + text }).r.findings.filter((f) => f.code === "bytes-answer").map((f) => `${f.line - HEAD.split("\n").length + 1} ${f.severity} ${f.message.split(" answers")[0]}`);

  it("has an item, by its type or by what gives it", () => {
    for (const [body, kind] of [
      ['action({ args: {}, handler: async () => (await fetch("x")).arrayBuffer() })', "an action"],
      ['action({ args: {}, handler: async () => { const r = await fetch("x"); return { name: "a", data: await r.arrayBuffer() }; } })', "an action"],
      ['action({ args: {}, handler: async () => { const data = await (await fetch("x")).arrayBuffer(); if (!data) return null; return { ok: true, data }; } })', "an action"],
      ["action({ args: {}, handler: async (ctx: any) => { const f = await ctx.storage.get(1); return [await f.arrayBuffer()]; } })", "an action"],
      ['action({ args: {}, handler: async (_ctx: any): Promise<{ all: { data: ArrayBuffer }[] }> => load() })', "an action"],
      ["query({ args: {}, handler: async () => new Uint8Array([1]).buffer })", "a query"],
      ["internalQuery(async () => ({ a: 1, ...{ b: new ArrayBuffer(1) } }))", "a query"],
      ['mutation({ args: {}, handler: async () => crypto.subtle.digest("SHA-256", new Uint8Array(1)) })', "a mutation"],
      ["action({ args: { a: v.string() }, handler: async (_ctx: any, a: any) => (a.a ? null : new ArrayBuffer(1)) })", "an action"],
    ] as const) expect(items(`declare const load: () => Promise<{ all: { data: ArrayBuffer }[] }>;\nexport const x = ${body};\n`), body).toEqual([`2 review ${kind}`]);
  });

  it("has none where Ember has bytes there, where `tsc` says it, and where it is not answered", () => {
    for (const body of [
      "action({ args: {}, handler: async () => new Uint8Array([1]) })",
      'action({ args: {}, handler: async () => { const b = await (await fetch("x")).arrayBuffer(); return b.byteLength; } })',
      'action({ args: {}, handler: async () => { const b = await (await fetch("x")).arrayBuffer(); return new Uint8Array(b); } })',
      'action({ args: {}, returns: v.bytes(), handler: async () => (await fetch("x")).arrayBuffer() })',
      'query({ args: {}, handler: async (): Promise<Doc<"notes"> | null> => row() })',
      "query({ args: {}, handler: async () => ({ notes: [await row()] }) })",
      "query({ args: {}, handler: async () => (await row())?.icon ?? null })",
      "action({ args: {}, handler: async () => { const f = () => new ArrayBuffer(1); f(); return 1; } })",
      "action({ args: {}, handler: async (_ctx: any, a: any) => a.data })",
    ]) expect(items(`declare const row: () => Promise<{ _id: string; _creationTime: number; icon?: ArrayBuffer } | null>;\nexport const x = ${body};\n`), body).toEqual([]);
  });
});

describe("code that knows what an id looks like", () => {
  const items = (text: string, files: Record<string, string> = {}) => convert({ "a.ts": `${text}\n`, ...files }).r.findings.filter((f) => f.code === "id-pattern").map((f) => `${f.file}:${f.line} ${f.severity}`);

  it("has an item: a pattern, a length, a chain of zod's, `_` in a text of ids", () => {
    const z = "declare const z: any;\n";
    for (const text of [
      "export const isValidId = (s: string) => /^[a-z0-9]{32}$/.test(s);",
      "export const ok = (noteId: string) => /^[0-9A-Za-z]+$/.test(noteId);",
      "export const ok = (args: any) => /^[a-z0-9]+$/i.test(args.noteId);",
      "export const ok = (a: any) => !a.id.match(/^[a-z0-9]{20,40}$/);",
      "export const ok = (ids: string[]) => ids.every((id) => !/[^a-z0-9]/.test(id));",
      "export const ID_PATTERN = /^[a-hj-km-np-tv-z0-9]{31,37}$/;",
      "const PATTERN = /^[a-z0-9]+$/;\nexport const ok = (userId: string) => PATTERN.test(userId);",
      'const shape = new RegExp("^[a-z0-9]+$", "i");\nexport const ok = (userId: string) => shape.test(userId);',
      "export const ok = (path: string) => /^\\/notes\\/([a-z0-9]{32})$/.exec(path);",
      "export function assertConvexId(x: string) { if (!/^[a-z0-9]+$/.test(x)) throw new Error(); }",
      `${z}export const convexId = z.string().min(10).max(64).regex(/^[0-9A-Za-z]+$/);`,
      `${z}export const body = z.object({ name: z.string(), noteId: z.string().length(32) });`,
      `${z}export const body = z.object({ noteId: z.string().trim().min(20).max(34).optional() });`,
      "export const ok = (id: string) => id.length === 32;",
      `${z}export const key = z.string().trim().regex(/^[a-z0-9]{32}$/);`,
      "export const ok = (a: any) => { if (a.noteId.length !== 32) throw new Error(); };",
      "export const parts = (key: string) => { const [orgId, userId] = key.split(\"_\"); return { orgId, userId }; };",
      "export const isTemp = (id: string) => id.includes(\"_\");",
    ]) expect(items(text), text).toHaveLength(1);
    // By its type, and in another file than the pattern.
    const typed = "import type { Id } from \"./_generated/dataModel\";\nexport const ok = (note: Id<\"notes\">) => note.length < 34;";
    expect(items(typed, { "_generated/dataModel.d.ts": 'export type Id<T extends string> = string & { __tableName: T };\n' })).toHaveLength(1);
    expect(items("export const SHAPE = /^[a-z0-9]+$/;", { "b.ts": 'import { SHAPE } from "./a";\nexport const ok = (noteId: string) => SHAPE.test(noteId);\n' })).toEqual(["a.ts:1 review"]);
  });

  // Each more character without `@` takes it twice as long: minutes for one id.
  const EMAIL = String.raw`/^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,3})+$/`;
  it("a pattern that takes years for a text is run only where it is asked of an id, and stopped there: the item says so", () => {
    const z = "declare const z: any;\n";
    for (const text of [
      `export const EMAIL = ${EMAIL};\nexport const ok = (s: string) => EMAIL.test(s);`,
      `${z}export const emailSchema = z.string().regex(${EMAIL});`,
      `${z}export const body = z.object({ id: z.string(), email: z.string().min(3).max(200).regex(${EMAIL}) });`,
    ]) {
      const from = performance.now();
      expect(items(text), text).toEqual([]);
      expect(performance.now() - from).toBeLessThan(10_000);
    }
    const slow = [EMAIL, "/^(a|\\w|\\w\\w)*!$/", `/^${"\\w*".repeat(12)}!$/`, `/^(?:${"\\w?\\w?"}){40}!$/`];
    for (const re of slow) {
      for (const text of [`export const isValidId = (s: string) => ${re}.test(s);`, `${z}export const idSchema = z.string().max(64).regex(${re});`]) {
        const from = performance.now();
        const found = convert({ "a.ts": `${text}\n` }).r.findings.filter((f) => f.code === "id-pattern");
        expect(found.map((f) => [f.severity, f.message.includes("was not tried here")]), text).toEqual([["review", true]]);
        expect(performance.now() - from).toBeLessThan(10_000);
      }
    }
  }, 60_000);

  it("has none where Ember's ids get the same answer, and for what is no id", () => {
    for (const text of [
      "export const isValidId = (s: string) => /^\\w+$/.test(s);",
      "export const isValidId = (s: string) => /^[A-Za-z0-9_-]{8,64}$/.test(s);",
      "export const isValidId = (s: string) => /[a-z0-9]+/.test(s);",
      "export const isUuidId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}$/.test(id);",
      "export const slug = (s: string) => /^[a-z0-9]+$/.test(s);",
      "export const valid = (uuid: string) => /^[a-z0-9]+$/.test(uuid);",
      "export const hash = (s: string) => /^[a-f0-9]{32}$/.test(s);",
      "declare const z: any;\nexport const idSchema = z.string().min(1).max(64);",
      "declare const z: any;\nexport const body = z.object({ id: z.string(), slug: z.string().regex(/^[a-z0-9]+$/) });",
      "export const ok = (id: string) => id.length > 0 && id.length <= 200;",
      "export const ok = (ids: string[]) => ids.length > 0;",
      "export const parts = (s: string) => s.split(\"_\");",
      "export const parts = (id: string) => id.split(\":\");",
      "export const bad = (id: string) => new RegExp(\"(\").test(id);",
      "export const own = (id: string, p: string) => new RegExp(p).test(id);",
    ]) expect(items(text), text).toEqual([]);
  });
});

it("the limits that are written are no higher than Ember allows, and never lower than its defaults", () => {
  const limits = /limits: (\{.*\}),/.exec(convert({}).r.outputs["ember.config.ts"]!)![1]!;
  const all = Object.fromEntries([...limits.matchAll(/(\w+): ([\d_]+)/g)].map((m) => [m[1]!, Number(m[2]!.replaceAll("_", ""))]));
  expect(all).toEqual({ documentsRead: 32_000, rowsRead: 128_000, rowsWritten: 65_536, triggerRuns: 80_000 });
  for (const [k, x] of Object.entries(all)) {
    expect(x, k).toBeLessThanOrEqual(MAX_LIMITS[k as keyof typeof MAX_LIMITS]);
    expect(x, k).toBeGreaterThan(DEFAULT_LIMITS[k as keyof typeof DEFAULT_LIMITS]);
  }
});

describe("actions that the scheduler runs", () => {
  const HEAD = 'import { internalAction, internalMutation, mutation } from "./_generated/server";\nimport { internal } from "./_generated/api";\n';
  const JOBS = `${HEAD}export const send = internalAction({ args: {}, handler: async () => null });\nexport const charge = internalAction({ args: {}, handler: async () => null });\nexport const note = internalMutation({ args: {}, handler: async () => null });\n`;
  const items = (body: string, files: Record<string, string> = {}) => convert({ "jobs.ts": JOBS, "a.ts": `${HEAD}export const go = mutation({ args: {}, handler: async (ctx) => { ${body} } });\n`, ...files }).r.findings.filter((f) => f.code === "scheduled-actions");

  it("are one item to review, which names each once, those of a cron too", () => {
    const crons = 'import { cronJobs } from "convex/server";\nimport { internal } from "./_generated/api";\nconst crons = cronJobs();\ncrons.interval("charge", { minutes: 5 }, internal.jobs.charge, {});\ncrons.interval("note", { minutes: 5 }, internal.jobs.note, {});\nexport default crons;\n';
    const found = items("await ctx.scheduler.runAfter(0, internal.jobs.send, {}); const { scheduler } = ctx; await scheduler.runAt(1, internal.jobs.send, {}); await ctx.scheduler.runAfter(0, internal.jobs.note, {});", { "crons.ts": crons });
    expect(found).toMatchObject([{ severity: "review", file: "a.ts", line: 3 }]);
    expect(found[0]!.message).toMatch(/^2 actions are run by the scheduler or a cron: `jobs:send` \(.*\), `jobs:charge` \(.*crons.*\)\. .*atMostOnce: true/);
  });

  it("names both of a choice, and one given to a `const` that holds the scheduler", () => {
    const [found] = items("const later = ctx.scheduler; await later.runAfter(0, Math.random() > 0.5 ? internal.jobs.send : (internal.jobs.charge), {});");
    expect(found!.message).toMatch(/^2 actions .*`jobs:send` .*`jobs:charge` /);
  });

  it("is none where only mutations are, or the action is called", () => {
    expect(items("await ctx.scheduler.runAfter(0, internal.jobs.note, {});")).toEqual([]);
    expect(convert({ "jobs.ts": JOBS, "a.ts": `${HEAD}export const go = internalAction({ args: {}, handler: async (ctx) => { await ctx.runAction(internal.jobs.send, {}); } });\n` }).r.findings.filter((f) => f.code === "scheduled-actions")).toEqual([]);
  });
});
