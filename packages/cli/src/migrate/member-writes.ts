// Which functions of an object may be another by the time they are called (`ember migrate convex`):
//
//   const may = checks(ctx); may.book = async () => (await fetch(url)).ok; await may.book(row);
//
// The checker names the declaration of `book`, the one in the literal that `checks` returns, and not what is there now. So every
// place that may put a function in a member is looked at once: `x.book = f`, `x[key] = f`, `Object.assign(x, { book: f })`,
// `Object.defineProperty(x, "book", ...)`, `Reflect.set(x, "book", f)`. It may be the member that is asked for when the type of `x`
// has that very declaration, or when the object that has it may go by that type (`function swap(m: Rules) { m.book = ... }`).
// Which object `x` is, is not asked: a write to one of them counts for all that one literal makes.
//
// It may also be another from the start, in an object that is written elsewhere and goes by the type that `checks` gives:
//
//   const given: { may?: Checks } = {}; given.may = { book: async () => (await fetch(url)).ok };
//
// So every expression whose own type is not the one that its place asks for is looked at too (`others`): what the place says is
// the `book` of `checks` is there the `book` of what is given.
// Not seen: a write by a key through plain `any` (`const loose: any = may; loose[key] = f`), which is how most apps fill a record.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, keyOf, outerOf, skipOuter, writeOf } from "./analyze.ts";
import { isLogicalWrite } from "./records.ts";

/** A member of `of` is given `value`; `name` is undefined for one that is computed, `value` where it is not seen. */
interface Write {
  at: ts.Node;
  of: ts.Type;
  name: string | undefined;
  value: ts.Type | undefined;
  /** What is written, where it is said there: `f` of `x.book = f`. */
  by?: ts.Expression | undefined;
}
const isOpen = (t: ts.Type | undefined): boolean => !t || !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
const isCalled = (t: ts.Type | undefined): boolean => !!t && (t.isUnion() ? t.types : [t]).some((x) => x.getCallSignatures().length > 0);

/** Where a member gets another function. `isAnother`: the member of another object, that goes by the type of the first; `hasOther`: there is one, also where the first is written. */
interface Again {
  readonly at: ts.Node;
  readonly isAnother?: boolean;
  /** Each of those objects is a `new Proxy(...)`, written where the type is asked for. */
  readonly isProxied?: boolean;
  readonly hasOther?: boolean;
}

export class MemberWrites {
  private readonly a: Analysis;
  private all: readonly Write[] | undefined;
  private readonly known = new Map<ts.Node, Again | null>();
  private others: ReadonlyMap<ts.Node, ts.Node> | undefined;
  constructor(a: Analysis) {
    this.a = a;
  }

