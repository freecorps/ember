// The type errors `ember codegen` prints as warnings (#725): looked for once the generated files are written, each module in
// the program that inferred it, and listed where they always were. And what the checker's time depends on: the data model's name.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { TypeOracle } from "../src/codegen/returnTypes.ts";
import type { Project } from "../src/config.ts";
import { cleanup, sampleProject } from "./helpers.ts";

let project: Project;
const module = (name: string, text: string) => writeFileSync(join(project.dir, `${name}.ts`), text);

beforeAll(() => {
  project = sampleProject("codegen-type-errors");
  // Imports no generated api: the first pass has its types for good.
  module("alone", `import { query } from "./_generated/server";
export const wrong: number = "alone";
export const rows = query({ handler: (ctx) => ctx.db.query("messages").take("two") });
export const loose = query({ handler: () => JSON.parse("1") });
`);
  module("leaf", `import { internalQuery } from "./_generated/server";
export const count = internalQuery(() => ({ n: 1 }));
`);
  // Its types settle with leaf's: `n` is unknown to the first pass, and only then is the last line right and the one before it wrong.
  module("caller", `import { internal } from "./_generated/api";
import { query } from "./_generated/server";
export const text = query({ handler: (ctx): string => ctx.runQuery(internal.leaf.count, {}).n });
export const twice = query({ handler: (ctx) => ctx.runQuery(internal.leaf.count, {}).n * 2 });
`);
});
beforeEach(() => rmSync(project.generatedDir, { recursive: true, force: true }));
afterAll(() => cleanup(project));

const shown = (warnings: string[]) => warnings.map((w) => w.replace(project.dir, ""));
const EXPECTED = [
  "/alone.ts:2:14 Type 'string' is not assignable to type 'number'.",
  "/alone.ts:3:77 Argument of type 'string' is not assignable to parameter of type 'number'.",
  "/caller.ts:3:55 Type 'number' is not assignable to type 'string'.",
  expect.stringMatching(/^alone:loose: return type is `any`/),
];

it("the files are written before the type errors are looked for, which keep their place among the warnings", async () => {
  const oracle = new TypeOracle();
  const find = oracle.diagnostics.bind(oracle);
  let api: string | undefined;
  oracle.diagnostics = () => {
    const file = join(project.generatedDir, "api.d.ts");
    api = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    return find();
  };
  const r = await codegen(project, { oracle });
  expect(shown(r.warnings)).toEqual(EXPECTED);
  expect(r.typeErrors).toBeUndefined();
  expect(api).toBeDefined();
  expect(api).toBe(readFileSync(join(project.generatedDir, "api.d.ts"), "utf8"));
});

it("a caller that asks for them later gets the others at once, and these when it asks", async () => {
  const r = await codegen(project, { typeErrorsLater: true });
  expect(shown(r.warnings)).toEqual(EXPECTED.slice(3));
  expect(shown(r.typeErrors!())).toEqual(EXPECTED.slice(0, 3));
});

it("a module is checked in the program that inferred it, not in a later pass's", async () => {
  const oracle = new TypeOracle();
  const programs: ts.Program[] = [];
  const checked = new Map<string, number>();
  const infer = oracle.infer.bind(oracle);
  oracle.infer = (o) => {
    const r = infer(o);
    const program = (oracle as unknown as { builder: ts.SemanticDiagnosticsBuilderProgram }).builder.getProgram();
    const of = programs.push(program) - 1;
    const semantic = program.getSemanticDiagnostics;
    program.getSemanticDiagnostics = (sf, cancel) => {
      checked.set(basename(sf!.fileName), of);
      return semantic(sf, cancel);
    };
    return r;
  };
  await codegen(project, { oracle });
  expect(programs.length).toBeGreaterThan(1);
  expect(checked.get("alone.ts")).toBe(0);
  expect(checked.get("leaf.ts")).toBe(0);
  expect(checked.get("caller.ts")).toBe(programs.length - 1);
  // A run with a current api.d.ts has one pass, and the same warnings.
  programs.length = 0;
  const again = await codegen(project, { oracle: new TypeOracle() });
  expect(shown(again.warnings)).toEqual(EXPECTED);
});

it("the data model keeps its name in a handler's ctx: without it the checker walks every table for each function", async () => {
  const oracle = new TypeOracle();
  await codegen(project, { oracle });
  const program = (oracle as unknown as { builder: ts.SemanticDiagnosticsBuilderProgram }).builder.getProgram();
  const checker = program.getTypeChecker();
  const ctxOf = (n: ts.Node): ts.Type | undefined => (ts.isParameter(n) && n.name.getText() === "ctx" ? checker.getTypeAtLocation(n) : ts.forEachChild(n, ctxOf));
  const ctx = ctxOf(program.getSourceFile(join(project.dir, "alone.ts"))!)!;
  expect(checker.typeToString(ctx)).toBe("QueryCtx<DataModel, Claims> & FailCtx<readonly []>");
  const model = checker.getTypeArguments((ctx as ts.IntersectionType).types[0] as ts.TypeReference)[0]!;
  // (With type arguments it would be a generic alias's, which the checker looks into.)
  expect([model.aliasSymbol?.getName(), model.aliasTypeArguments]).toEqual(["DataModel", undefined]);
});
