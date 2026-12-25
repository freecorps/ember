// By which type and which member something is read or changed, there (`ember migrate convex`, #238).
//
//   async function measure(ctx, tone: Tone) { … return tone.end; }      // reads `end` of a `Tone`
//   tone.end += 1;                                                       // changes `end` of a `Tone`
//   boats.sort(byName);                                                  // changes a list of boats
//
// Two names may be of one object where it is not seen what each was given (`Database.meet` in touches.ts). A read goes by what the
// name says there, and so does a change: where they are not of one member, or of types that no object is both of, they do not meet.
// Each member that is read is asked of the expression that it is read of, so a cast counts as what it says, but for one that calls
// an object a text or a number (`tone.ends as unknown as string`), or anything where one of these is asked for (`said(tone.ends as
// any)`). What may read more than is written there (`{ ...tone }`, `JSON.stringify(tone)`, `tone[k]`, `${tone}`, an `any`) says
// nothing, and is undefined.
import ts from "typescript";

/** A member that is read or changed, and the type that it is of. `name` undefined: of what the language has (a list, a `Set`), all. */
export interface Point {
  t: ts.Type;
  name: string | undefined;
}
/** What is asked of the types. */
interface Types {
  checker: ts.TypeChecker;
  /** Whether it has no members that may be changed: a text, a number, `null`. */
  isValue(t: ts.Type): boolean;
  isOpen(t: ts.Type): boolean;
  isOfLibrary(t: ts.Type): boolean;
}
const partsOf = (t: ts.Type): readonly ts.Type[] => (t.isUnion() ? t.types : [t]);

/** Adds that the member is read or changed of a `t`; false: `t` does not say of what, or which member it is may be any. */
export function addPoint(to: Map<string, Point>, t: ts.Type, name: string | undefined, by: Types): boolean {
  return partsOf(t).every((p) => {
    if (by.isValue(p)) return true;
    const isTheirs = by.isOfLibrary(p);
    if (!isTheirs && (by.isOpen(p) || name === undefined)) return false;
    const point: Point = { t: p, name: isTheirs ? undefined : name };
    to.set(`${(p as ts.Type & { id: number }).id} ${point.name ?? ""}`, point);
    return true;
  });
}
/** Whether what is read may be what is changed. */
export function isOnePoint(x: Point, y: Point, by: Types): boolean {
  // (What the language does with a list changes no `end` that the app has put on it.)
  const isIn = (name: string, t: ts.Type): boolean => !!t.getProperty(name) || !Number.isNaN(Number(name));
  const isOne = x.name === undefined ? y.name === undefined || isIn(y.name, x.t) : y.name === undefined ? isIn(x.name, y.t) : x.name === y.name;
  return isOne && mayBeOne(x.t, y.t, by);
}
/** What says how something is gone over, whatever it is: a list or a `Set` may be of it. */
const LIKE = /Itera|Like$/;
/** Whether something may be of both types: not where a member that both have cannot be, nor where one is a list and the other a `Set`. */
function mayBeOne(t: ts.Type, u: ts.Type, by: Types, depth = 4): boolean {
  const { checker } = by;
  const isOne = (p: ts.Type, q: ts.Type): boolean => {
    if (by.isOpen(p) || by.isOpen(q) || checker.isTypeAssignableTo(p, q) || checker.isTypeAssignableTo(q, p)) return true;
    if (by.isValue(p) || by.isValue(q)) return isOneValue(p, q, by, depth);
    if (!depth) return true;
    if (by.isOfLibrary(p) && by.isOfLibrary(q)) {
      const [of, to] = [kindOf(p, checker), kindOf(q, checker)];
      if (LIKE.test(of) || LIKE.test(to)) return true;
      const [xs, ys] = [argsOf(p, checker), argsOf(q, checker)];
      const isEach = xs.length === ys.length;
      // (Another view of the same bytes, the `searchParams` of a `URL`: only what is listed is known to have nothing of another kind.)
      if (of !== to) return !APART.has(of) && !APART.has(to);
      return (isEach ? xs.every((x, i) => mayBeOne(x, ys[i]!, by, depth - 1)) : xs.some((x) => ys.some((y) => mayBeOne(x, y, by, depth - 1))));
    }
    return p.getProperties().every((x) => {
      const y = q.getProperty(x.name);
      return !y || mayBeOne(checker.getTypeOfSymbol(x), checker.getTypeOfSymbol(y), by, depth - 1);
    });
  };
  return partsOf(t).some((p) => partsOf(u).some((q) => isOne(p, q)));
}
/** The same of two that are a text, a number or the like: not two that are written out, nor two ids of which each says another table. (`Id<T>`, of a `T` that is given, says none.) */
function isOneValue(p: ts.Type, q: ts.Type, by: Types, depth: number): boolean {
  if (p.flags & ts.TypeFlags.Unit && q.flags & ts.TypeFlags.Unit) return "value" in p && "value" in q && p.value === q.value;
  if (!valuesOf(p).some((k) => valuesOf(q).includes(k))) return false;
  const brands = (t: ts.Type): readonly ts.Type[] => (t.isIntersection() ? t.types.filter((x) => !valuesOf(x).length) : []);
  return brands(p).every((x) => x.getProperties().every((m) => brands(q).every((y) => {
    const n = y.getProperty(m.name);
    return !n || !depth || mayBeOne(by.checker.getTypeOfSymbol(m), by.checker.getTypeOfSymbol(n), by, depth - 1);
  })));
}
const KINDS = [ts.TypeFlags.StringLike, ts.TypeFlags.NumberLike, ts.TypeFlags.BooleanLike, ts.TypeFlags.BigIntLike, ts.TypeFlags.ESSymbolLike];
const valuesOf = (t: ts.Type): readonly ts.TypeFlags[] => (t.isUnionOrIntersection() ? t.types.flatMap(valuesOf) : KINDS.filter((k) => t.flags & k));
/** What the language has for itself: no object of another kind is changed with one of these. */
const APART = new Set("Array Map Set WeakMap WeakSet Date RegExp Promise Error".split(" "));
const kindOf = (t: ts.Type, checker: ts.TypeChecker): string => (checker.isTupleType(t) ? "Array" : t.symbol.name.replace(/^Readonly/, ""));
const argsOf = (t: ts.Type, checker: ts.TypeChecker): readonly ts.Type[] => ((t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(t as ts.TypeReference) : []);
