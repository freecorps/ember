// HTTP routes on a path Ember's Worker serves itself (#238). `http.route` refuses those as the module loads, so one left
// in ember/http.ts would stop codegen for all of them. Better Auth's own handler just goes, as `registerRoutes` does; an
// endpoint of the app is a manual item, commented out where it was.

import { assertNotReserved } from "@freecorps/ember-server";
import ts from "typescript";
import { isAsync, isFnNode, keyOf, skipOuter, type Analysis, type FnNode, paramsOf } from "./analyze.ts";
import { quiet } from "./auth-path.ts";
import type { Edits } from "./edits.ts";

interface ReservedRoute {
  call: ts.CallExpression;
  path: string;
  /** Every path that starts with it. */
  prefix: boolean;
  /** The methods it may be for; undefined when they are not known. */
  methods: readonly string[] | undefined;
  /** What the route runs: `httpAction(fn)`'s function. */
  handler: FnNode | undefined;
  /** What the route has besides a path, a method and a handler, or a router that answers by itself (CORS refused). */
  more: ts.Node | undefined;
  /** The constant that holds the handler (`handler: authHandler`). */
  held: ts.VariableDeclaration | undefined;
}

/** What the server says of a path when the route is made: the one list is its own. */
function isReserved(path: string): boolean {
  try {
    assertNotReserved(path);
    return false;
  } catch {
    return true;
  }
}

/** What this file asks of better-auth.ts. */
export interface AuthRoutes {
  /** The app has Better Auth. */
  active: boolean;
  /** Where it answers (`basePath`), without the slash at the end. */
  base: string;
  /** The calls of `authComponent.registerRoutes(http, …)`, which routes all of it. */
  registered: readonly ts.CallExpression[];
  /** Better Auth's options, when they were found. */
  options: ts.Node | undefined;
  /** Whether a function only hands the request to the app's Better Auth. */
  isHandler: (fn: FnNode) => boolean;
}

function reservedRoutes(a: Analysis, isAuthPath: (path: string) => boolean): ReservedRoute[] {
  const text = (e: ts.Expression | undefined, depth = 0): string | undefined => {
    const x = e && skipOuter(e);
    if (x && ts.isStringLiteralLike(x)) return x.text;
    const init = x && ts.isIdentifier(x) && depth < 8 ? a.constInit(x) : undefined;
    return init && text(init, depth + 1);
  };
  /** `httpRouter()` (or convex-helpers' `corsRouter(http)`), a constant that holds one, a parameter typed as one. */
  const isRouter = (e: ts.Expression, depth = 0): boolean => {
    const x = skipOuter(e);
    if (ts.isCallExpression(x)) return /^(httpRouter|corsRouter)$/.test(a.importOf(x.expression)?.name ?? "");
    if (!ts.isIdentifier(x) || depth > 8) return false;
    const init = a.constInit(x);
    if (init) return isRouter(init, depth + 1);
    const d = a.declOf(x);
    return !!d && ts.isParameter(d) && !!d.type && /\bHttpRouter\b/.test(d.type.getText());
  };
  /** The strings `method` may be: a literal, or each of a list it walks (`for (const method of ["GET", "POST"])`, `forEach`). */
  const methodsOf = (e: ts.Expression | undefined): readonly string[] | undefined => {
    const one = text(e);
    if (one !== undefined) return [one];
    const d = e && ts.isIdentifier(skipOuter(e)) ? a.declOf(skipOuter(e)) : undefined;
    let list: ts.Expression | undefined;
    if (d && ts.isVariableDeclaration(d) && ts.isForOfStatement(d.parent.parent)) list = d.parent.parent.expression;
    const by = d && ts.isParameter(d) && paramsOf(d.parent)[0] === d ? d.parent.parent : undefined;
    if (by && ts.isCallExpression(by) && ts.isPropertyAccessExpression(by.expression) && /^(forEach|map)$/.test(by.expression.name.text)) list = by.expression.expression;
    let x = list && skipOuter(list);
    if (x && ts.isIdentifier(x)) x = a.constInit(x) && skipOuter(a.constInit(x)!);
    if (!x || !ts.isArrayLiteralExpression(x)) return undefined;
    const all = x.elements.map((y) => text(y));
    return all.every((y) => y !== undefined) ? all : undefined;
  };
  /** A setting of `corsRouter` that only writes headers; `enforceAllowOrigins` refuses requests. */
  const isHeader = (p: ts.ObjectLiteralElementLike): boolean =>
    /^(allowedOrigins|allowedHeaders|exposedHeaders|allowCredentials|browserCacheMaxAge|debug)$/.test(keyOf(p.name) ?? "") || (keyOf(p.name) === "enforceAllowOrigins" && ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.FalseKeyword);
  const optionsOfRouter = (e: ts.Expression, depth = 0): ts.Node | undefined => {
    const x = skipOuter(e);
    if (ts.isCallExpression(x)) return a.importOf(x.expression)?.name === "corsRouter" ? settingOf(x.arguments[1]) : undefined;
    const init = ts.isIdentifier(x) && depth < 8 ? a.constInit(x) : undefined;
    return init && optionsOfRouter(init, depth + 1);
  };
  /** Convex's own: one of the app's by that name may do more. */
  const isHttpAction = (e: ts.Expression): boolean => {
    const imp = a.importOf(e);
    return imp?.name === "httpAction" && /^convex\/server$|(^|\/)_generated\/server(\.js)?$/.test(imp.module);
  };
  const settingOf = (e: ts.Expression | undefined): ts.Node | undefined => {
    const x = e && skipOuter(e);
    return x && ts.isObjectLiteralExpression(x) ? x.properties.find((p) => !isHeader(p)) : x;
  };
  const out: ReservedRoute[] = [];
  for (const sf of a.program.getSourceFiles()) {
    if (!a.files.has(sf.fileName) || !sf.text.includes(".route")) continue;
    const visit = (n: ts.Node): void => {
      ts.forEachChild(n, visit);
      if (!ts.isCallExpression(n)) return;
      const callee = skipOuter(n.expression);
      const arg = n.arguments[0] && skipOuter(n.arguments[0]);
      if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "route" || !arg || !ts.isObjectLiteralExpression(arg) || !isRouter(callee.expression)) return;
      const prop = (name: string): ts.Expression | undefined => {
        const p = arg.properties.find((x) => keyOf(x.name) === name);
        return p && (ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined);
      };
      const exact = text(prop("path"));
      const path = exact ?? text(prop("pathPrefix"));
      if (path === undefined || !(isReserved(path) || isAuthPath(path))) return;
      const handler = prop("handler") && skipOuter(prop("handler")!);
      const d = handler && ts.isIdentifier(handler) ? a.declOf(handler) : undefined;
      const held = d && ts.isVariableDeclaration(d) && a.constInit(handler as ts.Identifier) ? d : undefined;
      const made = held ? skipOuter(held.initializer!) : handler;
      const fn = made && ts.isCallExpression(made) && isHttpAction(made.expression) && made.arguments[0] ? a.functionOf(made.arguments[0]) : undefined;
      const more = arg.properties.find((x) => !/^(path|pathPrefix|method|handler)$/.test(keyOf(x.name) ?? "") && !isHeader(x)) ?? optionsOfRouter(callee.expression);
      out.push({ call: n, path, prefix: exact === undefined, methods: methodsOf(prop("method")), handler: fn, more, held });
    };
    visit(sf);
  }
  return out;
}

