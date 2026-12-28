// `ember migrate convex` (#238 items 2, 3, 4, 5, 7 and 8) on small snippets: each pattern the analysis follows (indexed-access
// ctx types, per-branch conditionals, query values, Promise.resolve/reject, flatMap, callbacks by name, .then/.catch/
// .finally) with its negative case (what must stay async, untouched, and be reported), and blocker messages that name
// the element and its callee in the findings and in --json alike. The fixture app (test/fixtures/convex-app,
// patterns.ts) holds the positive cases end to end: golden output, codegen, tsc and emberTest.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as emberServer from "@freecorps/ember-server";
import { Edits } from "../src/migrate/edits.ts";
import { migrateConvex, rootsJson, type MigrateResult } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";
import { transpiled } from "./transpiled.ts";

let seq = 0;
/** Runs the codemod (dry run) on `files` and returns the result. */
function snippet(files: Record<string, string>): MigrateResult {
  const dir = join(TMP, `migrate-patterns-${process.pid}-${seq++}`, "convex");
  rmSync(dir, { recursive: true, force: true });
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  try {
    return migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}

const HEAD = 'import { query, mutation, action, type QueryCtx, type MutationCtx, type ActionCtx } from "./_generated/server";\nimport { v } from "convex/values";\n';
const manual = (r: MigrateResult) => r.findings.filter((f) => f.severity === "manual").map((f) => `${f.line}:${f.code}`);

describe("the parentheses of `(await x).y`", () => {
  it("only the await's own go, also around a call of a function written in place", () => {
    const forms = {
      "(await (() => ctx.db.get(id))())!._id": "(() => ctx.db.get(id))()!._id",
      "(await (async () => ctx.db.get(id))())!._id": "(() => ctx.db.get(id))()!._id",
      "((await (async () => (await ctx.db.get(id))!)()))._id": "((() => ctx.db.get(id)!)())._id",
      // (`id` is of no known type: what the function gives is checked.)
      "(await ctx.db.get((await (async () => id)())))!._id": "ctx.db.get((() => syncValue(id))())!._id",
      "(await (one)(ctx, id)).length": "(one)(ctx, id).length",
    };
    for (const [from, to] of Object.entries(forms)) {
      const r = snippet({ "a.ts": `${HEAD}const one = async (ctx: QueryCtx, id: string) => (await ctx.db.query("t").collect());\nexport const q = query({ args: { id: v.string() }, handler: async (ctx, { id }: any) => {\n  return ${from};\n} });\n` });
      const text = r.outputs["a.ts"]!;
      expect(ts.transpileModule(text, { reportDiagnostics: true }).diagnostics?.map((d) => d.messageText), text).toEqual([]);
      expect(text, from).toContain(`return ${to};`);
    }
  });
});

describe("fields that look like a large body (v.blob(), #244)", () => {
  it("a string or bytes by such a name and in no index: said as information, and nothing is changed", () => {
    const schema = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({
  mails: defineTable({ html: v.optional(v.string()), rawBody: v.bytes(), subject: v.string(), body: v.id("bodies") }).index("by_subject", ["subject"]),
  notes: defineTable({
    body: v.string(),
    bodyText: v.string(),
  }).searchIndex("search", { searchField: "body", filterFields: [] }),
});
`;
    const r = snippet({ "schema.ts": schema });
    expect(r.findings.filter((f) => f.code === "large-field").map((f) => [f.severity, f.line, /`(\w+)`/.exec(f.message)![1]])).toEqual([["info", 4, "html"], ["info", 4, "rawBody"], ["info", 7, "bodyText"]]);
    expect(manual(r)).toEqual([]);
    expect(r.outputs["schema.ts"]).toContain("html: v.optional(v.string()), rawBody: v.bytes(), subject: v.string()");
  });
});

describe("item 3: indexed-access ctx types", () => {
  it("QueryCtx[\"db\"], Parameters<typeof fn>[0] (typed or a handler's ctx), aliases of either: synchronous", () => {
    const r = snippet({
      "a.ts": `${HEAD}type Db = QueryCtx["db"];
type Auth = MutationCtx["auth"];
export async function count(db: Db) {
  return (await db.query("t").collect()).length;
}
export async function who(auth: Auth) {
  return (await auth.getUserIdentity())?.subject;
}
const handler = async (ctx, { id }: { id: string }) => await ctx.db.get(id as never);
export const get = query({ args: { id: v.string() }, handler });
export async function viaHandler(ctx: Parameters<typeof handler>[0]) {
  return await ctx.db.query("t").first();
}
type ViaCount = Parameters<typeof count>[0];
export async function viaAlias(db: ViaCount) {
  return await db.get("x" as never);
}
`,
    });
    const text = r.outputs["a.ts"]!;
    expect(text).toContain("export function count(db: Db) {\n  return db.query(\"t\").collect().length;");
    expect(text).toContain("export function who(auth: Auth) {\n  return syncValue(syncValue(auth.getUserIdentity())?.subject);");
    expect(text).toContain("export function viaHandler(ctx: Parameters<typeof handler>[0]) {\n  return ctx.db.query");
    expect(text).toContain("export function viaAlias(db: ViaCount) {\n  return db.get(");
    expect(manual(r)).toEqual([]);
  });

  it("negative: an ActionCtx member, Parameters of an action helper, a union index: not database helpers, left untouched", () => {
    const r = snippet({
      "a.ts": `${HEAD}export async function viaAction(run: ActionCtx["runQuery"]) {
  return await run("x" as never);
}
async function act(ctx: ActionCtx) {
  return await fetch("https://example.com");
}
export async function viaParams(ctx: Parameters<typeof act>[0]) {
  return await ctx.runQuery("x" as never);
}
export async function union(x: QueryCtx["db" | "auth"]) {
  return x;
}
`,
    });
    expect(r.outputs["a.ts"] ?? "").not.toMatch(/export function (viaAction|viaParams|union)/);
    expect(r.sync.converted).toBe(0);
  });
});

describe("item 4: branches, query values and Promise plumbing", () => {
  it("negative: a branch doing I/O keeps the conditional async, and the finding names it", () => {
    const r = snippet({
      "a.ts": `${HEAD}export const q = query({
  args: { id: v.string(), url: v.optional(v.string()) },
  handler: async (ctx, { id, url }) => {
    return await (url ? fetch(url) : ctx.db.get(id as never));
  },
});
`,
    });
    expect(r.outputs["a.ts"] ?? "").toContain("handler: async (ctx, { id, url }) => {\n    return await (url ?");
    expect(r.findings.find((f) => f.code === "async-handler")!.message).toContain("query q stays async because it awaits `fetch` (I/O: an action-only call) (line 6). Ember runs");
  });

  it("negative: a read on the left of ?? / || / && stays async (its truthiness would change once synchronous)", () => {
    const r = snippet({
      "a.ts": `${HEAD}export const q = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => await (ctx.db.get(id as never) ?? null),
});
export async function ok(ctx: QueryCtx, id: string | undefined) {
  return await (id && ctx.db.get(id as never));
}
`,
    });
    const text = r.outputs["a.ts"]!;
    expect(text).toContain("handler: async (ctx, { id }) => await (ctx.db.get(id as never) ?? null)");
    expect(text).toContain("export function ok(ctx: QueryCtx, id: string | undefined) {\n  return syncValue(id && ctx.db.get(id as never));");
    expect(manual(r)).toEqual(["5:async-handler"]);
  });

  it("negative: a let assigned something that is not a query keeps its terminal async", () => {
    const r = snippet({
      "a.ts": `${HEAD}import { otherQuery } from "some-lib";
export const q = query({
  args: { x: v.boolean() },
  handler: async (ctx, { x }) => {
    let rows = ctx.db.query("t");
    if (x) rows = otherQuery();
    return await rows.collect();
  },
});
export const r = query({
  args: {},
  handler: async (ctx) => {
    let rows = ctx.db.query("t");
    for (rows of [ctx.db.query("u")]) break;
    return await rows.collect();
  },
});
`,
    });
    expect(r.outputs["a.ts"] ?? "").not.toMatch(/handler: \(ctx/);
    expect(manual(r)).toEqual(["6:async-handler", "14:async-handler"]);
  });

  it("negative: Promise.resolve/reject away from an await or return stay (and keep their function async)", () => {
    const r = snippet({
      "a.ts": `${HEAD}import { lookup } from "some-lib";
export const a = query({
  args: {},
  handler: async (ctx) => {
    const p = Promise.resolve(1);
    return (await p) + ((await ctx.db.query("t").collect()).length);
  },
});
export const b = query({ args: {}, handler: async (ctx) => await Promise.resolve(lookup()) });
export const c = query({
  args: { x: v.boolean() },
  handler: async (ctx, { x }) => await (x ? Promise.reject(new Error("no")) : ctx.db.query("t").first()),
});
export const d = query({ args: {}, handler: async (ctx) => { await Promise.reject(new Error("x")); } });
export const e = query({ args: {}, handler: (ctx) => Promise.reject(new Error("x")) });
`,
    });
    const text = r.outputs["a.ts"] ?? "";
    expect(text).toContain("const p = Promise.resolve(1);");
    expect(text).toContain("await Promise.resolve(lookup())");
    expect(text).toContain('Promise.reject(new Error("no"))');
    expect(text).toContain('handler: (ctx) => { throw new Error("x"); } });');
    expect(text).toContain('handler: (ctx) => { throw new Error("x"); } });\n');
    expect(manual(r)).toEqual(["6:async-handler", "11:async-handler", "14:async-handler"]);
    expect(r.findings.find((f) => f.line === 6)!.message).toContain("`Promise.resolve` (unwrapped only where it is awaited or returned)");
    expect(r.findings.find((f) => f.line === 11)!.message).toContain("over a value of no known type (it could be a Promise)");
  });

  it("negative: a bare return of Promise.reject or .then inside try/catch stays (its rejection skipped the catch); an awaited one converts", () => {
    const r = snippet({
      "a.ts": `${HEAD}export async function bare(ctx: QueryCtx) {
  try {
    return Promise.reject(new Error("x"));
  } catch {
    return null;
  }
}
export async function then(ctx: QueryCtx) {
  try {
    return ctx.db.query("t").first().then((d) => d);
  } catch {
    return null;
  }
}
export async function awaited(ctx: QueryCtx) {
  try {
    return await Promise.reject(new Error("x"));
  } catch {
    return await ctx.db.query("t").first();
  }
}
export async function finallyOnly(ctx: QueryCtx) {
  try {
    return Promise.reject(new Error("x"));
  } finally {
    await ctx.db.query("t").first();
  }
}
`,
    });
    const text = r.outputs["a.ts"]!;
    expect(text).toContain('export async function bare(ctx: QueryCtx) {\n  try {\n    return Promise.reject(new Error("x"));');
    expect(text).toContain("export async function then(ctx: QueryCtx) {\n  try {\n    return (async () => ctx.db.query(\"t\").first())().then((d) => d);");
    expect(text).toContain('export function awaited(ctx: QueryCtx) {\n  try {\n    throw new Error("x");\n  } catch {\n    return ctx.db.query("t").first();');
    expect(text).toContain('export function finallyOnly(ctx: QueryCtx) {\n  try {\n    throw new Error("x");\n  } finally {');
    const why = (line: number) => r.findings.find((f) => f.line === line && f.severity === "manual")!.message;
    expect(why(3)).toContain("`Promise.reject` returned inside `try` (its rejection skips the `catch`; a `throw` there would not)");
    expect(why(10)).toContain("`.then()` returned inside `try` (its rejection skips the `catch`; rewritten, the error would reach it)");
  });

  it("a bare return of a converted call inside try/catch stays async (its error would reach the catch): `return await` converts", () => {
    const load = (name: string, call: string) => `export async function ${name}(ctx: QueryCtx, id: string) {
  try {
    return ${call};
  } catch {
    return null;
  }
}
`;
    const r = snippet({ "a.ts": `${HEAD}${load("bare", "ctx.db.get(id as never)")}${load("waits", "await ctx.db.get(id as never)")}` });
    expect(r.outputs["a.ts"]).toContain(load("bare", "ctx.db.get(id as never)"));
    expect(r.outputs["a.ts"]).toContain(load("waits", "ctx.db.get(id as never)").replace("async ", ""));
    const items = r.findings.filter((x) => x.severity !== "info");
    expect(items.map((f) => `${f.line}:${f.code}:${f.severity}`)).toEqual(["3:async-helper:manual"]);
    expect(items[0]!.message).toContain("bare stays async because it calls `ctx.db.get(id as never)` inside a `try` that does not wait for it: its error skips that `try`, and once synchronous would reach it. Await it there, or call it outside the `try` (line 5)");
  });

  it("negative: flatMap over single reads (they would be flattened once synchronous), a callback that is not a function", () => {
    const r = snippet({
      "a.ts": `${HEAD}export const a = query({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }) => await Promise.all(ids.flatMap((id) => ctx.db.query("t").filter((q) => q.eq(q.field("k"), id)).collect())),
});
export const b = query({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }) => await Promise.all(ids.map(pick(ctx))),
});
function pick(ctx: QueryCtx) {
  return (id: string) => ctx.db.get(id as never);
}
`,
    });
    expect(r.outputs["a.ts"] ?? "").toContain("await Promise.all(ids.flatMap(");
    expect(r.outputs["a.ts"] ?? "").toContain("await Promise.all(ids.map(pick(ctx)))");
    expect(manual(r)).toEqual(["5:async-handler", "9:async-handler"]);
    expect(r.findings[0]!.message).toContain("not an array literal or `.map` (flattened once synchronous)");
    expect(r.findings[1]!.message).toContain("its callback `pick(ctx)` is not a function the analysis can see");
  });

  it("negative: a callback by name that is not async but returns real I/O keeps Promise.all (no un-awaited fetch)", () => {
    const r = snippet({
      "a.ts": `${HEAD}function ping(url: string) {
  return fetch(url);
}
export const m = mutation({
  args: { urls: v.array(v.string()) },
  handler: async (ctx, { urls }) => {
    await Promise.all(urls.map(ping));
    await ctx.db.insert("t", {});
  },
});
`,
    });
    expect(r.outputs["a.ts"] ?? "").toContain("await Promise.all(urls.map(ping));");
    expect(r.findings.find((f) => f.code === "async-handler")!.message).toContain("awaits `Promise.all`, over `urls.map(ping)`, whose callback returns: `fetch` (I/O: an action-only call)");
  });

  it("a callback by name reaches its candidate: an opaque helper over Promise.all(rows.map(loadOne)) converts", () => {
    const r = snippet({
      "a.ts": `${HEAD}export async function loadOne(ctx: QueryCtx, id: string) {
  return await ctx.db.get(id as never);
}
export async function loadAll(ctx: any, ids: string[]) {
  const one = (id: string) => loadOne(ctx, id);
  return await Promise.all(ids.map(one));
}
export const q = query({ args: { ids: v.array(v.string()) }, handler: async (ctx, { ids }) => await loadAll(ctx, ids) });
`,
    });
    const text = r.outputs["a.ts"]!;
    expect(text).toContain("export function loadAll(ctx: any, ids: string[]) {\n  const one = (id: string) => loadOne(ctx, id);\n  return syncValues(ids.map(one));");
    expect(text).toContain("handler: (ctx, { ids }) => loadAll(ctx, ids) });");
    expect(manual(r)).toEqual([]);
  });

  it("negative: .then with an async callback, two arguments, or a callback it cannot see", () => {
    const r = snippet({
      "a.ts": `${HEAD}const handlers = { onError: (e: unknown) => null };
