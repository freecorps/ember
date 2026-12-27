// An object of a run that code which is not followed has too (`ember migrate convex`, #238):
//
//   const sacks = new Set<string>();
//   lend(sacks);                                               // a package's: it may keep it
//   for await (const d of ctx.db.query("docs")) sacks.add(d.body);
//
// In Convex, what runs beside this may ask the package for it between two turns of the loop. So a change of `sacks` after it was given is
// no matter of that run alone. One that is over by then (`lend(sacks)` at the end) is: what is given has all of it.
//
// Each use of the object, by all its names, is one of those that are known here to leave it with the app: anything else gives it away.
// What has it in it (`{ sacks }`, `[sacks]`, `() => sacks.size`) is followed as it is. A copy of texts and numbers (`[...sacks]`) is not it.
import ts from "typescript";
import { type Analysis, type FnNode, inType, isFnNode, outerOf, paramsOf, skipOuter, usesArguments, writeOf } from "./analyze.ts";

/** What is asked of who follows calls (touches.ts). */
interface Asked {
  isValue(t: ts.Type): boolean;
  /** Of the language, or of what runs it: `console`. */
  isLibrary(d: ts.Node | undefined): boolean;
  /** Written in the app, or in a package of the same repository. */
  isSeen(d: ts.Node): boolean;
  targets(callee: ts.Expression): readonly FnNode[] | undefined;
  callbacks(e: ts.Expression): readonly FnNode[] | undefined;
  valuesIn(d: ts.VariableDeclaration): readonly ts.Expression[] | null;
  /** Whether the functions of `f` that `n` is in run only while `f` does. */
  staysIn(n: ts.Node, f: ts.Node): boolean;
}
/** Where it is given: `arg` of `call`. */
interface Give {
  call: ts.Node;
  arg: ts.Node;
}
type Runs = FnNode | ts.ConstructorDeclaration | ts.AccessorDeclaration;
/** How a function of the app came to have it, seen from the call of it. */
interface Entry {
  call: ts.Node;
  /** What has the `this` of it: `tally` of `tally.add(open)`, `new Tally(open)` itself. */
  holder: ts.Expression | undefined;
  at: Give | undefined;
}
/** The packages that keep nothing of what they are given. */
const KEEPS_NONE = /\/node_modules\/(convex|convex-helpers|@convex-dev\/[^/]+|@freecorps\/ember[^/]*)\/|\/_generated\//;
const KEEPS_NONE_BY_NAME = /^(convex|convex-helpers|@convex-dev\/[^/]+|@freecorps\/ember[^/]*)(\/|$)/;
/** What gives the very object that it is called on, or that it is given. */
const ITSELF = new Set("add set sort reverse fill copyWithin assign freeze seal preventExtensions defineProperty defineProperties setPrototypeOf valueOf".split(" "));
/** What runs a function that is no argument of its own, or calls one with what it is given. */
const RUNS = new Set("call apply bind construct".split(" "));
const ON_CTX = new Set("db innerDb auth storage scheduler runQuery runMutation runAction vectorSearch meta".split(" "));
/** The most uses that are followed. */
const MOST = 2_000;

export class GivenAway {
  private readonly a: Analysis;
  private readonly db: Asked;
  private readonly found = new Map<ts.Node, ReadonlyArray<Give> | null>();
  constructor(a: Analysis, db: Asked) {
    this.a = a;
    this.db = db;
  }

