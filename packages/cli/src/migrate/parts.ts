// Which parts of an object a function changes, of what it is given (`ember migrate convex`, #696):
//
//   const check = async (input: Input) => { input.cache?.set(input.row, 1); return input.actor.may.has("lend"); };
//   await check({ row, actor: { who: org.who, may: org.may } });
//
// `check` changes `input`, and by touches.ts alone that is all that is in it: `org` too. It changes `input.cache`, which this call
// does not give. So each use of the parameter is followed, by the names it is given and into what it is handed to, and the first
// member of each that may change is kept. A use that is not listed here changes all of it, as before.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, outerOf, paramsOf, skipOuter, usesArguments, writeOf } from "./analyze.ts";

/** The names of the members; `null`: any of them, or the object itself. */
export type Parts = ReadonlySet<string> | null;
const NONE: Parts = new Set();
const keyOf = (n: ts.Node | undefined): string | undefined => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) ? n.text : undefined);
const union = (all: Iterable<Parts>): Parts => {
  const out = new Set<string>();
  for (const x of all) {
    if (!x) return null;
    for (const k of x) out.add(k);
  }
  return out;
};

export class ChangedParts {
  private readonly a: Analysis;
  /** What touches.ts says: whether `n` changes anything that `p` holds, and the functions that a call may run. */
  private readonly isTouched: (n: ts.Node, p: ts.ParameterDeclaration) => boolean;
  private readonly targets: (callee: ts.Expression) => readonly FnNode[] | undefined;
  private readonly isValue: (e: ts.Expression) => boolean;
  private readonly known = new Map<ts.ParameterDeclaration, Parts>();
  constructor(a: Analysis, isTouched: ChangedParts["isTouched"], targets: ChangedParts["targets"], isValue: ChangedParts["isValue"]) {
    this.a = a;
    this.isTouched = isTouched;
    this.targets = targets;
    this.isValue = isValue;
  }

  /** The members of what `p` is given that its function may change. */
  of(p: ts.ParameterDeclaration): Parts {
    const hit = this.known.get(p);
    if (hit !== undefined) return hit;
    this.known.set(p, null); // (a function that hands it to itself)
    const f = p.parent;
    const out = p.dotDotDotToken || p.initializer || !isFnNode(f) || usesArguments(f) ? null : this.ofName(p, p, 0);
    this.known.set(p, out);
    return out;
  }
  /** What of `e`, that a call gives for a parameter of which `parts` are changed, may be changed. */
  given(e: ts.Expression, parts: Parts): ts.Expression[] {
    const x = skipOuter(e);
    if (!parts || !ts.isObjectLiteralExpression(x)) return [e];
    const out: ts.Expression[] = [];
    x.properties.forEach((m, i) => {
      if (ts.isSpreadAssignment(m)) {
        if ([...parts].some((k) => !this.isReplaced(x, i, k))) out.push(m.expression);
        return;
      }
      const key = keyOf(m.name);
      if (key !== undefined && !parts.has(key)) return;
      if (ts.isPropertyAssignment(m)) out.push(m.initializer);
      else if (ts.isShorthandPropertyAssignment(m)) out.push(m.name);
    });
    return out;
  }
  /** Whether `k`, that the spread at `i` may give, is given another value after it. */
  private isReplaced(x: ts.ObjectLiteralExpression, i: number, k: string): boolean {
    return x.properties.slice(i + 1).some((m) => !ts.isSpreadAssignment(m) && keyOf(m.name) === k);
  }

