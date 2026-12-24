// src/migrate/component-entries.ts is what the `/convex` entries have now, and its script stops at what nobody has looked at.
import ts from "typescript";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { callOf, entriesModule, readEntries } from "../scripts/component-entries.ts";

test("the generated file is up to date with the entries (bun packages/cli/scripts/component-entries.ts)", () => {
  expect(readFileSync(new URL("../src/migrate/component-entries.ts", import.meta.url), "utf8")).toBe(entriesModule(readEntries()));
});

describe("what a function returns", () => {
  const of = (code: string) => {
    const text = `type Run = { runQuery: () => unknown; runMutation: () => unknown };
type Reads = { runQuery: () => unknown };
type Out<Ctx, T> = Ctx extends { db: object } ? T : Promise<T>;
${code}`;
    const file = "/f.ts";
    const host = ts.createCompilerHost({});
    const { getSourceFile, fileExists } = host;
    host.getSourceFile = (f, v) => (f === file ? ts.createSourceFile(f, text, v, true) : getSourceFile(f, v));
    host.fileExists = (f) => f === file || fileExists(f);
    const checker = (() => {
      const program = ts.createProgram([file], { strict: true, target: ts.ScriptTarget.ES2022, types: [] }, host);
      return { c: program.getTypeChecker(), sf: program.getSourceFile(file)! };
    })();
    const f = checker.c.getSymbolsInScope(checker.sf, ts.SymbolFlags.Function).find((s) => s.name === "f")!;
    return callOf(checker.c, checker.c.getTypeOfSymbolAtLocation(f, checker.sf).getCallSignatures(), "f");
  };
  test.each([
    ["declare function f<C extends Run>(ctx: C, n: number): Out<C, string>;", { ctx: 0, writes: true }],
    ["declare function f<C extends Reads>(pool: string, ctx: C): Out<C, string>;", { ctx: 1, writes: false }],
    ["declare function f(ctx: Run & { db?: never }): Promise<string>; declare function f<C extends Run & { db: object }>(ctx: C): string;", { ctx: 0, writes: true }],
    ["declare function f(ctx: Run): Promise<string>;", "promise"],
    ["declare function f(x: unknown): string;", "value"],
    ["declare function f(x: string): string; declare function f(x: number): number;", "value"],
  ])("%s", (code, is) => expect(of(code)).toEqual(is));
  test.each([
    ["declare function f<C extends Run>(ctx: C): C extends { auth: object } ? string : Promise<string>;", /does not ask for a `db`/],
    ["declare function f<C extends Run>(ctx: C): C extends { db: object } ? Promise<string> : Promise<string>;", /does not ask for a `db`/],
    ["declare function f(x: string): string; declare function f(x: number): Promise<number>;", /overloads differ|no value with a `db`/],
    ["declare function f(ctx: Run & { db: object }): Promise<string>; declare function f(ctx: Run & { db?: never }): string;", /no value with a `db`/],
  ])("stops at %s", (code, why) => expect(() => of(code)).toThrow(why));
});
