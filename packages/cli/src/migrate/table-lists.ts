// The tables that a loop registers triggers on (`ember migrate convex`, #240), where the list is not written in the loop:
//
//   export const SHELVES = { novel: { table: "novels" }, atlas: { table: "maps" } } as const;
//   export const KINDS = Object.keys(SHELVES) as Kind[];
//   export const STOCK = Array.from(new Set(KINDS.map((kind) => SHELVES[kind].table)));
//   …
//   for (const table of STOCK) if (table !== "maps") count(table);
//
// A table that is left out has no trigger in Ember, and nobody is told. So the names are worked out here, as the module does when it
// loads, and only from values of the language: texts, numbers, objects and lists under `as const`, spreads of these, `Object.keys`,
// `values` and `entries`, `map` and `filter` with an arrow that reads members and compares, `Set`, `Array.from`. Anything else is
// not read, and the item names it. A type is no proof: a cast may say anything.
//
// The names are those of the moment the modules load, so nothing may change what they are made of, in any file: each use of such a
// constant is one of those listed in `use`, which change nothing and leave it with code that is seen.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, keyOf, norm, outerOf, paramsOf, skipOuter, usesArguments, writeOf } from "./analyze.ts";
import { isOwn } from "./references.ts";

/** What is not read, and why. */
export class Unread extends Error {
  readonly at: ts.Node;
  readonly why: string;
  constructor(at: ts.Node, why: string) {
    super(why);
    this.at = at;
    this.why = why;
  }
}
/** An item names this many. */
export const MOST_NAMED = 3;
/** A member that is not one of these values: no matter until something looks at it. */
class Opaque {
  readonly by: Unread;
  constructor(by: Unread) {
    this.by = by;
  }
}
/** One that is read, of a constant that `uses` may change: no matter either, until something looks at it. */
class Loose extends Opaque {
  readonly v: Exclude<Value, Opaque>;
  readonly uses: readonly Unread[];
  constructor(v: Exclude<Value, Opaque>, uses: readonly Unread[]) {
    super(uses[0]!);
    this.v = v;
    this.uses = uses;
  }
}
/** A list, or a `Set`. */
class List {
  readonly items: readonly Value[];
  constructor(items: readonly Value[]) {
    this.items = items;
  }
}
class Rec {
  /** (An object without a prototype: its keys are in the order JavaScript has them, numbers first.) */
  readonly of: Readonly<Record<string, Value>>;
  /** It may have members that are not here. */
  readonly isPart: boolean;
  constructor(of: Record<string, Value>, isPart = false) {
    this.of = of;
    this.isPart = isPart;
  }
}
type Plain = string | number | boolean | null | undefined;
type Value = Plain | Opaque | List | Rec;
type Env = ReadonlyMap<ts.Declaration, Value>;

const isHolder = (v: Value): v is List | Rec => v instanceof List || v instanceof Rec;
const isPlain = (v: Value): v is Plain => !isHolder(v) && !(v instanceof Opaque);
const inside = (v: Value): readonly Value[] => (v instanceof Rec ? Object.values(v.of) : v instanceof List ? v.items : []);
/** The object, or the list, that a cast is written on: under `as const` or not. */
function isConst(e: ts.Expression): boolean {
  for (let x = e; ; x = x.expression) {
    if (ts.isAsExpression(x) && ts.isConstTypeReference(x.type)) return true;
    if (!(ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isSatisfiesExpression(x) || ts.isNonNullExpression(x))) return false;
  }
}
const isWritten = (e: ts.Expression): boolean => ts.isArrayLiteralExpression(skipOuter(e)) || ts.isObjectLiteralExpression(skipOuter(e));

const set = (names: string): ReadonlySet<string> => new Set(names.split(" "));
/** Methods of a list, or of a `Set`, that are given nothing of it. */
const ASKS = set("has includes indexOf lastIndexOf join");
/** Those that give what is in it to a function. */
const GOES_OVER = set("some every find findIndex findLast findLastIndex filter map flatMap forEach");
/** Those that answer a list of the same. */
const COPIES = set("filter slice toReversed");
const ONE_OF = set("find findLast at");
const COMPARES = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
/** Members that JavaScript calls by itself: with the object as their `this`. */
const IMPLIED = set("toJSON toString valueOf");
/** More uses than this, or one that goes further, are not followed. */
const MOST = 5000;
const MOST_DEEP = 100;

