// Who may have called a function that was given to a helper (`ember migrate convex`, #898), for what goes up from it (races.ts):
//
//   const timed = async (f: () => Promise<string>) => { const x = await f(); return x; };
//   const one = await timed(async () => { const key = await hash("a"); return key + plan.at; });
//   const all = await Promise.all([timed(async () => await hash("b")), late(plan)]);
//
// The first of the two functions is called by `f()`, in `timed`. `timed` is called twice, and only the first call gave it that
// function: what runs beside the second is nothing to it. So where a function is called by a parameter, that goes with it on the way
// up. A call is left out only where it surely gives another function: one that is written there, or named by a `const` or a
// declaration. One that is not known (`timed(flag ? a : b)`, after a spread, a member of an object) stays.
//
// The other call is nothing to it only as long as it does not wait for this one: `p ??= f(); return await p;`, a `Map` of calls under
// way, a lock, a list of them. Then who made the other call goes on sooner as well. So a call is left out only where nothing can wait
// for another: the helper does no more than `await f()` or `return f()` and what the language has (`isOnlyFor`), and the Promise of
// the call that gives the function is awaited, or returned, where it is made, and so on all the way up (`isSpent`), by functions that
// do nothing else with one that they are given themselves. Everywhere else
// every call of the helper counts, as for any function.
import ts from "typescript";
import { type Analysis, type FnNode, forEachDirect, isFnNode, outerOf, paramsOf, skipOuter } from "./analyze.ts";
import { isInert, isLanguages } from "./touches.ts";

/** A run of `fn`; with `param`, one that has the function `is` by it. The same object each time, so it can be a key. */
export interface Frame {
  fn: FnNode;
  param?: ts.ParameterDeclaration;
  is?: FnNode;
}
export interface Step {
  c: ts.CallExpression;
  /** The run that has the call; undefined: it is in no function. */
  up: Frame | undefined;
}
/** The calls of a function by what they give for one parameter, each with its place among all. */
interface ByGiven {
  of: Map<FnNode, number[]>;
  unknown: number[];
}

export class Frames {
  private readonly a: Analysis;
  private readonly callsOf: (f: FnNode) => readonly ts.CallExpression[];
  private readonly isCalleeOf: (c: ts.CallExpression, f: FnNode) => boolean;
  /** Whether a function goes where not all of its calls are seen. */
  private readonly isLost: (f: FnNode) => boolean;
  /** Whether Convex calls it: each run by itself. */
  private readonly isHandler: (f: FnNode) => boolean;
  constructor(a: Analysis, callsOf: Frames["callsOf"], isCalleeOf: Frames["isCalleeOf"], isLost: Frames["isLost"], isHandler: Frames["isHandler"]) {
    this.a = a;
    this.callsOf = callsOf;
    this.isCalleeOf = isCalleeOf;
    this.isLost = isLost;
    this.isHandler = isHandler;
  }

  private readonly plain = new Map<FnNode, Frame>();
  private readonly given = new Map<ts.ParameterDeclaration, Map<FnNode, Frame>>();
  /** Any run of `fn`. */
  of(fn: FnNode): Frame {
    return this.plain.get(fn) ?? this.plain.set(fn, { fn }).get(fn)!;
  }
  private with(fn: FnNode, param: ts.ParameterDeclaration, is: FnNode): Frame {
    const of = this.given.get(param) ?? this.given.set(param, new Map()).get(param)!;
    return of.get(is) ?? of.set(is, { fn, param, is }).get(is)!;
  }

