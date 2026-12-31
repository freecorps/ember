// A chain of functions that is too long (#763): `f0` calls `f1`, which calls `f2`, and so on. What a call does is found by going down
// the functions that it runs (touches.ts, races.ts, held.ts), a few frames of the stack for each level of the code on the way to the
// next call. Some hundreds of them are more than Node's stack holds, and "Maximum call stack size exceeded" names no function.
//
// So a conversion that ran out of the stack measures the chains, with lists and not by recursion. Where one gets to `LIMIT`, the file of the
// function there is left out (left-out.ts) with an item that names it, and the rest of the app converts: the chain ends there for every rule
// (`Analysis.cut`), as at a call of code that is not known. A chain that fits is never measured: how many functions fit goes by what is in
// each, from about 100 to more than 700.
import ts from "typescript";
import { type Analysis, type FnNode, isFnNode } from "./analyze.ts";

/** Where a chain is cut, in levels of code (a statement, a block, a call) between a function and the calls in it, over the whole chain. Measured in Node 24: the shortest that did not fit had 1,750. */
const LIMIT = 1200;
/** So many functions are cut too, however little is in each. */
const MOST = 200;
/** How many times the limits are halved, where the stack ran out with less: after that no chain is why. */
export const PARTS: readonly number[] = [1, 2, 4, 8];

/** How the error of such a file starts. */
export const TOO_LONG = "a chain of functions that call each other is too long to follow";

/** Whether `e` says that the stack ran out. */
export const isOverflow = (e: unknown): boolean => e instanceof RangeError && /call stack/i.test(e.message);

/** The functions where a chain gets to a `part` of the limits, and how many are below each. */
export function longChains(a: Analysis, files: Iterable<ts.SourceFile>, part: number): ReadonlyMap<FnNode, number> {
  /** What each function calls, or names, and how many levels down that is. */
  const below = new Map<FnNode, Map<FnNode, number>>();
  const all: FnNode[] = [];
  const visit = (n: ts.Node): void => {
    if (isFnNode(n) && n.body) all.push(n);
    ts.forEachChild(n, visit);
  };
  for (const sf of files) visit(sf);
  for (const f of all) below.set(f, new Map());
  for (const f of all)
    for (const r of namesOf(a, f)) {
      let levels = 1;
      for (let n: ts.Node = r.parent; n && !ts.isSourceFile(n); n = n.parent, levels++) {
        const of = isFnNode(n) ? below.get(n) : undefined;
        if (of) of.set(f, Math.max(levels, of.get(f) ?? 0));
      }
    }

  return tooDeep(all, below, LIMIT / part, MOST / part);
}
/** What the item of a file says of the function `f` in it. */
export const longChain = (a: Analysis, f: FnNode, steps: number): string => `${TOO_LONG}: \`${a.nameOf(f)}\` (${a.where(f)}) calls one that calls another, and so on, ${steps} deep`;

/** The uses of a function by its name, or by that of the member that it is. */
function namesOf(a: Analysis, f: FnNode): readonly ts.Identifier[] {
  if (a.declName(f)) return a.references.of(a.declName(f)!.parent);
  let n: ts.Node = f;
  while (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isSatisfiesExpression(n.parent)) n = n.parent;
  const d = ts.isMethodDeclaration(f) ? f : ts.isPropertyAssignment(n.parent) || ts.isPropertyDeclaration(n.parent) ? n.parent : undefined;
  return d && ts.isIdentifier(d.name) ? a.references.of(d) : [];
}

/**
 * The functions where a way down gets to one of the limits, the lowest first; from each of them on it is counted anew. Those that call each other
 * in a circle are one step, as long as the way that was gone through them.
 */
function tooDeep(all: readonly FnNode[], below: ReadonlyMap<FnNode, ReadonlyMap<FnNode, number>>, limit: number, most: number): ReadonlyMap<FnNode, number> {
  interface Step { f: FnNode; next: Array<[FnNode, number]>; low: number; at: number; levels: number; steps: number }
  const out = new Map<FnNode, number>();
  /** How far down it goes from a function that is done: in levels, and in functions. */
  const depth = new Map<FnNode, { levels: number; steps: number }>();
  const open = new Map<FnNode, Step>();
  const circle: Step[] = [];
  for (const first of all) {
    if (depth.has(first)) continue;
    const way: Step[] = [];
    const enter = (f: FnNode, levels: number, steps: number): void => {
      const s: Step = { f, next: [...below.get(f)!], low: circle.length, at: circle.length, levels, steps };
      open.set(f, s);
      circle.push(s);
      way.push(s);
    };
    enter(first, 0, 0);
    for (let s = way.at(-1); s; s = way.at(-1)) {
      const next = s.next.pop();
      if (next) {
        const [g, levels] = next;
        const on = open.get(g);
        if (on) s.low = Math.min(s.low, on.at);
        else if (!depth.has(g)) enter(g, s.levels + levels, s.steps + 1);
        continue;
      }
      way.pop();
      const up = way.at(-1);
      if (up) up.low = Math.min(up.low, s.low);
      if (s.low < s.at) continue;
      const those = circle.splice(s.at);
      let levels = 0;
      let steps = 0;
      for (const x of those) {
        open.delete(x.f);
        levels = Math.max(levels, x.levels - s.levels);
        steps = Math.max(steps, x.steps - s.steps);
      }
      const inside = { levels, steps };
      for (const x of those)
        for (const [g, n] of below.get(x.f)!) {
          const d = depth.get(g);
          if (d) (levels = Math.max(levels, inside.levels + d.levels + n)), (steps = Math.max(steps, inside.steps + d.steps + 1));
        }
      const isPast = levels >= limit || steps >= most;
      if (isPast) out.set(s.f, steps);
      for (const x of those) depth.set(x.f, isPast ? { levels: 0, steps: 0 } : { levels, steps });
    }
  }
  return out;
}
