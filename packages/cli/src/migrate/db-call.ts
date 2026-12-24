// What a call of `ctx.db` is given, by position: `get(id)` or `get(table, id)`, `patch(id, value)` or `patch(table, id,
// value)`. The forms are told apart as Ember and Convex do, by how many arguments there are: a table in a variable is
// one all the same (#662), and one that is not known may be any.
import ts from "typescript";
import { skipOuter } from "./analyze.ts";

/** How many arguments the form with the id alone takes; the longer one names its table first. */
const ALONE: Readonly<Record<string, number>> = { get: 1, delete: 1, patch: 2, replace: 2 };

/** The table and the id that `ctx.db.<op>(...args)` is given, where the call writes them. */
export function dbArgs(op: string, args: readonly ts.Expression[]): { table?: ts.Expression | undefined; id?: ts.Expression | undefined } {
  if (args.slice(0, 2).some(ts.isSpreadElement)) return {};
  const alone = Object.hasOwn(ALONE, op) ? ALONE[op]! : undefined;
  if (alone === undefined) return { table: args[0], id: op === "normalizeId" ? args[1] : undefined };
  return args.length > alone ? { table: args[0], id: args[1] } : { id: args[0] };
}

/** The table of `ctx.db.<op>(...args)`, by its name or by the type of what is given; undefined when it may be another. */
export function dbTable(checker: ts.TypeChecker, op: string, args: readonly ts.Expression[]): string | undefined {
  const { table, id } = dbArgs(op, args);
  const at = table ?? id;
  if (!at) return undefined;
  const x = skipOuter(at);
  if (table && ts.isStringLiteralLike(x)) return x.text;
  const t = checker.getTypeAtLocation(x);
  const names = new Set<string>();
  for (const p of t.isUnion() ? t.types : [t]) {
    const s = table ? undefined : p.getProperty("__tableName");
    const n = table ? p : s && checker.getTypeOfSymbolAtLocation(s, x);
    if (!n?.isStringLiteral()) return undefined;
    names.add(n.value);
  }
  return names.size === 1 ? [...names][0] : undefined;
}
