// An app of the tests of `ember migrate convex`, run twice, for someone signed in and for nobody: as it was written, under
// the real `convex` and `convex-helpers` (convex-oracle.ts), and converted, in Ember's engine.
import { mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { anyApi, type GenericShards, type GenericTables, type SchemaDefinition, type TriggersDefinition } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { afterAll, expect } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { loadProject } from "../src/config.ts";
import { migrateConvex } from "../src/migrate/index.ts";
import { CLAIMS, convexGenerated, NAMELESS, oracle } from "./convex-oracle.ts";
import { TMP } from "./helpers.ts";
import { analysisOf, missedIn } from "./references-check.ts";

export const root = join(TMP, `migrate-app-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

export const HEAD = `import { customAction, customCtx, customCtxAndArgs, customMutation, customQuery } from "convex-helpers/server/customFunctions";
import { SessionIdArg } from "convex-helpers/server/sessions";
import { Triggers } from "convex-helpers/server/triggers";
import { v } from "convex/values";
import type { Auth } from "convex/server";
import { secured } from "guards";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import { action, internalQuery, mutation, query } from "./_generated/server";
`;
/** Packages the codemod does not convert. `secured(ctx)`: convex-helpers' own row-level security, asynchronous. */
const PACKAGES: Record<string, string> = {
  "guards/index.js": `import { wrapDatabaseReader } from "convex-helpers/server/rowLevelSecurity";
export const secured = (ctx) => wrapDatabaseReader(ctx, ctx.db, { docs: { read: async (c) => (await c.auth.getUserIdentity()) !== null } });
export const keep = (x) => x;\n`,
  "guards/index.d.ts": "export declare function secured<C extends { db: unknown }>(ctx: C): C[\"db\"];\nexport declare function keep(x: unknown): any;\n",
  // `allows` is given texts; what `open` gives has the ctx, and nothing it is called with says so.
  "rules/index.js": `export const allows = (roles, what) => roles.includes(what);
export const open = (ctx) => ({ put(by) { void ctx.db.insert("audit", { by }); } });\n`,
  "rules/index.d.ts": "export declare function allows(roles: string[], what: string): boolean;\nexport declare function open(ctx: unknown): { put(by: string): void };\n",
  // An object that a package has, and changes.
  "tally/index.js": "let n = 0;\nexport const tally = { get: () => n, set(x) { n = x; } };\n",
  "tally/index.d.ts": "export declare const tally: { get(): number; set(x: number): void };\n",
  // A validator that is not one of Ember's (zod is not installed here).
  "zod/index.js": "export const z = { string: () => ({ _def: {}, parse: (x) => x }) };\n",
};
const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ docs: defineTable({ body: v.string() }), audit: defineTable({ by: v.string() }) });
`;

/** The functions that got a synchronous copy, and of which an item says that none can be made: `file: name`. */
export const copiedAndNot = (findings: App["r"]["findings"]): string[] => {
  const said = (code: string, what: RegExp) => findings.filter((f) => f.code === code && what.test(f.message)).map((f) => `${f.file}: ${f.message.split(" takes ")[0]}`);
  const copied = said("sync-twin", / takes /);
  return said("mixed-ctx", / takes .*(no synchronous copy can be made|a synchronous copy .* would still be async)/).filter((x) => copied.includes(x));
};

/** Converts an app of one module of functions, `b.ts` (and others it imports). */
export function convert(name: string, b: string, files: Record<string, string> = {}) {
  const dir = join(root, name);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write("convex/schema.ts", SCHEMA);
  write("convex/b.ts", b);
  for (const [path, text] of Object.entries(files)) write(`convex/${path}`, text);
  write("ember.json", JSON.stringify({ project: "builders", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
  for (const [path, text] of Object.entries(PACKAGES)) write(`node_modules/${path}`, text);
  for (const p of ["guards", "rules", "tally", "zod"]) write(`node_modules/${p}/package.json`, JSON.stringify({ name: p, version: "0.0.0", type: "module", main: "index.js", ...(p !== "zod" ? { types: "index.d.ts" } : {}) }));
  // (`../shared/...`: a package of the same repository, by a workspace link.)
  for (const at of Object.keys(files)) {
    const own = /^\.\.\/([\w-]+)\/package\.json$/.exec(at)?.[1];
    if (!own) continue;
    mkdirSync(join(dir, "node_modules/@acme"), { recursive: true });
    symlinkSync(join(dir, own), join(dir, "node_modules/@acme", own), "dir");
  }
  convexGenerated(dir);
  // The index of who calls what misses nothing that TypeScript's own finds, in any app here.
  const { r, a } = analysisOf(() => migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") }));
  expect(missedIn(join(dir, "convex"), a).missed, `${name}: references the index misses`).toEqual([]);
  expect(copiedAndNot(r.findings), `${name}: a copy, and an item that there is none`).toEqual([]);
  return { r, dir, b };
}
/** Runs codegen on a converted app, and loads it. */
export async function start({ r, dir, b }: ReturnType<typeof convert>) {
  const gen = await codegen(loadProject(dir));
  const load = async (f: string) => (await import(pathToFileURL(join(dir, "ember", f)).href)) as Record<string, unknown>;
  const triggers = r.files.some((f) => f.file === "triggers.ts") ? ((await load("triggers.ts")).default as TriggersDefinition) : undefined;
  const b2 = await load("b.ts");
  const t = emberTest({ schema: (await load("schema.ts")).default as SchemaDefinition<GenericTables, GenericShards>, modules: { b: b2 }, ...(triggers ? { triggers } : {}) });
  /** Whether a function is of a builder that refuses. */
  const refuses = (fn: string) => typeof (b2[fn] as { notMigrated?: string } | undefined)?.notMigrated === "string";
  return { r, gen, t, dir, refuses, text: readFileSync(join(dir, "ember", "b.ts"), "utf8"), lines: b.split("\n") };
}
export type App = Awaited<ReturnType<typeof start>>;
/** Both. (Of some apps only what the codemod says is asked: they do not run.) */
export async function app(name: string, b: string, files: Record<string, string> = {}, onlyConverted?: unknown): Promise<App> {
  const converted = convert(name, b, files);
  return onlyConverted ? ({ r: converted.r } as never) : start(converted);
}
export type Outcome = { value: unknown } | { error: string };
export const REFUSED: Outcome = { error: "refused" };
/** What the codemod wrote to refuse a call: a builder's `notMigrated`, a trigger's `throw`. */
const refusal = (code: string | undefined, message: string): boolean =>
  (code === "InvalidFunction" && message.includes("is not migrated yet")) || /^the trigger on [\w ]+ is not migrated yet: /.test(message);
/** `ofRefused`: the function is of a builder that refuses, so its arguments may be refused before the call is. */
export const outcome = async (run: () => Promise<unknown>, ofRefused = false): Promise<Outcome> => {
  try {
    return { value: JSON.parse(JSON.stringify((await run()) ?? null, (k, x: unknown) => (k === "_id" || k === "_creationTime" ? undefined : x))) as unknown };
  } catch (e) {
    const { message, code } = e as Error & { code?: string };
    return refusal(code, message) || (ofRefused && code === "ValidationError") ? REFUSED : { error: /denied|missing/.exec(message)?.[0] ?? `threw: ${message}` };
  }
};

/** What a call left in the tables. */
export type Rows = { docs: Array<{ body: string }>; audit: Array<{ by: string }> };
export interface Call {
  fn: string;
  kind: "query" | "mutation" | "action";
  args?: Record<string, unknown>;
}
/** Makes each call on the original and on the converted app, as nobody and as ana: what each answered, and wrote. */
export async function compare(a: App, calls: readonly Call[], subjects: ReadonlyArray<string | undefined> = [undefined, "ana"]) {
  const original = await oracle(a.dir);
  const strip = (rows: Record<string, Array<Record<string, unknown>>>) => Object.fromEntries(Object.entries(rows).map(([t, xs]) => [t, xs.map(({ _id, _creationTime, ...x }) => x)]));
  const out: Record<string, { original: Outcome[]; converted: Outcome[]; wrote?: { want: Rows; have: Rows } }> = {};
  for (const c of calls) {
    const got = (out[c.fn] = { original: [] as Outcome[], converted: [] as Outcome[] }) as (typeof out)[string];
    for (const subject of subjects) {
      const was = original.reset();
      // (As ana: a trigger may check who writes.)
      const id = await a.t.withIdentity({ subject: "ana" }).run((ctx) => {
        const empty = (table: string) => (ctx.db.query(table as never).collect() as Array<{ _id: never }>).forEach((row) => ctx.db.delete(row._id));
        empty("docs");
        const made = ctx.db.insert("docs" as never, { body: "secret" } as never);
        empty("audit");
        return made;
      });
      const as = subject ? a.t.withIdentity({ subject, issuer: "https://test", claims: subject === NAMELESS ? { ...CLAIMS, name: null } : CLAIMS }) : a.t;
      got.original.push(await outcome(() => original.call(c.fn, { id: was, ...structuredClone(c.args) }, subject)));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const converted = await outcome(() => (as[c.kind] as (f: unknown, args: unknown) => Promise<unknown>)((anyApi as any).b[c.fn], { id, ...structuredClone(c.args) }), a.refuses(c.fn));
      // (The arguments a customization declares elsewhere are not the refused builder's: a call with them fails on them.)
      const refused = converted === REFUSED;
      got.converted.push(refused ? REFUSED : converted);
      if (refused || c.kind !== "mutation") continue;
      const rows = await a.t.run((ctx) => Object.fromEntries(["docs", "audit"].map((table) => [table, ctx.db.query(table as never).collect()])));
      const [want, have] = [strip(original.rows() as never), strip(rows as never)];
      if (JSON.stringify(want) !== JSON.stringify(have)) got.wrote = { want, have } as never;
    }
  }
  return out;
}
/** The converted text of a file of the app; of one the codemod had nothing to change in, its own (`was`). A file it left out fails. */
export const textOf = (r: App["r"], file: string, was: string): string => {
  const status = r.files.find((f) => f.file === file)?.status;
  expect(status, `${file} is among the files`).toMatch(/^(converted|copied|unchanged)$/);
  return r.outputs[file] ?? was;
};
/** The calls whose answer, or writes, are neither the original's nor a refusal. */
export const holes = (out: Awaited<ReturnType<typeof compare>>) =>
  Object.fromEntries(Object.entries(out).filter(([, x]) => x.wrote || x.converted.some((c, i) => c !== REFUSED && JSON.stringify(c) !== JSON.stringify(x.original[i]))));

/**
 * A handler that awaits a call the codemod does not know to be synchronous stays async, with an item: it runs for nobody.
 * (Nor when a check that did convert is given a Promise by it: that refuses before.)
 */
export const answered = async (a: App, calls: readonly Call[], subjects?: ReadonlyArray<string | undefined>) => {
  const out = await compare(a, calls, subjects);
  for (const [fn, x] of Object.entries(out))
    if (x.converted.every((c) => "error" in c && /returned a Promise: \w+ handlers must be synchronous|syncValues?\(\) was given a Promise in/.test(c.error)) && a.r.findings.some((f) => f.code === "async-handler" && f.message.includes(` ${fn} stays async`))) {
      x.converted = x.converted.map(() => REFUSED);
      delete x.wrote;
    }
  return out;
};
