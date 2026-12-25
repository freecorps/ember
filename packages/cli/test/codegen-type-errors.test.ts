// The type errors `ember codegen` prints as warnings (#725): looked for once the generated files are written, each module in
// the program that inferred it, and listed where they always were. And what the checker's time depends on: the data model's name.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { formatDiagnostic, TypeOracle } from "../src/codegen/returnTypes.ts";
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

/** An oracle, its programs in the order of the passes, and which of them each module's type errors came from. */
function watched() {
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
      checked.set(basename(sf!.fileName, ".ts"), of);
      return semantic(sf, cancel);
    };
    return r;
  };
  return { oracle, programs, checked };
}

it("a module is checked in the program that inferred it, not in a later pass's", async () => {
  const { oracle, programs, checked } = watched();
  await codegen(project, { oracle });
  expect(programs.length).toBeGreaterThan(1);
  expect([checked.get("alone"), checked.get("leaf")]).toEqual([0, 0]);
  expect(checked.get("caller")).toBe(programs.length - 1);
  // A run with a current api.d.ts has one pass, and the same warnings.
  const again = await codegen(project, { oracle: new TypeOracle() });
  expect(shown(again.warnings)).toEqual(EXPECTED);
});

it("an error whose cause is in another module is told as TypeScript tells it, whichever programs the two were checked in", async () => {
  const far = sampleProject("codegen-type-errors-far");
  try {
    const files: Record<string, string> = {
      // Before and after its cause in the order of the modules, both in the first program.
      a_uses: `import { label, make } from "./b_cause";
import { query } from "./_generated/server";
export const text: string = make();
export const q = query({ handler: (ctx) => ctx.db.query("messages").take(label) });
`,
      b_cause: `import type { QueryCtx } from "./_generated/server";
export const make = () => ({ deep: { s: "x" } });
export const label = "two";
export const first = (ctx: QueryCtx) => ctx.db.query("messages").first();
`,
      c_uses: `import { make } from "./b_cause";
export const n: number = make().deep.s;
`,
      // In the last program, since the api it imports changes; its causes are in the first one and in the api.
      d_uses: `import { internal } from "./_generated/api";
import { query } from "./_generated/server";
import { first, make } from "./b_cause";
export const n: number = make().deep.s;
export const q = query({ handler: (ctx) => ({ id: first(ctx)._id, n: ctx.runQuery(internal.e_leaf.count, {}).n.nope }) });
`,
      e_leaf: `import { internalQuery } from "./_generated/server";
export const count = internalQuery(() => ({ n: 1 }));
`,
      // Two modules that infer from each other: TypeScript says it in both.
      f_cycle: `import { g } from "./g_cycle";
export const f = (n: number) => (n ? g(n - 1) : 1);
`,
      g_cycle: `import { f } from "./f_cycle";
export const g = (n: number) => (n ? f(n - 1) : "x");
`,
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(far.dir, `${name}.ts`), text);
    rmSync(far.generatedDir, { recursive: true, force: true });
    const { oracle, programs, checked } = watched();
    const r = await codegen(far, { oracle, typeErrorsLater: true });
    const told = r.typeErrors!();
    const last = programs.length - 1;
    expect(last).toBeGreaterThan(0);
    expect(Object.keys(files).map((f) => checked.get(f))).toEqual([0, 0, 0, last, 0, 0, 0]);

    const modules = [...new Set(told.map((w) => w.slice(far.dir.length + 1, w.indexOf(":"))))];
    expect(modules).toEqual(["a_uses.ts", "c_uses.ts", "d_uses.ts", "f_cycle.ts", "g_cycle.ts"]);
    // What one new program says of the same files, asked for nothing else.
    const roots = programs[last]!.getRootFileNames().filter((f) => !f.includes("_generated"));
    const alone = ts.createProgram(roots, programs[last]!.getCompilerOptions());
    expect(told).toEqual(roots.flatMap((f) => alone.getSemanticDiagnostics(alone.getSourceFile(f)).map(formatDiagnostic)));
    expect(told.map((w) => w.slice(far.dir.length + 1).split(" ")[0])).toEqual(["a_uses.ts:3:14", "a_uses.ts:4:74", "c_uses.ts:2:14", "d_uses.ts:4:14", "d_uses.ts:5:51", "d_uses.ts:5:112", "f_cycle.ts:2:14", "g_cycle.ts:2:14"]);
  } finally {
    cleanup(far);
  }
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
