// The ways a `ctx` with what a builder kept gets to code that asks it for that (trigger-writes.ts, `strayUse`; states.ts, `readsOf`):
// how it gets there, how the key is read, and where the code lies, each a list, so that a new way in is a new row. The app
// does the same as in Convex, or the builder refuses, and which of the two is written down. (One by one: migrate-states-held.test.ts.)
import { describe, expect, it } from "vitest";
import { BOXES, boxes, convertsHere, used, type Files } from "./migrate-states-app.ts";

/** What asks: `put`, given a `Maybe`. */
const READS: Record<string, string> = {
  "read of a `ctx`": `(ctx: MutationCtx & { touched?: Set<string> }): void => { ctx.touched?.add("x"); }`,
  "any member": `(m: any): void => { m.touched?.add("x"); }`,
  "typed member": `(m: { touched?: Set<string> }): void => { m.touched?.add("x"); }`,
  "member of another type": `(m: { touched?: { add(by: string): unknown } }): void => { m.touched?.add("x"); }`,
  "parameter pattern": `({ touched }: { touched?: Set<string> }): void => { touched?.add("x"); }`,
  "constant pattern": `(m: { touched?: Set<string> }): void => { const { touched } = m; touched?.add("x"); }`,
  "renamed pattern": `(m: any): void => { const { touched: t = new Set<string>() } = m; t.add("x"); }`,
  "rest": `(m: { touched?: Set<string> }): void => { const { ...rest } = m; rest.touched?.add("x"); }`,
  "parameter rest": `({ ...rest }: { touched?: Set<string> }): void => { rest.touched?.add("x"); }`,
  "nested rest": `(m: any): void => { const { o: { ...rest } } = { o: m }; rest.touched?.add("x"); }`,
  "pattern in for...of": `(m: { touched?: Set<string> }): void => { for (const { touched } of [m]) touched?.add("x"); }`,
  "rest in for...of": `(m: { touched?: Set<string> }): void => { for (const { ...rest } of [m]) rest.touched?.add("x"); }`,
  "assigned pattern": `(m: any): void => { let touched: any; ({ touched } = m); touched?.add("x"); }`,
  "element": `(m: { touched?: Set<string> }): void => { m["touched"]?.add("x"); }`,
  "element by a name": `(m: any): void => { m[["tou", "ched"].join("")]?.add("x"); }`,
  "rest by a name": `({ ...rest }: any): void => { rest[["tou", "ched"].join("")]?.add("x"); }`,
};
/** How `put` gets it: a statement, and what it is given. */
const WAYS: Record<string, readonly [before: string, given: string]> = {
  "itself": ["", "ctx"],
  "typed name": ["const c: Maybe = ctx;", "c"],
  "copy": ["const c: Maybe = { ...ctx };", "c"],
  "either": ["const c: Maybe = count ? {} : ctx;", "c"],
  "typed list": ["const all: Maybe[] = [ctx];", "all[0]!"],
  "member": ["const o: { c: Maybe } = { c: ctx };", "o.c"],
  "generic identity": ["const same = <T,>(x: T): T => x;", "same(ctx)"],
  "rest": ["const { db, ...c } = ctx;", "c"],
  "assigned": ["let c: Maybe = {}; c = ctx;", "c"],
  "async function": ["const load = async (x: Maybe) => x; const c = await load(ctx);", "c"],
};
const PLACES: Record<string, (put: string, way: readonly [string, string]) => readonly [source: string, files: Files, imports: string]> = {
  "same file": (put, [before, given]) => [used(`${before} put(${given});`, `const put = ${put};`), {}, ""],
  "converted file": (put, [before, given]) => [used(`${before} put(${given});`), { "notes.ts": `import type { MutationCtx } from "./_generated/server";\nexport const put = ${put};\n` }, `import { put } from "./notes";\n`],
  "file outside the folder": (put, [before, given]) => [used(`${before} put(${given});`), { "../shared/notes.ts": `type MutationCtx = { db: any };\nexport const put = ${put};\n` }, `import { put } from "../shared/notes";\n`],
  "package that calls it": (put, [before, given]) => [used(`${before} run({ ctx: ${given}, fn: put });`, `const put = ${put};`), BOXES, boxes("run")],
};
/** Those that convert: the read is one of a `ctx`, by its type or as each call gives one, in a file that is converted, and becomes one of the state. */
const SAME: readonly string[] = ["same file", "converted file"].flatMap((where) => [
  ...Object.keys(WAYS).map((by) => `read of a \`ctx\`, ${by}, ${where}`),
  ...["any member, itself", "typed member, itself", "member of another type, itself", "typed member, typed name"].map((x) => `${x}, ${where}`),
]);

describe("a way in", () => {
  // Every read in every place, and every way in every place, with a read that no type and one that a type names.
  const rows = new Map<string, readonly [string, Files, string]>();
  // (`as any`: a `Maybe` is no `ctx` by its type, and the app must be right by its types as it is written.)
  for (const [where, place] of Object.entries(PLACES)) {
    for (const [read, put] of Object.entries(READS)) rows.set(`${read}, itself, ${where}`, place(put, WAYS["itself"]!));
    for (const [by, way] of Object.entries(WAYS)) for (const read of ["read of a `ctx`", "typed member", "element by a name"]) rows.set(`${read}, ${by}, ${where}`, place(READS[read]!, read === "read of a `ctx`" ? [way[0], `${way[1]} as any`] : way));
  }
  it.each([...rows])("%s", async (name, [source, files, imports]) => void expect(await convertsHere(source, files, imports)).toBe(SAME.includes(name)), 60_000);
});
