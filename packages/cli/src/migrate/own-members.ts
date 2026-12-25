// What the app puts in the place of a member of a ctx (`ember migrate convex`, #238):
//
//   const guarded = { ...ctx, db: { ...ctx.db, async insert(table, value) { … } } };
//
// Who calls `ctx.db.insert` on that ctx calls this function, and nothing at the caller says it: what is judged there is Convex's
// `insert`. So a function that is put there must be the one call that it stands for (`onlyPasses`), and anything else that is
// put there, or that is given for a ctx and has members of its own, is an item where it is put. What is accepted is a list: the
// ctx's own member, a function that only passes the call on, what is made of these, and what is seen to be Convex's by its type
// where a parameter has it.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, keyOf, norm, outerOf, paramsOf, skipOuter, usesArguments, writeOf } from "./analyze.ts";
import { Carriers } from "./carriers.ts";
import { type CtxWrapper, onlyPasses, type Own } from "./given-ctx.ts";
import { writes } from "./own-ctx.ts";

/** Those whose types are Convex's. */
const CONVEX = /\/(node_modules\/(convex|convex-helpers|@convex-dev\/[^/]+)|_generated)\//;
/** The members of a ctx, and of what it has, whose calls the codemod makes synchronous or judges by their names. */
const OPS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["", new Set(["db", "auth", "storage", "scheduler", "runQuery", "runMutation"])],
  ["db", new Set(["get", "query", "insert", "patch", "replace", "delete", "normalizeId"])],
  ["auth", new Set(["getUserIdentity"])],
  ["scheduler", new Set(["runAfter", "runAt", "cancel"])],
  ["storage", new Set(["getUrl", "getMetadata", "generateUploadUrl", "delete"])],
]);
/** By which member a type is told to be a ctx, or a part of it. */
const TOLD: ReadonlyArray<readonly [string, string]> = [["runQuery", ""], ["runMutation", ""], ["query", "db"], ["insert", "db"], ["normalizeId", "db"], ["getUserIdentity", "auth"], ["runAfter", "scheduler"], ["generateUploadUrl", "storage"], ["getUrl", "storage"]];

/** What is wrong with it: it does more, nothing waits for it, or what it does is not known. */
export type How = "more" | "waits" | "unknown";

