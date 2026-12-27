// What a test does with a function that gives its value, and no Promise, once the app is converted: `f(ctx).catch(...)`,
// `expect(f(ctx)).rejects`, a mock that is `async`, and `fn._handler(ctx, args)`. Part of `rewriteTest` (test-files.ts).
//
// `f(ctx)` at the place of a Promise becomes `(async () => f(ctx))()`: a Promise of the same value, or rejected with the same error,
// whether `f` became synchronous or not. So this needs no proof that it did, and skips only what is `async` for certain.

import ts from "typescript";
import { parseModule } from "./parse.ts";

export interface SyncPlace {
  /** The module of the functions folder that a specifier means; undefined too for one that only tests have. */
  moduleOf(specifier: string): string | undefined;
  /** Its text before and after the conversion, as far as they are known. */
  sources(module: string): { was?: string; now?: string } | undefined;
}
export interface SyncOut {
  edit(start: number, end: number, text: string): void;
  /** Puts what `nodes` become, with the edits inside them, at `at`, between `before` and `after`; `names` stand where they were. */
  move(nodes: readonly ts.Node[], names: readonly string[], at: number, before: string, after: string): void;
  find(n: ts.Node, severity: "manual" | "review", code: string, message: string): void;
  count(what: string): void;
}

type Func = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;
/** What a module's function is: `async`, or gives a Promise by its type; what it returns, for one that says neither. */
interface Made {
  promise: boolean;
  /** Without either word: it returns what `ctx.db` and the like give, which is a Promise on Convex only. */
  ofCtx: boolean;
}
/** A function that a mock stands for. `*`: the module. */
interface Target {
  module: string;
  name: string;
}
/** What a function that is mocked gives after the conversion. "unsure": it was not `async` before either. */
type State = "value" | "promise" | "unsure";

const COUNT = {
  wrap: "a call at the place of a Promise → (async () => ...)()",
  mock: "mocks of functions that are synchronous now",
  handler: "_handler → handler",
};
const unwrap = (n: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n) ? unwrap(n.expression) : n);
const isFunc = (n: ts.Node | undefined): n is Func => !!n && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n));
const isAsync = (n: Func): boolean => !!n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
const promised = (t: ts.TypeNode | undefined): ts.TypeNode | undefined => (t && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && t.typeName.text === "Promise" ? t.typeArguments?.[0] : undefined);
const nameOf = (n: ts.PropertyName | ts.Expression | undefined): string | undefined => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : undefined);
/** The nodes of `n` that `at` accepts, without those of the functions inside it. */
function within<T extends ts.Node>(n: ts.Node, at: (n: ts.Node) => n is T): T[] {
  const out: T[] = [];
  const visit = (x: ts.Node): void => {
    if (at(x)) out.push(x);
    if (!ts.isFunctionLike(x) && !ts.isClassLike(x)) ts.forEachChild(x, visit);
  };
  if (at(n)) out.push(n);
  ts.forEachChild(n, visit);
  return out;
}
/** What a function returns. */
const results = (f: Func): ts.Expression[] => (!f.body ? [] : ts.isBlock(f.body) ? f.body.statements.flatMap((s) => within(s, ts.isReturnStatement)).flatMap((r) => r.expression ?? []) : [f.body]);

/** `a.b("c").d` → its root and the names after it; undefined for a chain that starts with something else than a name. */
function chainOf(e: ts.Expression): { root: ts.Identifier; names: string[]; calls: ts.CallExpression[] } | undefined {
  const names: string[] = [];
  const calls: ts.CallExpression[] = [];
  let x = unwrap(e);
  for (;;) {
    if (ts.isPropertyAccessExpression(x)) names.unshift(x.name.text), (x = unwrap(x.expression));
    else if (ts.isElementAccessExpression(x)) names.unshift(nameOf(x.argumentExpression) ?? ""), (x = unwrap(x.expression));
    else if (ts.isCallExpression(x)) calls.unshift(x), (x = unwrap(x.expression));
    else break;
  }
  return ts.isIdentifier(x) ? { root: x, names, calls } : undefined;
}
const OF_CTX: Readonly<Record<string, RegExp>> = {
  db: /^(query|get|insert|patch|replace|delete|system|normalizeId)$/,
  storage: /^(getUrl|getMetadata|generateUploadUrl|delete)$/,
  scheduler: /^(runAfter|runAt|cancel)$/,
  auth: /^getUserIdentity$/,
  meta: /^getTransactionMetrics$/,
};
/** `ctx.db.query("a").collect()`, `db.get(id)`, `ctx.runQuery(...)`, `args[0].db.get(id)`. */
function isOfCtx(e: ts.Expression): boolean {
  const c = chainOf(e);
  if (!c?.calls.length) return false;
  const [a, b] = c.names[0] === "" ? c.names.slice(1) : c.names;
  if (Object.hasOwn(OF_CTX, c.root.text)) return OF_CTX[c.root.text]!.test(a ?? "");
  if (a !== undefined && Object.hasOwn(OF_CTX, a)) return OF_CTX[a]!.test(b ?? "");
  return /ctx/i.test(c.root.text) && /^run(Query|Mutation)$/.test(a ?? "");
}

