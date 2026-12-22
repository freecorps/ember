// TypeScript itself crashing while codegen asks it for a type (#245): on the reference app TypeScript 5.9 throws `Debug
// Failure. No error for last overload signature` from `getTypeAtLocation`. One such call must cost that one function its
// type, with a warning that names it: never the whole codegen, never another function's type, never an ordinary error.
//
// The crash is TypeScript's own (`ts.Debug.fail`), raised by a checker that behaves as one does after it: what it was
// resolving stays half resolved, so every later question to that checker is answered `any`.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type TS from "typescript";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { codegen, type CodegenResult } from "../src/codegen/index.ts";
import { isTypeScriptCrash, TypeOracle } from "../src/codegen/returnTypes.ts";
import { cleanup, sampleProject } from "./helpers.ts";

const rig = vi.hoisted(() => ({ on: (_question: string, _text: string): "crash" | "bug" | undefined => undefined, off: false }));

vi.mock("typescript", async (importOriginal) => {
  const ts = (await importOriginal<{ default: typeof TS }>()).default;
  const fail = (what: "crash" | "bug") => {
    if (what === "bug") throw new TypeError("a bug of codegen's own");
    return (ts as unknown as { Debug: { fail(m: string): never } }).Debug.fail("No error for last overload signature");
  };
  const createBuilder: typeof ts.createSemanticDiagnosticsBuilderProgram = (...args: unknown[]) => {
    const builder = (ts.createSemanticDiagnosticsBuilderProgram as (...a: unknown[]) => TS.SemanticDiagnosticsBuilderProgram)(...args);
    const program = builder.getProgram();
    const checker = program.getTypeChecker();
    let broken = false;
    const wrap = <A extends unknown[], R>(question: string, f: (...a: A) => R, textOf: (...a: A) => string, spoiled: () => R) => (...a: A): R => {
      const what = rig.off ? undefined : rig.on(question, textOf(...a));
      if (what) {
        broken = true;
        return fail(what);
      }
      return broken ? spoiled() : f(...a);
    };
    checker.getTypeAtLocation = wrap("type", checker.getTypeAtLocation, (n) => n.getText(), () => checker.getAnyType());
    checker.getTypeOfSymbolAtLocation = wrap("symbol", checker.getTypeOfSymbolAtLocation, (s) => s.getName(), () => checker.getAnyType());
    const diagnostics = program.getSemanticDiagnostics.bind(program);
    const crashedOn = new Set<string>();
    program.getSemanticDiagnostics = (sf, token) => {
      const name = sf?.fileName ?? "";
      if (!rig.off && !crashedOn.has(name) && rig.on("check", name) === "crash") {
        crashedOn.add(name);
        fail("crash");
      }
      return diagnostics(sf, token);
    };
    return builder;
  };
  return { default: new Proxy(ts, { get: (t, p) => (p === "createSemanticDiagnosticsBuilderProgram" ? createBuilder : Reflect.get(t, p)) }) };
});

const MODULE = `import { defineErrors, v } from "@freecorps/ember-server";
import { query } from "./_generated/server";

export const errors = defineErrors({ Gone: { message: "gone" } });
const twice = (n: number) => n * 2;

export const before = query({ handler: () => ({ n: twice(1) }) });
export const bad = query({
  handler: () => {
    if (twice(2) > 9) throw errors.Gone();
    return { label: String(twice(3)) };
  },
});
export const after = query({ handler: () => [twice(4)] });
export const typed = query({ returns: v.string(), handler: () => "x" });
`;

const project = sampleProject("tscrash");
beforeEach(() => {
  writeFileSync(join(project.dir, "jobs.ts"), MODULE);
  rig.on = () => undefined;
});
afterAll(() => cleanup(project));

const api = () => readFileSync(join(project.generatedDir, "api.d.ts"), "utf8");
const ours = (r: CodegenResult) => r.warnings.filter((w) => w.includes("jobs"));

