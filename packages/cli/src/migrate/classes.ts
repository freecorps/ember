// Which method of a class a call runs (`ember migrate convex`). A name says little: a class that extends it, an object with its
// type, a write to its prototype or to one instance puts another there, in more ways than any list has. So this asks the
// opposite: the receiver is seen to be made there (`new Desk()`, or a constant that is one and is only used by its members),
// is the class itself, or `this` in a class that nothing extends and whose every instance is seen; and of the class, all it
// extends and all that extend it, every use is one that changes nothing. Any other method is one nobody knows.

import ts from "typescript";
import { outerOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { isInNamespace } from "./references.ts";

type Class = ts.ClassDeclaration;

const all = new WeakMap<Analysis, Classes>();
export function classesOf(a: Analysis): Classes {
  let out = all.get(a);
  if (!out) all.set(a, (out = new Classes(a)));
  return out;
}

export class Classes {
  private readonly a: Analysis;
  private readonly kept = new Map<Class, boolean>();
  constructor(a: Analysis) {
    this.a = a;
  }

  /** The method that a callee is; undefined: it may be another. */
  methodAt(callee: ts.Expression): FnNode | undefined {
    const x = skipOuter(callee);
    if (!ts.isPropertyAccessExpression(x) || !ts.isIdentifier(x.name)) return undefined;
    const on = skipOuter(x.expression);
    if (on.kind === ts.SyntaxKind.ThisKeyword) {
      const m = ownerOfThis(on);
      const c = m?.parent;
      if (!m || !c || !ts.isClassDeclaration(c) || !this.isSealed(c)) return undefined;
      return this.member(c, x.name.text, isStatic(m));
    }
    const made = this.madeBy(on);
    if (made) return this.isContained(made.at, made.of) ? this.member(made.of, x.name.text, false) : undefined;
    const c = this.classOf(on);
    return c && this.member(c, x.name.text, true);
  }

  /** Whether every call of a method is one by its class: of what is no method of a class, true. */
  isSeen(fn: FnNode): boolean {
    return !ts.isMethodDeclaration(fn) || !ts.isClassLike(fn.parent) || (ts.isClassDeclaration(fn.parent) && this.isSealed(fn.parent) && ts.isIdentifier(fn.name) && this.member(fn.parent, fn.name.text, isStatic(fn)) === fn);
  }

  /** `new Desk(…)`, or a constant that is one. */
  private madeBy(e: ts.Expression): { at: ts.NewExpression; of: Class } | undefined {
    const init = ts.isIdentifier(e) ? this.a.constInit(e) : e;
    const at = init && skipOuter(init);
    const of = at && ts.isNewExpression(at) ? this.classOf(at.expression) : undefined;
    return of && { at: at as ts.NewExpression, of };
  }
  /** The class of the app that a name is. */
  private classOf(e: ts.Expression): Class | undefined {
    const x = skipOuter(e);
    const ds = ts.isIdentifier(x) ? this.a.symbolOf(x)?.declarations : undefined;
    const d = ds?.length === 1 ? ds[0]! : undefined;
    return d && ts.isClassDeclaration(d) && this.a.inProject(d) ? d : undefined;
  }
  /** A class and all it extends; undefined: one of them is not of the app. */
  private chain(c: Class): Class[] | undefined {
    const out: Class[] = [];
    for (let x: Class | undefined = c; x; ) {
      if (out.includes(x)) return undefined;
      out.push(x);
      const up: ts.ExpressionWithTypeArguments | undefined = x.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
      if (!up) return out;
      x = this.classOf(up.expression);
    }
    return undefined;
  }
  /** The one method of a name in a class and what it extends, when nothing may put another there. */
  private member(c: Class, name: string, ofClass: boolean): ts.MethodDeclaration | undefined {
    const chain = this.chain(c);
    if (!chain?.every((x) => this.isKept(x))) return undefined;
    const found: ts.Node[] = [];
    for (const x of chain) for (const m of membersOf(x)) {
      if (isStatic(m) !== ofClass) continue;
      const key = m.name && nameOf(m.name);
      if (key === undefined || key === name) found.push(m);
    }
    const [m] = found;
    return found.length === 1 && m && ts.isMethodDeclaration(m) && m.body && ts.isIdentifier(m.name) ? m : undefined;
  }

  /** Whether nothing extends a class, and every instance of it is seen. */
  private isSealed(c: Class): boolean {
    return this.a.references.of(c).every((r) => {
      const x = outerOf(r);
      if (ts.isExpressionWithTypeArguments(x.parent)) return false;
      return !ts.isNewExpression(x.parent) || x.parent.expression !== x || this.isContained(x.parent, c);
    });
  }
  /** Whether an instance is only used by its members, there or by the name of a constant. */
  private isContained(made: ts.NewExpression, c: Class): boolean {
    const x = outerOf(made);
    if (this.isMemberUse(x, c, false)) return true;
    const d = x.parent;
    if (ts.isExpressionStatement(d)) return true;
    if (!ts.isVariableDeclaration(d) || d.initializer !== x || !ts.isIdentifier(d.name) || !(ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const)) return false;
    return !isInNamespace(d) && !this.a.references.exposed(d) && this.a.references.of(d).every((r) => this.isMemberUse(outerOf(r), c, false));
  }
  /** Whether nothing changes what a class has, nor by one that extends it: from each its prototype is in reach. */
  private isKept(c: Class): boolean {
    const hit = this.kept.get(c);
    if (hit !== undefined) return hit;
    const family = new Set<Class>([c]);
    let out = true;
    for (const x of family) {
      out &&= this.isLeft(x);
      if (!out) break;
      for (const r of this.a.references.of(x)) {
        const heir = heirAt(outerOf(r));
        if (heir) family.add(heir);
      }
    }
    for (const x of out ? family : [c]) this.kept.set(x, out);
    return out;
  }
  /** Whether each use of a class's name, of an instance of it and of `this` in it is one that is known to change nothing. */
  private isLeft(c: Class): boolean {
    return (
      !!c.name &&
      !isInNamespace(c) &&
      !this.a.references.exposed(c) &&
      !hasDecorator(c) &&
      !answersAnother(c) &&
      this.a.references.of(c).every((r) => {
        const x = outerOf(r);
        const p = x.parent;
        if (ts.isNewExpression(p)) return p.expression === x && this.isContained(p, c);
        // (`class extends Desk {}`, in place: what is done with it is not followed.)
        if (ts.isExpressionWithTypeArguments(p)) return !!heirAt(x) || !(ts.isHeritageClause(p.parent) && p.parent.token === ts.SyntaxKind.ExtendsKeyword);
        if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) return p.right === x;
        return this.isMemberUse(x, c, true);
      }) &&
      thisIn(c).every((x) => this.isMemberUse(outerOf(x), c, isStatic(ownerOfThis(x)!)))
    );
  }
  /** `x.member`, of one the class has: a method is called there, and any other is no method that is written to. */
  private isMemberUse(x: ts.Node, c: Class, ofClass: boolean): boolean {
    const p = x.parent;
    if (!ts.isPropertyAccessExpression(p) || p.expression !== x) return false;
    const own = (this.chain(c) ?? [c]).flatMap(membersOf).filter((m) => isStatic(m) === ofClass && m.name && nameOf(m.name) === p.name.text);
    if (!own.length) return false;
    const at = outerOf(p);
    return own.some((m) => ts.isMethodDeclaration(m)) ? ts.isCallExpression(at.parent) && at.parent.expression === at : true;
  }
}