  /** What is changed of the object that `d` names, or of what it takes out of it. */
  private ofName(d: ts.ParameterDeclaration | ts.VariableDeclaration, p: ts.ParameterDeclaration, depth: number): Parts {
    if (depth > 8) return null;
    if (ts.isIdentifier(d.name)) return this.a.reassigned(d) ? null : union(this.a.refsOf(d).filter((r) => r !== d.name).map((r) => this.ofUse(r, p, depth + 1)));
    if (!ts.isObjectBindingPattern(d.name)) return null;
    const out = new Set<string>();
    for (const b of d.name.elements) {
      const key = keyOf(b.propertyName ?? b.name);
      if (b.dotDotDotToken || key === undefined) return null;
      if (this.isNameChanged(b, p, depth + 1)) out.add(key);
    }
    return out;
  }
  /** The same of one use of it. */
  private ofUse(r: ts.Node, p: ts.ParameterDeclaration, depth: number): Parts {
    const x = outerOf(r) as ts.Expression;
    const up = x.parent;
    const one = (key: string | undefined, is: boolean): Parts => (!is ? NONE : key === undefined ? null : new Set([key]));
    if (writeOf(x) !== undefined) return null;
    if (ts.isPropertyAccessExpression(up) && up.expression === x) return one(up.name.text, this.isChanged(up, p, depth));
    if (ts.isElementAccessExpression(up) && up.expression === x) {
      const key = skipOuter(up.argumentExpression);
      return one(ts.isIdentifier(key) ? undefined : keyOf(key), this.isChanged(up, p, depth)); // (`i[k]`: any of them)
    }
    if (ts.isVariableDeclaration(up) && up.initializer === x) return this.ofName(up, p, depth);
    // (`cacheOf(input).set(row, 1)`: what it gives back may be any of it.)
    if (ts.isCallExpression(up) && up.expression !== x) return this.isChanged(up, p, depth) ? null : this.ofArgument(up, up.arguments.indexOf(x), p);
    if (ts.isSpreadAssignment(up)) {
      // (`check({ ...input, phase })`: what `check` changes, unless it is given another there.)
      const o = up.parent;
      const to = outerOf(o).parent;
      const parts = ts.isCallExpression(to) ? this.isChanged(to, p, depth) ? null : this.ofArgument(to, to.arguments.indexOf(outerOf(o) as ts.Expression), p) : ts.isVariableDeclaration(to) ? this.ofName(to, p, depth) : null;
      return parts && new Set([...parts].filter((k) => !this.isReplaced(o, o.properties.indexOf(up), k)));
    }
    return this.isOnlyAsked(x) ? NONE : null;
  }
  private ofArgument(call: ts.CallExpression, i: number, p: ts.ParameterDeclaration): Parts {
    const fs = i < 0 || call.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? undefined : this.targets(call.expression);
    if (fs?.length)
      return union(fs.map((f) => {
        const q = paramsOf(f)[i];
        return q ? this.of(q) : usesArguments(f) ? null : NONE;
      }));
    return this.isTouched(call, p) ? null : NONE;
  }

  private isNameChanged(d: ts.VariableDeclaration | ts.BindingElement, p: ts.ParameterDeclaration, depth: number): boolean {
    if (depth > 8) return true;
    if (!ts.isIdentifier(d.name)) return d.name.elements.some((b) => ts.isBindingElement(b) && this.isNameChanged(b, p, depth + 1));
    return this.a.refsOf(d).some((r) => r !== d.name && this.isChanged(r as ts.Expression, p, depth + 1));
  }
  /** Whether what `e` gives, a part of what `p` holds, may be changed by where it is used. */
  private isChanged(e: ts.Expression, p: ts.ParameterDeclaration, depth: number): boolean {
    const x = outerOf(e) as ts.Expression;
    const up = x.parent;
    if (depth > 24 || writeOf(x) !== undefined || ts.isDeleteExpression(up)) return true;
    const isCallee = ts.isCallExpression(up) && up.expression === x;
    if (!isCallee && (this.isValue(x) || this.isOnlyAsked(x))) return false;
    if (ts.isCallExpression(up)) return this.isTouched(up, p) || this.isChanged(up, p, depth + 1);
    if ((ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up)) && up.expression === x) return this.isChanged(up, p, depth + 1);
    if (ts.isVariableDeclaration(up) && up.initializer === x) return this.isNameChanged(up, p, depth + 1);
    if (ts.isForOfStatement(up) && up.expression === x && ts.isVariableDeclarationList(up.initializer)) return this.isNameChanged(up.initializer.declarations[0]!, p, depth + 1);
    if (ts.isAwaitExpression(up) || ts.isConditionalExpression(up) || (ts.isBinaryExpression(up) && up.operatorToken.kind !== ts.SyntaxKind.EqualsToken)) return this.isChanged(up, p, depth + 1);
    if (ts.isPropertyAssignment(up) || ts.isShorthandPropertyAssignment(up)) {
      // (`check({ cache: input.cache })`)
      let o: ts.Node = up.parent;
      while (ts.isObjectLiteralExpression(o) && ts.isPropertyAssignment(outerOf(o).parent)) o = outerOf(o).parent.parent;
      const call = outerOf(o).parent;
      return !ts.isCallExpression(call) || this.isTouched(call, p) || this.isChanged(call, p, depth + 1);
    }
    return true;
  }
  /** `if (x)`, `!x`, `x === y`, `typeof x`, `return x`: nothing is done to it there. (What a function gives is asked where it is called.) */
  private isOnlyAsked(x: ts.Expression): boolean {
    const up = x.parent;
    if (ts.isIfStatement(up) || ts.isPrefixUnaryExpression(up) || ts.isTypeOfExpression(up) || ts.isReturnStatement(up) || ts.isExpressionStatement(up) || ts.isTemplateSpan(up)) return true;
    if (ts.isConditionalExpression(up)) return up.condition === x;
    return ts.isBinaryExpression(up) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword].includes(up.operatorToken.kind);
  }
}
