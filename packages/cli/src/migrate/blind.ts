// A function of the app that a package may run (`ember migrate convex`, packaged.ts): `sortKey: (book) => book._creationTime`.
//
// What a package gives it is not known: a document, or the `ctx`. So it is followed as if each of its parameters were, or held at any
// depth, a `ctx` with what a builder kept. It is `blind` when it cannot come to it: it names no state's key and no computed one (but of a constant with plain
// values that nothing changes, `RANK[book.kind]`), asks for no list of members, uses no `this` nor `arguments`, puts nothing outside itself, and all it calls is of the language, by a name
// that is known, or a function of the app that is blind too. What is not listed here is not blind.

import ts from "typescript";
import { isFnNode, keyOf, outerOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";

/** What of the language only makes a value of what it is given. */
const MAKES = new Set(["String", "Number", "Boolean", "BigInt", "Date", "Set", "Map", "Array", "Error", "RangeError", "TypeError", "ConvexError", "parseInt", "parseFloat", "isNaN", "isFinite"]);
/** The methods of the language's own values, by name. (`toString` of any object is the app's to write.) */
const METHODS = new Set([String, Number, Array, Date, Set, Map, Promise, RegExp].flatMap((c) => Object.getOwnPropertyNames(c.prototype)).filter((x) => !(x in Object.prototype)));
const PLAIN = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void;
const PUTS = new Set(["push", "unshift", "splice", "fill", "set", "add", "copyWithin"]);

export class Blind {
  private readonly a: Analysis;
  private readonly keys: ReadonlySet<string>;
  /** Whether nothing puts more into what a name has than its literal says (`Packaged.isUntouched`). */
  private readonly isUntouched: (d: ts.Declaration) => boolean;
  private readonly known = new Map<ts.Node, boolean>();
  constructor(a: Analysis, keys: ReadonlySet<string>, isUntouched: (d: ts.Declaration) => boolean) {
    this.a = a;
    this.keys = keys;
    this.isUntouched = isUntouched;
  }

  is(fn: ts.SignatureDeclaration): boolean {
    const hit = this.known.get(fn);
    if (hit !== undefined) return hit;
    // (One that calls itself is, unless something else in it is not.)
    this.known.set(fn, true);
    const out = isFnNode(fn) && !!fn.body && this.sees(fn);
    if (!out) this.known.clear();
    this.known.set(fn, out);
    return out;
  }

  private sees(fn: FnNode): boolean {
    const { a } = this;
    const isInside = (d: ts.Node | undefined): boolean => !!d && d.getSourceFile() === fn.getSourceFile() && fn.pos <= d.pos && d.end <= fn.end;
    /** Whether what an expression is a member of is a name of this function, or no name. */
    const isLocal = (e: ts.Expression): boolean => {
      let x = skipOuter(e);
      while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isCallExpression(x)) x = skipOuter(x.expression);
      return !ts.isIdentifier(x) || isInside(a.symbolOf(x)?.declarations?.[0]);
    };
    const isLanguage = (d: ts.Declaration | undefined): boolean => !d || a.program.isSourceFileDefaultLibrary(d.getSourceFile());
    const isKey = (key: string | undefined): boolean => key === undefined || this.keys.has(key);
    /** What is called: a function that is written there, one of the app, or of the language. */
    const mayCall = (n: ts.CallExpression | ts.NewExpression): boolean => {
      const callee = skipOuter(n.expression);
      if (isFnNode(callee)) return true;
      const by = ts.isPropertyAccessExpression(callee) ? callee : undefined;
      if (!by && !ts.isIdentifier(callee)) return false;
      const d = a.declOf(by ? by.name : callee);
      const fns = ts.isCallExpression(n) && d && a.inProject(d) ? a.callers.records.calledAt(callee) : undefined;
      if (fns) return fns.length > 0 && fns.every((f) => isInside(f) || this.is(f));
      if (!by) return MAKES.has((callee as ts.Identifier).text) && (isLanguage(d) || (callee as ts.Identifier).text === "ConvexError");
      if (!isLanguage(d)) return false;
      const on = skipOuter(by.expression);
      if (ts.isIdentifier(on) && !isInside(a.symbolOf(on)?.declarations?.[0]) && isLanguage(a.declOf(on))) return /^(Math|Number|String|Date|Array)$/.test(on.text);
      // (`stores.get("a")` of outside, that something may be put in.)
      // (Nor `stores.forEach((s) => { s.last = book; })`: what a function gets of it is outside too.)
      return METHODS.has(by.name.text) && (isLocal(on) || (!PUTS.has(by.name.text) && isPlain(a.checker.getTypeAtLocation(n)) && !n.arguments?.some((x) => !isValue(x))));
    };
    /** A value of the app from outside: a blind function, or nothing that has members. (`const s = store; s.kept = book;`) */
    const mayHold = (e: ts.Expression): boolean => {
      const d = ts.isIdentifier(e) ? a.declOf(e) : ts.isPropertyAccessExpression(e) ? a.declOf(e.name) : undefined;
      // (`const s: any = store.inner;`: a member of outside that nothing declares.)
      if (!d) return ts.isIdentifier(e) || isLocal(e) || isPlain(a.checker.getTypeAtLocation(e));
      if (!a.inProject(d) || isInside(d)) return true;
      if (ts.isClassLike(d)) return false;
      const f = ts.isIdentifier(e) ? a.functionOf(e) : undefined;
      if (f) return this.is(f);
      return isPlain(a.checker.getTypeAtLocation(e));
    };
    /** Whether an argument is no function, nor anything that may be one. */
    const isValue = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      return !isFnNode(x) && !ts.isSpreadElement(x) && !(ts.isIdentifier(x) && a.functionOf(x)) && typesOf(a, e).every(isNoFunction);
    };
    /** A constant of the app with plain values only, written there, that nothing changes: `RANK[book.kind]`. No key of it gives a `ctx`. */
    const isTable = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
      const o = init && skipOuter(init);
      return !!o && !isInside(o) && hasPlainOnly(a, o) && this.isUntouched(a.declOf(x)!);
    };
    const visit = (n: ts.Node): boolean => {
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return true;
      if (n.kind === ts.SyntaxKind.ThisKeyword || n.kind === ts.SyntaxKind.SuperKeyword || n.kind === ts.SyntaxKind.ImportKeyword) return false;
      if (ts.isClassLike(n) || ts.isTaggedTemplateExpression(n) || ts.isForInStatement(n) || ts.isMetaProperty(n)) return false;
      if (ts.isIdentifier(n)) {
        const p = n.parent;
        const isName = (ts.isPropertyAccessExpression(p) && p.name === n) || (!ts.isShorthandPropertyAssignment(p) && !ts.isComputedPropertyName(p) && (p as ts.NamedDeclaration).name === n) || (ts.isBindingElement(p) && p.propertyName === n);
        if (isName) return true;
        if (n.text === "arguments" || n.text === "eval" || n.text === "globalThis") return false;
        // (What is asked for a member is judged there.)
        return ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === n) || (ts.isCallExpression(p) && p.expression === n) || mayHold(n);
      }
      if (ts.isPropertyAccessExpression(n)) {
        if (isKey(n.name.text)) return false;
        if (!(ts.isCallExpression(n.parent) && n.parent.expression === n) && !mayHold(n)) return false;
      } else if (ts.isElementAccessExpression(n)) {
        const i = skipOuter(n.argumentExpression);
        const p = outerOf(n).parent;
        // (By a key of type `any` it is of that type: the values that are written there say it, of what is not called nor asked for a member.)
        const isRead = () => isPlain(a.checker.getTypeAtLocation(n)) || (!!(a.checker.getTypeAtLocation(n).flags & ts.TypeFlags.Any) && !((ts.isCallExpression(p) || ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === outerOf(n)));
        if (ts.isStringLiteralLike(i) || ts.isNumericLiteral(i) ? isKey(i.text) || !mayHold(n) : !isTable(n.expression) || !isRead()) return false;
      } else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
        if (!n.dotDotDotToken && isKey(keyOf(n.propertyName ?? n.name))) return false;
      } else if (ts.isBinaryExpression(n)) {
        const op = n.operatorToken.kind;
        if (op === ts.SyntaxKind.InKeyword) return false;
        if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) {
          const to = skipOuter(n.left);
          if (ts.isObjectLiteralExpression(to) || ts.isArrayLiteralExpression(to) || !isLocal(to)) return false;
        }
      } else if (ts.isThrowStatement(n)) {
        if (!ts.isNewExpression(skipOuter(n.expression))) return false;
      } else if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        if (!mayCall(n)) return false;
      }
      return !ts.forEachChild(n, (x) => !visit(x));
    };
    return fn.parameters.every(visit) && visit(fn.body!);
  }
}