describe("TypeScript crashes on a function", () => {
  it("while its errors are read: a warning that names it; its type, the other functions' and their errors are as without the crash", async () => {
    const clean = await codegen(project);
    expect(ours(clean)).toEqual([]);
    const cleanApi = api();
    rig.on = (q, text) => (q === "type" && text === "twice(2)" ? "crash" : undefined);
    const r = await codegen(project);
    expect(ours(r)).toEqual([
      "jobs:bad: TypeScript itself crashed while its errors were inferred (Debug Failure. No error for last overload signature) (ember/jobs.ts:8): only those it declares are listed; declare them with `errors: [...]`",
    ]);
    // Only the lost error: `Gone` was inferred from the handler.
    expect(cleanApi).toMatch(/\}, [^\n]*Gone[^\n]*>;/);
    expect(api()).toBe(cleanApi.replace(/^.*@throws \{Gone\}.*\n/m, "").replace(/\}, [^\n]*Gone[^\n]*>;/, "}, never>;"));
    expect(r.manifest.functions.find((f) => f.name === "jobs:bad")!.errors ?? null).toBeNull();
    expect(clean.manifest.functions.find((f) => f.name === "jobs:bad")!.errors).toEqual(["Gone"]);
  });

  it("while its return type is read: that type is `unknown`, the next functions' are not the broken checker's `any`", async () => {
    rig.on = (q, text) => (q === "symbol" && text === "bad" ? "crash" : undefined);
    const r = await codegen(project);
    expect(ours(r)).toEqual([
      "jobs:bad: TypeScript itself crashed on its return type (Debug Failure. No error for last overload signature) (ember/jobs.ts:8): it is `unknown` in the generated types; add a `returns:` validator",
    ]);
    const jobs = api();
    expect(jobs).toMatch(/after: Query<[^\n]*number\[\]/);
    expect(jobs).toMatch(/before: Query<[\s\S]{0,40}n: number/);
    expect(jobs).toMatch(/bad: Query<[^\n]*unknown/);
    // Its errors are still inferred.
    expect(r.manifest.functions.find((f) => f.name === "jobs:bad")!.errors).toEqual(["Gone"]);
  });

  it("in several functions: one warning each", async () => {
    rig.on = (q, text) => (q === "symbol" && (text === "bad" || text === "after") ? "crash" : undefined);
    const r = await codegen(project);
    expect(ours(r).map((w) => w.split(" ")[0])).toEqual(["jobs:after:", "jobs:bad:"]);
    expect(api()).toMatch(/before: Query<[\s\S]{0,40}n: number/);
  });

  it("strict: it is an error, as every function without a type is", async () => {
    rig.on = (q, text) => (q === "symbol" && text === "bad" ? "crash" : undefined);
    const r = await codegen(project, { strict: true });
    expect(r.errors.filter((e) => e.startsWith("jobs:bad: TypeScript itself crashed on its return type"))).toHaveLength(1);
  });

  it("while a file is checked: a warning that names it, and the file's ordinary type errors", async () => {
    writeFileSync(join(project.dir, "jobs.ts"), `${MODULE}export const wrong: string = twice(5);\n`);
    rig.on = (q, text) => (q === "check" && text.endsWith("jobs.ts") ? "crash" : undefined);
    const r = await codegen(project);
    expect(ours(r)).toEqual([
      expect.stringMatching(/ember\/jobs\.ts: TypeScript itself crashed while checking this file \(Debug Failure\. No error for last overload signature\)/),
      expect.stringMatching(/ember\/jobs\.ts:\d+:14 Type 'number' is not assignable to type 'string'/),
    ]);
  });

  it("ember dev: the warning stays while nothing changes, and goes when TypeScript answers again", async () => {
    const oracle = new TypeOracle();
    rig.on = (q, text) => (q === "symbol" && text === "bad" ? "crash" : undefined);
    expect(ours(await codegen(project, { oracle }))).toHaveLength(1);
    expect(ours(await codegen(project, { oracle }))).toHaveLength(1);
    rig.on = () => undefined;
    writeFileSync(join(project.dir, "jobs.ts"), `${MODULE}// edited\n`);
    expect(ours(await codegen(project, { oracle }))).toEqual([]);
    expect(api()).toMatch(/bad: Query<[\s\S]{0,40}label: string/);
  });

  it("an exception that is not TypeScript's is not turned into a warning", async () => {
    rig.on = (q, text) => (q === "symbol" && text === "bad" ? "bug" : undefined);
    await expect(codegen(project)).rejects.toThrow("a bug of codegen's own");
  });
});

describe("isTypeScriptCrash", () => {
  it("the compiler's assertions, and exceptions raised in its files", () => {
    expect(isTypeScriptCrash(new Error("Debug Failure. x"))).toBe(true);
    const at = (file: string) => Object.assign(new RangeError("Maximum call stack size exceeded"), { stack: `RangeError: Maximum call stack size exceeded\n    at checkExpression (${file}:1:1)\n    at ask (/app/cli/returnTypes.ts:2:2)` });
    expect(isTypeScriptCrash(at("/app/node_modules/typescript/lib/typescript.js"))).toBe(true);
    expect(isTypeScriptCrash(at("/app/cli/returnTypes.ts"))).toBe(false);
    expect(isTypeScriptCrash("Debug Failure")).toBe(false);
  });
});
