// What a query or a mutation leaves under way (#685). `void note(ctx, "lend")`, of an async function that stays one, goes on in
// Ember after the function that started it has ended: its `ctx` is refused there, and what it would have written is lost by an
// error that nobody sees. In Convex it goes on too, as far as it gets. So a function does not become synchronous when it gives
// the `ctx`, or something that holds it, to what gives a Promise.
//
// Nothing is asked of what waits for that Promise: a function that awaits it, returns it, or has it in a `Promise.all` or in a
// name that it awaits on some way out, stays async for that already. In one that becomes synchronous nothing can wait.
//
// Where it is not known whether it is such a call, it converts, with an item for review (`unwatched`, #898).
//
// What holds the `ctx` is read from where the value comes (`holds`); a type only says what cannot: a text, a document.
import ts from "typescript";
import { type Analysis, type FnNode, forEachDirect, isFnNode, norm, outerOf, paramsOf, skipOuter, writeOf } from "./analyze.ts";
import { QUERY_TERMINALS } from "./apis.ts";
import { fnOf } from "./held.ts";
import type { Database } from "./touches.ts";

/** What Ember has on a ctx, and refuses when its function has ended. */
const PARTS = new Set(["db", "innerDb", "auth", "storage", "scheduler", "runQuery", "runMutation", "runAction", "vectorSearch", "meta"]);
const ANY = ts.TypeFlags.Any | ts.TypeFlags.Unknown;
/** `isOpen && note(ctx);`: what comes last is what is run. */
const LAST = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.CommaToken]);

/** `x.catch(…)` of `x`. */
const settled = (x: ts.Node): ts.CallExpression | undefined => {
  const p = x.parent;
  return ts.isPropertyAccessExpression(p) && p.expression === x && /^(then|catch|finally)$/.test(p.name.text) && ts.isCallExpression(p.parent) && p.parent.expression === p ? p.parent : undefined;
};

export class LeftUnderWay {
  private readonly known = new Map<ts.Node, boolean>();
  private readonly capturing = new Map<FnNode, boolean>();
  private readonly a: Analysis;
  private readonly db: Database;
  /** Parameters that have the ctx, whatever their type says: those of a function that is asked for a call of it (`within`). */
  private readonly given: ReadonlySet<ts.Node>;
  private readonly depth: number;
  /** Whether what is put in an object once it was made counts too: `box.ctx = ctx` (for `unwatched`). */
  private readonly followsPuts: boolean;
  constructor(a: Analysis, db: Database, given: ReadonlySet<ts.Node> = new Set(), depth = 0, followsPuts = false) {
    this.followsPuts = followsPuts;
    this.a = a;
    this.db = db;
    this.given = given;
    this.depth = depth;
  }