  /** What may put another function where `d`, a member of an object or of a class, is declared. */
  of(d: ts.Declaration): Again | undefined {
    let at = this.known.get(d);
    if (at === undefined) {
      const name = (d as ts.NamedDeclaration).name;
      const key = name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isPrivateIdentifier(name)) ? name.text : undefined;
      const isMember = key !== undefined && (ts.isObjectLiteralElement(d) || ts.isClassElement(d));
      const write = isMember ? (this.all ??= this.find()).find((w) => (w.name === undefined || w.name === key) && this.mayBe(w, d, key)) : undefined;
      const other = isMember ? (this.others ??= new Exchanges(this.a).all).get(d) : undefined;
      at = write ? { at: write.at, hasOther: !!other } : other ? { at: other, isAnother: true, hasOther: true, isProxied: isProxy(other) } : null;
      this.known.set(d, at);
    }
    return at ?? undefined;
  }
  private members: Map<string, Array<ts.Expression | FnNode>> | undefined;
  /**
   * Every function that may be called where `d`, a member that may be another (`of`), is named: its own, those that are written there,
   * and those of the members of that name whose type is that of `d`. Undefined when one of them is not seen.
   */
  insteadOf(d: ts.Declaration): readonly FnNode[] | undefined {
    const { a } = this;
    const { checker } = a;
    if (!this.members) {
      const members = (this.members = new Map());
      a.eachFile(function visit(n: ts.Node): void {
        const is = ts.isMethodDeclaration(n) || ts.isGetAccessor(n) ? (n as FnNode) : ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n) ? n.initializer : ts.isShorthandPropertyAssignment(n) ? n.name : undefined;
        const key = is && keyOf((n as ts.PropertyAssignment).name);
        if (key !== undefined) members.set(key, [...(members.get(key) ?? []), is]);
        ts.forEachChild(n, visit);
      });
    }
    const name = keyOf((d as ts.PropertyAssignment).name);
    const type = checker.getTypeAtLocation(d);
    const out = new Set<FnNode>();
    const add = (x: ts.Expression | FnNode | undefined): boolean => {
      const t = x && checker.getTypeAtLocation(x);
      if (t && !isOpen(t) && (!isCalled(t) || !checker.isTypeAssignableTo(t, type))) return true;
      const f = !x || ts.isGetAccessor(x) ? undefined : isFnNode(x) ? x : a.functionOf(x);
      if (f?.body) out.add(f);
      return !!f?.body;
    };
    const own = a.fnOfDecl(d);
    const all = [...(own ? [own] : []), ...((name !== undefined && this.members.get(name)) || [])].map(add);
    const later = (this.all ??= this.find()).filter((w) => (w.name === undefined || w.name === name) && name !== undefined && this.mayBe(w, d, name));
    return all.every(Boolean) && later.every((w) => add(w.by)) ? [...out] : undefined;
  }
  private mayBe({ of, name, value }: Write, d: ts.Declaration, key: string): boolean {
    const { checker } = this.a;
    // (By `any`, one of that name: `(may as any)[key] = value` is what most apps fill a plain record with.)
    if (isOpen(of)) return name !== undefined && isCalled(value);
    if (checker.getApparentType(of).getProperty(key)?.declarations?.includes(d)) return true;
    return isCalled(value) && ts.isObjectLiteralExpression(d.parent) && this.goesBy(d.parent, checker.getNonNullableType(of));
  }
  /** Whether an object may go by the type `t`. (Not by `{}` or `object`, which say nothing of what is there; what it has more is no reason against it.) */
  private goesBy(o: ts.ObjectLiteralExpression, t: ts.Type): boolean {
    const { checker } = this.a;
    const own = checker.getTypeAtLocation(o);
    if (checker.getIndexInfosOfType(t).length) return checker.isTypeAssignableTo(own, t);
    const all = checker.getPropertiesOfType(t);
    return all.length > 0 && all.every((p) => {
      const q = own.getProperty(p.name);
      return q ? checker.isTypeAssignableTo(checker.getTypeOfSymbolAtLocation(q, o), checker.getTypeOfSymbolAtLocation(p, o)) : !!(p.flags & ts.SymbolFlags.Optional);
    });
  }

  private find(): Write[] {
    const { checker } = this.a;
    const out: Write[] = [];
    // (`(may as any).book = f`: what `may` is.)
    const typeOf = (e: ts.Expression): ts.Type => checker.getTypeAtLocation(skipOuter(e));
    const put = (to: ts.Expression, name: string | undefined, value: ts.Type | undefined, by?: ts.Expression): void => {
      if (isOpen(value) || isCalled(value)) out.push({ at: outerOf(to).parent, of: typeOf(to), name, value, by });
    };
    /** Every member of `from`, which `to` is given. */
    const putAll = (to: ts.Expression, from: ts.Expression): void => {
      const t = typeOf(from);
      if (isOpen(t)) return put(to, undefined, undefined);
      for (const p of checker.getPropertiesOfType(t)) put(to, p.name, checker.getTypeOfSymbolAtLocation(p, from));
      for (const i of checker.getIndexInfosOfType(t)) put(to, undefined, i.type);
    };
    const nameIn = (e: ts.Expression | undefined): string | undefined => (e && ts.isStringLiteralLike(skipOuter(e)) ? (skipOuter(e) as ts.StringLiteralLike).text : undefined);
    const visit = (n: ts.Node): void => {
      if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
        const to = writeOf(outerOf(n) as ts.Expression);
        if (to !== undefined) put(n.expression, ts.isPropertyAccessExpression(n) ? n.name.text : nameIn(n.argumentExpression), to === "other" ? undefined : typeOf(to), to === "other" ? undefined : to);
      } else if (ts.isCallExpression(n)) {
        const callee = skipOuter(n.expression);
        const [to, by, ...rest] = n.arguments;
        if (to && by && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
          const what = `${callee.expression.text}.${callee.name.text}`;
          if (what === "Object.assign") for (const x of [by, ...rest]) ts.isSpreadElement(x) ? put(to, undefined, undefined) : putAll(to, x);
          else if (what === "Object.defineProperties") for (const p of checker.getPropertiesOfType(typeOf(by))) put(to, p.name, undefined);
          else if (what === "Object.defineProperty") put(to, nameIn(by), undefined);
          else if (what === "Reflect.set") put(to, nameIn(by), rest[0] && typeOf(rest[0]));
        }
      }
      ts.forEachChild(n, visit);
    };
    this.a.eachFile(visit);
    return out;
  }
}

