// convex-helpers' function builders (`customQuery`/`customMutation`/`customAction` and the zod ones): whether one converts
// whole into a `.use()` middleware, and if not, why (#240, docs/design/txn-state.md §2). The rule: a builder converts
// completely or not at all. One that does not becomes `.use(notMigrated("…"))`, which refuses every call, so that no
// permission check is lost silently.

import ts from "typescript";
import { isFnNode, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { CUSTOM_BUILDERS } from "./apis.ts";

export type BuilderPlan =
  /** `customCtx(triggers.wrapDB)`: Ember fires triggers on every write, so the base builder is the same. */
  | { form: "base" }
  /** `customCtx(fn)` */
  | { form: "ctx"; fn: ts.Expression }
  /** `{ args, input }`, inline */
  | { form: "object"; object: ts.ObjectLiteralExpression; input: ts.PropertyAssignment }
  | { form: "refuse"; reasons: string[] };

/** What a builder's ctx may not replace: the converted code calls these as Ember's, synchronous in queries and mutations. */
const OWN_CTX = ["db", "auth", "storage", "scheduler", "runQuery", "runMutation", "runAction", "vectorSearch", "sql", "meta"];
const HOW = {
  extra: "`input` takes a third parameter, which each function passes in its definition: make the builder a function of it, `withRole({ role })({ args, handler })`",
  ctxExtra: "its function takes a second parameter, which each function passes in its definition: make the builder a function of it, `withRole({ role })({ args, handler })`",
  onSuccess: "`input` returns `onSuccess`: return it from the middleware",
  args: "`input` returns arguments for the handler: return them in `ctx`",
  zod: "it validates with zod: use `v` validators and their refinements",
  named: "its customization is not written inline",
  unread: "what `input` returns cannot be read: return an object literal",
  async: "its `input` stays async, and the middleware of a query or a mutation is synchronous",
};

export function planBuilder(a: Analysis, n: ts.CallExpression, which: string): BuilderPlan {
  const [base, mod] = n.arguments;
  if (!base || !mod || n.arguments.some(ts.isSpreadElement)) return { form: "refuse", reasons: ["its arguments cannot be read"] };
  if (/^z/.test(which)) return { form: "refuse", reasons: [HOW.zod] };
  const m = skipOuter(mod);
  const isAction = which === "customAction";
  const reasons = new Set<string>();
  if (ts.isCallExpression(m) && a.importOf(m.expression)?.name === "customCtx" && m.arguments[0]) {
    const fn = skipOuter(m.arguments[0]);
    if (ts.isPropertyAccessExpression(fn) && fn.name.text === "wrapDB" && isTriggers(a, fn.expression)) return { form: "base" };
    const node = a.functionOf(fn);
    if (node) {
      if (readsPast(node, 1)) reasons.add(HOW.ctxExtra);
      if (!isAction && !a.sync.has(node)) reasons.add(HOW.async);
      checkReturns(a, node, reasons, (e) => checkCtx(a, e, reasons));
    } else checkSignature(a, fn, isAction, reasons);
    return reasons.size ? { form: "refuse", reasons: [...reasons] } : { form: "ctx", fn: m.arguments[0] };
  }
  if (!ts.isObjectLiteralExpression(m)) return { form: "refuse", reasons: [HOW.named] };
  const prop = (name: string) => m.properties.find((p) => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name);
  const input = prop("input");
  if (!input || !ts.isPropertyAssignment(input) || !m.properties.every((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ["args", "input"].includes(p.name.text))) {
    return { form: "refuse", reasons: [HOW.named] };
  }
  const fn = a.functionOf(input.initializer);
  if (!fn) return { form: "refuse", reasons: ["its `input` is not a function of this app"] };
  if (readsPast(fn, 2)) reasons.add(HOW.extra);
  if (!isAction && !a.sync.has(fn)) reasons.add(HOW.async);
  const returned = (e: ts.Expression, depth = 0): void => {
    const held = heldIn(a, e, depth);
    if (held) return void held.forEach((x) => returned(x, depth + 1));
    const o = skipOuter(e);
    if (!ts.isObjectLiteralExpression(o)) return void reasons.add(HOW.unread);
    for (const p of o.properties) {
      const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
      const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
      if (name === "ctx" && value) checkCtx(a, value, reasons);
      else if (name === "args") {
        const args = value && skipOuter(value);
        if (!args || !ts.isObjectLiteralExpression(args) || args.properties.length) reasons.add(HOW.args);
      } else if (name === "onSuccess") reasons.add(HOW.onSuccess);
      else reasons.add(HOW.unread);
    }
  };
  checkReturns(a, fn, reasons, returned);
  return reasons.size ? { form: "refuse", reasons: [...reasons] } : { form: "object", object: m, input };
}

/** `<x>.wrapDB` of a convex-helpers `Triggers`. */
function isTriggers(a: Analysis, e: ts.Expression): boolean {
  const init = ts.isIdentifier(e) ? a.constInit(e) : undefined;
  return !!init && ts.isNewExpression(skipOuter(init)) && a.importOf((skipOuter(init) as ts.NewExpression).expression)?.name === "Triggers";
}

function checkReturns(a: Analysis, fn: FnNode, reasons: Set<string>, each: (e: ts.Expression) => void): void {
  if (changesCtx(a, fn)) reasons.add("it changes the `ctx` object it was given: return the new fields instead");
  // A bare `return;` (or none) adds nothing in both.
  for (const r of a.returnsOf(fn)) if (r) for (const e of branches(r)) each(e);
}

/** An expression's possible values: both branches of a conditional, both sides of `??`, `||`, `&&`. */
function branches(e: ts.Expression, depth = 0): ts.Expression[] {
  let x = skipOuter(e);
  if (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
  if (depth > 8) return [x];
  if (ts.isConditionalExpression(x)) return [...branches(x.whenTrue, depth + 1), ...branches(x.whenFalse, depth + 1)];
  if (ts.isBinaryExpression(x) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(x.operatorToken.kind)) {
    return [...branches(x.left, depth + 1), ...branches(x.right, depth + 1)];
  }
  return [x];
}

/**
 * The ctx fields an expression adds: a reason for each of `ctx`'s own it replaces. A wrapped `db` is async in
 * convex-helpers: `ctx.db.get(id)` would be a Promise in a synchronous handler, always truthy, and `if (!doc) throw`
 * would let everyone in. Dropping the wrapper would drop its rules.
 */
function checkCtx(a: Analysis, e: ts.Expression, reasons: Set<string>, depth = 0): void {
  for (const x of branches(e)) {
    const path = a.ctxPath(x);
    if (path?.length === 1) continue; // the ctx itself
    if (x.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(x) && x.text === "undefined")) continue;
    if (ts.isObjectLiteralExpression(x)) {
      for (const p of x.properties) {
        if (ts.isSpreadAssignment(p)) {
          checkCtx(a, p.expression, reasons, depth + 1);
          continue;
        }
        const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
        if (name === undefined) reasons.add("the ctx it returns has a computed name");
        else if (OWN_CTX.includes(name)) {
          const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
          const same = value && (ts.isShorthandPropertyAssignment(p) ? a.roots.get(a.symbolOf(p)!) : a.ctxPath(value));
          if (same?.join(".") !== `ctx.${name}`) reasons.add(replaces(name));
        }
      }
      continue;
    }
    const held = heldIn(a, x, depth);
    if (held) for (const h of held) checkCtx(a, h, reasons, depth + 1);
    else checkType(a, a.checker.getTypeAtLocation(x), reasons);
  }
}
/**
 * What an expression that is not a literal holds: the value of a `const` nothing changes afterwards, or what a function
 * of the app returns. Undefined: it cannot be followed.
 */
function heldIn(a: Analysis, e: ts.Expression, depth: number): ts.Expression[] | undefined {
  let x = skipOuter(e);
  if (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
  if (depth >= 5) return undefined;
  if (ts.isIdentifier(x)) {
    const init = a.constInit(x);
    return init && untouched(a, x) ? branches(init) : undefined;
  }
  const fn = ts.isCallExpression(x) ? a.functionOf(x.expression) : undefined;
  if (!fn || changesCtx(a, fn)) return undefined;
  const returns = a.returnsOf(fn);
  return returns.length && returns.every((r) => r !== null) ? (returns as ts.Expression[]).flatMap((r) => branches(r)) : undefined;
}

/** Whether a `const`'s object is only read, spread or returned: `out.onSuccess = …` would add to what its literal says. */
function untouched(a: Analysis, id: ts.Identifier): boolean {
  const decl = a.declOf(id);
  if (!decl) return false;
  let ok = true;
  const visit = (n: ts.Node): void => {
    if (!ok) return;
    if (ts.isIdentifier(n) && n.text === id.text && n.parent !== decl && a.declOf(n) === decl) {
      let top: ts.Node = n;
      while (ts.isParenthesizedExpression(top.parent) || ts.isAsExpression(top.parent) || ts.isNonNullExpression(top.parent) || ts.isSatisfiesExpression(top.parent)) top = top.parent;
      const p = top.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === top) ok = !isWritten(p) && !(ts.isCallExpression(p.parent) && p.parent.expression === p);
      else ok = ts.isReturnStatement(p) || ts.isSpreadAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p) || ts.isArrowFunction(p) || ts.isConditionalExpression(p);
    }
    ts.forEachChild(n, visit);
  };
  visit(decl.getSourceFile());
  return ok;
}
/** Whether an access, or one deeper in it (`x.ctx.db`), is assigned to or deleted. */
function isWritten(e: ts.Node): boolean {
  const p = e.parent;
  if (ts.isBinaryExpression(p)) return p.left === e && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  if (ts.isDeleteExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return true;
  return (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)) && p.expression === e && isWritten(p);
}
/**
 * Whether a function changes the `ctx` in parameter `at`, or an object of it: assigns to a member (`ctx.db = …`), hands it
 * to `Object.assign` or `defineProperty`, or passes it to a function of the app that does.
 */
function changesCtx(a: Analysis, fn: FnNode, at = 0, seen: ReadonlyArray<readonly [FnNode, number]> = []): boolean {
  if (seen.some(([f, i]) => f === fn && i === at)) return false;
  const path = [...seen, [fn, at] as const];
  // By its symbol too: an untyped parameter is not one the analysis knows as a ctx.
  const name = fn.parameters[at]?.name;
  const param = name && ts.isIdentifier(name) ? a.symbolOf(name) : undefined;
  const isCtx = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    if (a.ctxPath(x)) return true;
    return ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) ? isCtx(x.expression) : !!param && ts.isIdentifier(x) && a.symbolOf(x) === param;
  };
  let hit = false;
  const visit = (n: ts.Node): void => {
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && isWritten(n) && isCtx(n.expression)) hit = true;
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText();
      if (/^(Object|Reflect)\./.test(callee)) hit ||= !/\.(keys|entries|values|freeze)$/.test(callee) && !!n.arguments[0] && isCtx(n.arguments[0]);
      else {
        const f = a.functionOf(n.expression);
        if (f) n.arguments.forEach((x, i) => (hit ||= !ts.isSpreadElement(x) && isCtx(x) && changesCtx(a, f, i, path)));
      }
    }
    if (!hit) ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return hit;
}
const replaces = (name: string): string =>
  name === "db" ? "it replaces `ctx.db`, and convex-helpers' wrappers are asynchronous: check access in the middleware, or in a query's `authorize`" : `it replaces \`ctx.${name}\`: keep Ember's, and give yours another name`;