/** The list of `list.forEach(fn)`, a statement of the file. */
function eachOf(fn: FnNode): ts.Expression | undefined {
  let x: ts.Node = fn;
  while (ts.isParenthesizedExpression(x.parent)) x = x.parent;
  const call = x.parent;
  if (isAsync(fn) || fn.asteriskToken || !ts.isCallExpression(call) || call.arguments[0] !== x || !ts.isExpressionStatement(call.parent) || !ts.isSourceFile(call.parent.parent)) return undefined;
  const callee = skipOuter(call.expression);
  return ts.isPropertyAccessExpression(callee) && callee.name.text === "forEach" ? skipOuter(callee.expression) : undefined;
}

/** What a function returns when that is all it does but name its steps: `const auth = f(ctx); return auth.handler(request)`. */
export function onlyReturns(fn: FnNode): ts.Expression | undefined {
  const awaited = (e: ts.Expression): ts.Expression => {
    const x = skipOuter(e);
    return ts.isAwaitExpression(x) ? awaited(x.expression) : x;
  };
  if (!fn.body) return undefined;
  if (!ts.isBlock(fn.body)) return awaited(fn.body);
  const last = fn.body.statements.at(-1);
  if (!last || !ts.isReturnStatement(last) || !last.expression) return undefined;
  const steps = new Map<string, ts.Expression>();
  for (const st of fn.body.statements.slice(0, -1)) {
    if (!ts.isVariableStatement(st)) return undefined;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer || isFnNode(skipOuter(d.initializer))) return undefined;
      steps.set(d.name.text, awaited(d.initializer));
    }
  }
  const x = awaited(last.expression);
  const out = ts.isIdentifier(x) ? steps.get(x.text) : x;
  // A step that is neither the answer nor what makes it is something else the function does.
  for (const [name, step] of steps) {
    if (step === out) continue;
    const callee = out && ts.isCallExpression(out) ? skipOuter(out.expression) : undefined;
    if (!callee || !ts.isPropertyAccessExpression(callee) || skipOuter(callee.expression).getText() !== name) return undefined;
  }
  return out;
}

