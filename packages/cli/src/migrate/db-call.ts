// What a call of `ctx.db` is given, by position: `get(id)` or `get(table, id)`, `patch(id, value)` or `patch(table, id,
// value)`. The forms are told apart as Ember and Convex do: it is the longer one when its last argument is not `undefined`.
// A table in a variable is one all the same (#662), and one that is not known may be any.
import ts from "typescript";
import { skipOuter } from "./analyze.ts";

/** How many arguments the form with the id alone takes; the longer one names its table first. */
const ALONE: Readonly<Record<string, number>> = { get: 1, delete: 1, patch: 2, replace: 2 };

/**
 * The table and the id that `ctx.db.<op>(...args)` is given, where the call writes them. Of `get(a, b)` whose `b` may be
 * `undefined`, `a` is the table or the id: it is given as the table, which may be any, with no id.
 */
export function dbArgs(checker: ts.TypeChecker, op: string, args: readonly ts.Expression[]): { table?: ts.Expression | undefined; id?: ts.Expression | undefined } {
  if (args.slice(0, 2).some(ts.isSpreadElement)) return {};
  const alone = Object.hasOwn(ALONE, op) ? ALONE[op]! : undefined;
  if (alone === undefined) return { table: args[0], id: op === "normalizeId" ? args[1] : undefined };
  const last = args[alone];
  // (`get("loans", undefined)`: Convex reads no id there, and refuses it. So does Ember.)
  if (!last || (isUndefined(last) && !isName(checker, args[0]!))) return { id: args[0] };
  return !mayBeUndefined(checker, last) || isName(checker, args[0]!) ? { table: args[0], id: args[1] } : { table: args[0] };
}
/** Whether it is the name of a table, and no id: a literal, or of a type of them. */
function isName(checker: ts.TypeChecker, e: ts.Expression): boolean {
  const x = skipOuter(e);
  if (ts.isStringLiteralLike(x)) return true;
  const t = checker.getTypeAtLocation(x);
  return (t.isUnion() ? t.types : [t]).every((p) => p.isStringLiteral());
}
/** `undefined`, `void 0`. */
function isUndefined(e: ts.Expression): boolean {
  const x = skipOuter(e);
  return ts.isVoidExpression(x) || (ts.isIdentifier(x) && x.text === "undefined");
}
/** By its type, or as a parameter that a caller may leave out. */
function mayBeUndefined(checker: ts.TypeChecker, e: ts.Expression): boolean {
  const x = skipOuter(e);
  const t = checker.getTypeAtLocation(x);
  if ((t.isUnion() ? t.types : [t]).some((p) => p.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void))) return true;
  const d = ts.isIdentifier(x) ? checker.getSymbolAtLocation(x)?.valueDeclaration : undefined;
  return !!d && ts.isParameter(d) && !!d.questionToken;
}

/** The table of `ctx.db.<op>(...args)`, by its name or by the type of what is given; undefined when it may be another. */
export function dbTable(checker: ts.TypeChecker, op: string, args: readonly ts.Expression[]): string | undefined {
  const names = dbTables(checker, op, args);
  return names?.length === 1 ? names[0] : undefined;
}
/**
 * Each table that it may be: `ctx.db.get(mark.id)` of an `Id<"docks"> | Id<"boats">`, of an `Id<"docks" | "boats">`, and of an
 * `Id<T>` in a function of `<T extends "docks" | "boats">`; undefined when it may be one that is not said.
 */
export function dbTables(checker: ts.TypeChecker, op: string, args: readonly ts.Expression[]): string[] | undefined {
  const { table, id } = dbArgs(checker, op, args);
  const at = table ?? id;
  if (!at) return undefined;
  const x = skipOuter(at);
  if (table && ts.isStringLiteralLike(x)) return [x.text];
  /** What a type may be, and what one that is a parameter of a function is said to be at most. */
  const partsOf = (t: ts.Type): readonly ts.Type[] => {
    const of = t.flags & ts.TypeFlags.Instantiable ? (checker.getBaseConstraintOfType(t) ?? t) : t;
    return of.isUnion() ? of.types : [of];
  };
  const names = new Set<string>();
  for (const p of partsOf(checker.getTypeAtLocation(x))) {
    const s = table ? undefined : p.getProperty("__tableName");
    const n = table ? p : s && checker.getTypeOfSymbolAtLocation(s, x);
    for (const m of n ? partsOf(n) : [undefined]) {
      if (!m?.isStringLiteral()) return undefined;
      names.add(m.value);
    }
  }
  return names.size ? [...names] : undefined;
}