function checkType(a: Analysis, t: ts.Type, reasons: Set<string>): void {
  const type = a.checker.getAwaitedType(t) ?? t;
  if (type.isUnion()) return type.types.forEach((x) => checkType(a, x, reasons));
  // `any`, `object`, a type parameter or a `Record<string, …>` may hold a `db` nobody sees.
  const open = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive | ts.TypeFlags.TypeParameter;
  if (type.flags & open || a.checker.getIndexInfosOfType(type).length) return void reasons.add("the ctx it returns has no known type");
  for (const name of OWN_CTX) if (type.getProperty(name)) reasons.add(replaces(name));
}

/** `customCtx(fn)` of a function that is not the app's: only its type is known. */
function checkSignature(a: Analysis, fn: ts.Expression, isAction: boolean, reasons: Set<string>): void {
  const sig = a.checker.getTypeAtLocation(fn).getCallSignatures()[0];
  if (!sig) return void reasons.add("its function cannot be read");
  if (sig.parameters.length > 1) reasons.add(HOW.ctxExtra);
  const ret = sig.getReturnType();
  if (!isAction && ret.getProperty("then")) reasons.add(HOW.async);
  checkType(a, ret, reasons);
}

/** Whether a function may read an argument after its first `n`. */
const readsPast = (fn: FnNode, n: number): boolean => fn.parameters.length > n || fn.parameters.some((p) => p.dotDotDotToken) || usesArguments(fn);