export const a = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => await ctx.db.get(id as never).then(async (d) => await fetch(String(d))),
});
export const b = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    ctx.db.get(id as never).then((d) => d, () => null);
    ctx.db.get(id as never).catch(handlers.onError);
    await ctx.db.insert("t", {});
  },
});
`,
    });
    const text = r.outputs["a.ts"]!;
    expect(text).toContain("handler: async (ctx, { id }) => await (async () => ctx.db.get(id as never))().then(async (d) =>");
    expect(text).toContain("(async () => ctx.db.get(id as never))().then((d) => d, () => null);");
    expect(text).toContain("(async () => ctx.db.get(id as never))().catch(handlers.onError);");
    expect(manual(r)).toEqual(["6:async-handler", "10:async-handler"]);
    expect(r.findings.find((f) => f.line === 6 && f.code === "async-handler")!.message).toContain("the `.then` callback `a (nested function)`");
  });

  it("rewrites .then/.catch/.finally keeping the inner rewrites, statement and expression forms", () => {
    const r = snippet({
      "a.ts": `${HEAD}export const m = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const n = await ctx.db.get("t", id as never).then((d) => d?.n).then((x) => String(x));
    const error = 1;
    await ctx.db.delete(id as never).catch((e) => console.log(e, error));
    const kept = await ctx.db.get(id as never).catch(() => null);
    if (!kept) return null;
    return await ctx.db.get(id as never).finally(() => console.log("done"));
  },
});
`,
    });
    const text = r.outputs["a.ts"]!;
    // Inside a declaration the expression form keeps the binding (only an expression statement becomes a try statement).
    expect(text).toContain("const kept = (() => { try { return ctx.db.get(id as never); } catch { return (() => null)(); } })();\n    if (!kept) return null;");
    expect(text).toContain('const n = ((x) => String(x))(syncValue(((d) => d?.n)(ctx.db.get("t", id as never))));');
    expect(text).toContain("try { ctx.db.delete(id as never); } catch (error2: any) { ((e) => console.log(e, error))(error2); }");
    expect(text).toContain('return (() => { try { return ctx.db.get(id as never); } finally { (() => console.log("done"))(); } })();');
    expect(manual(r)).toEqual([]);
  });
});

describe("item 8: blockers name the element and its callee", () => {
  const files = {
    "lib/profile.ts": `import type { ActionCtx } from "../_generated/server";
