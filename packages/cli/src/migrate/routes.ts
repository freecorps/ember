// HTTP routes on a path Ember's Worker serves itself (#238). `http.route` refuses those as the module loads, so one left
// in ember/http.ts would stop codegen for all of them. Better Auth's own handler just goes, as `registerRoutes` does; an
// endpoint of the app is a manual item, commented out where it was.

import { assertNotReserved } from "@freecorps/ember-server";
import ts from "typescript";
import { isFnNode, keyOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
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
  /** `authComponent.registerRoutes(http, …)`, which routes all of it, is there. */
  registered: boolean;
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
    const by = d && ts.isParameter(d) && d.parent.parameters[0] === d ? d.parent.parent : undefined;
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

  constructor(a: Analysis, auth: AuthRoutes) {
    const held = new Set<ts.VariableDeclaration>();
    const isAuthPath = (path: string): boolean => path === auth.base || path.startsWith(`${auth.base}/`);
    const routes = reservedRoutes(a, isAuthPath);
    const plain = routes.filter((r) => isAuthPath(r.path) && !r.more && r.handler && auth.isHandler(r.handler));
    // Better Auth answers under all of its prefix: that is what the app did only when it routed all of it.
    const covered = (method: string) => plain.some((r) => r.prefix && r.path === `${auth.base}/` && r.methods?.includes(method));
    const whole = auth.registered || (covered("GET") && covered("POST"));
    const nameOf = (r: ReservedRoute) => `${r.methods?.join("/") ?? "http.route"} ${r.path}${r.prefix && !r.path.endsWith("/") ? "…" : ""}`;
    const served = `Ember's Worker hands every request under \`${auth.base}/\` to Better Auth`;
    for (const r of routes) {
      const st = ts.isExpressionStatement(r.call.parent) ? r.call.parent : undefined;
      const what = nameOf(r);
      if (plain.includes(r)) {
        this.out.set(st ?? r.call, undefined);
        if (r.held) held.add(r.held);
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
      if (!ts.isStatement(n)) e.replace(start, n.end, "undefined");
      else if (!ts.isBlock(n.parent) && !ts.isSourceFile(n.parent) && !ts.isCaseOrDefaultClause(n.parent)) e.replace(start, n.end, "{}");
      else if (note === undefined) deleteLine(n);
      else {
        const rest = /^[^\r\n]*/.exec(sf.text.slice(n.end))![0].trim();
        e.replace(start, n.end, `// ${[note, ...n.getText(sf).split(/\r?\n/)].join("\n// ")}${rest ? "\n" : ""}`);
      }
    }
    return count;
  }
}
