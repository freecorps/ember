// App tables named like one of Better Auth's (#238). With ember/auth.config.ts, `ember codegen` refuses those names, and
// the ones the app's own options give Better Auth's tables (`modelName`). A manual item each: the table is not renamed
// here, since its rows, what other systems call it and every id's type go with the name.

// Not the root entry: it loads Better Auth, and in the published CLI (one file) with every command.
import { isReservedAuthTable } from "@freecorps/ember-auth/reserved-tables";
import ts from "typescript";
import { keyOf, skipOuter, type Analysis } from "./analyze.ts";
import { literalsOf, returned } from "./auth-config.ts";

/** The tables of `defineSchema(...)` in the app's schema.ts, by the node that names each. */
function tablesOf(a: Analysis): Map<string, ts.Node> {
  const out = new Map<string, ts.Node>();
  const read = (e: ts.Expression, depth: number): void => {
    // `...billingTables()`: what the function returns.
    const x = skipOuter(e);
    const made = ts.isCallExpression(x) && depth < 8 ? a.mayRun(x.expression) : [];
    for (const f of made ?? []) for (const r of returned(f)) read(r, depth + 1);
    // (Of one that is not seen, its type says them.)
    if (!made) for (const p of a.checker.getTypeAtLocation(x).getProperties()) if (!out.has(p.name)) out.set(p.name, x);
    for (const o of (depth < 8 && literalsOf(a, e, ts.isObjectLiteralExpression)) || []) {
      for (const p of o.properties) {
        const name = keyOf(p.name);
        if (ts.isSpreadAssignment(p)) read(p.expression, depth + 1);
        else if (name !== undefined && !out.has(name)) out.set(name, p);
      }
    }
  };
  for (const sf of a.program.getSourceFiles()) {
    if (!a.files.has(sf.fileName) || !/^schema\.[jt]s$/.test(a.rel(sf.fileName))) continue;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && n.arguments[0] && a.importOf(n.expression)?.name === "defineSchema") read(n.arguments[0], 0);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    // `export { default } from "../backend/schema"`: the module that has it.
    const s = a.checker.getSymbolAtLocation(sf)?.exports?.get(ts.InternalSymbolName.Default);
    const d = s && s.flags & ts.SymbolFlags.Alias ? a.checker.getAliasedSymbol(s).declarations?.[0] : undefined;
    if (d && d.getSourceFile() !== sf && a.files.has(d.getSourceFile().fileName)) visit(d.getSourceFile());
  }
  return out;
}

/** The names the options give Better Auth's tables: each `modelName: "people"`. */
function modelNames(a: Analysis, options: ts.Node | undefined): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAssignment(n) && keyOf(n.name) === "modelName") {
      const x = skipOuter(n.initializer);
      const value = ts.isIdentifier(x) ? a.constInit(x) : x;
      if (value && ts.isStringLiteralLike(skipOuter(value))) out.add((skipOuter(value) as ts.StringLiteralLike).text);
    }
    ts.forEachChild(n, visit);
  };
  if (options) visit(options);
  return out;
}

/** Reports each table codegen would refuse; for an app that has Better Auth. `options`: its options object, when found. */
export function reportReservedTables(a: Analysis, options: ts.Node | undefined): void {
  const custom = modelNames(a, options);
  for (const [name, node] of tablesOf(a)) {
    if (!custom.has(name) && !isReservedAuthTable(name)) continue;
    a.find(
      node,
      "manual",
      "reserved-table",
      `the table \`${name}\` has the name of one of Better Auth's, which the Auth Durable Object owns and the app reads as \`auth:<model>\`, so \`ember codegen\` refuses the schema. Rename the table and its uses (\`ctx.db\`, \`v.id("${name}")\`, \`Id<"${name}">\`, \`Doc<"${name}">\`). Its rows need the new name too: \`ember import convex\` takes them by the name in the snapshot, so rename the folder \`${name}/\` of the zip and its line in \`_tables/documents.jsonl\``,
    );
  }
}