export async function fetchProfile(ctx: ActionCtx, id: string) {
  return await ctx.runAction("profiles:get" as never, { id });
}
`,
    "lib/users.ts": `import type { QueryCtx } from "../_generated/server";
import { fetchProfile } from "./profile";
export async function loadUser(ctx: QueryCtx, id: string) {
  const user = await ctx.db.get(id as never);
  const profile = await fetchProfile(ctx as never, id);
  return { user, profile };
}
export async function loadTeam(ctx: QueryCtx, ids: string[]) {
  const all = await Promise.all([ctx.db.get(ids[0] as never), loadUser(ctx, ids[1]!)]);
  return all;
}
export async function loadPair(ctx: QueryCtx, id: string) {
  const u = await loadUser(ctx, id);
  return u;
}
export async function loadDeep(ctx: QueryCtx, id: string) {
  const p = await loadPair(ctx, id);
  return p;
}
`,
    "users.ts": `${HEAD}import { loadDeep, loadTeam, loadUser } from "./lib/users";
export const one = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const u = await loadUser(ctx, id);
    return u;
  },
});
export const team = query({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }) => {
    const t = await loadTeam(ctx, ids);
    return t;
  },
});
export const deep = query({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const d = await loadDeep(ctx, id);
    return d;
  },
});
export const kick = mutation({
  args: {},
  handler: async (ctx) => {
    await ctx.runAction("jobs:run" as never, {});
  },
});
`,
  };

  it("in the findings: the callee, why it stays async, down to the root", () => {
    const r = snippet(files);
    const msg = (file: string, line: number) => r.findings.find((f) => f.file === file && f.line === line)!.message;
    expect(msg("lib/users.ts", 3)).toBe("loadUser stays async because it awaits `fetchProfile` (lib/profile.ts:2), an action-only function (it takes an ActionCtx) (line 5)");
    expect(msg("users.ts", 6)).toContain(
      "query one stays async because it awaits `loadUser` (lib/users.ts:3), which stays async because it awaits `fetchProfile` (lib/profile.ts:2), an action-only function (it takes an ActionCtx) (line 7). Ember runs",
    );
    expect(msg("lib/users.ts", 8)).toBe(
      "loadTeam stays async because it awaits `Promise.all`, element `loadUser(ctx, ids[1]!)`: `loadUser` (lib/users.ts:3), which stays async because it awaits `fetchProfile` (lib/profile.ts:2), an action-only function (it takes an ActionCtx) (line 9)",
    );
    expect(msg("lib/users.ts", 12)).toBe(
      "loadPair stays async because it awaits `loadUser` (lib/users.ts:3), which stays async because it awaits `fetchProfile` (lib/profile.ts:2), an action-only function (it takes an ActionCtx) (line 13)",
    );
    // Three cascades deep: the first step, then straight to the function holding the root.
    expect(msg("users.ts", 20)).toContain(
      "query deep stays async because it awaits `loadDeep` (lib/users.ts:16), which stays async because it awaits `loadPair` (lib/users.ts:12) … `loadUser` (lib/users.ts:3), which awaits `fetchProfile` (lib/profile.ts:2), an action-only function (it takes an ActionCtx) (line 21).",
    );
    expect(msg("users.ts", 27)).toContain('mutation kick stays async because it awaits `ctx.runAction("jobs:run" as never)` (an action-only call) (line 28).');
  });

  it("in --json: the blockers carry the same text", () => {
    const r = snippet(files);
    const json = JSON.parse(rootsJson(r)) as { findings: Array<{ file: string; line: number; message: string; blockers?: Array<{ label: string }> }> };
    for (const f of json.findings) {
      for (const b of f.blockers ?? []) expect(f.message, `${f.file}:${f.line}`).toContain(b.label);
    }
    const one = json.findings.find((f) => f.file === "users.ts" && f.line === 6)!;
    expect(one.blockers).toEqual([
      {
        kind: "cascade",
        line: 7,
        label: "awaits `loadUser` (lib/users.ts:3), which stays async because it awaits `fetchProfile` (lib/profile.ts:2), an action-only function (it takes an ActionCtx)",
        callee: { name: "loadUser", file: "lib/users.ts", line: 3 },
      },
    ]);
  });
});

describe("an array of promises: every way a value gets into it is followed", () => {
  const MAIL = `${HEAD}async function mail(to: string): Promise<string> {
  const r = await fetch("https://mail.test/" + to);
  return await r.text();
}
function fill(ps: Promise<unknown>[]) {
  ps.push(mail("a"));
}
async function load(ctx: QueryCtx, id: string) {
  return await ctx.db.get(id as never);
}
`;
  const run = (body: string, kind = "mutation") => {
    const text = `${MAIL}export const m = ${kind}({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }) => {
${body}
  },
});
`;
    const r = snippet({ "a.ts": text });
    return { r, out: r.outputs["a.ts"] ?? text, why: r.findings.find((f) => f.code === "async-handler")?.message };
  };

  // Each of these used to convert with no finding: the array was judged by its initializer alone, so the I/O added
  // later was no longer awaited.
  it.each([
    ["push into []", "    const ps: Promise<string>[] = [];\n    for (const id of ids) ps.push(mail(id));", "element `mail(id)` (added by `ps.push`)"],
    ["push onto a synchronous .map", '    const ps: Promise<unknown>[] = ids.map((id) => ctx.db.get(id as never));\n    ps.push(mail("a"));', 'element `mail("a")` (added by `ps.push`)'],
    ["an index write", '    const ps: Promise<string>[] = [];\n    ps[0] = mail("a");', 'element `mail("a")` (added by `ps[…] =`)'],
    ["an index write with ??=", '    const ps: Promise<string>[] = [];\n    ps[0] ??= mail("a");', 'element `mail("a")` (added by `ps[…] =`)'],
    ["unshift", '    const ps: Promise<string>[] = [];\n    ps.unshift(mail("a"));', "added by `ps.unshift`"],
    ["splice", '    const ps: Promise<string>[] = [];\n    ps.splice(0, 0, mail("a"));', "added by `ps.splice`"],
    ["fill", '    const ps: Promise<string>[] = [ctx.db.get(ids[0] as never)];\n    ps.fill(mail("a"));', "added by `ps.fill`"],
    ["a spread in push", "    const ps: Promise<string>[] = [];\n    ps.push(...ids.map((id) => mail(id)));", "over `ids.map((id) => mail(id))`"],
    ["another name of it", '    const ps: Promise<string>[] = [];\n    const also = ps;\n    also.push(mail("a"));', "added by `also.push`"],
    ["a cast", '    const ps = [ctx.db.get(ids[0] as never)];\n    (ps as unknown[]).push(mail("a"));', "added by `ps.push`"],
    ["passed to a function", "    const ps: Promise<unknown>[] = [];\n    fill(ps);", "`fill(ps)` (line 17) may add to `ps` where the analysis does not look"],
    ["held in an object", '    const ps: Promise<unknown>[] = [];\n    const o = { ps };\n    o.ps.push(mail("a"));', "may add to `ps`"],
    ["push borrowed", '    const ps: Promise<unknown>[] = [];\n    ps.push.apply(ps, [mail("a")]);', "may add to `ps`"],
    ["push by a computed name", '    const ps: Promise<unknown>[] = [];\n    ps["push"](mail("a"));', "may add to `ps`"],
    ["a let, reassigned", '    let other: Promise<unknown>[] = [];\n    const ps = other;\n    other.push(mail("a"));', "over `other`"],
    ["the array handed to a callback", '    const ps: Promise<unknown>[] = [ctx.db.get(ids[0] as never)];\n    ps.forEach((_, i, all) => (all[i + 1] = mail("a")));', "may add to `ps`"],
    ["a destructuring target", '    const ps: Promise<unknown>[] = [];\n    [ps[0]] = [mail("a")];', "may add to `ps`"],
  ])("negative: %s with I/O: the function stays as it was, with a manual item", (_, body, why) => {
    const { r, out, why: message } = run(`${body}\n    await Promise.all(ps);`);
    expect(out).toContain(`async (ctx, { ids }) => {\n${body}\n    await Promise.all(ps);`);
    expect(manual(r)).toContain("15:async-handler");
    expect(message).toContain(why);
  });

  it("negative: an exported array (another module may add to it), in either form", () => {
    for (const [decl, tail] of [["export const ps", ""], ["const ps", "export { ps };\n"]] as const) {
      const text = `${HEAD}${decl}: Promise<unknown>[] = [];\n${tail}export const m = mutation(async () => {\n  await Promise.all(ps);\n});\n`;
      const r = snippet({ "a.ts": text });
      expect(r.outputs["a.ts"] ?? text).toContain("await Promise.all(ps)");
      expect(manual(r)).toEqual([`${tail ? 5 : 4}:async-handler`]);
    }
  });

  /** Every way a value gets into the list, each given by `load`. */
  const everyWay = (load: (id: string) => string) => `    const ps = [${load("ids[0]!")}];
    for (const id of ids) ps.push(${load("id")});
    ps.push(...ps);
    ps.unshift(${load('"a"')});
    ps.splice(0, 1, ${load('"b"')});
    ps[0] = ${load('"c"')};
    const also = ps;
    also.push(${load('"d"')});
    if (ps.length === 0) return [];
    ps.length = 3;`;

  it("every value synchronous: converts, whatever way it gets in, and reads of the array change nothing", () => {
    const { r, out } = run(`${everyWay((id) => `await load(ctx, ${id})`)}\n    return await Promise.all(ps);`, "query");
    expect(manual(r)).toEqual([]);
    expect(out).toContain(`handler: (ctx, { ids }) => {\n${everyWay((id) => `load(ctx, ${id})`)}\n    return `);
    expect(out.slice(out.indexOf("export const m"))).not.toMatch(/\bawait\b|Promise\.all/);
  });

  // The same calls, started and not awaited where they are made: what is done with them in the list is not followed.
  it("the same, put in the list as Promises: the function stays as it was, with an item that says to await them first", () => {
    const body = everyWay((id) => `load(ctx, ${id})`);
    const { r, out, why } = run(`${body}\n    return await Promise.all(ps);`, "query");
    expect(manual(r)).toEqual(["15:async-handler"]);
    expect(out).toContain(`handler: async (ctx, { ids }) => {\n${body}\n    return await Promise.all(ps);`);
    expect(why).toContain("without waiting for `load(ctx, id)`: it is a Promise there, and what is done with it is not followed. Await it first");
  });

  it("one value of many that stays a Promise is the one named", () => {
    const { why } = run('    const ps: Promise<unknown>[] = [];\n    ps.push(load(ctx, "a"));\n    ps.push(mail("b"));\n    ps.push(load(ctx, "c"));\n    await Promise.all(ps);');
    expect(why).toContain('`Promise.all`, element `mail("b")` (added by `ps.push`): `mail` (a.ts:3), an async function that is not a database helper');
  });
});

describe("item 8: a Promise.all is explained element by element", () => {
  it("every element that stays async is an edge of the root graph (not only the first)", () => {
    const r = snippet({
      "lib/slow.ts": `import type { QueryCtx } from "../_generated/server";
export async function slow(ctx: QueryCtx) {
  await new Promise((done) => setTimeout(done, 1));
  return await ctx.db.query("t").first();
}
export async function remote(ctx: QueryCtx) {
  const doc = await ctx.db.query("t").first();
  return await fetch(String(doc));
}
`,
      "a.ts": `${HEAD}import { slow, remote } from "./lib/slow";
export const both = query(async (ctx) => await Promise.all([slow(ctx), ctx.db.query("t").first(), remote(ctx)]));
`,
    });
    const json = JSON.parse(rootsJson(r)) as {
      findings: Array<{ file: string; line: number; blockers?: Array<{ kind: string; label: string; callee?: { name: string } }> }>;
      roots: Array<{ label: string; blastRadius: number }>;
    };
    const both = json.findings.find((f) => f.file === "a.ts" && f.line === 4)!;
    expect(both.blockers!.map((b) => `${b.kind}:${b.callee?.name}`)).toEqual(["cascade:slow", "cascade:remote"]);
    expect(both.blockers![1]!.label).toContain("`Promise.all`, element `remote(ctx)`: `remote` (lib/slow.ts:6), which stays async because it awaits `fetch`");
    // Each root reaches the query through its own helper.
    const radius = Object.fromEntries(json.roots.map((x) => [x.label, x.blastRadius]));
    expect(radius["new Promise"]).toBe(2);
    expect(radius["fetch"]).toBe(2);
  });
});

describe("item 5: helpers taking a ctx of queries/mutations and of actions get a synchronous copy", () => {
  const LIB = `import type { QueryCtx, MutationCtx, ActionCtx } from "../_generated/server";
type AnyCtx = QueryCtx | MutationCtx | ActionCtx;
export async function who(ctx: AnyCtx): Promise<string | null> {
  return (await ctx.auth.getUserIdentity())?.subject ?? null;
}
export const need = async (ctx: QueryCtx | ActionCtx) => {
  const id = await who(ctx);
  if (!id) throw new Error("no");
  return id;
};
`;

  it("adds <name>Sync next to it; queries and mutations call the copy (local, aliased or namespace import), actions keep it", () => {
    const r = snippet({
      "lib/auth.ts": LIB,
      "a.ts": `${HEAD}import { need as mustBe, who } from "./lib/auth";
import * as auth from "./lib/auth";
export const q = query(async (ctx) => [await mustBe(ctx), await auth.who(ctx)]);
export const m = mutation(async (ctx) => {
  const ids = await Promise.all(["a", "b"].map(async () => await who(ctx)));
  return ids.length;
});
export const act = action(async (ctx) => await mustBe(ctx));
`,
    });
    const lib = r.outputs["lib/auth.ts"]!;
    expect(lib).toContain("export async function who(ctx: AnyCtx): Promise<string | null> {\n  return (await ctx.auth"); // the original stays
    expect(lib).toContain("export function whoSync(ctx: Exclude<AnyCtx, { runAction: unknown }>): string | null {\n  return syncValue(syncValue(ctx.auth.getUserIdentity())?.subject ?? null);\n}");
    expect(lib).toContain("export const need = async (ctx: QueryCtx | ActionCtx) => {\n  const id = await who(ctx);");
    expect(lib).toContain("export const needSync = (ctx: QueryCtx) => {\n  const id = whoSync(ctx);");
    const a = r.outputs["a.ts"]!;
    // `who` has no use left in a.ts (both calls now use the copy): it leaves the import; `need` stays for the action.
    expect(a).toContain('import { need as mustBe, whoSync, needSync as mustBeSync } from "./lib/auth";');
    expect(a).toContain("export const q = query((ctx) => [mustBeSync(ctx), auth.whoSync(ctx)]);");
    expect(a).toContain('const ids = ["a", "b"].map(() => whoSync(ctx));');
    expect(a).toContain("export const act = action(async (ctx) => await mustBe(ctx));");
    expect(manual(r)).toEqual([]);
    const twins = r.findings.filter((f) => f.code === "sync-twin");
    expect(twins.map((f) => `${f.file}:${f.line}`)).toEqual(["lib/auth.ts:3", "lib/auth.ts:6"]);
    expect(twins[0]!.message).toContain("`whoSync`, a synchronous copy for queries and mutations, was added after it (3 lines duplicated) and the 3 call sites in synchronous code use it");
  });

  // Gitar on #469: the original, which actions keep running, receives only the Ember API translations every function
  // needs (here `ConvexError` → `errors.X`); the synchronous edits (async, await, Promise<T>) go to the copy alone.
  const LATER = `import { ConvexError } from "convex/values";
import type { MutationCtx, ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
export async function later(ctx: MutationCtx | ActionCtx, id: string): Promise<string> {
  const who = await ctx.auth.getUserIdentity();
  if (!who) throw new ConvexError("UNAUTHENTICATED");
  const ticket = await ctx.storage.generateUploadUrl();
  await ctx.scheduler.runAfter(0, internal.a.work, { id, ticket });
  return who.subject;
}
`;
  const original = (text: string) => text.slice(text.indexOf("export async function later"), text.indexOf("\n}\n", text.indexOf("export async function later")) + 3);
  const translated = original(LATER).replace('new ConvexError("UNAUTHENTICATED")', 'errors.Unauthenticated("UNAUTHENTICATED")');

  it("the original keeps its text byte for byte but for the API translations; the copy alone becomes synchronous", () => {
    const r = snippet({
      "lib/later.ts": LATER,
      "a.ts": `${HEAD}import { later } from "./lib/later";
export const m = mutation(async (ctx) => await later(ctx, "x"));
export const act = action(async (ctx) => await later(ctx, "y"));
`,
    });
    const lib = r.outputs["lib/later.ts"]!;
    expect(original(lib)).toBe(translated);
    expect(lib).toContain(`export function laterSync(ctx: MutationCtx, id: string): string {
  const who = syncValue(ctx.auth.getUserIdentity());
  if (!who) throw errors.Unauthenticated("UNAUTHENTICATED");
  const ticket = syncValue(ctx.storage.generateUploadUrl());
  syncValue(ctx.scheduler.runAfter(0, internal.a.work, { id, ticket }));
  return syncValue(who.subject);
}`);
    expect(r.outputs["a.ts"]).toContain('import { later, laterSync } from "./lib/later";');
    expect(r.findings.filter((f) => f.code === "upload-url").map((f) => `${f.file}:${f.line}`)).toEqual(["lib/later.ts:7"]);
  });

  it("negative: with no synchronous caller the helper gets no copy and no synchronous-code finding; only the API translations", () => {
    const r = snippet({ "lib/later.ts": LATER, "a.ts": `${HEAD}import { later } from "./lib/later";\nexport const act = action(async (ctx) => await later(ctx, "y"));\n` });
    const lib = r.outputs["lib/later.ts"]!;
    expect(original(lib)).toBe(translated);
    expect(lib).not.toContain("laterSync");
    expect(r.findings.filter((f) => f.code === "upload-url" || f.code === "sync-twin" || f.code === "mixed-ctx")).toEqual([]);
  });

  it("a name every use of which now calls its copy leaves the import; one still used, or unused before, stays", () => {
    const r = snippet({
      "lib/auth.ts": LIB,
      "a.ts": `${HEAD}import { need, who } from "./lib/auth";
import { who as again } from "./lib/auth";
export const q = query(async (ctx) => await need(ctx));
export const r = query(async (ctx) => await who(ctx));
`,
      "b.ts": `${HEAD}import { who } from "./lib/auth";
export const q = query(async (ctx) => await who(ctx));
`,
    });
    const a = r.outputs["a.ts"]!;
    expect(a).toContain('import { whoSync, needSync } from "./lib/auth";');
    expect(a).toContain('import { who as again } from "./lib/auth";');
    expect(r.outputs["b.ts"]).toContain('import { whoSync } from "./lib/auth";\nexport const q = query((ctx) => whoSync(ctx));');
  });

  it("only actions (or async code) call it: no copy, nothing to report", () => {
    const r = snippet({ "lib/auth.ts": LIB, "a.ts": `${HEAD}import { need } from "./lib/auth";\nexport const act = action(async (ctx) => await need(ctx));\n` });
    expect(r.outputs["lib/auth.ts"] ?? "").not.toContain("Sync");
    expect(r.findings.filter((f) => f.code === "sync-twin" || f.code === "mixed-ctx")).toEqual([]);
  });

  it("negative: a helper that inspects its ctx, or is re-exported, gets no copy: reported, its callers stay async", () => {
    const r = snippet({
      "lib/auth.ts": `import type { QueryCtx, ActionCtx } from "../_generated/server";
export async function load(ctx: QueryCtx | ActionCtx) {
  if ("db" in ctx) return await ctx.db.query("t").first();
  return await ctx.runQuery("x" as never);
}
export async function name(ctx: QueryCtx | ActionCtx) {
  return (await ctx.auth.getUserIdentity())?.name;
}
`,
      "lib/index.ts": `export { name as displayName } from "./auth";\n`,
      "a.ts": `${HEAD}import { load, name } from "./lib/auth";
export const q = query(async (ctx) => await load(ctx));
export const r = query(async (ctx) => await name(ctx));
`,
    });
    expect(r.outputs["lib/auth.ts"] ?? "").not.toContain("Sync");
    expect(r.outputs["a.ts"]).toContain("export const q = query(async (ctx) => await load(ctx));");
    expect(r.outputs["a.ts"]).toContain("export const r = query(async (ctx) => await name(ctx));");
    const mixed = r.findings.filter((f) => f.code === "mixed-ctx").map((f) => f.message);
    expect(mixed[0]).toContain('no synchronous copy can be made (it inspects its ctx: `"db" in ctx`)');
    expect(mixed[1]).toContain("no synchronous copy can be made (it is a default export or re-exported)");
    expect(manual(r)).toEqual(["4:async-handler", "5:async-handler", "2:mixed-ctx", "6:mixed-ctx"]);
  });

  it("negative: an untyped caller of a mixed helper does not become a candidate (an action may hand it its ctx)", () => {
    const r = snippet({
      "lib/auth.ts": LIB,
      "a.ts": `${HEAD}import { who } from "./lib/auth";
async function viaAny(ctx: any) {
  return await who(ctx);
}
export const q = query(async (ctx) => await viaAny(ctx));
export const act = action(async (ctx) => await viaAny(ctx));
`,
    });
    expect(r.outputs["a.ts"]).toContain("async function viaAny(ctx: any) {\n  return await who(ctx);");
    expect(r.findings.find((f) => f.code === "async-handler")!.message).toContain("`viaAny` (a.ts:4), an async function that is not a database helper");
  });
});

describe("item 7: WebCrypto SHA-256 and HMAC-SHA-256 become sha256 / hmacSha256", () => {
  it("digest and sign read through new Uint8Array (directly or through a const) convert, with their helpers", () => {
    const r = snippet({
      "a.ts": `${HEAD}const sha256 = "a local name";
async function hex(text: string) {
  const d = await crypto.subtle.digest("sha-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16)).join("") + sha256;
}
async function size(bytes: Uint8Array) {
  return new Uint8Array(await crypto.subtle.digest({ name: "SHA-256" }, bytes)).byteLength;
}
export async function mac(secret: Uint8Array, body: Uint8Array) {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, body);
  return sig.byteLength;
}
async function both(text: string) {
  return [await hex(text), await size(new Uint8Array(1))];
}
export const m = mutation(async (ctx) => {
  const [h, n] = await both("x");
  return { h, n, mac: await mac(new Uint8Array(1), new Uint8Array(2)) };
});
`,
    });
    const a = r.outputs["a.ts"]!;
    expect(a).toContain('import { sha256 as emberSha256, syncValue, hmacSha256 } from "@freecorps/ember-server";');
    expect(a).toContain('function hex(text: string) {\n  const d = emberSha256(new TextEncoder().encode(text));');
    expect(a).toContain("return syncValue(new Uint8Array(emberSha256(bytes)).byteLength);");
    expect(a).toContain('const key = secret;\n  if (!key.length) throw new DOMException("Zero-length key is not supported", "DataError");\n  const sig = hmacSha256(key, body);');
    expect(a).toContain("function both(text: string) {\n  return [hex(text), size(new Uint8Array(1))];");
    expect(a).toContain("export const m = mutation((ctx) => {");
    expect(manual(r)).toEqual([]);
    expect(r.findings.filter((f) => f.code === "sync-helper").map((f) => f.line)).toEqual([4, 8, 11, 16]);
  });

  it("another algorithm and a key used elsewhere stay async, named; an ArrayBuffer that is returned, or read otherwise, is `.buffer`", () => {
    const r = snippet({
      "a.ts": `${HEAD}export async function sha1(bytes: Uint8Array) {
  return new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
}
export async function raw(bytes: Uint8Array) {
  return await crypto.subtle.digest("SHA-256", bytes);
}
export async function arr(bytes: Uint8Array) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(d as unknown as ArrayLike<number>);
}
export async function check(secret: Uint8Array, body: Uint8Array, sig: Uint8Array) {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const mine = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  return mine.length === sig.length && (await crypto.subtle.verify("HMAC", key, sig, body));
}
export const m = mutation(async (ctx) => [await sha1(new Uint8Array(1)), await raw(new Uint8Array(1)), await arr(new Uint8Array(1)), await check(new Uint8Array(1), new Uint8Array(1), new Uint8Array(1))]);
export const direct = mutation(async (ctx) => new Uint8Array(await crypto.subtle.digest("SHA-512", new Uint8Array(1))));
`,
    });
    const text = r.outputs["a.ts"]!;
    expect(text).toContain("export function raw(bytes: Uint8Array) {\n  return sha256(bytes).buffer;");
    expect(text).toContain("export function arr(bytes: Uint8Array) {\n  const d = sha256(bytes).buffer;");
    expect(text.match(/sha256\(/g)).toHaveLength(2);
    expect(text).not.toContain("hmacSha256");
    expect(r.findings.filter((f) => f.code === "sync-helper").map((f) => f.line)).toEqual([6, 9]);
    const handlers = r.findings.filter((f) => f.code === "async-handler").map((f) => f.message);
    expect(handlers[0]).toContain('`sha1` (a.ts:3), which awaits `crypto.subtle.digest("SHA-1", …)` (WebCrypto is asynchronous, and Ember has no synchronous SHA-1');
    expect(handlers[1]).toContain('awaits `crypto.subtle.digest("SHA-512", …)` (WebCrypto is asynchronous, and Ember has no synchronous SHA-512');
  });

  describe("what WebCrypto refuses, the converted code refuses with the same error", () => {
    const IMPORT = '{ name: "HMAC", hash: "SHA-256" }, false';
    const MAC = `export async function raw(secret: Uint8Array, text: string) {
  const key = await crypto.subtle.importKey("raw", secret, ${IMPORT}, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}
export async function encoded(secret: string, text: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), ${IMPORT}, ["sign", "verify"]), body = enc.encode(text);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
}
export async function wiped(secret: Uint8Array, text: string) {
  const key = await crypto.subtle.importKey("raw", secret, ${IMPORT}, ["sign"]);
  secret.fill(0);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}
export async function check(secret: string, sig: Uint8Array, text: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), ${IMPORT}, ["verify"]);
  return await crypto.subtle.verify("HMAC", key, sig, enc.encode(text));
}
export async function both(secret: string, sig: Uint8Array, text: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), ${IMPORT}, ["sign", "verify"]);
  const mine = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
  return mine.length === sig.length && (await crypto.subtle.verify("HMAC", key, sig, enc.encode(text)));
}
export async function unusable(secret: Uint8Array) {
  const key = await crypto.subtle.importKey("raw", secret, ${IMPORT}, []);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, secret));
}
export async function verifyOnly(secret: Uint8Array) {
  const key = await crypto.subtle.importKey("raw", secret, ${IMPORT}, ["verify"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, secret));
}
`;
    const NAMES = ["raw", "encoded", "wiped", "check", "both", "unusable", "verifyOnly"];
    const r = snippet({ "a.ts": `${HEAD}${MAC}export const m = mutation(async () => [${NAMES.map((n) => `await ${n}(...([] as never))`).join(", ")}]);\n` });
    type Fn = (...args: unknown[]) => unknown;
    const load = (source: string): Record<string, Fn> => {
      const js = transpiled(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });
      const exports: Record<string, Fn> = {};
      const builders = { mutation: (f: unknown) => f };
      new Function("exports", "require", js)(exports, (id: string) => (id === "@freecorps/ember-server" ? emberServer : builders));
      return exports;
    };
    const was = load(HEAD + MAC);
    const is = load(r.outputs["a.ts"]!);
    /** What a call gives: its value, or the error. */
    const outcome = async (f: Fn, args: unknown[]) => {
      try {
        return { value: await f(...args) };
      } catch (e) {
        return { name: (e as Error).name, message: (e as Error).message };
      }
    };
    const empty = { name: "DataError", message: "Zero-length key is not supported" };

    it("sign, with the key as raw bytes and as text through TextEncoder", async () => {
      expect(r.outputs["a.ts"]).toContain("export function raw(secret: Uint8Array, text: string) {");
      expect(r.outputs["a.ts"]).toContain('  const key = enc.encode(secret), body = enc.encode(text);\n  if (!key.length) throw new DOMException("Zero-length key is not supported", "DataError");');
      for (const [name, none, some] of [["raw", new Uint8Array(0), new Uint8Array([1])], ["encoded", "", "k"]] as const) {
        expect(await outcome(was[name]!, [none, "body"])).toEqual(empty);
        expect(() => is[name]!(none, "body")).toThrow(expect.objectContaining(empty));
        expect(is[name]!(some, "body")).toEqual(await was[name]!(some, "body"));
        expect(is[name]!(some, "body")).toHaveLength(32);
      }
    });

    it("the key is a copy of the bytes, as WebCrypto's, when they may be written after it", async () => {
      expect(r.outputs["a.ts"]).toContain("  const key = new Uint8Array(secret);\n  if (!key.length)");
      const mac = await was.wiped!(new Uint8Array([1, 2, 3]), "body");
      expect(is.wiped!(new Uint8Array([1, 2, 3]), "body")).toEqual(mac);
      expect(is.raw!(new Uint8Array([1, 2, 3]), "body")).toEqual(mac);
    });

    it("verify is not converted, so WebCrypto itself refuses the key", async () => {
      for (const name of ["check", "both"]) {
        expect(r.outputs["a.ts"]).toContain(`export async function ${name}(`);
        expect(await outcome(was[name]!, ["", new Uint8Array(32), "body"])).toEqual(empty);
        expect(await outcome(is[name]!, ["", new Uint8Array(32), "body"])).toEqual(empty);
      }
    });

    it("a key that may not sign is not converted", async () => {
      for (const [name, error] of [["unusable", "SyntaxError"], ["verifyOnly", "InvalidAccessError"]] as const) {
        const refused = await outcome(was[name]!, [new Uint8Array(1)]);
        expect(refused).toMatchObject({ name: error });
        expect(await outcome(is[name]!, [new Uint8Array(1)])).toEqual(refused);
      }
    });
  });

  it("negative: a helper some caller does not await (.then) stays async", () => {
    const r = snippet({
      "a.ts": `${HEAD}export async function hex(bytes: Uint8Array) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).length;
}
export const m = mutation(async (ctx) => await hex(new Uint8Array(1)));
export const act = action(async (ctx) => hex(new Uint8Array(1)).then((n) => n + 1));
`,
    });
    expect(r.outputs["a.ts"] ?? "").toContain("export async function hex(bytes: Uint8Array) {\n  return new Uint8Array(await crypto.subtle.digest");
    expect(r.findings.find((f) => f.code === "async-handler")!.message).toContain("`hex` (a.ts:3), which only hashes, and has a use that is not known to do the same with its value as with its Promise: `hex(new Uint8Array(1))` (a.ts:7)");
  });
});

describe("item 2: a folder with its own convex.config.ts is a local component: reported, not converted", () => {
  const COUNTER = {
    "counter/convex.config.ts": 'import { defineComponent } from "convex/server";\nexport default defineComponent("counter");\n',
    "counter/schema.ts": 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ hits: defineTable({ n: v.number() }) });\n',
    "counter/lib.ts": `import { query, mutation } from "./_generated/server";
