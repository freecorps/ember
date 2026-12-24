// Which parts of an object a function changes, of what it is given (`ember migrate convex`, #696):
//
//   const check = async (input: Input) => { input.cache?.set(input.row, 1); return input.actor.may.has("lend"); };
//   await check({ row, actor: { who: org.who, may: org.may } });
//
// `check` changes `input`, and by touches.ts alone that is all that is in it: `org` too. It changes `input.cache`, which this call
// does not give. So each use of the parameter is followed, by the names it is given and into what it is handed to, and the first
// member of each that may change is kept. A use that is not listed here changes all of it, as before.
//
//   const seen = await read(input); input.cache?.set(input.row, seen);
//
// What a function gives may be changed too, so the same is asked of the members that it may give back (`to: "result"`): none, where
// `read` makes a new object of texts and numbers. What is put in a list or a Map (`out.push(input.actor)`) may be changed there.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, outerOf, paramsOf, skipOuter, usesArguments, writeOf } from "./analyze.ts";
import { fnOf } from "./held.ts";

/** The names of the members; `null`: any of them, or the object itself. */
export type Parts = ReadonlySet<string> | null;
const NONE: Parts = new Set();
/** What is asked of each use: whether it may be changed by it, or be in what the function gives. */
type To = "change" | "result";
/** The methods that put what they are given in what they are called on. */
const PUTS = new Set(["push", "unshift", "splice", "fill", "with", "set", "add", "assign", "defineProperty", "defineProperties", "setPrototypeOf"]);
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
  private readonly known = { change: new Map<ts.ParameterDeclaration, Parts>(), result: new Map<ts.ParameterDeclaration, Parts>() };
  constructor(a: Analysis, isTouched: ChangedParts["isTouched"], targets: ChangedParts["targets"], isValue: ChangedParts["isValue"]) {
    this.a = a;
    this.isTouched = isTouched;
    this.targets = targets;
    this.isValue = isValue;
  }

  /** The members of what `p` is given that its function may change. */
  of(p: ts.ParameterDeclaration): Parts {
    return this.ask(p, "change");
  }
  private ask(p: ts.ParameterDeclaration, to: To): Parts {
    const known = this.known[to];
    const hit = known.get(p);
    if (hit !== undefined) return hit;
    known.set(p, null); // (a function that hands it to itself)
    const f = p.parent;
    const out = p.dotDotDotToken || p.initializer || !isFnNode(f) || f.asteriskToken || usesArguments(f) ? null : this.ofName(p, { p, to }, 0);
    known.set(p, out);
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
  private ofName(d: ts.ParameterDeclaration | ts.VariableDeclaration, q: Asked, depth: number): Parts {
    if (depth > 8) return null;
    if (ts.isIdentifier(d.name)) return this.a.reassigned(d) ? null : union(this.a.refsOf(d).filter((r) => r !== d.name).map((r) => this.ofUse(r, q, depth + 1)));
    if (!ts.isObjectBindingPattern(d.name)) return null;
    const out = new Set<string>();
    for (const b of d.name.elements) {
      const key = keyOf(b.propertyName ?? b.name);
      if (b.dotDotDotToken || key === undefined) return null;
      if (this.isNameChanged(b, q, depth + 1)) out.add(key);
    }
    return out;
  }
  /** The same of one use of it. */
  private ofUse(r: ts.Node, q: Asked, depth: number): Parts {
    const x = outerOf(r) as ts.Expression;
    const up = x.parent;
    const one = (key: string | undefined, is: boolean): Parts => (!is ? NONE : key === undefined ? null : new Set([key]));
    if (writeOf(x) !== undefined) return null;
    if (ts.isPropertyAccessExpression(up) && up.expression === x) return one(up.name.text, this.isChanged(up, q, depth));
    if (ts.isElementAccessExpression(up) && up.expression === x) {
      const key = skipOuter(up.argumentExpression);
      return one(ts.isIdentifier(key) ? undefined : keyOf(key), this.isChanged(up, q, depth)); // (`i[k]`: any of them)
    }
    if (ts.isVariableDeclaration(up) && up.initializer === x) return this.ofName(up, q, depth);
    if (ts.isCallExpression(up) && up.expression !== x) return this.ofArgument(up, up.arguments.indexOf(x), q, depth);
    if (ts.isSpreadAssignment(up)) {
      // (`check({ ...input, phase })`: what `check` changes, unless it is given another there.)
      const o = up.parent;
      const to = outerOf(o).parent;
      const parts = ts.isCallExpression(to) ? this.ofArgument(to, to.arguments.indexOf(outerOf(o) as ts.Expression), q, depth) : ts.isVariableDeclaration(to) ? this.ofName(to, q, depth) : null;
      return parts && new Set([...parts].filter((k) => !this.isReplaced(o, o.properties.indexOf(up), k)));
    }
    return this.isOnlyAsked(x, q) ? NONE : null;
  }
  /** What a call that is given it does to it, and what is done to what the call gives, as far as that may be of it. */
  private ofArgument(call: ts.CallExpression, i: number, q: Asked, depth: number): Parts {
    const fs = i < 0 || call.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? undefined : this.targets(call.expression);
    const all = (to: To): Parts =>
      union(fs!.map((f) => {
        const p = paramsOf(f)[i];
        return p ? this.ask(p, to) : usesArguments(f) ? null : NONE;
      }));
    const isGiven = this.isChanged(call, q, depth);
    if (!fs?.length) return isGiven || this.isPut(call) || (q.to === "change" && this.isTouched(call, q.p)) ? null : NONE;
    // (What the function puts elsewhere counts as changed: it may be given back from there.)
    return union([q.to === "change" ? all("change") : NONE, isGiven ? all("result") : NONE]);
  }

  private isNameChanged(d: ts.VariableDeclaration | ts.BindingElement, q: Asked, depth: number): boolean {
    if (depth > 8) return true;
    if (!ts.isIdentifier(d.name)) return d.name.elements.some((b) => ts.isBindingElement(b) && this.isNameChanged(b, q, depth + 1));
    return this.a.refsOf(d).some((r) => r !== d.name && !isSet(r) && this.isChanged(r as ts.Expression, q, depth + 1));
  }
  /** Whether what `e` gives, a part of what `p` holds, may be changed by where it is used. */
  private isChanged(e: ts.Expression, q: Asked, depth: number): boolean {
    const x = outerOf(e) as ts.Expression;
    const up = x.parent;
    if (depth > 24 || writeOf(x) !== undefined || ts.isDeleteExpression(up)) return true;
    const isCallee = ts.isCallExpression(up) && up.expression === x;
    if (!isCallee && (this.isValue(x) || this.isOnlyAsked(x, q))) return false;
    if (isCallee) return (q.to === "change" && this.isTouched(up, q.p)) || this.isChanged(up, q, depth + 1);
    if (ts.isCallExpression(up)) return isAny(this.ofArgument(up, up.arguments.indexOf(x), q, depth + 1));
    if ((ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up)) && up.expression === x) return this.isChanged(up, q, depth + 1);
    if (ts.isVariableDeclaration(up) && up.initializer === x) return this.isNameChanged(up, q, depth + 1);
    if (ts.isForOfStatement(up) && up.expression === x && ts.isVariableDeclarationList(up.initializer)) return this.isNameChanged(up.initializer.declarations[0]!, q, depth + 1);
    if (ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      // (`seen = await read(input)`)
      const d = up.right === x && ts.isIdentifier(up.left) ? this.a.declOf(up.left) : undefined;
      return !d || !ts.isVariableDeclaration(d) || !isIn(d, q.p.parent) || this.isNameChanged(d, q, depth + 1) || this.isChanged(up, q, depth + 1);
    }
    if (ts.isAwaitExpression(up) || ts.isConditionalExpression(up) || ts.isBinaryExpression(up)) return this.isChanged(up, q, depth + 1);
    // (`check({ cache: input.cache })`, `return { ok, seen }`)
    if (ts.isPropertyAssignment(up) || ts.isShorthandPropertyAssignment(up)) {
      const o = outerOf(up.parent) as ts.Expression;
      return ts.isCallExpression(o.parent) && o.parent.expression !== o ? isAny(this.ofArgument(o.parent, o.parent.arguments.indexOf(o), q, depth + 1), keyOf(up.name)) : this.isChanged(o, q, depth + 1);
    }
    return true;
  }
  /** Whether a call puts what it is given in something else: `out.push(x)`. (Of a function of the app, what it does with it is asked there.) */
  private isPut(call: ts.CallExpression): boolean {
    const callee = skipOuter(call.expression);
    return !this.targets(call.expression)?.length && ts.isPropertyAccessExpression(callee) && PUTS.has(callee.name.text);
  }
  /** `if (x)`, `!x`, `x === y`, `typeof x`, `return x`: nothing is done to it there. (What a function gives is asked where it is called.) */
  private isOnlyAsked(x: ts.Expression, { p, to }: Asked): boolean {
    const up = x.parent;
    const f = ts.isReturnStatement(up) ? fnOf(up) : isFnNode(up) && up.body === x ? up : undefined;
    if (f) return f === p.parent && to === "change";
    if (ts.isIfStatement(up) || ts.isPrefixUnaryExpression(up) || ts.isTypeOfExpression(up) || ts.isExpressionStatement(up) || ts.isTemplateSpan(up)) return true;
    if (ts.isConditionalExpression(up)) return up.condition === x;
    return ts.isBinaryExpression(up) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword].includes(up.operatorToken.kind);
  }
}
/** What is asked, and of which parameter. */
interface Asked {
  readonly p: ts.ParameterDeclaration;
  readonly to: To;
}
/** Whether one of the parts, or `key`, is meant. */
const isAny = (parts: Parts, key?: string): boolean => !parts || (key === undefined ? parts.size > 0 : parts.has(key));
const isIn = (d: ts.Node, n: ts.Node): boolean => n.pos <= d.pos && d.end <= n.end && d.getSourceFile() === n.getSourceFile();
/** `seen` of `seen = x`: what it held is not changed. */
const isSet = (r: ts.Node): boolean => ts.isBinaryExpression(r.parent) && r.parent.left === r && r.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
