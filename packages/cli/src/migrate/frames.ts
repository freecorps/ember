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
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode, paramsOf, skipOuter } from "./analyze.ts";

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
  constructor(a: Analysis, callsOf: Frames["callsOf"], isCalleeOf: Frames["isCalleeOf"]) {
    this.a = a;
    this.callsOf = callsOf;
    this.isCalleeOf = isCalleeOf;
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
    }
    return calls.map((c) => {
      let home: ts.Node = c.parent;
      while (home && !isFnNode(home)) home = home.parent;
      if (!home) return { c, up: undefined };
      const isCallee = this.isCalleeOf(c, fn);
      // (`again(f)`, of a parameter `f`, that has the function too; and `f()`, by which `fn` itself is called.)
      const passed = param && is && isCallee ? this.argOf(c, fn, param) : undefined;
      const further = passed && this.paramOf(passed, home);
      if (further) return { c, up: this.with(home, further, is!) };
      const by = isCallee ? this.paramOf(c.expression, home) : undefined;
      return { c, up: by ? this.with(home, by, fn) : this.of(home) };
    });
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