  /** What `n`, in a function that is synchronous now, starts with the ctx and leaves: the sentence after "calls". */
  why(n: ts.CallExpression | ts.NewExpression): string | undefined {
    const { a } = this;
    const args = n.arguments ?? [];
    // (`rows.forEach(async (row) => { ... })`: whoever runs it, nothing here waits for it.)
    const each = args.find((x, i) => {
      const fns = a.eachFns(x);
      return !!fns?.some((f) => !(f as ts.FunctionDeclaration).asteriskToken && a.candidates.has(f) && !a.sync.has(f)) && this.isGiven(x) && !this.isPutOff(n, i);
    });
    const has = !!each || [...args, ...this.on(n)].some((x) => this.isGiven(x));
    const by = has && !each && !this.isPromise(n) ? this.within(n) : undefined;
    if (!has || (!each && !by && !this.isPromise(n))) return undefined;
    return `\`${norm(n, 60)}\`, which ${each ? "runs a function that waits, and has" : by === n ? "may run a function that is not seen, and has" : by ? `starts \`${norm(by, 60)}\` (${a.where(by)}) with` : "has"} the \`ctx\`, and does not wait for it: in Ember the \`ctx\` works only until this function ends, so what goes on after it is refused, and what it would write is lost. Await it, or start it with \`ctx.scheduler.runAfter(0, ...)\``;
  }
  /**
   * Of a call that `why` says nothing of: whether it may be such a one all the same, and nothing looks at what it gives. Its type is `any`, or the
   * object that it is given had the ctx put in it later. What is wrong with it is not known, so this is for review: the sentence after the function's name.
   */
  unwatched(n: ts.CallExpression | ts.NewExpression): string | undefined {
    let x = outerOf(n);
    // (`note(box).catch(() => {})`: the item is about `note(box)`.)
    for (let y = settled(x); y; y = settled(x)) x = outerOf(y);
    const of = ts.isPropertyAccessExpression(n.expression) ? skipOuter(n.expression.expression) : undefined;
    if (of && ts.isCallExpression(of) && settled(outerOf(of)) === n && this.unwatched(of)) return undefined;
    for (let p = x.parent; ts.isVoidExpression(p) || (ts.isBinaryExpression(p) && LAST.has(p.operatorToken.kind) && p.right === x) || (ts.isConditionalExpression(p) && p.condition !== x); p = x.parent) x = outerOf(p);
    if (!ts.isExpressionStatement(x.parent)) return undefined;
    const isUnknown = this.a.classify(n).k === "unknown";
    if ((!isUnknown && !this.isPromise(n)) || ![...(n.arguments ?? []), ...this.on(n)].some((y) => this.isGiven(y))) return undefined;
    const what = isUnknown ? "nothing says what it gives, and nothing looks at it" : "nothing waits for the Promise that it gives";
    return `\`${norm(n, 60)}\` may have the \`ctx\`, and ${what}. If it goes on by itself, Convex may still store what it writes. In Ember the \`ctx\` works only until this function ends: what comes after the first wait of that call is refused, and what it would write is lost, with an unhandled \`AsyncHandler\` error in the log and nothing else. Await it${isUnknown ? " (and give it a type, so that the codemod can follow it)" : ""}, or start it with \`ctx.scheduler.runAfter(0, ...)\``;
  }
  /** (What stays as it was, and gives by its type no Promise, has none to leave: `wrap(ctx.db)`.) */
  private isPromise(n: ts.CallExpression | ts.NewExpression): boolean {
    const { checker } = this.a;
    const t = checker.getTypeAtLocation(n);
    return this.a.classify(n).k === "promise" && (t.isUnion() ? t.types : [t]).some((x) => !!(x.flags & (ANY | ts.TypeFlags.Instantiable)) || !!checker.getPropertyOfType(checker.getApparentType(x), "then"));
  }
  /**
   * What a function of the app that is not looked into (its ctx has no type), and gives no Promise, starts with what `n` gives it:
   * `note(ctx)` of `function start(ctx: any): void { void note(ctx); }`. Only as a statement: what is kept may be waited for elsewhere.
   */
  private within(n: ts.CallExpression | ts.NewExpression): ts.Node | undefined {
    const { a } = this;
    const fns = ts.isCallExpression(n) && this.depth < 6 ? a.mayRun(n.expression) : [];
    if (!fns) return n;
    for (const f of fns) {
      const hit = this.startsIn(f, n);
      if (hit) return hit;
    }
    return undefined;
  }
  private startsIn(f: FnNode, n: ts.CallExpression | ts.NewExpression): ts.Node | undefined {
    const { a } = this;
    if (!f.body || a.candidates.has(f)) return undefined;
    const inner = new LeftUnderWay(a, this.db, new Set(paramsOf(f).filter((_, i) => n.arguments?.[i] && this.isGiven(n.arguments[i]!))), this.depth + 1);
    let hit: ts.Node | undefined;
    forEachDirect(f, (x) => {
      if (hit || !ts.isCallExpression(x) || !inner.why(x)) return;
      let y = outerOf(x);
      while (ts.isPropertyAccessExpression(y.parent) || (ts.isCallExpression(y.parent) && y.parent.expression === y) || ts.isVoidExpression(y.parent)) y = outerOf(y.parent);
      if (ts.isExpressionStatement(y.parent) || y.parent === f) hit = x;
    });
    return hit;
  }
  /**
   * `once(load)`, a function of the app that only gives back others that call `load`: nothing runs yet, and what they start is asked of
   * who calls them. One that is not seen may run it at once. (In one that converts, what waits for it is a `syncValue(...)`.)
   */
  private isPutOff(n: ts.CallExpression | ts.NewExpression, i: number): boolean {
    const f = ts.isCallExpression(n) ? this.a.writtenFn(skipOuter(n.expression)) : undefined;
    if (f && this.a.sync.has(f)) return true;
    const p = f && !n.arguments!.slice(0, i + 1).some(ts.isSpreadElement) ? paramsOf(f)[i] : undefined;
    if (!f || !p || p.dotDotDotToken || !ts.isIdentifier(p.name)) return false;
    return this.a.refsOf(p).every((r) => {
      let g = fnOf(r);
      while (g && g !== f && fnOf(g) !== f) g = fnOf(g);
      return !!g && g !== f && this.isGivenBack(g, f);
    });
  }
  /** Whether a function or an object that `f` makes is only what it gives, or a part of that. */
  private isGivenBack(x: ts.Node, f: FnNode, depth = 0): boolean {
    const y = outerOf(x);
    const p = y.parent;
    if (depth > 6) return false;
    if (ts.isReturnStatement(p)) return fnOf(p) === f;
    if (p === f) return (f as ts.ArrowFunction).body === y;
    if (ts.isMethodDeclaration(x) || ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isConditionalExpression(p)) return this.isGivenBack(ts.isMethodDeclaration(x) || ts.isConditionalExpression(p) ? p : p.parent, f, depth + 1);
    // (By its name, and in another function that is given back.)
    const refs = ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) ? this.a.refsOf(p) : ts.isFunctionDeclaration(x) ? this.a.refsTo(x) : undefined;
    return !!refs && refs.every((r) => {
      const g = fnOf(r);
      return g !== undefined && (g === x || this.isGivenBack(g === f ? r : g, f, depth + 1));
    });
  }
  /** What a call is of, besides its arguments: `log` of `log.add(x)`, the function that is written there or in the one around it. */
  private *on(n: ts.CallExpression | ts.NewExpression): Generator<ts.Expression> {
    const callee = skipOuter(n.expression);
    if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) yield callee.expression;
    else yield callee;
  }
  private isGiven(x: ts.Expression): boolean {
    return this.holds(ts.isSpreadElement(x) ? x.expression : x);
  }

  /** Whether the value of `e` may hold the ctx, a part of it, or what was made with one. */
  private holds(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const hit = this.known.get(x);
    if (hit !== undefined) return hit;
    this.known.set(x, false); // (`a = a.next()`: what the rest of it is)
    const out = this.isHolder(x);
    this.known.set(x, out);
    return out;
  }
  private isHolder(x: ts.Expression): boolean {
    const { a } = this;
    if (isFnNode(x)) return this.captures(x);
    const path = a.ctxPath(x);
    if (path) return path.length === 1 || PARTS.has(path[1]!) || (!this.isAny(x) && this.mayHold(x));
    if (ts.isConditionalExpression(x)) return this.holds(x.whenTrue) || this.holds(x.whenFalse);
    if (ts.isBinaryExpression(x)) return this.holds(x.left) || this.holds(x.right);
    if (ts.isArrayLiteralExpression(x)) return x.elements.some((y) => this.isGiven(y));
    if (ts.isObjectLiteralExpression(x))
      return x.properties.some((p) => {
        if (ts.isPropertyAssignment(p)) return this.holds(p.initializer);
        if (ts.isShorthandPropertyAssignment(p)) return this.holds(p.name);
        return ts.isSpreadAssignment(p) ? this.holds(p.expression) : ts.isMethodDeclaration(p) && this.captures(p);
      });
    if (x.kind === ts.SyntaxKind.ThisKeyword) return this.isInstance(x);
    if (!this.mayHold(x)) return false;
    if (ts.isAwaitExpression(x)) return this.holds(x.expression);
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return this.holds(x.expression);
    if (ts.isNewExpression(x) || ts.isCallExpression(x)) {
      // (`ctx.db.get(id)`, `.collect()`: rows, also of an app without types.)
      if (ts.isCallExpression(x) && this.isRow(x)) return false;
      return [...(x.arguments ?? []), ...this.on(x)].some((y) => this.isGiven(y));
    }
    return ts.isIdentifier(x) && this.isNamed(x);
  }
  private isNamed(x: ts.Identifier): boolean {
    const { a } = this;
    const d = a.declOf(x);
    if (!d) return false;
    if (isFnNode(d)) return this.captures(d);
    let v: ts.Node = d;
    while (ts.isBindingElement(v)) v = v.parent.parent;
    // (Of a parameter only the type says something, and nothing when it is not known: `rows.map((row) => ...)`, `args.id`.)
    if (ts.isParameter(v)) return this.db.mayHold(a.checker.getTypeAtLocation(x), x, 2, this.given.has(v));
    if (!ts.isVariableDeclaration(v)) return false;
    const of = ts.isVariableDeclarationList(v.parent) && ts.isForOfStatement(v.parent.parent) ? [v.parent.parent.expression] : (a.held.assigned(v) ?? (v.initializer ? [v.initializer] : []));
    return of.some((y) => this.holds(y)) || (this.followsPuts && ts.isIdentifier(v.name) && a.refsOf(v).some((r) => this.puts(r)));
  }
  /** `box.ctx = ctx`, `box.all.push(ctx)`, `Object.assign(box, { ctx })`: `r` is `box`. */
  private puts(r: ts.Node): boolean {
    const own = outerOf(r);
    let x = own;
    while ((ts.isPropertyAccessExpression(x.parent) || ts.isElementAccessExpression(x.parent)) && x.parent.expression === x) x = outerOf(x.parent);
    const p = x.parent;
    if (ts.isBinaryExpression(p)) return x !== own && p.left === x && writeOf(x as ts.Expression) !== undefined && this.holds(p.right);
    if (!ts.isCallExpression(p)) return false;
    if (p.expression !== x) return x === own && p.arguments[0] === own && p.expression.getText() === "Object.assign" && p.arguments.slice(1).some((y) => this.isGiven(y));
    return ts.isPropertyAccessExpression(x) && /^(push|unshift|add|set)$/.test(x.name.text) && p.arguments.some((y) => this.isGiven(y));
  }
  /** Whether a function uses, from outside of it, what holds the ctx. */
  private captures(f: FnNode): boolean {
    const hit = this.capturing.get(f);
    if (hit !== undefined) return hit;
    this.capturing.set(f, false);
    let out = false;
    const visit = (n: ts.Node): void => {
      if (out || ts.isTypeNode(n)) return;
      if (ts.isPropertyAccessExpression(n) && this.a.ctxPath(n)) return void (out = this.isOutside(n, f) && this.holds(n));
      if (ts.isPropertyAccessExpression(n)) return visit(n.expression);
      if (ts.isPropertyAssignment(n)) return visit(n.initializer);
      if ((ts.isIdentifier(n) && !ts.isBindingElement(n.parent) && !ts.isVariableDeclaration(n.parent) && !ts.isParameter(n.parent)) || n.kind === ts.SyntaxKind.ThisKeyword) return void (out = this.isOutside(n, f) && this.holds(n as ts.Expression));
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(f, visit);
    this.capturing.set(f, out);
    return out;
  }
  /** Whether the name that `n` starts with is declared outside of `f`. */
  private isOutside(n: ts.Node, f: FnNode): boolean {
    let x = n;
    while (ts.isPropertyAccessExpression(x)) x = skipOuter(x.expression);
    if (!ts.isIdentifier(x)) return x.kind === ts.SyntaxKind.ThisKeyword && ts.isArrowFunction(f);
    const d = this.a.declOf(x);
    return !!d && !(d.getSourceFile() === f.getSourceFile() && d.pos >= f.pos && d.end <= f.end);
  }

  private isAny(x: ts.Expression): boolean {
    return !!(this.a.checker.getTypeAtLocation(x).flags & ANY);
  }
  private mayHold(x: ts.Expression): boolean {
    return this.db.mayHold(this.a.checker.getTypeAtLocation(x), x, 2);
  }
  /** What a call on the ctx gives is a row, or rows: not a query that goes on (`ctx.db.query("books").order("desc")`). */
  private isRow(x: ts.CallExpression): boolean {
    const segs = this.a.isSyncCtxCall(x) ? this.a.chain(x)! : undefined;
    return this.a.isQueryTerminal(x) || (!!segs && (!segs.includes("query") || QUERY_TERMINALS.has(segs.at(-1)!)));
  }
  /** `this` of a class none of whose fields may hold one is no holder. */
  private isInstance(x: ts.Expression): boolean {
    let p: ts.Node = x;
    while (!ts.isClassLike(p) && !ts.isObjectLiteralExpression(p) && !ts.isSourceFile(p)) p = p.parent;
    if (!ts.isClassLike(p)) return !ts.isSourceFile(p);
    const fields = p.members.flatMap((m): ts.Node[] => (ts.isPropertyDeclaration(m) ? [m] : ts.isConstructorDeclaration(m) ? m.parameters.filter((q) => ts.isParameterPropertyDeclaration(q, m)) : []));
    return !!p.heritageClauses?.length || fields.some((m) => this.db.mayHold(this.a.checker.getTypeAtLocation(m), m, 2));
  }
}