const parsed = new Map<string, ReadonlyMap<string, Made>>();
/** The functions that a module exports by name. What it exports in another way is not known. */
function functionsOf(text: string): ReadonlyMap<string, Made> {
  const known = parsed.get(text);
  if (known) return known;
  const sf = parseModule(text);
  const own = new Map<string, Func>();
  const names = new Map<string, string>();
  for (const st of sf.statements) {
    const is = (k: ts.SyntaxKind) => ts.canHaveModifiers(st) && !!ts.getModifiers(st)?.some((m) => m.kind === k);
    const exported = is(ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(st) && st.body) {
      own.set(st.name?.text ?? "default", st);
      if (exported) names.set(is(ts.SyntaxKind.DefaultKeyword) ? "default" : st.name!.text, st.name?.text ?? "default");
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const f = d.initializer && unwrap(d.initializer);
        if (!ts.isIdentifier(d.name) || !isFunc(f)) continue;
        own.set(d.name.text, f);
        if (exported) names.set(d.name.text, d.name.text);
      }
    } else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const s of st.exportClause.elements) names.set(s.name.text, (s.propertyName ?? s.name).text);
    } else if (ts.isExportAssignment(st)) {
      const f = unwrap(st.expression);
      if (isFunc(f)) own.set("default", f), names.set("default", "default");
      else if (ts.isIdentifier(f)) names.set("default", f.text);
    }
  }
  const out = new Map<string, Made>();
  const gives = (f: Func, depth = 0): boolean =>
    isAsync(f) || !!promised(f.type) || results(f).map(unwrap).some((r) => {
      if (/^(new\s+)?Promise\b|^fetch\(/.test(r.getText(sf))) return true;
      const to = ts.isCallExpression(r) && ts.isIdentifier(r.expression) ? own.get(r.expression.text) : undefined;
      return !!to && depth < 8 && gives(to, depth + 1);
    });
  for (const [name, of] of names) {
    const f = own.get(of);
    if (f) out.set(name, { promise: gives(f), ofCtx: results(f).some(isOfCtx) });
  }
  parsed.set(text, out);
  return out;
}

const RUNNERS = /^(vi|vitest|jest)$/;
/** `vi.fn(...)`, `vi.spyOn(...)`: the method of the test runner that a call is of. */
const ofRunner = (c: ts.Node): string | undefined => (ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression) && RUNNERS.test(nameOf(c.expression.expression) ?? "") ? c.expression.name.text : undefined);
/** `Promise.all(...)` → "all" */
const ofPromise = (e: ts.Expression): string | undefined => (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && nameOf(e.expression.expression) === "Promise" ? e.expression.name.text : undefined);