type Member = ts.ClassElement | ts.ParameterDeclaration;
/** What a class declares, `constructor(private desk: Desk)` too. */
const membersOf = (c: Class): Member[] => c.members.flatMap((m): Member[] => (ts.isConstructorDeclaration(m) ? m.parameters.filter((p) => ts.isParameterPropertyDeclaration(p, m)) : ts.isClassStaticBlockDeclaration(m) || ts.isSemicolonClassElement(m) ? [] : [m]));
/** The text of a member's name; undefined: it is computed. */
const nameOf = (n: ts.Node): string | undefined => {
  const x = ts.isComputedPropertyName(n) ? skipOuter(n.expression) : n;
  return ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) || (x === n && (ts.isIdentifier(x) || ts.isPrivateIdentifier(x))) ? x.text : undefined;
};
/** The class that extends the one named at `x`. */
const heirAt = (x: ts.Node): Class | undefined => {
  const h = ts.isExpressionWithTypeArguments(x.parent) ? x.parent.parent : undefined;
  return h && ts.isHeritageClause(h) && h.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassDeclaration(h.parent) ? h.parent : undefined;
};
const isStatic = (m: ts.Node): boolean => ts.isClassStaticBlockDeclaration(m) || !!(ts.getCombinedModifierFlags(m as ts.Declaration) & ts.ModifierFlags.Static);
const hasDecorator = (c: Class): boolean => [c, ...c.members, ...c.members.flatMap((m) => (ts.isFunctionLike(m) ? [...m.parameters] : []))].some((n) => ((n as ts.PropertyDeclaration).modifiers ?? []).some(ts.isDecorator));
/** Whether `new` of it may give an object that is not of it: `constructor() { return other; }`. */
const answersAnother = (c: Class): boolean => {
  const visit = (n: ts.Node): boolean => (ts.isReturnStatement(n) && !!n.expression) || (!ts.isFunctionLike(n) && !ts.isClassLike(n) && !!ts.forEachChild(n, visit));
  return c.members.some((m) => ts.isConstructorDeclaration(m) && !!m.body && visit(m.body));
};
/** The member of a class whose `this` it is. */
function ownerOfThis(x: ts.Node): ts.ClassElement | undefined {
  for (let n = x; n.parent; n = n.parent) {
    // (`[f(this)]() {}`: the one around the class.)
    if (ts.isComputedPropertyName(n)) return undefined;
    if (ts.isClassLike(n.parent)) return ts.isClassElement(n) ? n : undefined;
    if (ts.isFunctionLike(n) && !ts.isArrowFunction(n) && !ts.isClassElement(n)) return undefined;
    if (ts.isObjectLiteralExpression(n.parent) && (ts.isMethodDeclaration(n) || ts.isAccessor(n))) return undefined;
  }
  return undefined;
}
function thisIn(c: Class): ts.Node[] {
  const out: ts.Node[] = [];
  const visit = (n: ts.Node): void => {
    // (`super.x = 1` writes to it too: any `super` but a call of its constructor or of a method.)
    const isSuper = n.kind === ts.SyntaxKind.SuperKeyword && !(ts.isCallExpression(n.parent) && n.parent.expression === n) && !(ts.isPropertyAccessExpression(n.parent) && ts.isCallExpression(n.parent.parent) && n.parent.parent.expression === n.parent);
    if ((isSuper || n.kind === ts.SyntaxKind.ThisKeyword) && !ts.isTypeNode(n.parent) && ownerOfThis(n)?.parent === c) out.push(n);
    ts.forEachChild(n, visit);
  };
  c.members.forEach(visit);
  return out;
}