export class TableLists {
  private readonly a: Analysis;
  /** What each constant is, or why it is not read; and the uses that may change it, or what it is made of. */
  private readonly known = new Map<ts.VariableDeclaration, { v: Exclude<Value, Opaque> | Unread; uses: readonly Unread[] }>();
  /** Those uses, of all that is being read. */
  private uses: Unread[] = [];
  private readonly open = new Set<ts.VariableDeclaration>();
  private steps = 0;
  private depth = 0;

  constructor(a: Analysis) {
    this.a = a;
  }

  /** The names in the list `e`; or what of it is not read, up to `MOST_NAMED`. (`where`: whether a loop does its work for a name, `if (table !== "maps")`.) */
  of(e: ts.Expression, each: ts.VariableDeclaration, where?: ts.Expression): { names: readonly string[] } | { unread: readonly Unread[] } {
    this.uses = [];
    const names = this.names(e, each, where);
    if (names instanceof Unread) this.note(names);
    return names instanceof Unread || this.uses.length ? { unread: this.uses.slice(0, MOST_NAMED) } : { names };
  }
  private names(e: ts.Expression, each: ts.VariableDeclaration, where?: ts.Expression): readonly string[] | Unread {
    try {
      if (isWritten(e) && !isConst(e)) throw new Unread(e, "it is not written `as const`");
      const list = this.value(e, new Map());
      if (!(list instanceof List)) throw new Unread(e, "it is not a list");
      const names = list.items.map((v) => {
        const x = this.seen(v);
        if (typeof x !== "string") throw new Unread(e, "not all that is in it is a text");
        return x;
      });
      const all = names.filter((name) => !where || this.isTrue(this.value(where, new Map([[each, name]]))));
      if (!all.length) throw new Unread(e, "no table is left in it");
      return all;
    } catch (x) {
      if (x instanceof Unread) return x;
      throw x;
    }
  }
  /** The constants that `e` names. */
  constantsIn(e: ts.Expression): ts.VariableDeclaration[] {
    const out = new Set<ts.VariableDeclaration>();
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n)) return;
      const d = ts.isIdentifier(n) ? this.a.declOf(n) : undefined;
      if (d && ts.isVariableDeclaration(d) && this.known.has(d)) out.add(d);
      ts.forEachChild(n, visit);
    };
    visit(e);
    return [...out];
  }

  // --------------------------------------------------------------------------------------------- what it is

  /** Keeps uses to name, each once. */
  private note(...all: readonly Unread[]): void {
    for (const x of all) if (!this.uses.some((y) => y.at === x.at)) this.uses.push(x);
  }
  private seen(v: Value): Exclude<Value, Opaque> {
    if (v instanceof Loose) {
      this.note(...v.uses);
      return v.v;
    }
    if (v instanceof Opaque) throw v.by;
    return v;
  }
  private isTrue(v: Value): boolean {
    const x = this.seen(v);
    return isHolder(x) || !!x;
  }
  private list(e: ts.Expression, env: Env): List {
    const v = this.value(e, env);
    if (!(v instanceof List)) throw new Unread(e, "it is not a list");
    return v;
  }
  /** A member, or an element: what is not read there is no matter yet. */
  private member(e: ts.Expression, env: Env): Value {
    const before = this.uses;
    this.uses = [];
    try {
      const v = this.value(e, env);
      return this.uses.length ? new Loose(v, this.uses) : v;
    } catch (x) {
      if (x instanceof Unread) return new Opaque(x);
      throw x;
    } finally {
      this.uses = before;
    }
  }
  private value(e: ts.Expression, env: Env): Exclude<Value, Opaque> {
    const x = skipOuter(e);
    if (ts.isStringLiteralLike(x)) return x.text;
    if (ts.isNumericLiteral(x)) return Number(x.text);
    if (x.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (x.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (x.kind === ts.SyntaxKind.NullKeyword) return null;
    if (ts.isArrayLiteralExpression(x)) return new List(x.elements.flatMap((el) => (ts.isSpreadElement(el) ? this.list(el.expression, env).items : [this.member(el, env)])));
    if (ts.isObjectLiteralExpression(x)) return this.record(x, env);
    if (ts.isIdentifier(x)) return this.named(x, x, env);
    if (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.ExclamationToken) return !this.isTrue(this.value(x.operand, env));
    if (ts.isBinaryExpression(x)) {
      const op = x.operatorToken.kind;
      // (Of an object too: a constant has the same one each time.)
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) return this.value(x.left, env) === this.value(x.right, env);
      if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken) return this.value(x.left, env) !== this.value(x.right, env);
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
        const left = this.value(x.left, env);
        return this.isTrue(left) === (op === ts.SyntaxKind.BarBarToken) ? left : this.value(x.right, env);
      }
    }
    if (ts.isPropertyAccessExpression(x) && !x.questionDotToken) {
      if (this.isModule(x.expression)) return this.named(x.name, x, env);
      return this.at(x, this.whole(x, env), x.name.text);
    }
    if (ts.isElementAccessExpression(x) && !x.questionDotToken) return this.at(x, this.whole(x, env), this.value(x.argumentExpression, env));
    if (ts.isCallExpression(x) && !x.questionDotToken) return this.called(x, env);
    if (ts.isNewExpression(x) && x.arguments?.length === 1 && this.isOfLanguage(x.expression, "Set")) {
      return new List([...new Set(this.list(x.arguments[0]!, env).items.map((v) => this.seen(v)))]);
    }
    throw new Unread(x, "it is not a value that is written there");
  }
  /** What `x` is a member of. (`process.env.TABLES` is named as it is, and not `process`.) */
  private whole(x: ts.PropertyAccessExpression | ts.ElementAccessExpression, env: Env): Exclude<Value, Opaque> {
    try {
      return this.value(x.expression, env);
    } catch (e) {
      throw e instanceof Unread && e.at === skipOuter(x.expression) ? new Unread(x, e.why) : e;
    }
  }
  private record(x: ts.ObjectLiteralExpression, env: Env): Rec {
    const of = Object.create(null) as Record<string, Value>;
    for (const p of x.properties) {
      if (ts.isSpreadAssignment(p)) {
        const from = this.value(p.expression, env);
        if (!(from instanceof Rec)) throw new Unread(p, "what is spread there is not an object");
        Object.assign(of, from.of);
        continue;
      }
      const key = ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name) ? p.name.text : ts.isNumericLiteral(p.name) ? String(Number(p.name.text)) : undefined;
      if (key === undefined || key === "__proto__" || IMPLIED.has(key) || ts.isAccessor(p)) throw new Unread(p, "it is no plain member");
      of[key] = ts.isMethodDeclaration(p) ? new Opaque(new Unread(p, "it is a function")) : this.member(ts.isPropertyAssignment(p) ? p.initializer : p.name, env);
    }
    return new Rec(of);
  }
  private at(x: ts.Expression, on: Value, key: Value): Exclude<Value, Opaque> {
    if (on instanceof Rec && (typeof key === "string" || typeof key === "number")) {
      if (Object.hasOwn(on.of, key)) return this.seen(on.of[key]);
      if (!(key in Object.prototype)) return undefined;
    }
    if (on instanceof List && typeof key === "number" && key in on.items) return this.seen(on.items[key]);
    throw new Unread(x, "it is not a member of an object that is written there");
  }
  private called(x: ts.CallExpression, env: Env): Exclude<Value, Opaque> {
    const callee = skipOuter(x.expression);
    const [arg] = x.arguments;
    if (x.arguments.length === 1 && !ts.isSpreadElement(arg!) && ts.isPropertyAccessExpression(callee) && !callee.questionDotToken) {
      const name = callee.name.text;
      if (this.isOfLanguage(callee.expression, "Object") && (name === "keys" || name === "values" || name === "entries")) {
        const on = this.value(arg!, env);
        if (!(on instanceof Rec)) throw new Unread(arg!, "it is not an object that is written there");
        return new List(name === "keys" ? Object.keys(on.of) : name === "values" ? Object.values(on.of) : Object.entries(on.of).map((x) => new List(x)));
      }
      if (this.isOfLanguage(callee.expression, "Array") && name === "from") return new List(this.list(arg!, env).items);
      const fn = skipOuter(arg!);
      if ((name === "map" || name === "filter") && ts.isArrowFunction(fn)) {
        const on = this.list(callee.expression, env);
        if (isAsync(fn) || fn.parameters.length !== 1 || ts.isBlock(fn.body)) throw new Unread(fn, "it is not an arrow that only gives a member, or a comparison, of the one it is given");
        const each = on.items.map((v) => [v, this.member(fn.body as ts.Expression, this.given(fn.parameters[0]!, v, env))] as const);
        return new List(name === "map" ? each.map(([, to]) => to) : each.filter(([, to]) => this.isTrue(to)).map(([v]) => v));
      }
    }
    throw new Unread(x, "what a call gives is not worked out");
  }
  /** What the names of a parameter are: `kind`, `{ table }`, `[kind, { table }]`. */
  private given(p: ts.ParameterDeclaration | ts.BindingElement, v: Value, env: Env): Env {
    if (p.dotDotDotToken || p.initializer) throw new Unread(p, "it has a default, or takes the rest");
    if (ts.isIdentifier(p.name)) return new Map([...env, [p, v]]);
    let out = env;
    for (const [i, x] of p.name.elements.entries()) {
      if (ts.isOmittedExpression(x)) continue;
      const key = ts.isArrayBindingPattern(p.name) ? i : x.propertyName ?? x.name;
      if (typeof key !== "number" && !ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) throw new Unread(x, "its key is worked out");
      out = this.given(x, this.at(x as unknown as ts.Expression, this.seen(v), typeof key === "number" ? key : key.text), out);
    }
    return out;
  }
  private named(id: ts.Identifier | ts.MemberName, x: ts.Expression, env: Env): Exclude<Value, Opaque> {
    if (ts.isIdentifier(x) && x.text === "undefined" && this.isLanguages(x)) return undefined;
    const d = this.a.declOf(id);
    if (d && env.has(d)) return this.seen(env.get(d));
    if (!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !ts.isVariableDeclarationList(d.parent) || !(d.parent.flags & ts.NodeFlags.Const)) throw new Unread(x, "it is not a constant of a module");
    if (!isOwn(d.getSourceFile()) || !d.initializer) throw new Unread(x, "only its type is there, not its value");
    const v = this.constant(d, x);
    // (`["loans", LAST]`: a text is written where it is.)
    if (isPlain(v)) throw new Unread(x, "it is a name of a text, or of no list");
    return v;
  }
  private constant(d: ts.VariableDeclaration, x: ts.Expression): Exclude<Value, Opaque> {
    if (this.open.has(d)) throw new Unread(x, "it is made of itself");
    let hit = this.known.get(d);
    if (!hit) {
      const before = this.uses;
      this.uses = [];
      this.open.add(d);
      hit = { v: this.made(d), uses: this.uses };
      this.open.delete(d);
      this.uses = before;
      this.known.set(d, hit);
    }
    this.note(...hit.uses);
    if (hit.v instanceof Unread) throw hit.v;
    return hit.v;
  }
  private made(d: ts.VariableDeclaration): Exclude<Value, Opaque> | Unread {
    try {
      if (isWritten(d.initializer!) && !isConst(d.initializer!)) throw new Unread(d, "it is not written `as const`");
      const v = this.value(d.initializer!, new Map());
      this.steps = this.depth = 0;
      this.follow(d, [v]);
      return v;
    } catch (e) {
      if (e instanceof Unread) return e;
      throw e;
    }
  }

  // ------------------------------------------------------------------------------------- that nothing changes it

  private readonly followed = new Map<ts.Node, Set<Value>>();
  /** Each use of a name of `vs`, in all files: those that may change it are kept in `uses`. */
  private follow(d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement, vs: readonly Value[]): void {
    let done = this.followed.get(d);
    if (!done) this.followed.set(d, (done = new Set()));
    const all = vs.filter((v) => isHolder(v) && !done.has(v));
    if (!all.length) return;
    for (const v of all) done.add(v);
    const { references } = this.a;
    const whole = references.exposed(d);
    if (whole) this.note(new Unread(whole, `it has the whole module of \`${norm(d.name, 40)}\`, which it may change`));
    for (const r of references.of(d)) {
      if (this.uses.length >= MOST_NAMED) return;
      try {
        this.use(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r, all);
      } catch (x) {
        if (!(x instanceof Unread)) throw x;
        this.note(x);
      }
    }
  }
  /** The names that a value is taken out by. */
  private bind(name: ts.BindingName, d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement, vs: readonly Value[]): void {
    if (ts.isIdentifier(name)) return this.follow(d, vs);
    for (const [i, x] of name.elements.entries()) {
      if (ts.isOmittedExpression(x)) continue;
      const key = x.propertyName ?? x.name;
      const known = ts.isArrayBindingPattern(name) ? i : ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
      if (x.dotDotDotToken) this.copied(x, vs);
      else this.bind(x.name, x, vs.flatMap((v) => this.under(v, known)));
    }
  }
  /** What is under a key, or under any. */
  private under(v: Value, key: string | number | undefined): readonly Value[] {
    if (key === undefined) return inside(v);
    return v instanceof Rec ? (Object.hasOwn(v.of, key) ? [v.of[key]] : []) : v instanceof List ? (typeof key === "number" ? [v.items[key]] : v.items) : [];
  }
  /** A list of its own, that the language makes of what is in another: what is done to it is no matter, but what is in it may be the same object. */
  private listed(call: ts.Expression, items: readonly Value[]): void {
    if (!items.every(isPlain)) this.use(call, [new List(items)]);
  }
  /** A copy has what is in it: texts and numbers are no matter, and an object in it is the same one. */
  private copied(at: ts.Node, vs: readonly Value[]): void {
    if (vs.some((v) => inside(v).some(isHolder))) throw this.lost(at);
  }
  /** `{ kind, shelf: SHELVES[kind] }`, `[KINDS, 1]`: where the object that has it goes. (`vs`: what is known of that.) */
  private held(member: ts.Node, vs: readonly Value[]): void {
    const by = member.parent;
    // (What has the object as its `this` may be called with nothing here that says so.)
    if (ts.isObjectLiteralExpression(by) && !by.properties.every((m) => ts.isSpreadAssignment(m) || ((ts.isPropertyAssignment(m) || ts.isShorthandPropertyAssignment(m)) && keyOf(m.name) !== undefined && !IMPLIED.has(keyOf(m.name)!)))) throw this.lost(member);
    if (!ts.isObjectLiteralExpression(by) && !ts.isArrayLiteralExpression(by)) throw this.lost(by);
    this.use(by, vs);
  }
  private lost(at: ts.Node): Unread {
    return new Unread(at, "it may be changed there");
  }

  /** One use of `vs`: it is one of these, or the value may be another by the time the loop runs. */
  private use(e: ts.Expression, vs: readonly Value[]): void {
    const p = outerOf(e).parent;
    if (++this.steps > MOST || this.depth > MOST_DEEP || writeOf(e) !== undefined || ts.isDeleteExpression(p)) throw this.lost(p);
    if (!vs.some(isHolder)) return;
    this.depth++;
    try {
      this.goes(e, vs);
    } finally {
      this.depth--;
    }
  }
  private goes(e: ts.Expression, vs: readonly Value[]): void {
    const x = outerOf(e) as ts.Expression;
    const p = x.parent;
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x) return this.read(p, vs);
    if (ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) {
      if (!vs.some((v) => inside(v).some(isHolder))) return;
      return this.held(p, ts.isSpreadElement(p) ? [new List(vs.flatMap(inside))] : vs);
    }
    if (ts.isArrayLiteralExpression(p)) return this.held(x, [new List(vs)]);
    if ((ts.isPropertyAssignment(p) && p.initializer === x) || ts.isShorthandPropertyAssignment(p)) {
      // (What else it has is not looked at, but for a function that may be called on it.)
      const rest = p.parent.properties.flatMap((m) => (ts.isPropertyAssignment(m) && m !== p ? [[keyOf(m.name) ?? "", new Opaque(this.lost(skipOuter(m.initializer)))] as const] : []));
      return this.held(p, vs.map((v) => new Rec(Object.assign(Object.create(null) as Record<string, Value>, Object.fromEntries(rest), { [keyOf(p.name) ?? ""]: v }), true)));
    }
    if (ts.isExpressionStatement(p) || ts.isTemplateSpan(p) || ts.isTypeOfExpression(p) || ts.isExportAssignment(p) || (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken)) return;
    if (ts.isConditionalExpression(p)) return p.condition === x ? undefined : this.use(p, vs);
    if (ts.isIfStatement(p)) return;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (COMPARES.has(op) || (op === ts.SyntaxKind.InKeyword && p.right === x)) return;
      if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(op)) return this.use(p, vs);
    }
    // (`asked = KINDS`, of a function or in a pattern: a name like any other. `constructor(readonly asked = KINDS)` makes a member of it.)
    if (ts.isParameter(p) && ts.isParameterPropertyDeclaration(p, p.parent)) throw this.lost(p);
    if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.initializer === x) return this.bind(p.name, p, vs);
    if (ts.isForInStatement(p)) return;
    if (ts.isForOfStatement(p) && !p.awaitModifier && ts.isVariableDeclarationList(p.initializer)) return this.bind(p.initializer.declarations[0]!.name, p.initializer.declarations[0]!, vs.flatMap(inside));
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) return this.returned(p, vs);
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression !== x) return this.givenTo(p, p.arguments!.indexOf(x), vs);
    throw this.lost(p);
  }
  /** `x.table`, `x[kind]`, `x.includes(name)`. */
  private read(p: ts.PropertyAccessExpression | ts.ElementAccessExpression, vs: readonly Value[]): void {
    const key = ts.isPropertyAccessExpression(p) ? p.name.text : ((k) => (ts.isStringLiteralLike(k) ? k.text : ts.isNumericLiteral(k) ? Number(k.text) : undefined))(skipOuter(p.argumentExpression));
    const callee = outerOf(p);
    const call = ts.isCallExpression(callee.parent) && callee.parent.expression === callee ? callee.parent : undefined;
    if (ts.isTaggedTemplateExpression(callee.parent)) throw this.lost(callee.parent);
    if (!call) {
      return this.use(p, vs.flatMap((v) => this.under(v, key)));
    }
    for (const v of vs) {
      if (v instanceof Rec) {
        // (Its `this` is the object, but for an arrow.)
        const all = this.under(v, key);
        // (`SHELVES[kind].link?.(id)`, of one that has none.)
        if (!all.length && !v.isPart && typeof key === "string" && !(key in Object.prototype)) continue;
        if (!all.length || !all.every((f) => f instanceof Opaque && ts.isArrowFunction(f.by.at))) throw this.lost(call);
      } else if (v instanceof List) this.method(call, ts.isPropertyAccessExpression(p) ? p.name.text : "", v);
    }
  }
  private method(call: ts.CallExpression, name: string, v: List): void {
    const [fn] = call.arguments;
    if (ASKS.has(name)) return;
    if (GOES_OVER.has(name)) {
      const x = fn && skipOuter(fn);
      if (!x || !["Boolean", "String", "Number"].some((name) => this.isOfLanguage(x, name))) {
        const f = x && (isFnNode(x) ? x : this.fnNamed(x));
        // (One with three parameters is given the list itself.)
        if (!f || paramsOf(f).length > 2 || paramsOf(f).some((q) => q.dotDotDotToken) || usesArguments(f)) throw this.lost(call);
        const [q] = paramsOf(f);
        if (q) this.bind(q.name, q, v.items);
      }
    } else if (!(COPIES.has(name) || ONE_OF.has(name))) throw this.lost(call);
    if (ONE_OF.has(name)) this.use(call, v.items);
    else if (COPIES.has(name)) this.listed(call, v.items);
  }
  /** What a function gives back goes to each of its calls. */
  private returned(p: ts.Node, vs: readonly Value[]): void {
    const f = ts.findAncestor(p, ts.isFunctionLike) as FnNode | undefined;
    const up = f && outerOf(f).parent;
    const on = up && ts.isCallExpression(up) && up.arguments[0] === outerOf(f) ? skipOuter(up.expression) : undefined;
    if (f && on && ts.isPropertyAccessExpression(on) && GOES_OVER.has(on.name.text) && this.isArray(on.expression)) {
      // (`KINDS.map((kind) => SHELVES[kind])`: the others ask it, or drop it.)
      if (on.name.text === "map") return this.use(up as ts.CallExpression, [new List(vs)]);
      if (on.name.text !== "flatMap") return;
    }
    const d = f && (ts.isFunctionDeclaration(f) ? f : outerOf(f).parent);
    if (!f || !isFnNode(f) || !d || !(ts.isFunctionDeclaration(d) || (ts.isVariableDeclaration(d) && !!(d.parent.flags & ts.NodeFlags.Const)))) throw this.lost(p);
    const { references } = this.a;
    const whole = references.exposed(d);
    if (whole) throw this.lost(whole);
    for (const r of references.of(d)) {
      const x = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      if (!ts.isCallExpression(x.parent) || x.parent.expression !== x) throw this.lost(x.parent);
      this.use(x.parent, vs);
    }
  }
  /** The function of the app, or of a package of its repository, that a name is of. */
  private fnNamed(e: ts.Expression): FnNode | undefined {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : ts.isPropertyAccessExpression(x) && this.isModule(x.expression) ? this.a.declOf(x.name) : undefined;
    return d && isOwn(d.getSourceFile()) && !this.a.reassigned(d) && (ts.isFunctionDeclaration(d) || ts.isVariableDeclaration(d)) ? this.a.bodyOf(d) : undefined;
  }
  private isArray(e: ts.Expression): boolean {
    const t = this.a.checker.getTypeAtLocation(e);
    return this.a.checker.isArrayType(t) || this.a.checker.isTupleType(t);
  }
  /** The `i`th of what a call is given: to the language, or to a function that is in sight. */
  private givenTo(p: ts.CallExpression | ts.NewExpression, i: number, vs: readonly Value[]): void {
    const callee = skipOuter(p.expression);
    if (ts.isNewExpression(p)) {
      if (this.isOfLanguage(callee, "Set")) return this.copied(p, vs);
      throw this.lost(p);
    }
    const on = ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    if (p.arguments.slice(0, i).some(ts.isSpreadElement)) throw this.lost(p);
    if (i === 0 && callee.getText() === "Object.prototype.hasOwnProperty.call" && this.isOfLanguage(((on as ts.PropertyAccessExpression).expression as ts.PropertyAccessExpression).expression, "Object")) return;
    if (on && this.isOfLanguage(on, "Object") && i === 0) {
      if (name === "keys" || name === "hasOwn") return;
      if (name === "values") return this.listed(p, vs.flatMap(inside));
      // (The pairs are new ones too.)
      if (name === "entries") return vs.flatMap(inside).every(isPlain) ? undefined : this.listed(p, vs.flatMap(inside).map((x) => new List(["", x])));
    }
    if (on && this.isOfLanguage(on, "Array") && i === 0) {
      if (name === "isArray") return;
      if (name === "from" && p.arguments.length === 1) return this.listed(p, vs.flatMap(inside));
    }
    if (on && this.isOfLanguage(on, "JSON") && name === "stringify" && p.arguments.length === 1) return;
    const f = this.fnNamed(callee);
    const q = paramsOf(f)[i];
    if (!f || usesArguments(f)) throw this.lost(p);
    if (!q) return;
    if (q.dotDotDotToken) throw this.lost(p);
    this.bind(q.name, q, vs);
  }

  // -------------------------------------------------------------------------------------------------- names

  /** Whether `e` is the language's own `name`. */
  private isOfLanguage(e: ts.Expression, name: string): boolean {
    const x = skipOuter(e);
    return ts.isIdentifier(x) && x.text === name && this.isLanguages(x);
  }
  private isLanguages(x: ts.Identifier): boolean {
    return this.a.isGlobal(x) && !this.a.symbolOf(x)?.declarations?.some((d) => isOwn(d.getSourceFile()));
  }
  /** `Shelves` of `import * as Shelves from "./shelves"`. */
  private isModule(e: ts.Expression): boolean {
    return ts.isIdentifier(e) && !!this.a.symbolOf(e)?.declarations?.some(ts.isNamespaceImport);
  }
}
