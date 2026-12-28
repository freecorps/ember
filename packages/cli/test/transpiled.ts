// `ts.transpileModule`, which answers by nothing but the text and the options, once for each: the oracles load the same module anew
// (its own state is not to be shared) for every row of a table of cases.
import ts from "typescript";

const known = new Map<string, string>();

export function transpiled(source: string, compilerOptions: ts.CompilerOptions, fileName?: string): string {
  const key = JSON.stringify([source, compilerOptions, fileName]);
  let js = known.get(key);
  if (js === undefined) known.set(key, (js = ts.transpileModule(source, { compilerOptions, ...(fileName === undefined ? {} : { fileName }) }).outputText));
  return js;
}
