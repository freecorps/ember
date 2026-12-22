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
  method: string | undefined;
  /** What the route runs: `httpAction(fn)`'s function. */
  handler: FnNode | undefined;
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
/** Better Auth's own part of the paths Ember has. */
const isAuthPath = (path: string): boolean => /^\/api\/auth(\/|$)/.test(path);

function reservedRoutes(a: Analysis): ReservedRoute[] {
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
      const path = text(prop("path")) ?? text(prop("pathPrefix"));
      if (path === undefined || !isReserved(path)) return;
      const handler = prop("handler") && skipOuter(prop("handler")!);
      const d = handler && ts.isIdentifier(handler) ? a.declOf(handler) : undefined;
      const held = d && ts.isVariableDeclaration(d) && a.constInit(handler as ts.Identifier) ? d : undefined;
      const made = held ? skipOuter(held.initializer!) : handler;
      const fn = made && ts.isCallExpression(made) && a.importOf(made.expression)?.name === "httpAction" && made.arguments[0] ? a.functionOf(made.arguments[0]) : undefined;
      out.push({ call: n, path, method: text(prop("method")), handler: fn, held });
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

  /** `isAuthHandler`: whether a function only hands the request to the app's Better Auth. */
  constructor(a: Analysis, isAuthHandler: (fn: FnNode) => boolean) {
    const held = new Set<ts.VariableDeclaration>();
    for (const r of reservedRoutes(a)) {
      const st = ts.isExpressionStatement(r.call.parent) ? r.call.parent : undefined;
      const what = `${r.method ?? "http.route"} ${r.path}`;
      if (isAuthPath(r.path) && r.handler && isAuthHandler(r.handler)) {
        this.out.set(st ?? r.call, undefined);
        if (r.held) held.add(r.held);
        a.find(r.call, "info", "auth-routes", `\`${what}\` removed: it is Better Auth's own handler, and Ember's Worker serves Better Auth's routes itself (\`/api/auth/*\`, or the \`basePath\` of ember/auth.config.ts)`);
        continue;
      }
      const why = isAuthPath(r.path)
        ? "Ember's Worker hands every request under `/api/auth/` to Better Auth"
        : `Ember's Worker serves \`${r.path}\` itself`;
      this.out.set(st ?? r.call, `TODO(ember): ${what} was left out: ${why.replaceAll("`", "")} (see the migration report).`);
      a.find(r.call, "manual", "reserved-route", `\`${what}\`: ${why}, and \`http.route\` refuses the path, so this endpoint of the app was left out${st ? " (commented out where it was)" : ""} and nothing answers for it. Give it another path and change what calls it${isAuthPath(r.path) ? ", or make it an endpoint of a Better Auth plugin in ember/auth.config.ts" : ""}`);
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