function usesArguments(fn: FnNode): boolean {
  let hit = false;
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n.text === "arguments") hit = true;
    // An arrow function has its parent's `arguments`.
    if (!hit && !(isFnNode(n) && !ts.isArrowFunction(n))) ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return hit;
}

/** The functions of the app each custom builder call stands behind, through builders made from it: `file:name`. */
export function functionsBehind(a: Analysis): Map<ts.CallExpression, string[]> {
  const out = new Map<ts.CallExpression, string[]>();
  const customs = (e: ts.Expression, depth = 0): ts.CallExpression[] => {
    if (depth > 8) return [];
    const x = skipOuter(e);
    if (ts.isCallExpression(x)) {
      const name = a.importOf(x.expression)?.name;
      if (name && CUSTOM_BUILDERS.has(name)) return [x, ...(x.arguments[0] ? customs(x.arguments[0], depth + 1) : [])];
      // A factory: `withRole("admin")({ ... })`.
      const f = a.functionOf(x.expression);
      return f ? a.returnsOf(f).flatMap((r) => (r ? customs(r, depth + 1) : [])) : [];
    }
    if (!ts.isIdentifier(x) && !ts.isPropertyAccessExpression(x)) return [];
    const d = a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
    return d && (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer && a.inProject(d) ? customs(d.initializer, depth + 1) : [];
  };
  for (const sf of a.program.getSourceFiles()) {
    if (!a.files.has(sf.fileName)) continue;
    const visit = (n: ts.Node): void => {
      // A builder's call (never the call that makes one): `authed({ args, handler })`, `authed(async (ctx) => ...)`.
      if (ts.isCallExpression(n) && n.arguments.length === 1) {
        const def = skipOuter(n.arguments[0]!);
        const makes = ts.isObjectLiteralExpression(def) ? def.properties.some((p) => p.name?.getText() === "handler") : isFnNode(def);
        if (makes) for (const c of customs(n.expression)) out.set(c, [...(out.get(c) ?? []), `${a.rel(sf.fileName)}:${a.nameOf(n)}`]);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

const PRINTABLE = new Set(["Doc", "Id", "Array", "ReadonlyArray", "Record", "Set", "Map", "Date", "string", "number", "boolean", "bigint", "null", "undefined", "unknown", "void", "true", "false", "readonly"]);
/**
 * The type of what a refused builder's `input` (or `customCtx` function) added to `ctx`, for its handlers: `{ user:
 * Doc<"users"> }`. A field whose type needs a name of another file is `unknown`. Undefined: nothing is known to be added.
 */
export function addedCtxType(a: Analysis, n: ts.CallExpression): string | undefined {
  const mod = n.arguments[1];
  if (!mod) return undefined;
  let m = skipOuter(mod);
  if (ts.isIdentifier(m)) m = skipOuter(a.constInit(m) ?? m);
  const viaCtx = ts.isCallExpression(m) && a.importOf(m.expression)?.name === "customCtx";
  if (ts.isCallExpression(m) && !viaCtx && m.arguments[0]) m = skipOuter(m.arguments[0]); // customCtxAndArgs({ ... })
  const fn = viaCtx ? a.functionOf((m as ts.CallExpression).arguments[0]!) : a.middlewareOf(m);
  if (!fn) return undefined;
  const fields = new Map<string, string>();
  for (const r of a.returnsOf(fn)) {
    if (!r) continue;
    let t: ts.Type | undefined = a.checker.getAwaitedType(a.checker.getTypeAtLocation(skipOuter(r)));
    if (!viaCtx) {
      const c = t?.getProperty("ctx");
      t = c && a.checker.getTypeOfSymbolAtLocation(c, r);
    }
    if (!t || t.flags & ts.TypeFlags.Any) continue;
    for (const p of t.getProperties()) {
      if (OWN_CTX.includes(p.name) || !/^[A-Za-z_$][\w$]*$/.test(p.name)) continue;
      const text = a.checker.typeToString(a.checker.getTypeOfSymbolAtLocation(p, r), r, ts.TypeFormatFlags.NoTruncation);
      const names = text.replace(/"(?:[^"\\]|\\.)*"/g, '""').match(/[A-Za-z_$][\w$]*(?!\??:)\b(?!\??:)/g) ?? [];
      const type = text.length <= 200 && names.every((x) => PRINTABLE.has(x)) ? text : "unknown";
      fields.set(p.name, fields.has(p.name) && fields.get(p.name) !== type ? "unknown" : type);
    }
  }
  return fields.size ? `{ ${[...fields].map(([k, t]) => `${k}: ${t}`).join("; ")} }` : undefined;
}