/** `find(at, name, why, how)`: what is put at `at` for `name` (`db.insert`) is not what Convex's would be. */
export function ownMembers(a: Analysis, wrappers: ReadonlyMap<FnNode, CtxWrapper>, touches: Parameters<typeof onlyPasses>[2], find: (at: ts.Node, name: string, why: string, how: How) => void): void {
  const { checker } = a;
  const recognised = new Set([...wrappers.values()].flatMap((w) => w.own.map((o) => o.fn as ts.Node)));
  const isAny = (t: ts.Type): boolean => !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
  const partsOf = (t: ts.Type): readonly ts.Type[] => { const x = checker.getNonNullableType(t); return x.isUnion() ? x.types : [checker.getBaseConstraintOfType(x) ?? x]; };
  const isConvexs = (d: ts.Node): boolean => CONVEX.test(d.getSourceFile().fileName);
  const member = (t: ts.Type, name: string): ts.Symbol | undefined => partsOf(t).map((x) => checker.getPropertyOfType(x, name)).find((x) => !!x);
  /** What a type is of a ctx, by the members that Convex declares: `""` for the whole, `"db"`. */
  const typed = new Map<ts.Type, string | undefined>();
  const byType = (t: ts.Type | undefined): string | undefined => {
    if (!t || isAny(t)) return undefined;
    if (typed.has(t)) return typed.get(t);
    typed.set(t, undefined);
    let out = TOLD.find(([name]) => member(t, name)?.declarations?.some(isConvexs))?.[1];
    const db = out === undefined ? member(t, "db") : undefined;
    // (`{ db: MutationCtx["db"] }`.)
    if (db && byType(checker.getTypeOfSymbol(db)) === "db") out = "";
    typed.set(t, out);
    return out;
  };
  /** What an expression is of a ctx: by its name, by what it is made of, by its type. */
  const pathOf = (e: ts.Expression, depth = 0): string | undefined => {
    const x = skipOuter(e);
    const at = a.ctxPath(x);
    if (at) return at.slice(1).join(".");
    if (depth > 6) return undefined;
    if (ts.isPropertyAccessExpression(x)) {
      const of = pathOf(x.expression, depth + 1);
      if (of !== undefined && OPS.get(of)?.has(x.name.text)) return of ? `${of}.${x.name.text}` : x.name.text;
    }
    const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
    const made = init && madeOf(skipOuter(init), depth + 1);
    return made ?? madeOf(x, depth + 1) ?? byType(checker.getTypeAtLocation(x));
  };
  /** `{ ...ctx }`, `Object.assign({}, ctx, …)`, `Object.create(ctx)`, `new Proxy(ctx, …)`. */
  const madeOf = (x: ts.Expression, depth: number): string | undefined => {
    const from = ts.isObjectLiteralExpression(x) ? x.properties.flatMap((p) => (ts.isSpreadAssignment(p) ? [p.expression] : []))
      : ts.isCallExpression(x) && (writes(x) || isCreate(x)) ? [...x.arguments]
      : isProxy(x) ? [x.arguments![0]!] : [];
    return from.map((y) => (ts.isSpreadElement(y) ? undefined : pathOf(y, depth + 1))).find((y) => y !== undefined);
  };
  const isCreate = (x: ts.CallExpression): boolean => skipOuter(x.expression).getText() === "Object.create";
  const isProxy = (x: ts.Node): x is ts.NewExpression => ts.isNewExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === "Proxy" && !a.inProjectDecl(x.expression) && !!x.arguments?.[0];
  const said = new Set<ts.Node>();
  const say = (at: ts.Node, name: string, why: string, how: How = "unknown"): void => {
    if (said.has(at)) return;
    said.add(at);
    find(at, name, why, how);
  };

  /** What `fn` hands on of the call of `name` that it is asked for. */
  const passesOf = (fn: FnNode, name: string): ReadonlySet<ts.Node> => {
    const out = new Set<ts.Node>();
    const cut = name.lastIndexOf(".");
    const [holder, op] = [name.slice(0, Math.max(cut, 0)), name.slice(cut + 1)];
    const [first] = paramsOf(fn);
    const isFirst = (e: ts.Expression | undefined): boolean => {
      if (op === "getUserIdentity") return !e;
      const x = e && skipOuter(ts.isSpreadElement(e) ? e.expression : e);
      return !!x && !!first && ts.isIdentifier(x) && a.declOf(x) === first && !first.initializer && !!first.dotDotDotToken === ts.isSpreadElement(e!) && !a.reassigned(first);
    };
    const visit = (n: ts.Node): void => {
      if (isFnNode(n)) return;
      const callee = ts.isCallExpression(n) ? skipOuter(n.expression) : undefined;
      if (callee && ts.isPropertyAccessExpression(callee) && callee.name.text === op && isFirst((n as ts.CallExpression).arguments[0]) && pathOf(callee.expression) === holder) out.add(n);
      ts.forEachChild(n, visit);
    };
    if (ts.isBlock(fn.body!)) ts.forEachChild(fn.body, visit);
    else visit(fn.body!);
    return out;
  };
  const isPassed = (fn: FnNode, name: string): boolean => {
    if (!fn.body || (fn as ts.FunctionDeclaration).asteriskToken || usesArguments(fn) || (isAsync(fn) && !a.sync.has(fn))) return false;
    const own: Own = { fn, name, passes: passesOf(fn, name) };
    return onlyPasses(a, own, touches);
  };
  const judged = new Map<ts.Node, Set<string>>();
  /** What is put at `at` in the place of `name`. */
  const judge = (at: ts.Node, name: string, value: ts.Expression | FnNode, depth = 0): void => {
    const x = isFnNode(value) ? value : skipOuter(value);
    const seen = judged.get(x) ?? new Set();
    judged.set(x, seen);
    if (seen.has(name)) return;
    seen.add(name);
    const whole = OPS.has(name);
    const other = (): void => say(at, name, `, and what it does is not known: \`${norm(x, 60)}\``);
    if (depth > 8) return other();
    const own = isFnNode(x) ? x : whole ? undefined : a.functionOf(x);
    if (own) {
      if (recognised.has(own) || (!whole && isPassed(own, name))) return;
      const waits = isAsync(own) && !a.sync.has(own);
      return say(at, name, waits ? ` (${a.where(own)}), which stays async, and who calls \`ctx.${name}\` on that ctx does not wait for it` : ` (${a.where(own)}), which does more than the \`ctx.${name}\` that it is asked for`, waits ? "waits" : "more");
    }
    const e = x as ts.Expression;
    if (a.ctxPath(e)?.slice(1).join(".") === name) return;
    const next = (y: ts.Expression): void => judge(at, name, y, depth + 1);
    if (ts.isConditionalExpression(e)) return next(e.whenTrue), next(e.whenFalse);
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(e.operatorToken.kind)) return next(e.left), next(e.right);
    if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined")) return;
    if (whole && ts.isObjectLiteralExpression(e)) return literal(e, name);
    if (ts.isIdentifier(e)) {
      const init = a.constInit(e);
      if (init) return next(init);
      // (Who gives it is asked there.)
      const d = a.declOf(e);
      if (d && (ts.isParameter(d) || ts.isBindingElement(d)) && !a.reassigned(d) && pathOf(e) === name) return;
      return other();
    }
    if (ts.isPropertyAccessExpression(e)) return pathOf(e) === name && !ofClass(checker.getTypeAtLocation(e.expression), [e.name.text]) ? undefined : other();
    if (ts.isCallExpression(e)) {
      const callee = skipOuter(e.expression);
      // `ctx.db.insert.bind(ctx.db)`
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "bind" && e.arguments.length === 1) return next(callee.expression);
      if (whole && (writes(e) || isCreate(e)) && pathOf(e) === name) return;
      const f = a.functionOf(callee);
      if (f?.body && !isAsync(f) && !(f as ts.FunctionDeclaration).asteriskToken) {
        for (const r of a.returnsOf(f)) if (r) next(r);
        return;
      }
      return other();
    }
    // (The rest of the forms of a Proxy: seen where it is made.)
    if (isProxy(e) && pathOf(e) === name) return;
    other();
  };
  const readLiterals = new Map<ts.Node, Set<string>>();
  /** `{ ...ctx.db, insert }`, for what is at `path`. */
  const literal = (o: ts.ObjectLiteralExpression, path: string): void => {
    const seen = readLiterals.get(o) ?? new Set();
    readLiterals.set(o, seen);
    if (seen.has(path)) return;
    seen.add(path);
    const ops = OPS.get(path)!;
    const full = (key: string): string => (path ? `${path}.${key}` : key);
    for (const p of o.properties) {
      if (ts.isSpreadAssignment(p)) {
        if (pathOf(p.expression) === path) continue;
        const from = skipOuter(p.expression);
        const t = checker.getTypeAtLocation(from);
        if (ts.isObjectLiteralExpression(from)) literal(from, path);
        else for (const key of ops) if (!isAny(t) && member(t, key)) judgeMember(p, full(key), t, key);
        continue;
      }
      const key = p.name && keyOf(p.name);
      if (key === undefined) {
        if (path !== "" && (ts.isMethodDeclaration(p) || ts.isPropertyAssignment(p))) say(p, `${path}[${norm(p.name!, 30)}]`, ", under a name that is worked out");
        continue;
      }
      if (!ops.has(key)) continue;
      if (ts.isMethodDeclaration(p)) judge(p, full(key), p);
      else if (ts.isPropertyAssignment(p)) judge(p, full(key), p.initializer);
      else if (ts.isShorthandPropertyAssignment(p)) shorthand(p, full(key));
      else say(p, full(key), ", by an accessor");
    }
  };
  const shorthand = (p: ts.ShorthandPropertyAssignment, name: string): void => {
    const d = checker.getShorthandAssignmentValueSymbol(p)?.valueDeclaration;
    if (d && ts.isFunctionDeclaration(d)) return judge(p, name, d);
    judge(p, name, p.name);
  };
  /** What a value of the type `t` has under `key`: the function that is written there. */
  const judgeMember = (at: ts.Node, name: string, t: ts.Type, key: string): void => {
    const by = member(t, key)?.declarations ?? [];
    if (by.length && by.every(isConvexs)) return;
    const [d] = by;
    if (by.length === 1 && d && ts.isPropertyAssignment(d)) judge(at, name, d.initializer);
    else if (by.length === 1 && d && ts.isMethodDeclaration(d) && ts.isObjectLiteralExpression(d.parent)) judge(at, name, d);
    else say(at, name, ", and what it does is not known");
  };
  /** The class of the app that declares one of `names` for a type. */
  const ofClass = (t: ts.Type, names: Iterable<string>): ts.ClassLikeDeclaration | undefined => {
    if (isAny(t)) return undefined;
    for (const name of names)
      for (const d of member(t, name)?.declarations ?? []) {
        const c = ts.isParameter(d) ? d.parent.parent : d.parent;
        if (c && ts.isClassLike(c) && a.inProject(c)) return c;
      }
    return undefined;
  };

  /** Whether an object has a member that `literal` looks at. (The type of the others is not asked for: that of a builder made from a thousand is deep.) */
  const names = new Set([...OPS.values()].flatMap((ops) => [...ops]));
  const mayPut = (o: ts.ObjectLiteralExpression): boolean =>
    o.properties.some((p) => {
      const key = p.name && keyOf(p.name);
      return key === undefined || names.has(key);
    });

  /** The path of an object that is written there: by what is spread in it, by what it is asked for, by where it is put. */
  const literalPath = (o: ts.ObjectLiteralExpression): string | undefined => {
    const spread = madeOf(o, 0);
    if (spread !== undefined) return spread;
    const at = outerOf(o);
    const asked = byType(checker.getContextualType(o)) ?? (ts.isAsExpression(o.parent) || ts.isSatisfiesExpression(o.parent) ? byType(checker.getTypeFromTypeNode(o.parent.type)) : undefined);
    if (asked !== undefined) return asked;
    /** (By its type, not by whether it is found: `judge` says of one that is not found that it is not known.) */
    const isFn = (...keys: string[]): boolean => o.properties.some((p) => {
      if (!p.name || !keys.includes(keyOf(p.name) ?? "")) return false;
      const t = checker.getTypeAtLocation(ts.isPropertyAssignment(p) ? p.initializer : p);
      return ts.isMethodDeclaration(p) || isAny(t) || checker.getSignaturesOfType(checker.getNonNullableType(t), ts.SignatureKind.Call).length > 0;
    });
    const p = at.parent;
    const key = ts.isPropertyAssignment(p) && p.initializer === at ? keyOf(p.name) : undefined;
    if (key === "db" && isFn(...OPS.get("db")!)) return "db";
    if (isFn("getUserIdentity")) return "auth";
    if (isFn("runQuery", "runMutation")) return "";
    // `{ db: new Rows(ctx) }`
    const db = o.properties.find((x): x is ts.PropertyAssignment | ts.ShorthandPropertyAssignment => (ts.isPropertyAssignment(x) || ts.isShorthandPropertyAssignment(x)) && keyOf(x.name) === "db");
    const value = db && (ts.isPropertyAssignment(db) ? db.initializer : db.name);
    return value && ofClass(checker.getTypeAtLocation(skipOuter(value)), OPS.get("db")!) ? "" : undefined;
  };
  const classes = new Set<ts.Node>();
  const findClasses = (n: ts.Node): void => {
    if (ts.isClassLike(n) && n.members.some((m) => [...OPS.values()].some((ops) => (ts.isConstructorDeclaration(m) ? m.parameters.some((p) => ts.isParameterPropertyDeclaration(p, m) && ops.has(p.name.getText())) : !!m.name && ops.has(keyOf(m.name) ?? ""))))) classes.add(n);
    ts.forEachChild(n, findClasses);
  };
  a.eachFile(findClasses);
  /** An object of a class of the app, where a ctx, or a part of it, is asked for. */
  const given = (e: ts.Expression): void => {
    const x = skipOuter(e);
    const asked = byType(checker.getContextualType(e)) ?? castPath(e);
    if (asked === undefined) return;
    const c = ofClass(checker.getTypeAtLocation(x), OPS.get(asked)!);
    // (`tell(tanks)`, of `tell(tanks: Tanks)`: no ctx is asked for, and what it has of one is Convex's own.)
    if (c && asked === "" && isAskedAsClass(e) && (carriers ??= new Carriers(a, OPS.get("")!, byType)).has(c)) return;
    if (c && classes.has(c)) say(e, asked, `: \`${norm(x, 60)}\`, an object of a class of the app (${a.where(c)})`);
  };
  let carriers: Carriers | undefined;
  /** Whether what is asked for at `e` is an object of a class of the app, and not only what such an object fits. */
  const isAskedAsClass = (e: ts.Expression): boolean => {
    const t = checker.getContextualType(e);
    // (`return new Tanks(db)` of an async function: the class, or a Promise of it.)
    const isClass = (x: ts.Type): boolean =>
      !!(x.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) ||
      (!!x.symbol?.declarations?.length && x.symbol.declarations.every((d) => ts.isClassLike(d) && a.inProject(d))) ||
      (x.symbol?.name === "PromiseLike" && !x.symbol.declarations?.some(a.inProject.bind(a)) && checker.getTypeArguments(x as ts.TypeReference).every((y) => partsOf(y).every(isClass)));
    return !!t && castPath(e) === undefined && partsOf(t).every(isClass);
  };
  const castPath = (e: ts.Expression): string | undefined => {
    for (let x: ts.Node = e; ts.isAsExpression(x) || ts.isParenthesizedExpression(x) || ts.isNonNullExpression(x); x = x.expression) {
      const path = ts.isAsExpression(x) ? byType(checker.getTypeFromTypeNode(x.type)) : undefined;
      if (path !== undefined) return path;
    }
    return undefined;
  };
  const isBuilders = (n: FnNode): boolean => a.candidates.get(n)?.role === "middleware";
  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n)) return;
    // (What an action does with its ctx stays async. What a builder's function puts there, the builder has an item of.)
    if (isFnNode(n) && (a.isActions(n) || isBuilders(n))) return;
    if (ts.isObjectLiteralExpression(n) && mayPut(n)) {
      const path = literalPath(n);
      if (path !== undefined && OPS.has(path)) literal(n, path);
    }
    if (isProxy(n) && !isRecognised(n)) {
      const path = pathOf(n.arguments![0]!);
      if (path !== undefined && OPS.has(path)) say(n, path, `, by a \`Proxy\` whose answers are not all seen: \`${norm(n, 60)}\``);
    }
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && writeOf(n) !== undefined) {
      const of = pathOf(n.expression);
      const ops = of === undefined ? undefined : OPS.get(of);
      const key = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined;
      const value = writeOf(n);
      if (ops && (key === undefined || ops.has(key))) {
        const name = key === undefined ? `${of ? `${of}[` : "ctx["}${norm((n as ts.ElementAccessExpression).argumentExpression, 30)}]` : of ? `${of}.${key}` : key;
        if (key !== undefined && value && value !== "other") judge(outerOf(n).parent, name, value);
        else say(outerOf(n).parent, name, ", and what it does is not known");
      }
    }
    if (ts.isCallExpression(n) && writes(n)) {
      const path = pathOf(n);
      const ops = path === undefined ? undefined : OPS.get(path);
      const assigns = (skipOuter(n.expression) as ts.PropertyAccessExpression).name.text === "assign";
      if (ops && path !== undefined)
        for (const [i, e] of n.arguments.entries()) {
          const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
          if (assigns && ts.isObjectLiteralExpression(x)) literal(x, path);
          else if (assigns && !ts.isSpreadElement(e) && pathOf(x) === path) continue;
          else if (i === 0) continue;
          else {
            const t = checker.getTypeAtLocation(x);
            const key = !assigns && i === 1 && ts.isStringLiteralLike(x) ? x.text : undefined;
            if (key !== undefined && !ops.has(key)) break;
            if (key !== undefined || !assigns) say(n, path, `, by \`${norm(n, 60)}\``);
            else for (const k of ops) if (!isAny(t) && member(t, k)) judgeMember(n, path ? `${path}.${k}` : k, t, k);
          }
        }
    }
    if (ts.isCallExpression(n) && isCreate(n) && n.arguments[1]) {
      const path = pathOf(n.arguments[0]!);
      if (path !== undefined && OPS.has(path)) say(n, path, `, by \`${norm(n, 60)}\``);
    }
    if (classes.size) {
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) n.arguments?.forEach((e) => given(e));
      else if ((ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) && n.initializer) given(n.initializer);
      else if (ts.isReturnStatement(n) && n.expression) given(n.expression);
      else if (ts.isArrowFunction(n) && !ts.isBlock(n.body)) given(n.body);
    }
    ts.forEachChild(n, visit);
  };
  /** The one in a function that `ctxWrapper` reads. */
  const isRecognised = (n: ts.Node): boolean => {
    for (let x: ts.Node | undefined = n; x; x = x.parent) if (isFnNode(x) && wrappers.has(x)) return true;
    return false;
  };
  a.eachFile(visit);
}
