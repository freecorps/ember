// What codegen prints for members whose key is a symbol, and for a built-in type behind an alias (#859): the checker names a
// symbol key with a number it counts up as it works, so an edit anywhere used to change api.d.ts.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fromJSONValue, toJSONValue } from "@freecorps/ember-values";
import ts from "typescript";
import { afterAll, beforeAll, expect, it } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { formatDiagnostic } from "../src/codegen/returnTypes.ts";
import type { Project } from "../src/config.ts";
import { cleanup, sampleProject } from "./helpers.ts";

let project: Project;

beforeAll(() => {
  project = sampleProject("codegen-symbol-keys");
  writeFileSync(
    join(project.dir, "tagged.ts"),
    `import { query } from "./_generated/server";

declare const brand: unique symbol;
type Bytes = Uint8Array<ArrayBuffer>;
export type Digest = Uint8Array<ArrayBuffer>;
type Slug = string & { readonly [brand]: "slug" };

export const bytes = query((): { hash: Bytes; plain: Uint8Array<ArrayBuffer>; list: Bytes[] } => ({ hash: new Uint8Array(1), plain: new Uint8Array(2), list: [] }));
export const digest = query((): Digest => new Uint8Array(1));
export const wellKnown = query((): { n: number; [Symbol.toStringTag]: string; [Symbol.iterator]?: number | string } => ({ n: 1, [Symbol.toStringTag]: "x" }));
export const slug = query((): { slug: Slug; only: { [brand]: 1 } } => ({ slug: "a" as Slug, only: { [Symbol() as typeof brand]: 1 } }));
export const open = query((): { n: number; [key: symbol]: unknown } => ({ n: 1 }));
`,
  );
});
afterAll(() => cleanup(project));

async function generate(): Promise<string> {
  rmSync(project.generatedDir, { recursive: true, force: true });
  await codegen(project);
  return readFileSync(join(project.generatedDir, "api.d.ts"), "utf8") + readFileSync(join(project.generatedDir, "types.d.ts"), "utf8");
}

/** The type errors of `text`, a client's file next to ember/, the generated files included. */
function errorsOf(text: string): string[] {
  const file = join(project.root, "client.ts");
  writeFileSync(file, text);
  const program = ts.createProgram([file], {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    customConditions: ["@freecorps/ember-source"],
    types: [],
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  });
  const generated = program.getSourceFiles().filter((f) => f.fileName.startsWith(project.generatedDir));
  expect(generated.length).toBeGreaterThan(1);
  return [program.getSourceFile(file)!, ...generated].flatMap((f) => [...program.getSyntacticDiagnostics(f), ...program.getSemanticDiagnostics(f)]).map(formatDiagnostic);
}

it("an unrelated line leaves the generated types as they are", async () => {
  const before = await generate();
  // Before tagged.ts in the order of the modules, with symbols of its own.
  writeFileSync(join(project.dir, "aside.ts"), "export const aside = (m: Map<string, number>, d: Date, i: Iterator<string>) => [m[Symbol.toStringTag], m[Symbol.iterator], d[Symbol.toPrimitive], i.next()];\n");
  expect(await generate()).toBe(before);
  expect(before).not.toContain("__@");
});

it("bytes are bytes for the client, and no member is there that the wire does not carry", async () => {
  await generate();
  const client = `import type { FunctionReturnType } from "@freecorps/ember-server";
import { api } from "./ember/_generated/api";
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};
type Of<F extends keyof typeof api.tagged> = FunctionReturnType<(typeof api.tagged)[F]>;
assert<Equal<Of<"bytes">, { hash: Uint8Array<ArrayBuffer>; plain: Uint8Array<ArrayBuffer>; list: Uint8Array<ArrayBuffer>[] }>>();
assert<Equal<Of<"digest">, Uint8Array<ArrayBuffer>>>();
assert<Equal<Of<"wellKnown">, { n: number }>>();
assert<Equal<Of<"slug">, { slug: string & {}; only: {} }>>();
assert<Equal<Of<"open">, { n: number }>>();
`;
  expect(errorsOf(client)).toEqual([]);
  // The wire itself: why a symbol's member is left out, and bytes are named.
  const sent = { n: 1, hash: new Uint8Array([1, 2]), [Symbol.toStringTag]: "x" };
  const got = fromJSONValue(JSON.parse(JSON.stringify(toJSONValue(sent)))) as object;
  expect(Reflect.ownKeys(got)).toEqual(["n", "hash"]);
  expect((got as typeof sent).hash).toEqual(new Uint8Array([1, 2]));
});
