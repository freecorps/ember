// `ember migrate convex` (#553): a file the codemod throws on is left out, in one manual item, and the rest is converted from
// the start without it: no caller keeps what was made for it as a converted file, and what is in its place does not load.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type ts from "typescript";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { loadProject } from "../src/config.ts";
import { Analysis } from "../src/migrate/analyze.ts";
import { migrateCommand } from "../src/migrate/command.ts";
import { migrateConvex, rootsJson, type MigrateOptions, type MigrateResult } from "../src/migrate/index.ts";
import { isLeftOut, leftOutFile } from "../src/migrate/left-out.ts";
import { posix } from "../src/paths.ts";
import { CONFIG, HTTP, setup } from "./better-auth-app.ts";
import { convexGenerated } from "./convex-oracle.ts";
import { TMP } from "./helpers.ts";

/** Files whose rewrite throws: before anything of it, or once all of it was made (and the state of the run has it). */
const fails = vi.hoisted(() => new Map<string, "before" | "after">());
vi.mock("../src/migrate/rewrite.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/migrate/rewrite.ts")>();
  class FileRewriter extends real.FileRewriter {
    override run(): string | null {
      const when = fails.get(this.rel);
      if (when === "before") throw new RangeError("Maximum call\nstack `size` exceeded");
      const text = super.run();
      if (when) throw new RangeError("Maximum call\nstack `size` exceeded");
      return text;
    }
  }
  return { ...real, FileRewriter };
});
const ERROR = "RangeError: Maximum call stack size exceeded";

