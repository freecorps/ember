import ts from "typescript";

const errorsOf = (sf: ts.SourceFile): number => (sf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length ?? 0;
/**
 * A module of which only the text is known. The two grammars differ: `<T>(a: T) => a` is a function in a `.ts`, and in a `.tsx` an element that
 * takes the rest of the file with it. So as a `.ts`, and as a `.tsx` where only that has no errors.
 */
export function parseModule(text: string): ts.SourceFile {
  const sf = ts.createSourceFile("m.ts", text, ts.ScriptTarget.Latest, true);
  if (!errorsOf(sf)) return sf;
  const x = ts.createSourceFile("m.tsx", text, ts.ScriptTarget.Latest, true);
  return errorsOf(x) < errorsOf(sf) ? x : sf;
}