export function syncCalls(sf: ts.SourceFile, place: SyncPlace, out: SyncOut, removed: (n: ts.Node) => boolean): void {
  const text = (n: ts.Node) => n.getText(sf);
  const short = (n: ts.Node) => text(n).replace(/\s+/g, " ").replace(/^(.{70}).+$/, "$1...");
  const all: ts.Node[] = [];
  const collect = (n: ts.Node): void => {
    all.push(n);
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const calls = all.filter(ts.isCallExpression).filter((c) => !removed(c));

  // Names, by the smallest scope that has them.
  type Decl = { node: ts.Node; scope: ts.Node; init?: ts.Expression; of?: string; target?: Target };
  const decls = new Map<string, Decl[]>();
  const add = (name: string, d: Decl) => void decls.set(name, [...(decls.get(name) ?? []), d]);
  const blockOf = (n: ts.Node, whole: boolean): ts.Node => {
    let x = n.parent;
    while (!ts.isSourceFile(x) && !ts.isFunctionLike(x) && (whole || !(ts.isBlock(x) || ts.isForStatement(x) || ts.isForOfStatement(x) || ts.isForInStatement(x) || ts.isCaseBlock(x) || ts.isCatchClause(x) || ts.isModuleBlock(x)))) x = x.parent;
    return x;
  };
  /** The module that `await import("m")`, `await vi.importActual("m")`, `await importOriginal()` or `require("m")` is. */
  const moduleIn = (e: ts.Expression | undefined): string | undefined => {
    let x = e && unwrap(e);
    if (x && ts.isAwaitExpression(x)) x = unwrap(x.expression);
    if (!x || !ts.isCallExpression(x)) return undefined;
    const isImport = x.expression.kind === ts.SyntaxKind.ImportKeyword || /^(importActual|importMock|requireActual|requireMock)$/.test(ofRunner(x) ?? "") || nameOf(x.expression) === "require";
    if (isImport) return x.arguments[0] && ts.isStringLiteralLike(x.arguments[0]) ? place.moduleOf(x.arguments[0].text) : undefined;
    // (The parameter of a factory.)
    const root = nameOf(x.expression);
    for (let n: ts.Node = x; root !== undefined && n.parent; n = n.parent) if (isFunc(n) && nameOf(n.parameters[0]?.name as ts.Identifier) === root && ts.isCallExpression(n.parent) && /^(do)?[mM]ock$/.test(ofRunner(n.parent) ?? "")) return moduleOfMock(n.parent);
    return undefined;
  };
  const moduleOfMock = (c: ts.CallExpression): string | undefined => {
    const a = c.arguments[0] && unwrap(c.arguments[0]);
    if (a && ts.isStringLiteralLike(a)) return place.moduleOf(a.text);
    return a && ts.isCallExpression(a) && a.expression.kind === ts.SyntaxKind.ImportKeyword ? moduleIn(a) : undefined;
  };
  const inModule = (module: string | undefined, name: string): Pick<Decl, "target"> => (module === undefined || module.startsWith("_generated/") ? {} : { target: { module, name } });
  const bind = (n: ts.BindingName, scope: ts.Node, node: ts.Node, init: ts.Expression | undefined, path: string[] = []): void => {
    if (ts.isIdentifier(n)) {
      const module = path.length < 2 ? moduleIn(init) : undefined;
      add(n.text, { node, scope, ...(init && !path.length ? { init } : init && path.length === 1 ? { init, of: path[0]! } : {}), ...inModule(module, path[0] ?? "*") });
    } else for (const e of n.elements) if (ts.isBindingElement(e)) bind(e.name, scope, e, e.dotDotDotToken ? undefined : init, [...path, ts.isObjectBindingPattern(n) ? (nameOf(e.propertyName ?? (e.name as ts.Identifier)) ?? "") : "?"]);
  };
  for (const n of all) {
    if (ts.isImportDeclaration(n) && n.importClause && !n.importClause.isTypeOnly) {
      const module = place.moduleOf((n.moduleSpecifier as ts.StringLiteral).text);
      const c = n.importClause;
      if (c.name) add(c.name.text, { node: n, scope: sf, ...inModule(module, "default") });
      const b = c.namedBindings;
      if (b && ts.isNamespaceImport(b)) add(b.name.text, { node: n, scope: sf, ...inModule(module, "*") });
      else if (b) for (const s of b.elements) add(s.name.text, { node: n, scope: sf, ...inModule(module, (s.propertyName ?? s.name).text) });
    } else if (ts.isVariableDeclaration(n)) bind(n.name, blockOf(n, !(n.parent.flags & ts.NodeFlags.BlockScoped)), n, n.initializer);
    else if (ts.isParameter(n)) bind(n.name, n.parent, n, undefined);
    else if (ts.isFunctionDeclaration(n) && n.name) add(n.name.text, { node: n, scope: blockOf(n, false) });
  }
  const inside = (n: ts.Node, scope: ts.Node) => n.pos >= scope.pos && n.end <= scope.end;
  const declOf = (id: ts.Identifier): Decl | undefined => {
    let best: Decl | undefined;
    for (const d of decls.get(id.text) ?? []) if (inside(id, d.scope) && (!best || inside(d.scope, best.scope))) best = d;
    return best;
  };
  /** The function that a declared name is, in this file. */
  const funcOf = (d: Decl | undefined): Func | undefined => {
    if (d && isFunc(d.node)) return d.node;
    const f = d?.init && d.of === undefined ? unwrap(d.init) : undefined;
    return isFunc(f) ? f : undefined;
  };

  // ------------------------------------------------------------------------------------------ calls at the place of a Promise

  const now = (t: Target): Made | undefined => {
    const s = place.sources(t.module)?.now;
    return s === undefined ? undefined : functionsOf(s).get(t.name);
  };
  /** Whether a call may give a value, and no Promise, on Ember: one of the app's functions, or of a `ctx`. Not one that is `async` for certain, nor what `then` gives. */
  const maySync = (e: ts.Expression, depth = 0): boolean => {
    const x = unwrap(e);
    if (!ts.isCallExpression(x) || depth > 8 || ofPromise(x)) return false;
    if (ts.isPropertyAccessExpression(x.expression) && /^(then|catch|finally)$/.test(x.expression.name.text)) return false;
    if (isOfCtx(x)) return true;
    const c = chainOf(x);
    if (!c) return false;
    const d = declOf(c.root);
    if (!d) return false;
    const { target } = d;
    if (target) {
      const path = target.name === "*" ? c.names : [target.name, ...c.names];
      const made = path.length === 1 && c.calls.length === 1 ? now({ module: target.module, name: path[0]! }) : undefined;
      return !made?.promise;
    }
    const f = funcOf(d);
    if (f) return !c.names.length && c.calls.length === 1 && !isAsync(f) && !f.asteriskToken && results(f).some((r) => maySync(r, depth + 1));
    // `const handler = send._handler`, `const model = orders(ctx)`.
    const init = d.init && unwrap(d.init);
    if (!init || ts.isAwaitExpression(init)) return false;
    if (ts.isCallExpression(init)) return maySync(init, depth + 1);
    const to = chainOf(init);
    return !!to && !to.calls.length && !!to.names.length && !!declOf(to.root)?.target;
  };
  const wrapped = new Set<ts.Node>();
  const PROMISE = "gives its value on Ember, and throws its error at once, so there is no Promise here";
  const wrap = (e: ts.Expression): void => {
    if (wrapped.has(e)) return;
    wrapped.add(e);
    const awaits = within(e, ts.isAwaitExpression).filter((a) => {
      for (let p = a.parent; p !== e.parent; p = p.parent) if (ts.isAwaitExpression(p)) return false;
      return true;
    });
    // (Given from outside, so that its own error stays outside of the Promise. Not one that may not run.)
    const hard = awaits.some((a) => {
      if (within(a.expression, ts.isCallExpression).some((c) => c.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isPropertyAccessExpression(c.expression) && /^(then|catch|finally)$/.test(c.expression.name.text)))) return true;
      for (let p: ts.Node = a.parent; ; p = p.parent) {
        if (ts.isConditionalExpression(p) || ts.isBinaryExpression(p) || (ts.isCallExpression(p) && !!p.questionDotToken)) return true;
        if (p === e) return false;
      }
    });
    if (hard || within(e, ts.isYieldExpression).length) return out.find(e, "manual", "test-promise", `\`${short(e)}\` ${PROMISE}: write \`(async () => ...)()\` around it, with what it awaits before it`);
    const names = awaits.map((_, i) => {
      let name = `given${awaits.length > 1 ? i + 1 : ""}`;
      while (new RegExp(`\\b${name}\\b`).test(sf.text)) name += "_";
      return name;
    });
    const start = e.getStart(sf);
    // A statement that starts with a parenthesis belongs to the line before it, when that has no semicolon.
    let st: ts.Node = e;
    while (st.parent && !ts.isStatement(st)) st = st.parent;
    const list = ts.isExpressionStatement(st) && st.getStart(sf) === start && (st.parent as Partial<ts.Block>).statements;
    const before = list && list[list.indexOf(st as ts.Statement) - 1];
    const open = before && !/[;}]$/.test(text(before)) ? ";" : "";
    out.edit(start, start, `${open}(async (${names.join(", ")}) => `);
    out.move(awaits, names, e.end, ")(", ")");
    out.count(COUNT.wrap);
  };
  const made = new Set<ts.Node>();
  /** `(x) => f(ctx, x)` → `async (x) => f(ctx, x)`: what it gave was a Promise already. */
  const makeAsync = (f: Func): void => {
    if (made.has(f) || isAsync(f) || f.asteriskToken || !results(f).some((r) => maySync(r))) return;
    made.add(f);
    const from = f.modifiers?.at(-1)?.end;
    const at = from === undefined ? f.getStart(sf) : from + /^\s*/.exec(sf.text.slice(from))![0].length;
    out.edit(at, at, "async ");
    out.count(COUNT.wrap);
  };
  const assigned = (name: string) => all.some((n) => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && nameOf(n.left) === name);
  /** What is at the place of a Promise, or of a list of them (`each`: every one has to be one). */
  const asPromise = (e: ts.Expression, depth = 0): void => {
    const x = unwrap(e);
    if (depth > 8) return;
    if (isFunc(x)) return makeAsync(x);
    if (ts.isConditionalExpression(x)) return void [x.whenTrue, x.whenFalse].forEach((b) => asPromise(b, depth + 1));
    if (ts.isIdentifier(x)) {
      const d = declOf(x);
      const f = funcOf(d);
      if (f) return makeAsync(f);
      if (!d?.init || d.of !== undefined || d.target) {
        // `let p; p = f(ctx); await expect(p).rejects`
        const set = d && !d.of && all.filter(ts.isBinaryExpression).filter((n) => n.operatorToken.kind === ts.SyntaxKind.EqualsToken && nameOf(n.left) === x.text && maySync(n.right));
        for (const n of set || []) wrap(unwrap(n.right));
        return;
      }
      if (assigned(x.text) && maySync(d.init)) out.find(x, "manual", "test-promise", `\`${x.text}\` is set more than once, and \`${short(d.init)}\` ${PROMISE}: write \`(async () => ...)()\` around what it is set to`);
      else asPromise(d.init, depth + 1);
      return;
    }
    const of = ofPromise(x);
    if ((of === "all" || of === "race") && ts.isCallExpression(x) && x.arguments[0]) {
      if (anyOf(x.arguments[0])) wrap(x);
    } else if (maySync(x)) wrap(x);
  };
  /** Whether a list has a call that may be synchronous: `[f(ctx)]`, `ids.map((id) => f(ctx, id))`. */
  const anyOf = (e: ts.Expression): boolean => {
    const x = unwrap(e);
    if (ts.isArrayLiteralExpression(x)) return x.elements.some((y) => (ts.isSpreadElement(y) ? anyOf(y.expression) : maySync(y)));
    const f = mapper(x);
    return !!f && !isAsync(f) && results(f).some((r) => maySync(r));
  };
  const mapper = (x: ts.Expression): Func | undefined => {
    if (!ts.isCallExpression(x) || !ts.isPropertyAccessExpression(x.expression) || !/^(map|flatMap)$/.test(x.expression.name.text)) return undefined;
    const f = x.arguments[0] && unwrap(x.arguments[0]);
    return isFunc(f) ? f : undefined;
  };
  const eachPromise = (e: ts.Expression, depth = 0): void => {
    const x = unwrap(e);
    if (ts.isArrayLiteralExpression(x)) for (const y of x.elements) ts.isSpreadElement(y) ? eachPromise(y.expression, depth) : asPromise(y);
    else if (mapper(x)) makeAsync(mapper(x)!);
    else if (ts.isIdentifier(x) && depth < 8) {
      const d = declOf(x);
      if (d?.init && d.of === undefined) eachPromise(d.init, depth + 1);
    }
  };
  for (const c of calls) {
    const callee = c.expression;
    const first = c.arguments[0];
    if (ts.isPropertyAccessExpression(callee) && !callee.questionDotToken && /^(then|catch|finally)$/.test(callee.name.text)) asPromise(callee.expression);
    if (!first) continue;
    if (["allSettled", "any"].includes(ofPromise(c) ?? "")) eachPromise(first);
    else if (/^(expect|expect\.soft)$/.test(text(callee))) {
      for (let p: ts.Node = c.parent; ts.isPropertyAccessExpression(p); p = p.parent) if (/^(resolves|rejects)$/.test(p.name.text)) asPromise(first);
    } else if (ts.isPropertyAccessExpression(callee) && nameOf(callee.expression) === "assert" && /^(rejects|doesNotReject)$/.test(callee.name.text)) asPromise(first);
  }

  // ------------------------------------------------------------------------------------------ mocks

  const stateOf = (t: Target): State | undefined => {
    const s = place.sources(t.module);
    const is = s?.now === undefined ? undefined : functionsOf(s.now).get(t.name);
    if (!is) return undefined;
    if (is.promise) return "promise";
    const before = s?.was === undefined ? undefined : functionsOf(s.was).get(t.name);
    return before?.promise || is.ofCtx ? "value" : "unsure";
  };
  /** What a mock is of, by the node that makes it (`vi.fn()`). */
  const fakes = new Map<ts.Node, { state: State | undefined; name: string }>();
  /** The object that an expression gives: a literal, or what `vi.hoisted(() => ({ ... }))` holds. */
  const objectOf = (e: ts.Expression | undefined, depth = 0): ts.ObjectLiteralExpression | undefined => {
    let x = e && unwrap(e);
    if (x && ofRunner(x) === "hoisted") {
      const f = (x as ts.CallExpression).arguments[0];
      x = isFunc(f) ? results(f).map(unwrap)[0] : undefined;
    }
    if (!x || depth > 4) return undefined;
    if (ts.isObjectLiteralExpression(x)) return x;
    const d = ts.isIdentifier(x) ? declOf(x) : undefined;
    return d?.init && d.of === undefined ? objectOf(d.init, depth + 1) : undefined;
  };
  const memberOf = (o: ts.ObjectLiteralExpression | undefined, name: string): ts.Expression | ts.MethodDeclaration | undefined => {
    const m = o?.properties.find((p) => p.name && nameOf(p.name) === name);
    return m && (ts.isPropertyAssignment(m) ? m.initializer : ts.isShorthandPropertyAssignment(m) ? m.name : ts.isMethodDeclaration(m) ? m : undefined);
  };
  /** Where a mock is made that a name stands for: `quote`, `mocks.quote`, `const { quote } = vi.hoisted(...)`. */
  const madeAt = (e: ts.Expression, depth = 0): ts.Node | undefined => {
    const x = unwrap(e);
    if (depth > 6) return undefined;
    if (ts.isIdentifier(x)) {
      const d = declOf(x);
      const to = d?.of === undefined ? (d?.init ? unwrap(d.init) : undefined) : memberOf(objectOf(d.init), d.of);
      return !to || ts.isMethodDeclaration(to) ? to : (madeAt(to, depth + 1) ?? to);
    }
    if (ts.isPropertyAccessExpression(x)) {
      const to = memberOf(objectOf(x.expression), x.name.text);
      return !to || ts.isMethodDeclaration(to) ? to : (madeAt(to, depth + 1) ?? to);
    }
    if (ts.isCallExpression(x)) return ofRunner(x) ? x : ts.isPropertyAccessExpression(x.expression) && /^mock/.test(x.expression.name.text) ? madeAt(x.expression.expression, depth + 1) : undefined;
    return undefined;
  };
  /** The function of the app that a mock's chain is of, and what it gives now. */
  const fakeOf = (e: ts.Expression, depth = 0): { state: State | undefined; name: string } | undefined => {
    const x = unwrap(e);
    if (depth > 8) return undefined;
    const of = (t: Target | undefined, path: string[]) => {
      if (!t) return undefined;
      const name = t.name === "*" ? path[0] : path.length ? undefined : t.name;
      return name === undefined ? undefined : { state: stateOf({ module: t.module, name }), name };
    };
    if (ts.isCallExpression(x)) {
      const how = ofRunner(x);
      const [a, b] = x.arguments;
      if (how === "mocked" && a) return fakeOf(a, depth + 1);
      if (how === "spyOn" && a && b) {
        const root = unwrap(a);
        return ts.isIdentifier(root) && nameOf(b) !== undefined ? of(declOf(root)?.target, [nameOf(b)!]) : undefined;
      }
      if (how) return fakes.get(x);
      return ts.isPropertyAccessExpression(x.expression) && /^mock/.test(x.expression.name.text) ? fakeOf(x.expression.expression, depth + 1) : undefined;
    }
    // `vi.mocked(pricing).quote`
    const inner = ts.isPropertyAccessExpression(x) ? unwrap(x.expression) : undefined;
    if (inner && ofRunner(inner) === "mocked") {
      const root = (inner as ts.CallExpression).arguments[0] && unwrap((inner as ts.CallExpression).arguments[0]!);
      return root && ts.isIdentifier(root) ? of(declOf(root)?.target, [(x as ts.PropertyAccessExpression).name.text]) : undefined;
    }
    const c = chainOf(x);
    if (!c || c.calls.length) return undefined;
    const d = declOf(c.root);
    if (d?.target) return of(d.target, c.names);
    const at = madeAt(x);
    if (!at) return undefined;
    return fakes.get(at) ?? (ts.isCallExpression(at) && ofRunner(at) === "spyOn" ? fakeOf(at, depth + 1) : undefined);
  };
  const item = (n: ts.Node, f: { state: State | undefined; name: string }, why: string): void =>
    f.state === "value"
      ? out.find(n, "manual", "test-mock", `\`${f.name}\` is synchronous on Ember, and those who call it take what it gives without \`await\`: its mock must give a value, and no Promise (${why})`)
      : out.find(n, "review", "test-mock", `a mock of \`${f.name}\` gives a Promise, and the function itself is not \`async\`: where it gives a value on Ember, the mock must do so too (${why})`);
  const done = new Set<ts.Node>();
  /** A function that stands for one that is synchronous now. */
  const desync = (f: Func, of: { state: State | undefined; name: string }): void => {
    if (done.has(f) || f.asteriskToken) return;
    done.add(f);
    const gives = results(f).map(unwrap);
    const late = gives.find((r) => (ts.isNewExpression(r) && nameOf(r.expression) === "Promise") || (ts.isCallExpression(r) && ts.isIdentifier(r.expression) && (r.expression.text === "fetch" || (funcOf(declOf(r.expression)) && isAsync(funcOf(declOf(r.expression))!)))));
    const promises = gives.filter((r) => /^(resolve|reject)$/.test(ofPromise(r) ?? ""));
    if (!isAsync(f) && !late && !promises.length) return;
    if (of.state !== "value") return item(f, of, short(f));
    if (late) return item(late, of, `it returns \`${short(late)}\``);
    const awaits = f.body ? within(f.body, ts.isAwaitExpression) : [];
    const kept = awaits.find((a) => !valueAlready(a.expression));
    const loops = f.body ? within(f.body, ts.isForOfStatement).find((l) => l.awaitModifier) : undefined;
    if (kept || loops) return item(kept ?? loops!, of, `it awaits \`${short(kept ? kept.expression : loops!.expression)}\``);
    if (promises.some((p) => ofPromise(p) === "reject" && !ts.isArrowFunction(f) && !ts.isReturnStatement(outer(p).parent))) return item(f, of, short(f));
    const word = f.modifiers?.find((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
    if (word) {
      const next = /^\s*/.exec(sf.text.slice(word.end))![0].length;
      out.edit(word.getStart(sf), word.end + next, "");
    }
    for (const a of awaits) {
      const x = unwrap(a.expression);
      const helper = ts.isCallExpression(x) ? helperOf(x) : undefined;
      if (helper) desync(helper, { state: "value", name: text((x as ts.CallExpression).expression) });
      out.edit(a.getStart(sf), a.expression.getStart(sf), "");
    }
    const type = promised(f.type);
    if (type) out.edit(f.type!.getStart(sf), f.type!.end, text(type));
    for (const p of promises) {
      const arg = (p as ts.CallExpression).arguments[0];
      const at = outer(p);
      if (ofPromise(p) === "resolve") {
        const literal = at.parent === f && !!arg && text(arg).startsWith("{");
        only(at, arg, literal ? "(" : "", literal ? ")" : "");
      } else if (ts.isReturnStatement(at.parent)) only(at.parent, arg, "throw ", text(at.parent).endsWith(";") ? ";" : "");
      else only(at, arg, "{ throw ", "; }");
    }
    out.count(COUNT.mock);
  };
  /** Leaves `arg` of what `n` is, between two texts. (What is edited in `arg` stays.) */
  const only = (n: { getStart(sf: ts.SourceFile): number; end: number }, arg: ts.Expression | undefined, before: string, after: string): void => {
    if (!arg) return out.edit(n.getStart(sf), n.end, `${before}undefined${after}`);
    out.edit(n.getStart(sf), arg.getStart(sf), before);
    out.edit(arg.end, n.end, after);
  };
  /** The parentheses and casts around an expression, with it. */
  const outer = (e: ts.Node): ts.Node => (ts.isParenthesizedExpression(e.parent) || ts.isAsExpression(e.parent) || ts.isSatisfiesExpression(e.parent) || ts.isNonNullExpression(e.parent) ? outer(e.parent) : e);
  /** A value that is there: a literal, or what a function of a synchronous module gives (`await actual.quote(ctx)`). */
  const valueAlready = (e: ts.Expression): boolean => {
    const x = unwrap(e);
    if (ts.isLiteralExpression(x) || ts.isObjectLiteralExpression(x) || ts.isArrayLiteralExpression(x)) return true;
    return ts.isCallExpression(x) && (isOfCtx(x) || fakeOf(x.expression)?.state === "value" || !!helperOf(x));
  };
  /** The function of this file that a call is of, where it gives its value at once, or can: it awaits only such values, and each use of it is an `await metrics(ctx)`. */
  const asking = new Set<ts.Node>();
  const helperOf = (x: ts.CallExpression): Func | undefined => {
    const d = ts.isIdentifier(x.expression) ? declOf(x.expression) : undefined;
    const f = funcOf(d);
    if (!d || !f?.body || f.asteriskToken || asking.has(f)) return undefined;
    asking.add(f);
    const isValue = (r: ts.Expression): boolean => {
      const y = unwrap(r);
      if (ts.isAwaitExpression(y)) return valueAlready(y.expression);
      if (ts.isBinaryExpression(y)) return isValue(y.left) && isValue(y.right);
      if (ts.isConditionalExpression(y)) return isValue(y.whenTrue) && isValue(y.whenFalse);
      if (ts.isPropertyAccessExpression(y)) return isValue(y.expression);
      // (`const p = load(ctx); return p;` hands on a Promise, and so may a parameter.)
      const of = ts.isIdentifier(y) ? declOf(y) : undefined;
      if (of) return !!of.init && !assigned(y.getText(sf)) && isValue(of.init);
      return valueAlready(y) || ts.isTemplateExpression(y) || ts.isPrefixUnaryExpression(y);
    };
    /** `m.used`, `{ used: 1 }`: a member with the same name. */
    const isKey = (n: ts.Node): boolean => (ts.isPropertyAccessExpression(n.parent) || ts.isPropertyAssignment(n.parent) || ts.isPropertySignature(n.parent)) && n.parent.name === n;
    const isAwaited = (n: ts.Node): boolean => ts.isCallExpression(n.parent) && n.parent.expression === n && ts.isAwaitExpression(outer(n.parent).parent);
    const can =
      results(f).every(isValue) &&
      (!isAsync(f) ||
        (within(f.body, ts.isAwaitExpression).every((a) => valueAlready(a.expression)) &&
          !within(f.body, ts.isForOfStatement).some((l) => l.awaitModifier) &&
          all.every((n) => !ts.isIdentifier(n) || n.text !== (x.expression as ts.Identifier).text || n.parent === d.node || isKey(n) || declOf(n) !== d || isAwaited(n))));
    asking.delete(f);
    return can ? f : undefined;
  };
  /** What a mock is made of, where its value is given: `quote: vi.fn(async () => 1)`, `quote: mocks.quote`, `async quote() {}`. */
  const stands = (v: ts.Expression | ts.MethodDeclaration, of: { state: State | undefined; name: string }): void => {
    if (of.state !== "value" && of.state !== "unsure") return;
    const x = ts.isMethodDeclaration(v) ? v : unwrap(v);
    if (isFunc(x)) {
      // `(...args) => mocks.quote(...args)`
      for (const r of results(x).map(unwrap)) if (ts.isCallExpression(r)) stands(r.expression, of);
      return desync(x, of);
    }
    const at = madeAt(x as ts.Expression);
    if (!at || (ts.isCallExpression(at) && ofRunner(at) !== "fn")) return;
    if (isFunc(at)) return desync(at, of);
    if (!ts.isCallExpression(at)) return;
    const was = fakes.get(at);
    fakes.set(at, was && was.state !== of.state ? { ...of, state: "unsure" } : of);
    const f = at.arguments[0];
    if (f) given(f, of);
  };
  /** A function that a mock is given, here or by its name. */
  const given = (e: ts.Expression, of: { state: State | undefined; name: string }): void => {
    const x = unwrap(e);
    if (isFunc(x)) return desync(x, of);
    const f = ts.isIdentifier(x) ? funcOf(declOf(x)) : undefined;
    if (f && !done.has(f)) desync(f, of);
  };
  for (const c of calls) {
    if (!/^(do)?[mM]ock$/.test(ofRunner(c) ?? "")) continue;
    const module = moduleOfMock(c);
    const factory = c.arguments[1] && unwrap(c.arguments[1]);
    if (module === undefined || !isFunc(factory)) continue;
    for (const r of results(factory)) {
      const o = objectOf(r);
      for (const p of o?.properties ?? []) {
        const name = p.name && nameOf(p.name);
        const value = name === undefined ? undefined : memberOf(o, name);
        if (value) stands(value, { state: stateOf({ module, name: name! }), name: name! });
      }
    }
  }
  // A `ctx` made by hand, of a query or a mutation: `{ db: { get: async () => doc } }`.
  const READS = /^(get|insert|patch|replace|delete|collect|first|unique|take|paginate|normalizeId)$/;
  const seen = new Set<ts.Node>();
  if ([...decls.values()].flat().some((d) => d.target)) for (const n of all) {
    const o = (ts.isPropertyAssignment(n) || ts.isVariableDeclaration(n)) && nameOf(n.name as ts.Identifier) === "db" && n.initializer ? objectOf(n.initializer) : undefined;
    const visit = (x: ts.Node): void => {
      if (seen.has(x)) return;
      seen.add(x);
      // `query: () => rows`, with `rows` beside it.
      const held = ts.isIdentifier(x) && !ts.isPropertyAccessExpression(x.parent) ? objectOf(x) : undefined;
      if (held) visit(held);
      if (ts.isObjectLiteralExpression(x)) for (const p of x.properties) {
        const name = p.name && nameOf(p.name);
        const value = name !== undefined && READS.test(name) ? memberOf(x, name) : undefined;
        if (value) stands(value, { state: "value", name: `ctx.db ... ${name!}` });
      }
      ts.forEachChild(x, visit);
    };
    if (o) visit(o);
    // What else such a `ctx` has: `{ db, auth: { getUserIdentity: async () => null }, runQuery: vi.fn() }`.
    const beside = ts.isObjectLiteralExpression(n) && n.properties.some((p) => p.name && nameOf(p.name) === "db") ? n : undefined;
    if (!beside) continue;
    for (const key of ["runQuery", "runMutation"]) {
      const value = memberOf(beside, key);
      if (value) stands(value, { state: "value", name: `ctx.${key}` });
    }
    for (const [key, names] of Object.entries(OF_CTX)) {
      const value = key === "db" ? undefined : memberOf(beside, key);
      const part = value && !ts.isMethodDeclaration(value) ? objectOf(value) : undefined;
      for (const p of part?.properties ?? []) {
        const name = p.name && nameOf(p.name);
        const member = name !== undefined && names.test(name) ? memberOf(part, name) : undefined;
        if (member) stands(member, { state: "value", name: `ctx.${key}.${name!}` });
      }
    }
  }
  const RETURNS: Readonly<Record<string, string>> = { mockResolvedValue: "mockReturnValue", mockResolvedValueOnce: "mockReturnValueOnce" };
  const THROWS: Readonly<Record<string, string>> = { mockRejectedValue: "mockImplementation", mockRejectedValueOnce: "mockImplementationOnce" };
  for (const c of calls) {
    if (!ts.isPropertyAccessExpression(c.expression)) continue;
    const { name } = c.expression;
    const how = name.text;
    if (!/^(mock(Resolved|Rejected|Return)Value(Once)?|mockImplementation(Once)?|withImplementation)$/.test(how)) continue;
    const of = fakeOf(c.expression.expression);
    if (of?.state !== "value" && of?.state !== "unsure") continue;
    const arg = c.arguments[0];
    if (/Implementation/.test(how)) {
      if (arg) given(arg, of);
      continue;
    }
    const rename = (to: string) => (out.edit(name.getStart(sf), name.end, to), out.count(COUNT.mock));
    const whole = arg ?? { getStart: () => c.end - 1, end: c.end - 1 };
    const throws = (to: string, e: ts.Expression | undefined) => (rename(to), only(whole, e, "() => { throw ", "; }"));
    if (/Return/.test(how)) {
      const x = arg && unwrap(arg);
      const kind = x && (ofPromise(x) ?? (ts.isNewExpression(x) && nameOf(x.expression) === "Promise" ? "new" : undefined));
      if (!x || !kind) continue;
      const value = ts.isCallExpression(x) ? x.arguments[0] : undefined;
      if (of.state !== "value" || !/^(resolve|reject)$/.test(kind)) item(c, of, short(x));
      else if (kind === "resolve") only(whole, value, "", ""), out.count(COUNT.mock);
      else throws(how.replace("ReturnValue", "Implementation"), value);
    } else if (of.state !== "value") item(name, of, `\`${how}\``);
    else if (Object.hasOwn(RETURNS, how)) {
      rename(RETURNS[how]!);
      if (!arg) only(whole, undefined, "", "");
    } else throws(THROWS[how]!, arg);
  }

  // ------------------------------------------------------------------------------------------ `_handler`

  const isHandler = (n: ts.Node): boolean => nameOf(n as ts.Expression) === "_handler";
  const ownHandler = all.some((n) => (ts.isPropertyAssignment(n) || ts.isMethodDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isShorthandPropertyAssignment(n)) && isHandler(n.name));
  for (const n of all) {
    const at = ts.isPropertyAccessExpression(n) || ts.isPropertySignature(n) ? n.name : ts.isElementAccessExpression(n) ? n.argumentExpression : ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword ? n.left : undefined;
    if (!at || !isHandler(at)) continue;
    const root = ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) ? chainOf(n.expression)?.root : undefined;
    const d = root && declOf(root);
    const foreign = !!d && ts.isImportDeclaration(d.node) && !d.target;
    if (ownHandler || foreign) {
      if (root) out.find(n, "manual", "test-handler", `\`${short(n)}\`: a registered function of Ember has its handler as \`handler\`, and not \`_handler\`. Whether this is one is not clear here`);
      continue;
    }
    const q = ts.isStringLiteralLike(at) ? text(at)[0]! : "";
    out.edit(at.getStart(sf), at.end, `${q}handler${q}`);
    out.count(COUNT.handler);
  }
}