const each = Analysis.prototype.each;
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const root = join(TMP, `migrate-left-out-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  fails.clear();
  vi.restoreAllMocks();
  Analysis.prototype.each = each;
});

type Files = Record<string, string>;
const SCHEMA = 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ notes: defineTable({ body: v.string() }), log: defineTable({ by: v.string() }) });\n';
const SERVER = 'import { v } from "convex/values";\nimport type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";\nimport { action, mutation, query } from "./_generated/server";\n';
const ACCESS = `${SERVER}import { ConvexError } from "convex/values";
export async function requireUser(ctx: QueryCtx) {
  const user = await ctx.auth.getUserIdentity();
  if (!user) throw new ConvexError({ code: "NOT_SIGNED_IN" });
  return user.subject;
}
`;
const NOTES = `${SERVER}import { requireUser } from "./access";
export const list = query({ args: {}, handler: async (ctx) => { await requireUser(ctx); return await ctx.db.query("notes").collect(); } });
export const add = mutation({ args: { body: v.string() }, handler: async (ctx, a) => { await requireUser(ctx); await ctx.db.insert("notes", { body: a.body }); } });
`;
const PLAIN = `${SERVER}export const count = query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).length });\n`;
const APP: Files = { "access.ts": ACCESS, "notes.ts": NOTES, "plain.ts": PLAIN };

let seq = 0;
function write(files: Files): string {
  const dir = join(root, `a${seq++}`);
  for (const [f, text] of Object.entries({ "schema.ts": SCHEMA, ...files, "../ember.json": JSON.stringify({ project: "left", compatibilityDate: "2026-10-01", environments: { prod: {} } }) })) {
    mkdirSync(dirname(join(dir, "convex", f)), { recursive: true });
    writeFileSync(join(dir, "convex", f), text);
  }
  convexGenerated(dir);
  return dir;
}
const convert = (files: Files, o: Partial<MigrateOptions> = {}): MigrateResult => migrateConvex({ src: join(write(files), "convex"), dryRun: true, leaveOut: true, ...o });
const failing = (names: string[], when: "before" | "after" = "after") => names.forEach((f) => fails.set(f, when));
const items = (r: MigrateResult, code = "file-not-converted") => r.findings.filter((f) => f.code === code);
const status = (r: MigrateResult, file: string) => r.files.find((f) => f.file === file)?.status;

describe("a file that the codemod throws on", () => {
  it("has an app without the fault that converts (what the rest is compared with)", () => {
    const r = convert(APP);
    expect([r.manual, r.notConverted, r.report.includes("not converted**")]).toEqual([0, [], false]);
    expect(r.outputs["notes.ts"]).toMatch(/handler: \(ctx\) => \{ requireUser\(ctx\);/);
    expect(r.outputs["errors.ts"]).toContain("NOT_SIGNED_IN");
  });

  it.each(["before", "after"] as const)("is one manual item, and its callers keep their `await`: an access check of two files (%s its rewrite)", (when) => {
    failing(["access.ts"], when);
    const r = convert(APP);
    expect(items(r).map((f) => [f.severity, f.file, f.line])).toEqual([["manual", "access.ts", 1]]);
    expect(items(r)[0]!.message).toContain(`(${ERROR})`);
    expect(items(r)[0]!.message).toContain("`notes.ts` imports it");
    expect(r.notConverted).toEqual([{ file: "access.ts", error: ERROR }]);
    // The callers: as they were, and each says why.
    expect(r.outputs["notes.ts"]).toContain("handler: async (ctx) => { await requireUser(ctx);");
    expect(r.outputs["notes.ts"]).toContain("handler: async (ctx, a) => { await requireUser(ctx);");
    expect(items(r, "async-handler").map((f) => f.file)).toEqual(["notes.ts", "notes.ts"]);
    // The rest converts.
    expect(r.outputs["plain.ts"]).toMatch(/handler: \(ctx\) => \(?ctx\.db/);
    // Nothing of it is anywhere else.
    expect(r.errors).toEqual([]);
    expect(Object.keys(r.outputs).sort()).toEqual(["access.ts", "ember.config.ts", "notes.ts", "plain.ts", "schema.ts"]);
    expect([status(r, "access.ts"), status(r, "notes.ts")]).toEqual(["failed", "converted"]);
    expect(r.report).toContain("**1 not converted**");
    expect(r.report).toContain("### `access.ts` (failed)");
    expect(rootsJson(r)).toContain("file-not-converted");
  });

  it("is one that does not parse, too: the item has the line, and says to correct it", () => {
    const r = convert({ ...APP, "access.ts": ACCESS.replace("if (!user)", "if (!user") });
    expect(items(r).map((f) => [f.severity, f.file])).toEqual([["manual", "access.ts"]]);
    expect(items(r)[0]!.message).toMatch(/\(it does not parse, line 7: '\)' expected\.\).* Correct it, and run the codemod again$/);
    expect(items(r)[0]!.message).not.toContain("fault of the codemod");
    expect(r.outputs["access.ts"]!.split("\n").filter((x) => x && !x.startsWith("//"))).toEqual(["export {};", expect.stringMatching(/^throw new Error\(/)]);
    expect(r.outputs["notes.ts"]).toContain("handler: async (ctx) => { await requireUser(ctx);");
    expect(r.outputs["plain.ts"]).toMatch(/handler: \(ctx\) => \(?ctx\.db/);
    expect(() => convert({ ...APP, "access.ts": "export const a = ;" }, { leaveOut: false })).toThrow("access.ts: it does not parse, line 1");
  });

  it("is written as a module that has none of its code, and throws", async () => {
    failing(["access.ts"]);
    const dir = write(APP);
    const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember"), leaveOut: true });
    const text = readFileSync(join(dir, "ember/access.ts"), "utf8");
    expect(text).toBe(r.outputs["access.ts"]);
    expect(text.split("\n").filter((x) => x && !x.startsWith("//"))).toEqual(["export {};", expect.stringMatching(/^throw new Error\("access\.ts was not converted/)]);
    expect(text).toContain("// export async function requireUser(ctx: QueryCtx) {");
    await expect(import(pathToFileURL(join(dir, "ember/access.ts")).href)).rejects.toThrow(/access\.ts was not converted by `ember migrate convex` \(RangeError/);
    // Nothing of the app is generated, so nothing is deployed.
    await expect(codegen(loadProject(dir))).rejects.toThrow(/access/);
    expect(existsSync(join(dir, "ember/_generated/api.d.ts"))).toBe(false);
  });

  it("stops the app also when nothing imports it", async () => {
    failing(["plain.ts"]);
    const dir = write(APP);
    migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember"), leaveOut: true });
    await expect(codegen(loadProject(dir))).rejects.toThrow(/plain\.ts was not converted/);
  });

  it("gives no line of it to what runs, whatever ends a line in it", () => {
    const text = leftOutFile("a.ts", "\uFEFFconst a = 1; // x\u2028evil();\u2029evil();\revil();\r\nevil();\n", "E");
    expect(text.split(/\r\n|[\n\r\u2028\u2029]/).filter((x) => x.includes("evil")).every((x) => x.startsWith("// "))).toBe(true);
    expect(isLeftOut(text)).toBe(true);
    expect(isLeftOut(text.replace(/^throw .*$/m, ""))).toBe(false);
  });

  it("leaves no synchronous copy behind, on either side", () => {
    const mixed = ACCESS.replace("ctx: QueryCtx", "ctx: QueryCtx | ActionCtx");
    const both = `${NOTES}export const act = action({ args: {}, handler: async (ctx) => { await requireUser(ctx); } });\n`;
    const files = { ...APP, "access.ts": mixed, "notes.ts": both };
    const whole = convert(files);
    expect([whole.outputs["access.ts"], whole.outputs["notes.ts"]].map((x) => x!.includes("requireUserSync"))).toEqual([true, true]);
    failing(["access.ts"]);
    expect(convert(files).outputs["notes.ts"]).not.toContain("requireUserSync");
    fails.clear();
    failing(["notes.ts"]);
    const r = convert(files);
    expect(r.outputs["access.ts"]).not.toContain("requireUserSync");
    expect(r.outputs["access.ts"]).toContain("await ctx.auth.getUserIdentity()");
  });

  it("gives what an app gives whose file was never tried: nothing of the first run stays", () => {
    const files = { ...APP, "more.ts": `${SERVER}import { ConvexError } from "convex/values";\nexport const f = query({ args: {}, handler: async (ctx) => { if (!(await ctx.db.query("log").first())) throw new ConvexError({ code: "EMPTY" }); } });\n` };
    failing(["access.ts"]);
    const late = convert(files);
    failing(["access.ts"], "before");
    const early = convert(files);
    fails.clear();
    // (Found by the analysis, before any file is rewritten.)
    const real = (Analysis.prototype as unknown as { visitParams(fn: unknown): void }).visitParams;
    vi.spyOn(Analysis.prototype as unknown as { visitParams(fn: { getSourceFile(): { fileName: string } }): void }, "visitParams").mockImplementation(function (this: Analysis, fn) {
      if (fn.getSourceFile().fileName.endsWith("/access.ts")) throw new RangeError("Maximum call\nstack `size` exceeded");
      real.call(this, fn);
    });
    const analysis = convert(files);
    expect(late.errors.map((e) => e.code)).toEqual(["Empty"]);
    for (const r of [early, analysis]) expect([r.outputs, r.findings, r.errors, r.sync, r.files]).toEqual([late.outputs, late.findings, late.errors, late.sync, late.files]);
  });

  // (A whole conversion for each loop: a part of them in each case.)
  const PARTS = 4;
  it.each(Array.from({ length: PARTS }, (_, i) => i))("is known in every loop over files and functions: one that throws in any of them names it (part %i)", async (part) => {
    const files = {
      "access.ts": `${ACCESS}import { Triggers } from "convex-helpers/server/triggers";