/** Whether a type says that its values are no functions. (`any` and `T` do not.) */
const isNoFunction = (t: ts.Type): boolean =>
  t.isUnionOrIntersection() ? t.types.every(isNoFunction) : !(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter | ts.TypeFlags.NonPrimitive)) && !t.getCallSignatures().length;
/** The types of an expression, and of what a cast in it is of: `store as unknown as number` is no number. */
const typesOf = (a: Analysis, e: ts.Expression): ts.Type[] => [e, skipOuter(e)].map((x) => a.checker.getTypeAtLocation(x));
/** Whether each value that a literal has is plain: also what a key of type `any` finds there. */
export const hasPlainOnly = (a: Analysis, o: ts.Expression): boolean => {
  const isPlainValue = (v: ts.Expression) => !ts.isSpreadElement(v) && typesOf(a, v).every(isPlain);
  if (ts.isArrayLiteralExpression(o)) return o.elements.every(isPlainValue);
  return ts.isObjectLiteralExpression(o) && o.properties.every((p) => ts.isPropertyAssignment(p) && keyOf(p.name) !== undefined && isPlainValue(p.initializer));
};
/** Whether a value of the type has no members of its own. */
const isPlain = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(isPlain) : t.isIntersection() ? t.types.some(isPlain) : !!(t.flags & PLAIN));