/** The reserved routes of the app, reported, and what the output has in their place. */
export class Routes {
  /** What goes: a route's statement (or its call, where it is not one), a constant only such routes used. */
  private readonly out = new Map<ts.Node, string | undefined>();

  /** What ember/auth.config.ts must not load without (its `todo()`s): endpoints Ember would serve and the app did not. */
  readonly closes: string[] = [];

  /** `loaded`: whether http.ts, the module of the app's HTTP routes, is this file or imports it as it loads. */
  constructor(a: Analysis, auth: AuthRoutes, loaded: (sf: ts.SourceFile) => boolean) {
    const held = new Set<ts.VariableDeclaration>();
    const isAuthPath = (path: string): boolean => path === auth.base || path.startsWith(`${auth.base}/`);
    const routes = reservedRoutes(a, isAuthPath);
    const plain = routes.filter((r) => isAuthPath(r.path) && !r.more && r.handler && auth.isHandler(r.handler));
    // Better Auth answers under all of its prefix: that is what the app did only when it routed all of it.
    const covered = (method: string) => plain.some((r) => r.prefix && r.path === `${auth.base}/` && r.methods?.includes(method));
    const whole = auth.registered.length > 0 || (covered("GET") && covered("POST"));
    const nameOf = (r: ReservedRoute) => `${r.methods?.join("/") ?? "http.route"} ${r.path}${r.prefix && !r.path.endsWith("/") ? "…" : ""}`;
    const served = `Ember's Worker hands every request under \`${auth.base}/\` to Better Auth`;
    // It did so whenever http.ts loads only by a plain statement of it: not in an `if`, a function or a `try`.
    const http = a.program.getSourceFiles().find((sf) => a.files.has(sf.fileName) && /^http\.(ts|tsx|js|mjs)$/.test(a.rel(sf.fileName)));
    const by = http?.statements.find((st): st is ts.ExportAssignment => ts.isExportAssignment(st) && !st.isExportEquals);
    /** The router an expression is, through constants and `corsRouter(http)`; the module's is the one http.ts exports. */
    const routerOf = (e: ts.Expression | undefined, depth = 0): ts.Node | undefined => {
      const x = e && skipOuter(e);
      if (!x || depth > 8) return undefined;
      if (ts.isCallExpression(x)) return a.importOf(x.expression)?.name === "corsRouter" ? routerOf(x.arguments[0], depth + 1) : x;
      const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
      return init && routerOf(init, depth + 1);
    };
    const router = routerOf(by?.expression);
    // (Or in a `for (const method of ["GET", "POST"])`, or its `forEach`, over a list written there, whose body has nothing that skips one.)
    const plainly = (call: ts.CallExpression): boolean => {
      const st = ts.isExpressionStatement(call.parent) ? call.parent : undefined;
      if (st && ts.isSourceFile(st.parent)) return true;
      const body = st && ts.isBlock(st.parent) ? st.parent : undefined;
      const loop = (body ?? st ?? call).parent;
      const list = ts.isForOfStatement(loop) ? st && !loop.awaitModifier && ts.isSourceFile(loop.parent) && skipOuter(loop.expression) : isFnNode(loop) && eachOf(loop);
      return !!list && ts.isArrayLiteralExpression(list) && list.elements.length > 0 && list.elements.every(ts.isStringLiteralLike) && (!body || body.statements.every((x) => ts.isExpressionStatement(x) || ts.isVariableStatement(x)));
    };
    const always = (call: ts.CallExpression) =>
      plainly(call) && loaded(call.getSourceFile()) && !!router && routerOf(auth.registered.includes(call) ? call.arguments[0] : (skipOuter(call.expression) as ts.PropertyAccessExpression).expression) === router;
    const sometimes = new Set([...auth.registered, ...plain.map((r) => r.call)].filter((call) => !always(call)));
    for (const call of sometimes) {
      this.closes.push(`when the app served Better Auth (${a.where(call)})`);
      a.find(call, "manual", "auth-routes", `\`${quiet(call)}\` is not a plain statement of http.ts (or of a module it imports) on the router it exports: the app served Better Auth only where the code around it said so, or not at all. ${served}, always. Refuse the same requests in \`hooks.before\` of ember/auth.config.ts, or name the paths in \`disabledPaths\`. A \`todo(…)\` there makes \`ember deploy\` refuse until you do`);
    }
    if (auth.options && !auth.registered.length && !routes.some((r) => isAuthPath(r.path))) {
      this.closes.push("whether to serve Better Auth over HTTP: the app had no route for it");
      a.find(auth.options, "manual", "auth-routes", `the app has Better Auth's options and no route for it was found in the functions folder, so nobody could call it over HTTP. ${served}: \`/sign-up/email\` with \`emailAndPassword\`, the endpoints of each plugin. Name those the app does not serve in \`disabledPaths\` of ember/auth.config.ts, or decide to serve them. A \`todo(…)\` there makes \`ember deploy\` refuse until you do`);
    }
    for (const r of routes) {
      const st = ts.isExpressionStatement(r.call.parent) ? r.call.parent : undefined;
      const what = nameOf(r);
      if (plain.includes(r)) {
        this.out.set(st ?? r.call, undefined);
        if (r.held) held.add(r.held);
        if (sometimes.has(r.call)) continue;
        if (whole) a.find(r.call, "info", "auth-routes", `\`${what}\` removed: it is Better Auth's own handler, and Ember's Worker serves Better Auth's routes itself (\`${auth.base}/*\`${auth.base === "/api/auth" ? ", or the `basePath` of ember/auth.config.ts" : ""})`);
        else if (r === plain[0]) {
          const all = plain.map(nameOf);
          this.closes.push(`disabledPaths: the endpoints of Better Auth the app did not route (it had only ${all.join(", ")}; ${a.where(r.call)})`);
          a.find(r.call, "manual", "auth-routes", `the app routed only part of Better Auth (${all.map((x) => `\`${x}\``).join(", ")}). ${served}, whatever the method, so every other endpoint its options turn on would answer too (\`/sign-up/email\` with \`emailAndPassword\`, those of each plugin). List the ones the app does not serve in \`disabledPaths\` of ember/auth.config.ts (\`disabledPaths: ["/sign-up/email"]\`), or decide to serve them. A \`todo(…)\` there makes \`ember deploy\` refuse until you do`);
        } else a.find(r.call, "info", "auth-routes", `\`${what}\` removed: it is Better Auth's own handler, which Ember's Worker runs (what else it serves now: ${a.where(plain[0]!.call)})`);
        continue;
      }
      const under = isAuthPath(r.path);
      const why = under ? served : `Ember's Worker serves \`${r.path}\` itself`;
      const open = under && auth.active;
      this.out.set(st ?? r.call, `TODO(ember): ${what} was left out: ${why.replaceAll("`", "")} (see the migration report).`);
      if (open) this.closes.push(`what the app did on ${what} (${a.where(r.call)}): Better Auth answers there without it`);
      a.find(r.call, "manual", "reserved-route", `\`${what}\`: ${why}, and \`http.route\` refuses the path, so this endpoint of the app was left out${st ? " (commented out where it was)" : ""}${open ? ". Better Auth answers there now, without what this endpoint checked: name the paths in `disabledPaths` of ember/auth.config.ts, or do the check in its `hooks.before`, and give an endpoint of the app's own another path. A `todo(…)` there makes `ember deploy` refuse until you do" : ` and nothing answers for it. Give it another path and change what calls it${under ? ", or make it an endpoint of a Better Auth plugin in ember/auth.config.ts" : ""}`}`);
    }
    for (const d of held) {
      const list = d.parent.parent;
      if (!ts.isVariableStatement(list) || list.declarationList.declarations.length !== 1 || ts.getModifiers(list)?.length) continue;
      let used = false;
      const visit = (n: ts.Node): void => {
        if (used || this.has(n)) return;
        if (ts.isIdentifier(n) && n !== d.name && a.declOf(n) === d) used = true;
        ts.forEachChild(n, visit);
      };
      visit(d.getSourceFile());
      if (!used) this.out.set(list, undefined);
    }
  }

  /** Whether `n` is not in the output. */
  has(n: ts.Node): boolean {
    if (!this.out.size) return false;
    for (let p: ts.Node | undefined = n; p; p = p.parent) if (this.out.has(p)) return true;
    return false;
  }

  /** Takes them out of a file; how many. */
  apply(sf: ts.SourceFile, e: Edits, deleteLine: (n: ts.Node) => void): number {
    let count = 0;
    for (const [n, note] of this.out) {
      if (n.getSourceFile() !== sf) continue;
      count++;
      const start = n.getStart(sf);
      for (const x of e.list.filter((x) => x.start >= start && x.end <= n.end)) e.list.splice(e.list.indexOf(x), 1);
      const left = note === undefined ? "" : `// ${[note, ...n.getText(sf).split(/\r?\n/)].join("\n// ")}`;
      if (!ts.isStatement(n)) e.replace(start, n.end, "undefined");
      else if (!ts.isBlock(n.parent) && !ts.isSourceFile(n.parent) && !ts.isCaseOrDefaultClause(n.parent)) e.replace(start, n.end, left ? `{\n${left}\n}` : "{}");
      else if (note === undefined) deleteLine(n);
      else {
        const rest = /^[^\r\n]*/.exec(sf.text.slice(n.end))![0].trim();
        e.replace(start, n.end, `${left}${rest ? "\n" : ""}`);
      }
    }
    return count;
  }
}