import { customCtx, customMutation, customQuery } from "convex-helpers/server/customFunctions";
import type { DataModel } from "./_generated/dataModel";
const triggers = new Triggers<DataModel>();
triggers.register("notes", async (ctx, change) => { await ctx.db.insert("log", { by: change.id }); });
export const write = customMutation(mutation, customCtx(triggers.wrapDB));
export const read = customQuery(query, { args: {}, input: async (ctx) => ({ ctx: { user: await requireUser(ctx) }, args: {} }) });
`,
      "notes.ts": `${SERVER}import { read, write } from "./access";
export const list = read({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).filter((n) => n.body !== ctx.user) });
export const add = write({ args: { body: v.string() }, handler: async (ctx, a) => { await ctx.db.insert("notes", { body: a.body }); } });
`,
      "plain.ts": PLAIN,
    };
    failing(["access.ts"], "before");
    const out = convert(files);
    fails.clear();
    let calls = 0;
    /** The call of `each` that throws at what is in access.ts. */
    let at = -1;
    let hit = false;
    const made: WeakRef<Analysis>[] = [];
    // (Not a spy: one keeps each thing it is called on, here the whole program of every conversion, 100 MB each.)
    Analysis.prototype.each = function (this: Analysis, all, where, run) {
      if (calls === 0) made.push(new WeakRef(this));
      const mine = calls++ === at;
      each.call(this, all, where as (x: unknown) => ts.Node, (x) => {
        if (mine && where(x as never).getSourceFile().fileName.endsWith("/access.ts")) {
          hit = true;
          throw new RangeError("Maximum call\nstack `size` exceeded");
        }
        run(x as never);
      });
    };
    expect(convert(files).notConverted).toEqual([]);
    const loops = calls;
    const threw: number[] = [];
    const tried: number[] = [];
    for (let i = part; i < loops; i += PARTS) {
      tried.push(i);
      [calls, at, hit] = [0, i, false];
      const r = convert(files);
      if (hit) threw.push(i);
      else expect(r.notConverted).toEqual([]);
      if (hit) expect([r.notConverted, r.outputs, r.findings]).toEqual([out.notConverted, out.outputs, out.findings]);
    }
    // (Every loop has that file, and there are many.)
    expect([threw, loops > 9]).toEqual([tried, true]);
    // Nothing of a conversion stays once it is done, in the codemod or here: a run of these held 4 GB.
    await new Promise((done) => setTimeout(done));
    gc();
    expect(made).toHaveLength(tried.length + 1);
    expect(made.filter((x) => x.deref()).length).toBeLessThanOrEqual(1);
  });

  it("may be a copy of a module outside the folder: the item names the module", () => {
    const files = { "../backend/access.ts": ACCESS.replaceAll("./_generated", "../convex/_generated"), "notes.ts": NOTES.replace("./access", "../backend/access") };
    const src = join(write(files), "convex");
    const run = () => migrateConvex({ src, dryRun: true, leaveOut: true });
    const copy = run().files.find((f) => f.from)!.file;
    failing([copy]);
    const r = run();
    expect(items(r).map((f) => f.file)).toEqual(["../backend/access.ts"]);
    expect([status(r, copy), isLeftOut(r.outputs[copy]!)]).toEqual(["failed", true]);
    expect(r.outputs["notes.ts"]).toContain("await requireUser(ctx)");
  });

  it("is one of several, each with its item", () => {
    failing(["access.ts", "plain.ts"]);
    const r = convert(APP);
    expect(items(r).map((f) => f.file)).toEqual(["access.ts", "plain.ts"]);
    expect(status(r, "schema.ts")).toBe("converted");
  });

  it("may be the schema: every function still converts on its own terms", () => {
    failing(["schema.ts"]);
    const r = convert(APP);
    expect(r.notConverted.map((f) => f.file)).toEqual(["schema.ts"]);
    expect(isLeftOut(r.outputs["schema.ts"]!)).toBe(true);
  });

  it("may register triggers: they are in no file, and a write elsewhere may fire one", () => {
    const files = {
      "fns.ts": `import { Triggers } from "convex-helpers/server/triggers";\nimport { customCtx, customMutation } from "convex-helpers/server/customFunctions";\nimport { mutation as raw } from "./_generated/server";\nimport type { DataModel } from "./_generated/dataModel";\nconst triggers = new Triggers<DataModel>();\ntriggers.register("notes", async (ctx, change) => { await ctx.db.insert("log", { by: change.id }); });\nexport const mutation = customMutation(raw, customCtx(triggers.wrapDB));\n`,
      "notes.ts": `import { v } from "convex/values";\nimport { mutation } from "./fns";\nexport const add = mutation({ args: { body: v.string() }, handler: async (ctx, a) => { await ctx.db.insert("notes", { body: a.body }); } });\n`,
    };
    expect(Object.keys(convert(files).outputs)).toContain("triggers.ts");
    failing(["fns.ts"]);
    const r = convert(files);
    expect([r.triggers, Object.keys(r.outputs).includes("triggers.ts")]).toEqual([[], false]);
    expect(items(r)[0]!.message).toContain("the triggers it registers go in ember/triggers.ts");
    expect(items(r)[0]!.message).toContain("also of those built without `wrapDB`, and of the writes of other triggers unless one is `trigger(fn, { nested: false })`");
    // A builder that is not known makes no query or mutation known: its handler is as it was.
    expect(r.outputs["notes.ts"] ?? files["notes.ts"]).toContain("handler: async (ctx, a) => { await ctx.db.insert");
  });

  it("may register triggers: a builder's `input` that writes is not known to fire none", () => {
    const files = {
      "hooks.ts": `import { Triggers } from "convex-helpers/server/triggers";\nimport type { DataModel } from "./_generated/dataModel";\nexport const triggers = new Triggers<DataModel>();\ntriggers.register("notes", async (ctx, change) => { await ctx.db.insert("log", { by: change.id }); });\n`,
      "fns.ts": `import { customMutation } from "convex-helpers/server/customFunctions";\nimport { mutation as raw } from "./_generated/server";\nexport const mutation = customMutation(raw, { args: {}, input: async (ctx) => { await ctx.db.insert("log", { by: "input" }); return { ctx: {}, args: {} }; } });\n`,
      "notes.ts": `import { v } from "convex/values";\nimport { mutation } from "./fns";\nexport const add = mutation({ args: { body: v.string() }, handler: async (ctx, a) => { await ctx.db.insert("notes", { body: a.body }); } });\n`,
    };
    // `log` has no trigger, and it is known.
    expect(items(convert(files), "custom-builder")).toEqual([]);
    failing(["hooks.ts"]);
    expect(items(convert(files), "custom-builder").map((f) => [f.severity, f.file])).toEqual([["manual", "fns.ts"]]);
  });

  it("may register triggers: one may write to a table through `ctx.db`, so none of it is known to run for no trigger's write", () => {
    const pre = `import { Triggers } from "convex-helpers/server/triggers";\nimport type { DataModel } from "./_generated/dataModel";\n`;
    const files = {
      "hooks.ts": `${pre}export const others = new Triggers<DataModel>();\nothers.register("notes", async (ctx, change) => { await ctx.db.insert("log", { by: change.id }); });\n`,
      "fns.ts": `${pre}export const triggers = new Triggers<DataModel>();\ntriggers.register("notes", async (ctx, change) => { await ctx.innerDb.insert("log", { by: change.id }); });\ntriggers.register("log", async (_ctx, change) => { console.log(change.id); });\n`,
    };
    failing(["hooks.ts"]);
    const r = convert(files);
    expect(items(r, "trigger").filter((f) => f.severity === "manual").map((f) => f.message)).toEqual([expect.stringContaining("and one in the file that was left out may write there through `ctx.db`, which does")]);
    expect(r.outputs["fns.ts"]).not.toContain("nested: false }");
    expect(r.outputs["fns.ts"]).toContain("the trigger on notes is not migrated yet");
    // (Without it, it is known.)
    fails.clear();
    const alone = convert({ "fns.ts": files["fns.ts"] });
    expect(items(alone, "trigger").filter((f) => f.severity === "manual")).toEqual([]);
    expect(alone.outputs["fns.ts"]).toContain("{ nested: false }");
  });

  it("may have a part of Better Auth: ember/auth.config.ts refuses too", () => {
    const files = { "convex.config.ts": CONFIG, "auth.ts": setup(), "http.ts": HTTP, "session.ts": `${SERVER}import { authComponent } from "./auth";\nexport const me = query({ args: {}, handler: async (ctx) => await authComponent.safeGetAuthUser(ctx) });\n// better-auth\n` };
    expect(convert(files).outputs["auth.config.ts"]).not.toContain("void todo(");
    failing(["session.ts"]);
    const r = convert(files);
    expect(r.outputs["auth.config.ts"]).toContain('void todo("what session.ts has of Better Auth, which was not converted"');
    fails.clear();
    failing(["auth.ts"]);
    const none = convert(files);
    expect([isLeftOut(none.outputs["auth.ts"]!), Object.keys(none.outputs).includes("auth.config.ts")]).toEqual([true, false]);
  });

  it("in place: its original stays in its comments, and another run says it again until it is ported", () => {
    failing(["access.ts"]);
    const dir = write(APP);
    const src = join(dir, "convex");
    const first = migrateConvex({ src, inPlace: true, leaveOut: true });
    expect(first.written).toContain(posix(join(src, "access.ts")));
    fails.clear();
    const text = readFileSync(join(src, "access.ts"), "utf8");
    for (const line of ACCESS.split("\n")) expect(text).toContain(line && `// ${line}`);
    const again = migrateConvex({ src, inPlace: true, leaveOut: true });
    expect(again.notConverted).toEqual([{ file: "access.ts", error: "an earlier run failed on it, and it was not ported since" }]);
    expect(items(again)).toHaveLength(1);
    expect(readFileSync(join(src, "access.ts"), "utf8")).toBe(text);
    expect(readFileSync(join(src, "notes.ts"), "utf8")).toContain("await requireUser(ctx)");
  });

  it("is an error that names it when nothing says to leave it out, and when it cannot be", () => {
    failing(["access.ts"]);
    const dir = write(APP);
    expect(() => migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") })).toThrow(`ember migrate convex failed on access.ts: ${ERROR}`);
    expect(existsSync(join(dir, "ember"))).toBe(false);
    // Nothing of one file: the run stops, as it did.
    vi.spyOn(Analysis.prototype, "run").mockImplementation(() => {
      throw new Error("not about a file");
    });
    expect(() => convert(APP)).toThrow(/^not about a file$/);
  });

  it("fails the command, with --check and without", async () => {
    const dir = write(APP);
    const out = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const run = (...more: string[]) => migrateCommand(["convex", "--src", join(dir, "convex"), "--out", join(dir, "ember"), "--dry-run", "--report", join(dir, "r.md"), "--json", join(dir, "r.json"), ...more]);
    expect([await run(), await run("--check")]).toEqual([0, 0]);
    failing(["access.ts"]);
    expect([await run(), await run("--check")]).toEqual([1, 1]);
    expect(out.mock.calls.flat()).toContain(`migrate convex: access.ts was not converted, the codemod failed on it: ${ERROR}`);
    expect(readFileSync(join(dir, "r.md"), "utf8")).toContain("**file-not-converted**");
    expect(readFileSync(join(dir, "r.json"), "utf8")).toContain("access.ts");
  });
});
