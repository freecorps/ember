// `ember migrate convex` (#238 items 3, 4 and 8) on small snippets: each pattern the analysis follows (indexed-access
// ctx types, per-branch conditionals, query values, Promise.resolve/reject, flatMap, callbacks by name, .then/.catch/
// .finally) with its negative case (what must stay async, untouched, and be reported), and blocker messages that name
// the element and its callee in the findings and in --json alike. The fixture app (test/fixtures/convex-app,
// patterns.ts) holds the positive cases end to end: golden output, codegen, tsc and emberTest.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Edits } from "../src/migrate/edits.ts";
import { migrateConvex, rootsJson, type MigrateResult } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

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
    expect(text).toContain("export function count(db: Db) {\n  return (db.query(\"t\").collect()).length;");
    expect(text).toContain("export function who(auth: Auth) {\n  return (auth.getUserIdentity())?.subject;");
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
    expect(text).toContain("export function ok(ctx: QueryCtx, id: string | undefined) {\n  return (id && ctx.db.get(id as never));");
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
    expect(text).toContain("export async function then(ctx: QueryCtx) {\n  try {\n    return ctx.db.query(\"t\").first().then((d) => d);");
    expect(text).toContain('export function awaited(ctx: QueryCtx) {\n  try {\n    throw new Error("x");\n  } catch {\n    return ctx.db.query("t").first();');
    expect(text).toContain('export function finallyOnly(ctx: QueryCtx) {\n  try {\n    throw new Error("x");\n  } finally {');
    const why = (line: number) => r.findings.find((f) => f.line === line && f.severity === "manual")!.message;
    expect(why(3)).toContain("`Promise.reject` returned inside `try` (its rejection skips the `catch`; a `throw` there would not)");
    expect(why(10)).toContain("`.then()` returned inside `try` (its rejection skips the `catch`; rewritten, the error would reach it)");
  });

  it("a bare return of a converted call inside try/catch converts, flagged for review (its error now reaches the catch)", () => {
    const r = snippet({
      "a.ts": `${HEAD}export async function load(ctx: QueryCtx, id: string) {
  try {
    return ctx.db.get(id as never);
  } catch {
    return null;
  }
}
`,
    });
    expect(r.outputs["a.ts"]).toContain("export function load(ctx: QueryCtx, id: string) {\n  try {\n    return ctx.db.get(id as never);");
    const f = r.findings.find((x) => x.code === "return-in-try")!;
    expect(`${f.line}:${f.severity}`).toBe("5:review");
    expect(f.message).toContain("load: `return ctx.db.get(id as never)` inside a `try` with a `catch`: in Convex the returned Promise's rejection skipped that catch");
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
    expect(text).toContain("export function loadAll(ctx: any, ids: string[]) {\n  const one = (id: string) => loadOne(ctx, id);\n  return ids.map(one);");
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
    expect(text).toContain("handler: async (ctx, { id }) => await ctx.db.get(id as never).then(async (d) =>");
    expect(text).toContain("ctx.db.get(id as never).then((d) => d, () => null);");
    expect(text).toContain("ctx.db.get(id as never).catch(handlers.onError);");
    expect(manual(r)).toEqual(["6:async-handler", "11:then-on-value", "12:then-on-value"]);
    expect(r.findings.find((f) => f.line === 6)!.message).toContain("the `.then` callback `a (nested function)`");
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
    expect(text).toContain("const n = ((x) => String(x))(((d) => d?.n)(ctx.db.get(id as never)));");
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
});