/** Members that are the function of one object by the type of a place, and that of another by what is put there. */
class Exchanges {
  /** The member that the type names, to where another object is given for it. */
  readonly all = new Map<ts.Node, ts.Node>();
  private readonly a: Analysis;
  private readonly checker: ts.TypeChecker;
  private readonly holds = new Map<ts.Type, boolean>();
  /** What was compared, and what was for a `Proxy`: another object of that type is asked for too, and is the one that is named. */
  private readonly asked = [new Map<ts.Type, Set<ts.Type>>(), new Map<ts.Type, Set<ts.Type>>()] as const;
  constructor(a: Analysis) {
    this.a = a;
    this.checker = a.checker;
    a.eachFile((n) => this.visit(n));
  }

  private visit(n: ts.Node): void {
    if (ts.isExpression(n) && isPut(n)) this.given(n, this.checker.getContextualType(n));
    // (Of two that have the same type the checker keeps one: `on ? checks(ctx) : others()`, `[checks(ctx), others()]`.)
    if (ts.isConditionalExpression(n)) this.into(n, [n.whenTrue, n.whenFalse]);
    else if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken)) this.into(n, [n.left, n.right]);
    else if (ts.isArrayLiteralExpression(n)) {
      const item = this.checker.getIndexTypeOfType(this.checker.getTypeAtLocation(n), ts.IndexKind.Number);
      for (const x of n.elements) if (!ts.isSpreadElement(x)) this.given(x, item);
    } else if (isFnNode(n) && n.body) {
      const s = this.checker.getSignatureFromDeclaration(n);
      const back = s && this.checker.getReturnTypeOfSignature(s);
      for (const r of this.a.returnsOf(n)) if (r) this.given(r, back && isAsync(n) ? this.checker.getAwaitedType(back) : back);
    }
    ts.forEachChild(n, (m) => this.visit(m));
  }
  private into(n: ts.Expression, xs: readonly ts.Expression[]): void {
    const t = this.checker.getTypeAtLocation(n);
    for (const x of xs) this.given(x, t);
  }
  private given(x: ts.Expression, t: ts.Type | undefined): void {
    if (!t || !this.mayHold(t)) return;
    const y = skipOuter(x);
    if (y.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(y) && y.text === "undefined")) return;
    // (What a cast says of `x` is what is asked in the cast.)
    this.compare(this.checker.getTypeAtLocation(x), t, x, 0);
  }

  /** Whether a type has a member that is written in an object of the app, however deep. */
  private mayHold(t: ts.Type, depth = 0): boolean {
    if (depth > DEPTH || isOpen(t) || !(t.flags & (ts.TypeFlags.Object | ts.TypeFlags.UnionOrIntersection))) return false;
    const known = this.holds.get(t);
    if (known !== undefined) return known;
    this.holds.set(t, false);
    const is = this.partsOf(t).some((p) => this.membersOf(p).some((m) => this.isMade(m) || this.mayHold(this.typeOf(m), depth + 1)) || this.within(p).some((q) => this.mayHold(q, depth + 1)));
    // (Not known of one that was cut short.)
    if (is || !depth) this.holds.set(t, is);
    else this.holds.delete(t);
    return is;
  }
  private partsOf(t: ts.Type): readonly ts.Type[] {
    return t.isUnion() ? t.types : [t];
  }
  /** Those that the app declares. */
  private membersOf(t: ts.Type): ts.Symbol[] {
    if (!(t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return [];
    return this.checker.getPropertiesOfType(t).filter((p) => p.declarations?.some((d) => this.a.inProject(d)));
  }
  private typeOf(p: ts.Symbol): ts.Type {
    return this.checker.getTypeOfSymbol(p);
  }
  private isMade(p: ts.Symbol): boolean {
    return !!p.declarations?.some((d) => ts.isObjectLiteralElement(d) || ts.isClassElement(d)) && isCalled(this.typeOf(p));
  }
  /** What a list, a Promise or a function holds or gives. */
  private within(t: ts.Type): readonly ts.Type[] {
    const args = (ts as unknown as { getObjectFlags(t: ts.Type): number }).getObjectFlags(t) & ts.ObjectFlags.Reference ? this.checker.getTypeArguments(t as ts.TypeReference) : [];
    return [...args, ...t.getCallSignatures().slice(0, 1).map((s) => this.checker.getReturnTypeOfSignature(s))];
  }

  /** What is of the type `s`, where `t` is asked for. */
  private compare(s: ts.Type, t: ts.Type, at: ts.Node, depth: number): void {
    if (s === t || depth > DEPTH || !this.mayHold(t)) return;
    const asked = this.asked[isProxy(at) ? 1 : 0];
    const seen = asked.get(t) ?? new Set();
    asked.set(t, seen);
    if (seen.has(s)) return;
    seen.add(s);
    const to = this.partsOf(t);
    for (const one of this.partsOf(s)) {
      if ((!isOpen(one) && !(one.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection | ts.TypeFlags.TypeParameter))) || to.includes(one)) continue;
      const fit = to.length > 1 ? to.filter((x) => this.checker.isTypeAssignableTo(one, x)) : to;
      for (const x of fit.length ? fit : to) this.members(one, x, at, depth);
    }
  }
  private members(s: ts.Type, t: ts.Type, at: ts.Node, depth: number): void {
    const open = isOpen(s);
    for (const m of this.membersOf(t)) {
      const own = open ? undefined : this.checker.getApparentType(s).getProperty(m.name);
      if (this.isMade(m)) {
        // (One that it does not have is none: the type says so, or the call would throw.)
        if (open || (own && !own.declarations?.some((d) => m.declarations!.includes(d)))) for (const d of m.declarations!) if (!this.all.has(d) || (!isProxy(at) && isProxy(this.all.get(d)!))) this.all.set(d, at);
      } else if (open || own) this.compare(open ? s : this.typeOf(own!), this.typeOf(m), at, depth + 1);
    }
    const [from, to] = [open ? [] : this.within(s), this.within(t)];
    to.forEach((x, i) => (open || from[i]) && this.compare(open ? s : from[i]!, x, at, depth + 1));
  }
}
/** `new Proxy(desk, { get })`, which is of any type where its handler says no other. */
const isProxy = (n: ts.Node): boolean => ((x) => ts.isNewExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === "Proxy")(skipOuter(n as ts.Expression));
/** Whether an expression is what something else gets: a name, a member, a parameter, what a function gives. */
function isPut(x: ts.Expression): boolean {
  const p = x.parent;
  if (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p) || ts.isBindingElement(p)) return p.initializer === x;
  if (ts.isShorthandPropertyAssignment(p)) return p.name === x;
  if (ts.isBinaryExpression(p)) return p.right === x && (p.operatorToken.kind === ts.SyntaxKind.EqualsToken || isLogicalWrite(p));
  if (ts.isCallExpression(p) || ts.isNewExpression(p)) return !!p.arguments?.includes(x);
  return ts.isAsExpression(p) || ts.isTypeAssertionExpression(p) || ts.isSatisfiesExpression(p) || ts.isReturnStatement(p) || ts.isJsxExpression(p) || (ts.isArrowFunction(p) && p.body === x);
}
/** How deep a type is looked into: `{ given: { may: { book } } }`. */
const DEPTH = 3;