  private readonly steps = new Map<Frame, readonly Step[]>();
  /** Every call that may have started that run, and the run that it is in. */
  callers(at: Frame): readonly Step[] {
    return this.steps.get(at) ?? this.steps.set(at, this.stepsOf(at)).get(at)!;
  }
  private stepsOf({ fn, param, is }: Frame): Step[] {
    let calls = this.callsOf(fn);
    if (param && is) {
      const { of, unknown } = this.byGiven(fn, param);
      const own = of.get(is) ?? [];
      calls = (own.length && unknown.length ? [...own, ...unknown].sort((x, y) => x - y) : own.length ? own : unknown).map((i) => this.callsOf(fn)[i]!);
      // (Some call of it is kept: what waits for that is not known.)
      if (!calls.every((c) => this.isSpent(c))) return [...this.callers(this.of(fn))];
    }
    return calls.map((c) => {
      let home: ts.Node = c.parent;
      while (home && !isFnNode(home)) home = home.parent;
      if (!home) return { c, up: undefined };
      const isCallee = this.isCalleeOf(c, fn);
      // (`again(f)`, of a parameter `f`, that has the function too; and `f()`, by which `fn` itself is called.)
      const passed = param && is && isCallee ? this.argOf(c, fn, param) : undefined;
      const further = passed && this.paramOf(passed, home);
      if (further) return { c, up: this.isOnlyFor(home, further) ? this.with(home, further, is!) : this.of(home) };
      const by = isCallee ? this.paramOf(c.expression, home) : undefined;
      return { c, up: by && this.isOnlyFor(home, by) ? this.with(home, by, fn) : this.of(home) };
    });
  }

  private readonly onlyFor = new Map<ts.ParameterDeclaration, boolean>();
  /**
   * Whether the helper `home` waits for nothing but the function that it is given by `param`, and lets nothing else wait for that: each
   * `await` and each Promise that it returns is a call of `param`, or one that gives `param` on (`again(param)`), and it calls nothing
   * else but the language's own (`Date.now()`, `console.log(name)`), which it gives no function. (One of the app's, `done()`, may be
   * what another call waits for.)
   */
  private isOnlyFor(home: FnNode, param: ts.ParameterDeclaration): boolean {
    const hit = this.onlyFor.get(param);
    if (hit !== undefined) return hit;
    const is = this.isOnly(home, param);
    this.onlyFor.set(param, is);
    return is;
  }
  private isOnly(home: FnNode, param: ts.ParameterDeclaration): boolean {
    const { body } = home;
    if (!body) return false;
    const { checker } = this.a;
    const isIt = (e: ts.Expression): boolean => this.paramOf(e, home) === param;
    const isRun = (e: ts.Expression): boolean => ((x) => ts.isCallExpression(x) && (isIt(x.expression) || x.arguments.some(isIt)))(skipOuter(e));
    /** The calls of it whose Promise goes no further. */
    const spent = new Set<ts.Node>();
    const spend = (e: ts.Expression): boolean => isRun(e) && !!spent.add(skipOuter(e));
    const isPromise = (e: ts.Expression): boolean => !!checker.getPropertyOfType(checker.getApparentType(checker.getTypeAtLocation(e)), "then");
    let is = true;
    if (!ts.isBlock(body)) spend(body);
    forEachDirect(home, (n) => {
      if (!is) return;
      if (ts.isAwaitExpression(n)) is = spend(n.expression);
      else if (ts.isReturnStatement(n) && n.expression) is = spend(n.expression) || !isPromise(n.expression);
      else if (ts.isCallExpression(n) || ts.isNewExpression(n)) is = spent.has(n) || isInert(this.a, n);
      else is = !(isFnNode(n) || ts.isClassLike(n) || (ts.isForOfStatement(n) && n.awaitModifier));
    });
    return is;
  }

