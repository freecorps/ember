// Whether something in the app may set a member of an object that one holds (`ember migrate convex`, one-load.ts `isSteady`).
//
//   const by = { unit: "l", set to(x: string) { this.unit = x; } };
//   by.to = "pt";   // nothing here names `unit`
//
// A setter, a getter, a method, a `valueOf`, or another name of the same object may set `unit` where nobody sees it by the name `by`.
// All of these have to write it somewhere. So it is asked of the whole app: whether a member of that name is set on what may be the
// object, by its type where it is declared. A cast says nothing of what there is, and anything may be an object of any type.
import ts from "typescript";
import { type Analysis, isGiven, outerOf, skipOuter, writeOf } from "./analyze.ts";

/** A name that is worked out, or all of them. */
const ANY = Symbol("any");
type Name = string | typeof ANY;
/** They set members of their first argument. */
const SETS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf"]);

export class SetAgain {
  private static readonly all = new WeakMap<Analysis, SetAgain>();
  static of(a: Analysis): SetAgain {
    const hit = SetAgain.all.get(a);
    if (hit) return hit;
    const made = new SetAgain(a);
    SetAgain.all.set(a, made);
    return made;
  }
  private readonly a: Analysis;
  /** By the name that is set: on what (undefined: that is not told). */
  private readonly sets = new Map<Name, Array<ts.Expression | undefined>>();
  private constructor(a: Analysis) {
    this.a = a;
    for (const sf of a.program.getSourceFiles()) if (a.inProject(sf) || (!sf.isDeclarationFile && !/\/node_modules\//.test(sf.fileName))) this.visit(sf);
  }

  /** Whether one of the members on the `path` of what `d` has may be set somewhere. `isOwn`: `d` has what is made there, or is given. */
  may(d: ts.Declaration, path: string, isOwn: boolean): boolean {
    const { checker } = this.a;
    let t: ts.Type | undefined = checker.getTypeAtLocation((d as ts.NamedDeclaration).name ?? d);
    for (const [i, name] of path.split(".").slice(1).entries()) {
      const at = t;
      // (`{ inner }`: what is in it may have been there before.)
      const isFirst = i === 0;
      if ([...(this.sets.get(name) ?? []), ...(this.sets.get(ANY) ?? [])].some((on) => !on || (!(isOwn && isFirst && this.isOther(on)) && this.mayBe(on, at)))) return true;
      const member: ts.Symbol | undefined = t ? checker.getNonNullableType(t).getProperty(name) : undefined;
      t = member && checker.getTypeOfSymbol(member);
    }
    return false;
  }
  private readonly pairs = new Map<ts.Type, Map<ts.Type, boolean>>();
  private mayBe(on: ts.Expression, t: ts.Type | undefined): boolean {
    const { checker } = this.a;
    const x = checker.getTypeAtLocation(on);
    if (!t) return true;
    let of = this.pairs.get(x);
    if (!of) this.pairs.set(x, (of = new Map()));
    const hit = of.get(t);
    if (hit !== undefined) return hit;
    const [ps, qs] = [x, t].map((y) => {
      const z = checker.getNonNullableType(checker.getBaseConstraintOfType(y) ?? y);
      return z.isUnion() ? z.types : [z];
    }) as [ts.Type[], ts.Type[]];
    const is = ps.some((p) => qs.some((q) => checker.isTypeAssignableTo(p, q) || checker.isTypeAssignableTo(q, p)));
    of.set(t, is);
    return is;
  }
  /** An object that is made where the name is, `const out: Record<string, number> = {};`: no other name had it before. */
  private isOther(on: ts.Expression): boolean {
    const x = skipOuter(on);
    return this.isNew(x) || (ts.isIdentifier(x) && !!this.a.constInit(x) && this.isNew(this.a.constInit(x)!));
  }
  /** Whether `e` makes an object, each time: a literal, or a function of the app that gives one written there. */
  isNew(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (ts.isObjectLiteralExpression(x) || ts.isArrayLiteralExpression(x)) return true;
    const f = ts.isCallExpression(x) ? this.a.functionOf(x.expression) : undefined;
    const all = f && !f.asteriskToken ? this.a.returnsOf(f) : [];
    return all.length > 0 && all.every((r) => !!r && ts.isObjectLiteralExpression(skipOuter(r)));
  }

  private put(name: Name, on: ts.Expression | undefined): void {
    const all = this.sets.get(name);
    if (all) all.push(on);
    else this.sets.set(name, [on]);
  }
  private visit(n: ts.Node): void {
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && (writeOf(n) !== undefined || ts.isDeleteExpression(outerOf(n).parent)) && !isMaking(n)) {
      const key = ts.isPropertyAccessExpression(n) ? n.name.text : this.nameIn(n.argumentExpression);
      if (key !== undefined) this.put(key, n.expression);
    }
    if (ts.isCallExpression(n)) this.call(n);
    ts.forEachChild(n, (x) => this.visit(x));
  }
  /** `by[0]` sets a member of a list. */
  private nameIn(e: ts.Expression): Name | undefined {
    const x = skipOuter(e);
    if (ts.isStringLiteralLike(x)) return x.text;
    return this.a.checker.getTypeAtLocation(x).flags & ts.TypeFlags.NumberLike ? undefined : ANY;
  }
  private call(n: ts.CallExpression): void {
    const callee = skipOuter(n.expression);
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : undefined;
    const [on, ...more] = n.arguments;
    if (on && name && (SETS.has(name) || (name === "set" && ts.isPropertyAccessExpression(callee) && callee.expression.getText() === "Reflect"))) {
      const names: Name[] = name === "assign" ? more.flatMap((x) => namesOf(x)) : name === "defineProperty" || name === "set" ? [more[0] && !ts.isSpreadElement(more[0]) ? (this.nameIn(more[0]) ?? ANY) : ANY] : [ANY];
      for (const x of names) this.put(x, ts.isSpreadElement(on) ? undefined : on);
    }
    // (`set to(x) { put(this, "unit", x); }`, by a package. What a function of the app does with it is written there.)
    if (n.arguments.some((x) => skipOuter(x).kind === ts.SyntaxKind.ThisKeyword) && !this.a.functionOf(n.expression)) for (const x of n.arguments) if (skipOuter(x).kind === ts.SyntaxKind.ThisKeyword) this.put(ANY, x);
  }
}

/** `this.unit = unit;` of a constructor: nobody has the object yet. */
const isMaking = (n: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean => {
  if (skipOuter(n.expression).kind !== ts.SyntaxKind.ThisKeyword) return false;
  const f = ts.findAncestor(n, ts.isFunctionLike);
  return !!f && ts.isConstructorDeclaration(f);
};
/** The members that `Object.assign(by, x)` gives `by`. */
const namesOf = (x: ts.Expression): Name[] => {
  const y = skipOuter(x);
  if (!isGiven(y)) return [];
  if (!ts.isObjectLiteralExpression(y)) return [ANY];
  return y.properties.map((p) => (!ts.isSpreadAssignment(p) && !!p.name && !ts.isComputedPropertyName(p.name) && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : ANY));
};