import { v } from "convex/values";

export const get = query({ args: {}, handler: async (ctx) => (await ctx.db.query("hits").first())?.n ?? 0 });
export const add = mutation({ args: { by: v.number() }, handler: async (ctx, { by }) => { await ctx.db.insert("hits", { n: by }); } });
`,
  };

  it("skips the folder, reports it once, and names the target of every app reference (renamed by app.use too)", () => {
    const r = snippet({
      ...COUNTER,
      "convex.config.ts": 'import { defineApp } from "convex/server";\nimport counter from "./counter/convex.config";\nconst app = defineApp();\napp.use(counter, { name: "hits" });\nexport default app;\n',
      "a.ts": `${HEAD}import { components } from "./_generated/api";
export const q = query(async (ctx) => await ctx.runQuery(components.hits.lib.get, {}));
export const m = mutation(async (ctx) => {
  await ctx.runMutation(components.hits.lib.add, { by: 1 });
  await ctx.runQuery(components.hits.lib.missing, {});
});
export const client = { component: components.hits };
`,
    });
    expect(Object.keys(r.outputs).filter((f) => f.startsWith("counter/"))).toEqual([]);
    expect(r.files.filter((f) => f.file.startsWith("counter/")).map((f) => f.status)).toEqual(["skipped", "skipped", "skipped"]);
    expect(r.outputs["a.ts"]).toContain("export const q = query((ctx) => ctx.runQuery(components.hits.lib.get, {}));");
    const local = r.findings.filter((f) => f.code === "local-component");
    expect(local.map((f) => `${f.file}:${f.line}:${f.severity}`)).toEqual(["counter/convex.config.ts:1:manual"]);
    expect(local[0]!.message).toContain("local Convex component `hits` (counter/, 3 files): not converted");
    expect(local[0]!.message).toContain("4 references in the app name it");
    const calls = r.findings.filter((f) => f.code === "component-call").map((f) => `${f.line}: ${f.message}`);
    expect(calls).toHaveLength(4);
    expect(calls[0]).toContain("4: `components.hits.lib.get` reads `get`, a query of the local component `hits` (counter/lib.ts:4), which is not converted: move it into an app helper");
    expect(calls[1]).toContain("6: `components.hits.lib.add` calls `add`, a mutation of the local component `hits` (counter/lib.ts:5), which is not converted: port `hits` as an Ember component");
    expect(calls[2]).toContain("7: `components.hits.lib.missing` names a function of the local component `hits` that was not found in counter/");
    expect(calls[3]).toContain("9: `components.hits` hands the local component `hits` (counter/) to other code");
    expect(r.findings.filter((f) => f.code === "convex-config").map((f) => f.file)).toEqual(["convex.config.ts"]);
  });

  it("negative: a folder without a config is app code; components of npm packages are not local", () => {
    const r = snippet({
      "counter/lib.ts": COUNTER["counter/lib.ts"],
      "a.ts": `${HEAD}import { components } from "./_generated/api";
