// The streams of convex-helpers that an app keeps (`ember migrate convex`, #240). `.withIndex()` and `.order()` give a new stream there, and
// one may be read twice. An Ember query changes itself, and is read once: `const up = q.order("asc"), down = q.order("desc")` would
// read both in one order. So a stream in a name converts only when that name is used once, where that runs once; else it is an item.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, writeOf, type Analysis } from "./analyze.ts";
import { QUERY_TERMINALS } from "./apis.ts";

/** What reads one range, and what may be anything (`QueryStream`: a merge, `distinct()`), by the classes of convex-helpers. */
const RANGES = new Set(["StreamQueryInitializer", "StreamQuery", "OrderedStreamQuery", "StreamableQuery"]);
const STREAMS = new Set([...RANGES, "QueryStream", "MergedStream", "SingletonStream", "EmptyStream"]);
/** What a list is asked that reads none of its streams. */
const PUTS = new Set(["push", "unshift"]);
const DEEP = 6;

class Streams {
  private readonly a: Analysis;
  private readonly types = new Map<ts.Type, boolean>();
  /** The parameters that a call in the app gives a stream, whatever their type says. */
  private readonly given = new Set<ts.Node>();
  constructor(a: Analysis) {
    this.a = a;
  }

  /** The class of convex-helpers a type is, if it is a stream. */
  private classOf(t: ts.Type): string | undefined {
    const name = t.symbol?.name;
    return name && STREAMS.has(name) && t.symbol.declarations?.some((d) => /[\\/]convex-helpers[\\/]/.test(d.getSourceFile().fileName)) ? name : undefined;
  }
  /** Whether a value of the type is a stream, or has one: in a list, a promise, or a member of an object of the app. */
  private has(t: ts.Type, depth = 0): boolean {
    const { checker } = this.a;
    if (this.classOf(t)) return true;
    if (t.isUnionOrIntersection()) return t.types.some((x) => this.has(x, depth));
    if (!(t.flags & ts.TypeFlags.Object) || depth > 3) return false;
    const hit = this.types.get(t);
    if (hit !== undefined) return hit;
    this.types.set(t, false);
    const isOwn = t.symbol?.declarations?.some((d) => this.a.inProject(d) && !ts.isClassLike(d));
    const out =
      ((t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(t as ts.TypeReference).some((x) => this.has(x, depth + 1)) : false) ||
      (!!isOwn && checker.getPropertiesOfType(t).some((p) => this.has(checker.getTypeOfSymbol(p), depth + 1)));
    this.types.set(t, out);
    return out;
  }

  /** `stream(ctx.db, schema)`, or a name of it. */
  private isDb(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    if (ts.isCallExpression(x)) return this.a.isStreamDb(x);
    const init = ts.isIdentifier(x) && depth < DEEP ? this.a.constInit(x) : undefined;
    return !!init && this.isDb(init, depth + 1);
  }
  /** Whether an expression gives, or holds, what `is` finds: followed by names, lists, and functions of the app. (A cast hides a type, not this.) */
  private gives(e: ts.Expression, is: (call: ts.CallExpression) => boolean, seen = new Set<ts.Node>()): boolean {
    const x = skipOuter(e);
    if (seen.has(x)) return false;
    seen.add(x);
    const to = (y: ts.Expression | undefined): boolean => !!y && this.gives(y, is, seen);
    if (ts.isAwaitExpression(x) || ts.isSpreadElement(x)) return to(x.expression);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) || to(x.whenFalse);
    if (ts.isBinaryExpression(x)) return to(x.left) || to(x.right);
    if (ts.isArrayLiteralExpression(x)) return x.elements.some(to);
    if (ts.isObjectLiteralExpression(x)) return x.properties.some((p) => to(ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : ts.isSpreadAssignment(p) ? p.expression : undefined));
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      return !!d && ts.isVariableDeclaration(d) && !!this.a.assignedValues(d)?.some(to);
    }
    if (ts.isNewExpression(x)) return !!x.arguments?.some(to);
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return to(x.expression);
    if (!ts.isCallExpression(x)) return false;
    if (is(x)) return true;
    const by = skipOuter(x.expression);
    const f = this.a.functionOf(by);
    if (f) return this.a.returnsOf(f).some((r) => to(r ?? undefined));
    if (!ts.isPropertyAccessExpression(by) || QUERY_TERMINALS.has(by.name.text)) return false;
    // (`STATES.map((s) => db.query(…))`, `db.query(…).withIndex(…)`, `list.concat(more)`.)
    return x.arguments.some((y) => (isFnNode(skipOuter(y)) ? this.a.returnsOf(skipOuter(y) as Parameters<Analysis["returnsOf"]>[0]).some((r) => to(r ?? undefined)) : ["concat", "resolve", "all"].includes(by.name.text) && to(y))) || to(by.expression);
  }
  private isMade(n: ts.CallExpression): boolean {
    const by = skipOuter(n.expression);
    return this.a.isMerged(n) || (ts.isPropertyAccessExpression(by) && by.name.text === "query" && this.isDb(by.expression));
  }

  /** Whether a name that something declares is of a stream, or of what has one. */
  private holds(d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement): boolean {
    if (!ts.isIdentifier(d.name)) return false;
    return this.given.has(d) || this.has(this.a.checker.getTypeAtLocation(d.name)) || (ts.isVariableDeclaration(d) && !!this.a.assignedValues(d)?.some((v) => this.gives(v, (n) => this.isMade(n))));
  }

  /** Where a use may run more than once for one value of `d`: in a function, or in a loop, that `d` is not in. */
  private static repeats(use: ts.Node, d: ts.Node): boolean {
    if (use.getSourceFile() !== d.getSourceFile()) return true;
    for (let n = use, p = n.parent; p && !(p.pos <= d.pos && d.end <= p.end); n = p, p = p.parent) {
      if (isFnNode(p) || ts.isClassLike(p)) return true;
      // (What a `for` begins with, or goes over, is read once.)
      if (ts.isForStatement(p) ? n !== p.initializer : ts.isForOfStatement(p) || ts.isForInStatement(p) ? n !== p.expression : ts.isWhileStatement(p) || ts.isDoStatement(p)) return true;
    }
    return false;
  }

  private name(d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement): void {
    const { references } = this.a;
    const uses = references.of(d).filter((r) => {
      const x = outerOf(r);
      const p = x.parent;
      // (`q = q.order("desc")` is one use, and `list.push(q)` none of what the list has.)
      return !writeOf(x as ts.Expression) && !(ts.isPropertyAccessExpression(p) && p.expression === x && (p.name.text === "length" || (PUTS.has(p.name.text) && ts.isCallExpression(p.parent) && ts.isExpressionStatement(p.parent.parent))));
    });
    const again = uses.find((r) => Streams.repeats(r, d));
    if (uses.length < 2 && !again && !references.exposed(d)) return;
    this.item(d, `\`${d.name.getText()}\``, uses.length > 1 ? `is used ${uses.length} times (${[...new Set(uses.map((r) => this.a.where(r)))].slice(0, 6).join(", ")})` : again ? `is used in a function or a loop that may run more than once (${this.a.where(again)})` : "is exported");
  }
  private item(n: ts.Node, what: string, how: string): void {
    this.a.find(n, "manual", "stream-reused", `${what} has a stream of convex-helpers, and ${how}. There \`.withIndex()\` and \`.order()\` give a new stream, and one may be read twice. In Ember they change the query they are called on, and it is read once, so another range or order than the one meant may be read. Make the query anew for each use: \`const q = () => ctx.db.query(…)\``);
  }

  /** Whether one of the streams of a merge may be no range: another merge, or what `distinct()`, `map()` and the like give. */
  private isMergeOfOther(n: ts.CallExpression): boolean {
    const list = skipOuter(n.arguments[0]!);
    const { checker } = this.a;
    const all = ts.isArrayLiteralExpression(list) ? list.elements.map((x) => (ts.isSpreadElement(x) ? [checker.getTypeAtLocation(skipOuter(x.expression))] : [checker.getTypeAtLocation(skipOuter(x))])).flat() : [checker.getTypeAtLocation(list)];
    const isOther = (t: ts.Type): boolean => (t.isUnion() ? t.types.some(isOther) : checker.isArrayType(t) || checker.isTupleType(t) ? checker.getTypeArguments(t as ts.TypeReference).some(isOther) : ((name) => !!name && !RANGES.has(name))(this.classOf(t)));
    return all.some(isOther) || this.gives(list, (x) => this.a.isMerged(x));
  }

  items(): void {
    const { a } = this;
    let some = false;
    const calls = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        some ||= a.isStreamDb(n);
        if (a.isMerged(n)) {
          some = true;
          if (this.isMergeOfOther(n)) a.find(n, "manual", "merged-stream", "a stream of this merge may be no index range (another `mergedStream`, or what `.map()`, `.distinct()` and the like give): `mergeStreams` takes queries only, and throws. Give it all the ranges at once: `mergeStreams([...inner, other], orderBy)`");
        }
      }
      ts.forEachChild(n, calls);
    };
    a.eachFile(calls);
    if (!some) return;
    const gives = (n: ts.Node): void => {
      const f = ts.isCallExpression(n) ? a.functionOf(skipOuter(n.expression)) : undefined;
      if (f) (n as ts.CallExpression).arguments.forEach((x, i) => f.parameters[i] && this.gives(x, (y) => this.isMade(y)) && this.given.add(f.parameters[i]!));
      ts.forEachChild(n, gives);
    };
    a.eachFile(gives);
    a.eachFile((sf) => {
      const visit = (n: ts.Node): void => {
        if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
        if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && this.holds(n)) this.name(n);
        // `this.list`: a member that is read each time it is asked for.
        else if (ts.isPropertyDeclaration(n) && (this.has(a.checker.getTypeAtLocation(n)) || (n.initializer && this.gives(n.initializer, (x) => this.isMade(x))))) this.item(n, `\`${n.name.getText()}\``, "is a member of a class, which is read each time it is asked for");
        ts.forEachChild(n, visit);
      };
      visit(sf);
    });
  }
}

/** The items about streams of convex-helpers that are not made and read in one place, once. */
export const streamItems = (a: Analysis): void => new Streams(a).items();