  private readonly spent = new Map<ts.Node, boolean>();
  /**
   * Whether the Promise of the call `c` is awaited or returned where it is made, by itself or in the list of a `Promise.all`, and that of
   * the function that it is in as well, all the way up: nothing else can wait for it. (`inFlight ??= timed(f)` is kept.)
   */
  private isSpent(c: ts.CallExpression): boolean {
    const hit = this.spent.get(c);
    if (hit !== undefined) return hit;
    this.spent.set(c, true); // (one that is met again on the way up says nothing else)
    const is = this.isSpentAt(c);
    this.spent.set(c, is);
    return is;
  }
  private isSpentAt(c: ts.CallExpression): boolean {
    let x: ts.Node = outerOf(c);
    for (;;) {
      const p: ts.Node = x.parent;
      const list: ts.Node = ts.isArrayLiteralExpression(p) ? outerOf(p) : x;
      const all = ts.isCallExpression(list.parent) && list.parent.arguments[0] === list ? list.parent : undefined;
      if (!all || !this.isAll(all)) break;
      x = outerOf(all);
    }
    const home = ((n: ts.Node | undefined) => {
      while (n && !isFnNode(n)) n = n.parent;
      return n;
    })(x.parent);
    if (!home || !(ts.isAwaitExpression(x.parent) || ts.isReturnStatement(x.parent) || home.body === x)) return false;
    if (this.usesGiven(home, c)) return false;
    return !this.isLost(home) && this.callsOf(home).every((y) => this.isSpent(y) || (this.isHandler(home) && !this.isCalleeOf(y, home)));
  }
  /** Whether `home` does something else with a function that it is given than give it to `c`: `done()` after it may be what another call waits for. (Not one of its `ctx`.) */
  private usesGiven(home: FnNode, c: ts.CallExpression): boolean {
    const { a } = this;
    const isOwn = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return isOwn(x.expression);
      let d: ts.Node | undefined = ts.isIdentifier(x) ? a.declOf(x) : undefined;
      while (d && (ts.isBindingElement(d) || ts.isObjectBindingPattern(d) || ts.isArrayBindingPattern(d))) d = d.parent;
      return !!d && ts.isParameter(d) && d.parent === home;
    };
    const isUse = (e: ts.Expression): boolean => {
      const at = outerOf(e);
      if (at.parent === c || a.ctxPath(e) || !isOwn(e) || (ts.isPropertyAccessExpression(e) && isLanguages(a, a.declOf(e.name)))) return false;
      return a.checker.getTypeAtLocation(e).getCallSignatures().length > 0;
    };
    const visit = (n: ts.Node): boolean => ((ts.isIdentifier(n) || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && isUse(n)) || !!ts.forEachChild(n, visit);
    return visit(home.body!);
  }
  private isAll(c: ts.CallExpression): boolean {
    const callee = skipOuter(c.expression);
    return ts.isPropertyAccessExpression(callee) && (callee.name.text === "all" || callee.name.text === "allSettled") && callee.expression.getText() === "Promise" && isLanguages(this.a, this.a.declOf(callee.name));
  }
  private readonly gives = new Map<ts.ParameterDeclaration, ByGiven>();
  private byGiven(fn: FnNode, param: ts.ParameterDeclaration): ByGiven {
    const hit = this.gives.get(param);
    if (hit) return hit;
    const out: ByGiven = { of: new Map(), unknown: [] };
    this.gives.set(param, out);
    this.callsOf(fn).forEach((c, i) => {
      const e = this.isCalleeOf(c, fn) ? this.argOf(c, fn, param) : undefined;
      const is = e && this.surely(e);
      if (is) (out.of.get(is) ?? out.of.set(is, []).get(is)!).push(i);
      else out.unknown.push(i);
    });
    return out;
  }
  private argOf(c: ts.CallExpression, fn: FnNode, param: ts.ParameterDeclaration): ts.Expression | undefined {
    const i = paramsOf(fn).indexOf(param);
    return i < 0 || c.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? undefined : c.arguments[i];
  }
  /** The parameter of `home` that `e` is, where it has what the call gave for it, or its own default, and nothing else. */
  private paramOf(e: ts.Expression, home: FnNode): ts.ParameterDeclaration | undefined {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    return d && ts.isParameter(d) && d.parent === home && ts.isIdentifier(d.name) && !d.dotDotDotToken && !this.a.reassigned(d) ? d : undefined;
  }
  /** The one function that `e` is; undefined: it may be another. */
  private surely(e: ts.Expression): FnNode | undefined {
    const x = skipOuter(e);
    if (isFnNode(x)) return x;
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (!d || this.a.reassigned(d)) return undefined;
    if (ts.isFunctionDeclaration(d)) return d.body ? d : undefined;
    const init = ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && d.initializer ? skipOuter(d.initializer) : undefined;
    return init && isFnNode(init) ? init : undefined;
  }
}
