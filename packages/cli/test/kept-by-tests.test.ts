// What the helpers of the codemod's tests keep instead of finding it again: the same as when it is found anew.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { tokenAt, within } from "./references-check.ts";
import { transpiled } from "./transpiled.ts";

it("a transpiled text is that of its own source, options and file name, whatever was asked before", () => {
  const sources = ["export const a = (x?: number) => x ?? 1;", "export const a = (x?: number) => x ?? 2;", "export const c = <T>(x: T) => x;"]; // (`<T>` opens an element in a .tsx file.)
  const options: ts.CompilerOptions[] = [
    { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
    { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  ];
  const texts = new Set<string>();
  for (let round = 0; round < 2; round++)
    for (const source of sources)
      for (const compilerOptions of options)
        for (const fileName of [undefined, "a.ts", "a.tsx"]) {
          const js = transpiled(source, compilerOptions, fileName);
          expect(js).toBe(ts.transpileModule(source, { compilerOptions, ...(fileName === undefined ? {} : { fileName }) }).outputText);
          texts.add(js);
        }
  expect(texts.size).toBeGreaterThanOrEqual(6);
});

it("the innermost node at each place of a file is the one that a walk from the top finds", () => {
  const dir = join(import.meta.dirname, "fixtures/convex-app/convex");
  const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".d.ts")).map((f) => join(dir, f));
  let checked = 0;
  for (const f of [...files, join(import.meta.dirname, "references-check.ts")]) {
    const sf = ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.ESNext, true);
    const differ: number[] = [];
    for (let at = 0; at < sf.end; at++, checked++) if (tokenAt(sf, at) !== within(sf, at)) differ.push(at);
    expect(differ, f).toEqual([]);
  }
  expect(checked).toBeGreaterThan(10_000);
});