export const q = query(async (ctx) => await ctx.runQuery(components.rateLimiter.lib.check, {}));
`,
    });
    expect(r.outputs["counter/lib.ts"]).toContain('export const get = query({ args: {}, handler: (ctx) => ctx.db.query("hits").first()?.n ?? 0 });');
    expect(r.findings.filter((f) => f.code === "local-component" || f.code === "component-call")).toEqual([]);
  });
});

describe("v.record(keys, values)", () => {
  it("keys that were ids: the review item says that a walker no longer finds their table through `.key`", () => {
    const r = snippet({ "a.ts": `import { v } from "convex/values";\nexport const votes = v.record(v.id("users"), v.number());\nexport const flags = v.record(v.union(v.literal("a"), v.literal("b")), v.boolean());\nexport const plain = v.record(v.string(), v.number());\n` });
    expect(r.outputs["a.ts"]).toContain("votes = v.record(v.number())");
    const items = r.findings.filter((f) => f.code === "record-keys");
    expect(items.map((f) => f.line)).toEqual([2, 3]);
    expect(items[0]!.message).toMatch(/no longer finds the table of those ids in `\.key`.*check this record's keys by hand/);
    expect(items[1]!.message).not.toContain(".key`");
  });
});

describe("Edits.rearrange (the reordering rewrites above)", () => {
  it("renders its parts with the edits inside them, nests, and drops edits in the gaps", () => {
    const text = "await a(X).then(f).then(g);";
    const e = new Edits(text);
    const at = (s: string, from = 0) => text.indexOf(s, from);
    e.delete(at("await "), at("a(")); // before the rearranges: applied as usual
    e.replace(at("X"), at("X") + 1, "Y"); // inside a(X): rendered in both levels
    const inner: [number, number] = [at("a("), at(".then(g)")];
    e.rearrange(inner[0], inner[1], [[at("f"), at("f") + 1], "(", [at("a("), at(".then(f)")], ")"]);
    e.rearrange(at("a("), at(";"), [[at("g"), at("g") + 1], "(", inner, ")"]);
    expect(e.apply()).toBe("g(f(a(Y)));");
    const gap = new Edits("x.catch(h);");
    gap.insert(4, "!"); // strictly between the parts: its text is not output (an edge belongs to its part)
    gap.rearrange(0, 10, ["try { ", [0, 1], " } catch { ", [8, 9], "(); }"]);
    expect(gap.apply()).toBe("try { x } catch { h(); };");
    expect(() => new Edits("abc").rearrange(0, 2, [[1, 3]])).toThrow(/outside/);
  });
  it("a wrap goes with the piece that another edit writes over, made before it or after it, and with no other", () => {
    const text = "let a: T = b;";
    const wrapped = (...over: Array<(e: Edits) => void>) => over.map((edit) => [true, false].map((isFirst) => {
      const e = new Edits(text);
      if (isFirst) edit(e);
      e.wrap(7, 8, "Omit<", ">");
      if (!isFirst) edit(e);
      return e.apply();
    }));
    expect(wrapped((e) => e.replace(4, 11, "c = d"), (e) => e.replace(7, 8, "U"), (e) => e.delete(0, 13), (e) => e.rearrange(4, 12, [[11, 12]]))).toEqual([["let c = db;", "let c = db;"], ["let a: U = b;", "let a: U = b;"], ["", ""], ["let b;", "let b;"]]);
    // (Kept by a rearrange, or beside what is written.)
    expect(wrapped((e) => e.rearrange(4, 12, ["x: ", [7, 8]]), (e) => e.replace(8, 12, ""), (e) => e.replace(0, 7, "var a: "))).toEqual([["let x: Omit<T>;", "let x: Omit<T>;"], ["let a: Omit<T>;", "let a: Omit<T>;"], ["var a: Omit<T> = b;", "var a: Omit<T> = b;"]]);
  });
});
