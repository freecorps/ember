// What `ember types` prints from a current api.d.ts. Not in current.ts, which commands that never load TypeScript read.
import ts from "typescript";

/**
 * Each function's contract as `ember codegen` printed it in api.d.ts (`Query<Args, Returns, Errors>`, the same text as
 * `CodegenResult.contracts`), read back from the file.
 */
export function contractsFromApiDts(text: string): Map<string, string> {
  const sf = ts.createSourceFile("api.d.ts", text, ts.ScriptTarget.Latest, true);
  const out = new Map<string, string>();
  const name = (n: ts.PropertyName) => (ts.isIdentifier(n) || ts.isStringLiteral(n) ? n.text : n.getText(sf));
  const walk = (members: ts.NodeArray<ts.TypeElement>, path: string[]) => {
    for (const m of members) {
      if (!ts.isPropertySignature(m) || !m.type) continue;
      const key = name(m.name);
      if (ts.isTypeLiteralNode(m.type)) {
        walk(m.type.members, [...path, key]);
        continue;
      }
      if (!path.length) continue;
      const indent = " ".repeat(sf.getLineAndCharacterOfPosition(m.getStart(sf)).character);
      out.set(`${path.join("/")}:${key}`, m.type.getText(sf).split(`\n${indent}`).join("\n"));
    }
  };
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && (d.name.text === "api" || d.name.text === "internal") && d.type && ts.isTypeLiteralNode(d.type)) walk(d.type.members, []);
    }
  }
  return out;
}
