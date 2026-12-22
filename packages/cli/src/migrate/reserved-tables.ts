// App tables named like one of Better Auth's (#238). With ember/auth.config.ts, `ember codegen` refuses those names, and
// the ones the app's own options give Better Auth's tables (`modelName`). A manual item each: the table is not renamed
// here, since its rows, what other systems call it and every id's type go with the name.

import { assertNoReservedTables } from "@freecorps/ember-auth";
import ts from "typescript";
import { keyOf, skipOuter, type Analysis } from "./analyze.ts";
import { literalsOf } from "./auth-config.ts";

/** What codegen says of the name: the one list is its own. */
function isReserved(name: string): boolean {
  try {
    assertNoReservedTables([name]);
    return false;
  } catch {
    return true;
  }
}

/** The tables of `defineSchema(...)` in the app's schema.ts, by the node that names each. */
function tablesOf(a: Analysis): Map<string, ts.Node> {
  const out = new Map<string, ts.Node>();
  const read = (e: ts.Expression, depth: number): void => {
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
    if (!custom.has(name) && !isReserved(name)) continue;
    a.find(
      node,
      "manual",
      "reserved-table",
      `the table \`${name}\` has the name of one of Better Auth's, which the Auth Durable Object owns and the app reads as \`auth:<model>\`, so \`ember codegen\` refuses the schema. Rename the table and its uses (\`ctx.db\`, \`v.id("${name}")\`, \`Id<"${name}">\`, \`Doc<"${name}">\`). Its rows need the new name too: \`ember import convex\` takes them by the name in the snapshot, so rename the folder \`${name}/\` of the zip and its line in \`_tables/documents.jsonl\``,
    );
  }
}