  /** Whether code that is not followed may have the object that `e` gives, or a part of it, by the time that it is changed there. */
  isAt(e: ts.Expression): boolean {
    const from = this.namesOf(e);
    return [...from].some((d) => {
      const all = this.gives(d);
      return !all || all.some((g) => !this.isBefore(e, g, from));
    });
  }
  /** Whether a call runs code that may have been given something before: a package's, that is not known to keep nothing. */
  keeps(x: ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression): boolean {
    const d = this.a.checker.getResolvedSignature(x)?.declaration;
    const callee = skipOuter(ts.isTaggedTemplateExpression(x) ? x.tag : x.expression);
    if (d) return !this.db.isSeen(d) && !this.db.isLibrary(d) && !KEEPS_NONE.test(d.getSourceFile().fileName);
    return !this.isKnownModule(callee) && !this.isMadeByConvex(callee);
  }
  /** `yard.sign`: a member of what a package has. */
  readsKept(x: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean {
    const of = skipOuter(x.expression);
    if (this.isImported(of)) return !this.isKnownModule(of);
    const d = this.a.checker.getTypeAtLocation(of).symbol?.declarations?.[0];
    return !!d && (ts.isClassLike(d) || ts.isInterfaceDeclaration(d)) && !this.db.isSeen(d) && !this.db.isLibrary(d) && !KEEPS_NONE.test(d.getSourceFile().fileName) && /\/node_modules\//.test(d.getSourceFile().fileName);
  }
  /** `ctx.db.insert`: what Convex has on a ctx, which has a copy of what it is given. */
  private isOfConvex(callee: ts.Expression): boolean {
    return ON_CTX.has(this.a.ctxPath(callee)?.[1] ?? "");
  }
  /** The same, or a member of what one of these gives: `ctx.db.query("docs").collect`. (Asked where nothing has a type: an app with no `_generated`.) */
  private isMadeByConvex(callee: ts.Expression): boolean {
    for (let x = skipOuter(callee); ; x = skipOuter(x.expression)) {
      if (this.isOfConvex(x)) return true;
      if (!(ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isCallExpression(x) || ts.isAwaitExpression(x))) return false;
    }
  }
  private baseOf(e: ts.Expression): ts.Expression {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isCallExpression(x)) x = skipOuter(x.expression);
    return x;
  }
  private isImported(e: ts.Expression): boolean {
    const x = this.baseOf(e);
    return ts.isIdentifier(x) && /^[^.]/.test(this.a.importOf(x)?.module ?? "") && !this.a.declOf(x)?.getSourceFile().fileName.includes("/_generated/") && !((d) => d && this.db.isSeen(d))(this.a.declOf(x));
  }
  private isKnownModule(e: ts.Expression): boolean {
    const x = this.baseOf(e);
    return ts.isIdentifier(x) && (KEEPS_NONE_BY_NAME.test(this.a.importOf(x)?.module ?? "") || /_generated\//.test(this.a.importOf(x)?.module ?? ""));
  }

  // --------------------------------------------------------------------------------------------- whose names it goes by

  /** The names of the app that the value of `e` comes from: `box` of `box.open`, and `open` too where that is what was put in it. */
  private namesOf(e: ts.Expression): ReadonlySet<ts.Node> {
    const out = new Set<ts.Node>();
    const seen = new Set<ts.Node>();
    const { a, db } = this;
    const back = (y: ts.Node | undefined | null): void => {
      if (!y || !ts.isExpression(y)) return;
      const x = skipOuter(y);
      if (seen.has(x) || seen.size > MOST) return;
      seen.add(x);
      if (ts.isIdentifier(x)) {
        const d = ts.isShorthandPropertyAssignment(x.parent) ? a.checker.getShorthandAssignmentValueSymbol(x.parent)?.valueDeclaration : a.declOf(x);
        if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) || out.has(d) || !db.isSeen(d)) return;
        out.add(d);
        let v: ts.Node = d;
        while (ts.isBindingElement(v)) v = v.parent.parent;
        if (ts.isVariableDeclaration(v)) {
          const list = v.parent.parent;
          if (ts.isForOfStatement(list)) return back(list.expression);
          for (const z of (v === d && db.valuesIn(v)) || [v.initializer]) back(z);
        } else if (ts.isParameter(v) && isFnNode(v.parent)) {
          // (`rows.forEach((row) => { row.n = 1; })`)
          const by = outerOf(v.parent).parent;
          if (ts.isCallExpression(by) && by.expression !== outerOf(v.parent)) [by.expression, ...by.arguments].forEach(back);
        }
        return;
      }
      if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isAwaitExpression(x) || ts.isSpreadElement(x)) return back(x.expression);
      if (ts.isConditionalExpression(x)) return void [x.whenTrue, x.whenFalse].forEach(back);
      if (ts.isBinaryExpression(x)) return void [x.left, x.right].forEach(back);
      if (ts.isArrayLiteralExpression(x)) return x.elements.forEach(back);
      if (ts.isObjectLiteralExpression(x)) return x.properties.forEach((p) => back(ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : ts.isSpreadAssignment(p) ? p.expression : undefined));
      if (ts.isNewExpression(x)) return void out.add(x), x.arguments?.forEach(back);
      if (!ts.isCallExpression(x) || a.ctxPath(x.expression)) return;
      const fs = isFnNode(skipOuter(x.expression)) ? [skipOuter(x.expression) as FnNode] : db.targets(x.expression);
      for (const f of fs ?? []) for (const r of a.returnsOf(f)) back(r);
      if (ts.isPropertyAccessExpression(skipOuter(x.expression))) back(x.expression);
      x.arguments.forEach(back);
    };
    back(e);
    return out;
  }

  // ----------------------------------------------------------------------------------------------- where it is given to

  /** Where the object of the name `d` is given to code that is not followed. `null`: not all of it is known. */
  private gives(d: ts.Node): ReadonlyArray<Give> | null {
    let hit = this.found.get(d);
    if (hit === undefined) this.found.set(d, (hit = this.follow(d)));
    return hit;
  }
  private follow(from: ts.Node): ReadonlyArray<Give> | null {
    const { a, db } = this;
    const { checker } = a;
    const out: Give[] = [];
    const [seen, capturing] = [new Map<ts.Node | undefined, Set<ts.Node>>(), new Map<ts.Node | undefined, Set<ts.Node>>()];
    const entries = new Map<ts.Node, Entry[]>();
    const left = new Set<ts.Node>();
    const next: Array<() => void> = [];
    let count = 0;
    /** Once for each place of the call that it came by. */
    const once = (n: ts.Node, at: Give | undefined, go: () => void, done = seen): void => {
      const all = done.get(at?.arg) ?? new Set();
      done.set(at?.arg, all);
      if (all.has(n)) return;
      all.add(n);
      count++;
      next.push(go);
    };
    const typeOf = (e: ts.Node): ts.Type => checker.getTypeAtLocation(e);
    const isText = (t: ts.Type): boolean => db.isValue(checker.getAwaitedType(t) ?? t);
    const partsOf = (t: ts.Type): readonly ts.Type[] => (((t as ts.ObjectType).objectFlags ?? 0) & ts.ObjectFlags.Reference ? checker.getTypeArguments(t as ts.TypeReference) : []);
    /** A list, a set or a map of texts and numbers: a copy of it has nothing of it. */
    const isOfTexts = (t: ts.Type): boolean => {
      const u = checker.getNonNullableType(checker.getAwaitedType(t) ?? t);
      const isList = checker.isArrayType(u) || checker.isTupleType(u) || (["Set", "Map", "ReadonlySet", "ReadonlyMap"].includes(u.symbol?.name ?? "") && db.isLibrary(u.symbol.declarations?.[0]));
      return isList && partsOf(u).slice(0, checker.isTupleType(u) ? undefined : u.symbol?.name.endsWith("Map") ? 2 : 1).every((x) => isText(x) || (checker.isTupleType(x) && isOfTexts(x)));
    };
    const give = (e: ts.Node, call: ts.Node, at: Give | undefined): void => void out.push(at ?? { call, arg: e });

    const name = (n: ts.BindingName | undefined, at: Give | undefined): void => {
      if (!n) return;
      if (!ts.isIdentifier(n)) return n.elements.forEach((el) => ts.isBindingElement(el) && name(el.name, at));
      const d = n.parent;
      if (isText(typeOf(n)) || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d))) return;
      once(d, at, () => {
        const home = fnAround(d);
        for (const r of a.references.of(d)) {
          if (inType(r) || r === n) continue;
          use(r, at);
          closed(r, home, at);
        }
      });
    };
    /** A function in `home` that names it has it too: `() => open.size`. */
    const closed = (r: ts.Node, home: ts.Node | undefined, at: Give | undefined): void => {
      const f = fnAround(r);
      if (!f || f === home || !isIn(f, home)) return;
      once(f, at, () => {
        if (ts.isFunctionDeclaration(f)) for (const x of a.references.of(f)) inType(x) || x === f.name || (use(x, at), closed(x, home, at));
        else if (ts.isArrowFunction(f) || ts.isFunctionExpression(f)) use(f, at);
        else if (ts.isObjectLiteralExpression(f.parent)) use(f.parent, at);
        else give(f, f, at);
        closed(f, home, at);
      }, capturing);
    };
    /** It is put in what `to` begins with: `box` of `box.open = open`, `all` of `all.push(open)`. */
    const putIn = (to: ts.Expression, e: ts.Node, by: ts.Node, at: Give | undefined): void => {
      let x = skipOuter(to);
      while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) x = skipOuter(x.expression);
      if (ts.isObjectLiteralExpression(x) || ts.isArrayLiteralExpression(x) || ts.isNewExpression(x)) return use(x, at);
      if (x.kind === ts.SyntaxKind.ThisKeyword) return held(thisOf(x), e, by, at);
      const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
      if (!d || !db.isSeen(d) || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d))) return give(e, by, at);
      name(d.name as ts.Identifier, at);
      // (`asked.last = open` of a parameter: who gave `asked` has it.)
      const f = ts.isParameter(d) ? entries.get(d.parent) : undefined;
      if (ts.isParameter(d) && !f) return give(e, by, at);
      for (const { call } of f ?? []) for (const y of argumentsOf(call)) use(y, undefined);
    };
    /** `this.open = open`: what the function was called on has it. */
    const held = (f: ts.Node | undefined, e: ts.Node, by: ts.Node, at: Give | undefined): void => {
      const all = f && entries.get(f);
      if (!all?.length) return give(e, by, at);
      selves(f as Runs, at);
      for (const { holder, at: was } of all) holder ? use(holder, was) : give(e, by, at);
    };
    const enter = (f: Runs, call: ts.Node, e: ts.Node, holder: ts.Expression | undefined, at: Give | undefined, args: readonly ts.Expression[]): void => {
      if (!f.body || usesArguments(f as FnNode) || (isFnNode(f) && f.asteriskToken)) return give(e, call, at);
      const by: Entry = { call, holder, at };
      const all = entries.get(f);
      if (!all) entries.set(f, [by]);
      else if (!all.some((y) => y.call === call && y.at === at)) all.push(by);
      const inside = at ?? { call, arg: e };
      const i = args.findIndex((y) => y === outerOf(e) || y === e);
      const first = args.findIndex(ts.isSpreadElement);
      const ps = ts.isConstructorDeclaration(f) || ts.isAccessor(f) ? [...f.parameters] : paramsOf(f);
      if (i >= 0)
        ps.forEach((p, k) => {
          if (!(k === i || (p.dotDotDotToken && k <= i) || (first >= 0 && first <= i && k >= first))) return;
          name(p.name, inside);
          if (ts.isParameterPropertyDeclaration(p, p.parent) && !isText(typeOf(p))) held(f, e, call, at);
        });
      if (left.has(f)) back(by);
      if (holder && i < 0) selves(f, inside);
    };
    /** Each `this` of `f`. */
    const selves = (f: Runs, at: Give | undefined): void => {
      const visit = (n: ts.Node): void => {
        if (n.kind === ts.SyntaxKind.ThisKeyword) return use(n, at), closed(n, f, at);
        if ((ts.isFunctionLike(n) && !ts.isArrowFunction(n)) || ts.isClassLike(n)) return;
        ts.forEachChild(n, visit);
      };
      if (f.body) visit(f.body);
    };
    /** `f` gives it back: to who called it. */
    const back = ({ call, at }: Entry): void => void (ts.isExpression(call) && use(call, at));
    const returned = (e: ts.Node, at: Give | undefined): void => {
      const f = fnAround(e);
      if (!f) return;
      left.add(f);
      for (const by of entries.get(f) ?? []) back(by);
      if (entries.has(f) || !isFnNode(f) || !fnAround(f)) return;
      // (One that is written in another: what is made of its call.)
      const x = outerOf(f);
      if (ts.isCallExpression(x.parent)) use(x.parent, at);
      else for (const c of a.callsOf(f) ?? []) use(c, at);
    };

    const use = (n: ts.Node, at: Give | undefined): void => once(n, at, () => go(n, at));
    const go = (n: ts.Node, at: Give | undefined): void => {
      const e = outerOf(n);
      const p = e.parent;
      if (!p) return;
      if (ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) return p.name === e && ts.isPropertyAssignment(p) ? undefined : use(p.parent, at);
      if (!ts.isExpression(e)) return give(e, e, at);
      if (isText(typeOf(e)) && !isFnNode(n)) return;
      if (isMember(p) && p.expression === e) {
        const up = outerOf(p).parent;
        if (writeOf(p) !== undefined || ts.isDeleteExpression(up)) return;
        if (ts.isCallExpression(up) && up.expression === outerOf(p)) return called(up, p, e, at);
        return use(p, at);
      }
      if (isMember(p)) return; // (`names[open]`)
      if (ts.isCallExpression(p) || ts.isNewExpression(p)) return p.expression === e ? use(p, at) : argument(p, e, at);
      if (ts.isSpreadElement(p)) {
        if (isOfTexts(typeOf(e))) return;
        return ts.isArrayLiteralExpression(p.parent) ? use(p.parent, at) : ts.isCallExpression(p.parent) || ts.isNewExpression(p.parent) ? argument(p.parent, p, at) : give(e, p, at);
      }
      if (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) return p.initializer === e ? name(p.name, at) : undefined;
      if (ts.isForOfStatement(p) && p.expression === e) return ts.isVariableDeclarationList(p.initializer) ? p.initializer.declarations.forEach((d) => name(d.name, at)) : isOfTexts(typeOf(e)) ? undefined : give(e, p, at);
      if (ts.isArrayLiteralExpression(p) || ts.isAwaitExpression(p)) return use(p, at);
      if (ts.isSpreadAssignment(p)) return use(p.parent, at);
      if (ts.isConditionalExpression(p)) return p.condition === e ? undefined : use(p, at);
      if (ts.isBinaryExpression(p)) {
        const op = p.operatorToken.kind;
        if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) {
          if (p.left === e) return;
          if (!ts.isIdentifier(skipOuter(p.left)) && !isMember(skipOuter(p.left))) return give(e, p, at); // (`[a, b] = open`)
          putIn(p.left, e, p, at);
          return use(p, at);
        }
        if (op === ts.SyntaxKind.CommaToken && p.left === e) return;
        return [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.CommaToken].includes(op) ? use(p, at) : undefined;
      }
      if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === e)) return returned(e, at);
      // (Nothing has it by these.)
      if (ts.isExpressionStatement(p) || ts.isVoidExpression(p) || ts.isTypeOfExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isDeleteExpression(p)) return;
      if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isForStatement(p) || ts.isForInStatement(p) || ts.isSwitchStatement(p) || ts.isCaseClause(p)) return;
      if (ts.isTemplateSpan(p) && !ts.isTaggedTemplateExpression(p.parent.parent)) return;
      give(e, ts.isTemplateSpan(p) ? p.parent.parent : p, at);
    };
    /** `open.forEach(f)`, `tally.add(1)`: called on it. */
    const called = (x: ts.CallExpression, by: ts.PropertyAccessExpression | ts.ElementAccessExpression, e: ts.Expression, at: Give | undefined): void => {
      const m = ts.isPropertyAccessExpression(by) ? by.name.text : "";
      if (this.isOfConvex(by)) return;
      if (db.isLibrary(checker.getResolvedSignature(x)?.declaration)) {
        if (RUNS.has(m)) return give(e, x, at);
        for (const y of x.arguments) handed(y, e, x, at);
        return ITSELF.has(m) || !isOfTexts(typeOf(x)) ? use(x, at) : undefined;
      }
      const fs = db.targets(by);
      if (!fs?.length) return give(e, x, at);
      for (const f of fs) enter(f, x, e, e, at, []);
      if (fs.some((f) => a.returnsOf(f).some((r) => !!r && !isText(typeOf(r))))) use(x, at);
    };
    /** What the function `y`, that the language calls, gets of it. */
    const handed = (y: ts.Expression, e: ts.Node, x: ts.Node, at: Give | undefined): void => {
      const t = typeOf(y);
      if (isText(t)) return;
      const says = checker.getContextualType(y)?.getCallSignatures()[0]?.parameters.map((q) => checker.getTypeOfSymbolAtLocation(q, y));
      const calls = t.getCallSignatures();
      if (!says || (!calls.length && !(t.flags & ts.TypeFlags.Any))) return;
      const fs = db.callbacks(y);
      if (fs) {
        for (const f of fs) {
          if (!f.body || usesArguments(f)) give(e, x, at);
          else for (const q of paramsOf(f)) name(q.name, at);
        }
        return;
      }
      // (`open.forEach(lend)`: by what a package's function says that it takes.)
      const d = calls[0]?.getDeclaration();
      if (d && (db.isLibrary(d) || KEEPS_NONE.test(d.getSourceFile().fileName))) return;
      const takes = calls.length === 1 && !calls[0]!.parameters.some((q) => !!q.valueDeclaration && ts.isParameter(q.valueDeclaration) && !!q.valueDeclaration.dotDotDotToken) ? calls[0]!.parameters.length : Infinity;
      if (says.some((q, i) => i < takes && !isText(q))) give(e, x, at);
    };
    const argument = (x: ts.CallExpression | ts.NewExpression, e: ts.Node, at: Give | undefined): void => {
      const callee = skipOuter(x.expression);
      const args = x.arguments ?? [];
      if (this.isOfConvex(callee) || (ts.isCallExpression(x) && a.isQueryTerminal(x))) return; // (the database, the scheduler, `ctx.runMutation`: each has a copy)
      if (ts.isCallExpression(x) && (a.promiseStatic(x) || a.asyncMapOf(x))) return use(x, at);
      const by = checker.getResolvedSignature(x)?.declaration;
      const m = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
      if (by && db.isLibrary(by)) {
        const on = ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
        if (RUNS.has(m) || (on && skipOuter(on).getText() === "Reflect") || (ts.isNewExpression(x) && ["Proxy", "WeakRef"].includes(m))) return give(e, x, at);
        const isOn = on && typeOf(on).symbol;
        // (`all.push(open)`, `Object.assign(box, { open })`. `console.log(open)` keeps nothing.)
        if (m === "assign" && args[0] && args[0] !== e) putIn(args[0], e, x, at);
        else if (on && isOn && ["Array", "Set", "Map", "WeakMap", "WeakSet"].includes(isOn.name)) putIn(on, e, x, at);
        else if (on && ["globalThis", "global", "self", "window"].includes(skipOuter(on).getText())) return give(e, x, at);
        for (const y of args) if (y !== e) handed(y, e, x, at);
        if (isFnNode(skipOuter(e as ts.Expression)) || typeOf(e).getCallSignatures().length) return isText(typeOf(x)) ? undefined : use(x, at);
        return ITSELF.has(m) || !isOfTexts(typeOf(x)) ? use(x, at) : undefined;
      }
      if (KEEPS_NONE.test(by?.getSourceFile().fileName ?? "") || this.isKnownModule(callee)) return use(x, at);
      if (isFnNode(callee)) return enter(callee, x, e, undefined, at, args);
      if (ts.isNewExpression(x)) {
        const c = by && ts.isConstructorDeclaration(by) ? by : undefined;
        if (!c?.body || !db.isSeen(c)) return give(e, x, at);
        // (`super(open)`, and what a class that it is made of does with `this`.)
        if (c.parent.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword)) return give(e, x, at);
        return enter(c, x, e, x, at, args);
      }
      const fs = db.targets(callee);
      if (!fs?.length || fs.some((f) => !f.body)) return give(e, x, at);
      const holder = isMember(callee) ? callee.expression : undefined;
      for (const f of fs) enter(f, x, e, holder, at, args);
    };

    if (ts.isNewExpression(from)) {
      const c = checker.getResolvedSignature(from)?.declaration;
      if (c && ts.isConstructorDeclaration(c)) selves(c, undefined);
    } else name((from as ts.VariableDeclaration).name, undefined);
    for (let go_ = next.pop(); go_; go_ = next.pop()) {
      if (count > MOST) return null;
      go_();
    }
    return out;
  }

  // ----------------------------------------------------------------------------------------------- which comes first

  /** Whether the change at `c` is over, each time, before it is given: in one function, and in no loop that goes on to a later change of the same one. */
  private isBefore(c: ts.Node, g: Give, from: ReadonlySet<ts.Node>): boolean {
    if (isIn(c, g.arg) && fnAround(c) === fnAround(g.arg)) return true;
    for (let f = fnAround(g.call); f; f = fnAround(f)) {
      if (!isIn(c, f)) continue;
      const [mine, its] = [this.placesIn(c, f, true), this.placesIn(g.call, f, false)];
      return !!mine && !!its && mine.every((x) => its.every((y) => x.end <= y.getStart() && !this.isAgain(x, y, f!, from)));
    }
    return false;
  }
  /** Whether a loop in `f` has both, and the object is there from before it. */
  private isAgain(x: ts.Node, y: ts.Node, f: ts.Node, from: ReadonlySet<ts.Node>): boolean {
    for (let l = x.parent; l && l !== f; l = l.parent) if (ts.isIterationStatement(l, false) && isIn(y, l) && [...from].some((d) => !isIn(d, l) || (ts.isForStatement(l) && !!l.initializer && isIn(d, l.initializer)))) return true;
    return false;
  }
  /** Where `n` runs, seen from `f`: itself, or each call of the function in `f` that it is in. */
  private placesIn(n: ts.Node, f: ts.Node, isDone: boolean, depth = 0): ts.Node[] | undefined {
    const g = fnAround(n);
    if (g === f) return [n];
    if (!g || !isFnNode(g) || depth > 5 || (isDone && !this.db.staysIn(n, f))) return undefined;
    const x = outerOf(g);
    const d = ts.isFunctionDeclaration(g) ? g : ts.isVariableDeclaration(x.parent) && ts.isIdentifier(x.parent.name) ? x.parent : undefined;
    const at = d ? this.a.references.of(d).filter((r) => !inType(r) && r !== d.name).map((r) => outerOf(r).parent) : ts.isCallExpression(x.parent) ? [x.parent] : undefined;
    const out = at?.map((y) => this.placesIn(y, f, isDone, depth + 1));
    return out?.every((y) => !!y) ? out.flat() : undefined;
  }
}

const isMember = (n: ts.Node): n is ts.PropertyAccessExpression | ts.ElementAccessExpression => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);
const isIn = (n: ts.Node, of: ts.Node | undefined): boolean => !!of && n.getSourceFile() === of.getSourceFile() && of.pos <= n.pos && n.end <= of.end;
const argumentsOf = (call: ts.Node): readonly ts.Expression[] => (ts.isCallExpression(call) || ts.isNewExpression(call) ? (call.arguments ?? []) : []);
function fnAround(n: ts.Node): ts.Node | undefined {
  let f = n.parent;
  while (f && !ts.isSourceFile(f) && !ts.isFunctionLike(f)) f = f.parent;
  return !f || ts.isSourceFile(f) ? undefined : f;
}
function thisOf(n: ts.Node): ts.Node | undefined {
  let f = fnAround(n);
  while (f && ts.isArrowFunction(f)) f = fnAround(f);
  return f;
}
