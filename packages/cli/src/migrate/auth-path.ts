// What of Better Auth's options may be carried to ember/auth.config.ts as it is written (#238). Something else may have
// changed an option before Better Auth got it (`disableSignUp` set by a helper, an alias, a wrapper), and JavaScript has too
// many ways to do that to list them. So the rule is the other way round, and small enough to be proven:
//
// - an option is literals, reads of the environment, object and array literals, functions written in place, calls of Better
//   Auth's own packages, and the names of constants made only of these (`form`);
// - each such constant, and each one a function of the options uses, is never touched: every reference to it, in any file, is
//   in the options, in an import or an export, or is a plain read (`facts`).
//
// A few calls are forms too, each one proven by how it is written (`callOf`): one of the app's own function whose whole body
// is one returned expression of these forms; a method that only reads a list or a string; `Object.freeze` of a literal. And a
// package's client (`new Resend(key)`) that only the options' callbacks use, imported and never copied (`client`). Add no
// general "follow": one shape at a time, with a test that refuses what is close to it, and in the generator's lists
// (test/migrate-auth-property.test.ts).
//
// What a value is, is told by how it is written and never by its type, since a cast changes a type and not the value. Anything
// else (a class, a package's value, a getter, a call that is given the constant) is a manual item and a `todo()`.

import ts from "typescript";
import { isFnNode, isTypeOnly, keyOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";

/** Code that never changes the options it is given but by its own contract: Better Auth, and what is made for it. */
const AUTH_PACKAGE = /^(better-auth|@better-auth\/[^/]+|@convex-dev\/better-auth|@freecorps\/ember-auth)(\/|$)/;
/** Modules whose calls only declare functions, tables and validators. */
const DECLARES = /^(convex|convex-helpers)(\/|$)|(^|\/)_generated\//;
/** Whether a module is a package that may keep something the app's code can change: a registry, a client's settings. */
export const sharedPackage = (m: string): boolean => !/^(\.{0,2}\/|node:|cloudflare:)/.test(m) && !AUTH_PACKAGE.test(m) && !DECLARES.test(m);
/** The package a specifier is of: `acme/config` is `acme`, `@acme/rules/config` is `@acme/rules`. */
export const packageName = (m: string): string => m.split("/", m.startsWith("@") ? 2 : 1).join("/");
/** The module a call of `import(…)` or `require(…)` loads as it runs: its specifier, null when it is not written there. */
export function loadedBy(n: ts.Node): ts.StringLiteralLike | null | undefined {
  if (!ts.isCallExpression(n) || !(n.expression.kind === K.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) return undefined;
  const e = n.arguments[0] && skipOuter(n.arguments[0]);
  return e && ts.isStringLiteralLike(e) ? e : null;
}
const GENERATED_SERVER = /(^|\/)_generated\/server(\.js|\.ts)?$/;
const K = ts.SyntaxKind;
const assigns = (k: ts.SyntaxKind) => k >= K.FirstAssignment && k <= K.LastAssignment;
/** Operators whose answer is a string, a number or a boolean, whatever they are given. */
const COMPUTES = new Set([K.EqualsEqualsToken, K.EqualsEqualsEqualsToken, K.ExclamationEqualsToken, K.ExclamationEqualsEqualsToken, K.LessThanToken, K.LessThanEqualsToken, K.GreaterThanToken, K.GreaterThanEqualsToken, K.InKeyword, K.InstanceOfKeyword, K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken, K.AsteriskAsteriskToken]);
/** Operators that answer one of the two. */
const CHOOSES = new Set([K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken]);
/** Methods that change what they are called on (only for what a message says: any call that is given a constant counts). */
const CHANGES = /^(push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear|assign|define\w*)$/;
const CONSTANT = /^(undefined|NaN|Infinity)$/;
/** Methods of a list or of a string that change nothing. `RUNS`: they run the function they are given. */
const READS_LIST = /^(includes|indexOf|lastIndexOf|join|at|slice|concat|flat|some|every|find|findIndex|filter|map)$/;
const READS_TEXT = /^(split|trim|trimStart|trimEnd|toLowerCase|toUpperCase|startsWith|endsWith|includes|indexOf|lastIndexOf|slice|substring|replace|replaceAll|concat|at|charAt|padStart|padEnd|repeat|toString)$/;
const RUNS = /^(some|every|find|findIndex|filter|map)$/;
/** Of these, the ones whose answer is a list. */
const LISTS = /^(slice|concat|flat|filter|map)$/;
/** A package whose calls only build a value, but these. */
const BUILDS = /^zod(\/|$)/;
const BUILDS_NOT = /^(config|setErrorMap|register|\w*[pP]arse\w*)$/;

export interface PathHooks {
  /** The references to a declaration, in every file of the program that is the app's or its workspace's. */
  refs: (d: ts.Declaration, name: string) => ts.Identifier[];
  sources: () => readonly ts.SourceFile[];
  /** Whether `n` is in an options object, at a place whose text ember/auth.config.ts takes. */
  inOptions: (n: ts.Node) => boolean;
  /** Whether ember/auth.config.ts imports the module `n` is in, instead of having a copy of what it needs of it. */
  imported: (n: ts.Node) => boolean;
  /** Whether a function has a `betterAuth(…)` of its own: what else it does is looked at with its options. */
  builds: (fn: FnNode) => boolean;
  /** The method of the app's Better Auth client a call is (`authComponent.registerRoutes(...)`). */
  clientMethod: (call: ts.CallExpression) => string | undefined;
}
/** Why something is not carried: what touches it (`change`: writes it), or what of it is not of the forms above (`made`). */
export interface Problem {
  node: ts.Node;
  kind: "change" | "touch" | "made";
}
interface Facts {
  problem?: Problem;
  /** What has to hold too: the constants and functions it uses, and the constants that hold it. */
  needs: ts.Declaration[];
}
/** A call that only gives a value: what it is a method of (`of`), and what is run for it (`body`). */
interface Call {
  body?: ts.Expression;
  of?: ts.Expression;
  method?: string;
}
/** What an expression is, by how it is written: `flat` is an object that has only primitives (the environment, an enum), `list` an array of them. */
type Shape = "primitive" | "flat" | "list" | ts.ObjectLiteralExpression | ts.ArrayLiteralExpression | undefined;

/** An expression through the parentheses, the casts and the `!` around it. */
export function outer(x: ts.Node): ts.Node {
  while (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isNonNullExpression(x.parent) || ts.isSatisfiesExpression(x.parent) || ts.isTypeAssertionExpression(x.parent)) x = x.parent;
  return x;
}
/** `x` of `ns.x`, whole. */
const whole = (id: ts.Identifier): ts.Node => (ts.isPropertyAccessExpression(id.parent) && id.parent.name === id ? id.parent : id);
/** `x.y` or `x["y"]`, of which `x` is the object. */
const partOf = (x: ts.Node): ts.PropertyAccessExpression | ts.ElementAccessExpression | undefined => ((ts.isPropertyAccessExpression(x.parent) || ts.isElementAccessExpression(x.parent)) && x.parent.expression === x ? x.parent : undefined);
const keyIn = (p: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined => (ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) || ts.isNumericLiteral(p.argumentExpression) ? p.argumentExpression.text : undefined);
/** `process.env`, by any way of writing it. */
export const isEnv = (x: ts.Node): boolean => (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) && keyIn(x) === "env" && skipOuter(x.expression).getText() === "process";
/** The code that writes the place `x` is: `x = …`, `delete x`, `x++`, `[x] = …`. */
export function writeOf(x: ts.Node): ts.Node | undefined {
  const p = x.parent;
  if (ts.isBinaryExpression(p) && p.left === x && assigns(p.operatorToken.kind)) return p;
  if (ts.isDeleteExpression(p) || ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === K.PlusPlusToken || p.operator === K.MinusMinusToken))) return p;
  if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === x) return p;
  let n: ts.Node = x;
  while (ts.isArrayLiteralExpression(n.parent) || ts.isSpreadElement(n.parent) || ts.isObjectLiteralExpression(n.parent) || ts.isSpreadAssignment(n.parent) || ts.isParenthesizedExpression(n.parent) || ((ts.isPropertyAssignment(n.parent) || ts.isShorthandPropertyAssignment(n.parent)) && n.parent.name !== n)) n = n.parent;
  return n !== x && ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === K.EqualsToken ? n.parent : undefined;
}

/** The code of a file that writes the environment, with the variable it writes (undefined: not known here). */
export function envWrites(a: Analysis, sf: ts.SourceFile): Array<{ node: ts.Node; name: string | undefined }> {
  const out: Array<{ node: ts.Node; name: string | undefined }> = [];
  const isAll = (x: ts.Node, depth = 0): boolean => {
    if (isEnv(x)) return true;
    if (!ts.isIdentifier(x) || depth > 8 || (ts.isPropertyAccessExpression(x.parent) && x.parent.name === x)) return false;
    const init = a.constInit(x);
    return init ? isAll(skipOuter(init), depth + 1) : /^(node:)?process$/.test(a.importOf(x)?.module ?? "") && a.importOf(x)?.name === "env";
  };
  const visit = (n: ts.Node): void => {
    if (isAll(n)) {
      const x = outer(n);
      const part = partOf(x);
      const call = ts.isCallExpression(x.parent) && x.parent.arguments[0] === x ? x.parent : undefined;
      const node = writeOf(x) ?? (part ? writeOf(outer(part)) : call && /^(Object\.(assign|definePropert(y|ies))|Reflect\.(set|defineProperty|deleteProperty))$/.test(skipOuter(call.expression).getText()) ? call : undefined);
      if (node) out.push({ node, name: part && keyIn(part) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** A declaration of a value, but a parameter (or a part of one). */
function isHolder(d: ts.Declaration): boolean {
  let x: ts.Node = d;
  while (ts.isBindingElement(x)) x = x.parent.parent;
  return ts.isExportAssignment(x) || ts.isVariableDeclaration(x) || ts.isFunctionDeclaration(x) || ts.isClassDeclaration(x) || ts.isEnumDeclaration(x) || ts.isModuleDeclaration(x);
}

export class OptionsPath {
  private readonly a: Analysis;
  private readonly on: PathHooks;
  private readonly known = new Map<ts.Declaration, Facts>();
  private readonly spaces = new Map<ts.SourceFile, ts.Node | undefined>();
  /** The clients of packages that were carried, with the package of each. */
  readonly clients = new Map<ts.VariableDeclaration, string>();

  /** Functions of a module that are one call of what makes the instance, and nothing else (`only`): they go with it. */
  readonly wrappers = new Set<FnNode>();

  constructor(a: Analysis, on: PathHooks) {
    this.a = a;
    this.on = on;
  }

  // ------------------------------------------------------------------------------------------------- the rule

  /** Why what a name stands for cannot be carried: of itself, or of anything it uses. */
  problem(d: ts.Declaration): Problem | undefined {
    const all = new Set([d]);
    let made: Problem | undefined;
    for (const x of all) {
      const f = this.facts(x);
      if (f.problem && f.problem.kind !== "made") return f.problem;
      made ??= f.problem;
      for (const y of f.needs) all.add(y);
    }
    return made;
  }

  /** The first part of an option, outside its functions, that is not of the forms the rule has; `skip`: not in the output. */
  form(n: ts.Node, skip: (n: ts.Node) => boolean = () => false): ts.Node | undefined {
    if (skip(n) || isTypeOnly(n)) return undefined;
    if (ts.isMethodDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n)) return n.name && ts.isComputedPropertyName(n.name) ? n : undefined;
    if (!this.isForm(n)) return n;
    if ((ts.isCallExpression(n) && !this.ofBetterAuth(n)) || ts.isNewExpression(n)) {
      // (Its callee is what `callOf` proved: only the value it is a method of is left to look at.)
      const on = this.callOf(n)?.method !== undefined && ts.isPropertyAccessExpression(skipOuter(n.expression)) ? (skipOuter(n.expression) as ts.PropertyAccessExpression).expression : undefined;
      const parts = [...(on && !/^(Object|JSON)$/.test(on.getText()) ? [on] : []), ...(n.arguments ?? [])];
      return parts.map((x) => this.form(x, skip)).find((x) => x !== undefined);
    }
    return ts.forEachChild(n, (x) => this.form(x, skip));
  }
  private isForm(n: ts.Node): boolean {
    if (ts.isIdentifier(n)) return this.isName(n);
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) return (ts.isCallExpression(n) && this.ofBetterAuth(n)) || !!this.callOf(n);
    if (ts.isBinaryExpression(n)) return COMPUTES.has(n.operatorToken.kind) || CHOOSES.has(n.operatorToken.kind);
    if (ts.isPrefixUnaryExpression(n)) return n.operator !== K.PlusPlusToken && n.operator !== K.MinusMinusToken;
    if (ts.isElementAccessExpression(n)) return keyIn(n) !== undefined;
    if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) return !ts.isComputedPropertyName(n.name) && keyOf(n.name) !== "__proto__";
    return (
      ts.isLiteralExpression(n) || n.kind === K.TrueKeyword || n.kind === K.FalseKeyword || n.kind === K.NullKeyword || (ts.isToken(n) && n.kind !== K.ThisKeyword && n.kind !== K.SuperKeyword) ||
      ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n) || ts.isSpreadAssignment(n) || ts.isSpreadElement(n) || ts.isOmittedExpression(n) ||
      ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n) ||
      ts.isTemplateExpression(n) || ts.isTemplateSpan(n) || ts.isConditionalExpression(n) || ts.isTypeOfExpression(n) || ts.isVoidExpression(n) || ts.isPropertyAccessExpression(n)
    );
  }
  /** A name whose value is known by its declaration (`facts`), or that is Better Auth's or the environment's. */
  private isName(id: ts.Identifier): boolean {
    const p = id.parent;
    if ((ts.isPropertyAccessExpression(p) && p.name === id) || (ts.isPropertyAssignment(p) && p.name === id)) return true;
    const imp = this.importOf(id);
    if (imp !== undefined) return AUTH_PACKAGE.test(imp) || imp.startsWith(".") || this.mine(this.a.declOf(id));
    return CONSTANT.test(id.text) || id.text === "process" || this.mine(this.a.declOf(id));
  }
  /**
   * A call that only gives a value, and what is run for it. Its arguments are for whoever asks: `form` goes through them.
   * - The app's own function, or one called where it is written, whose whole body is one returned expression of the forms (what
   *   that uses, `uses` follows), after `const`s of the forms if any.
   * - `LIST.includes(x)`, `text.split(",")`: a method that changes nothing, of a list or a string by how it is written; a
   *   function it runs is written there, and is one expression of the forms too.
   * - `Object.freeze({ … })`, `Object.keys(x)`, `JSON.stringify(x)` of plain data, `new Set(LIST)`.
   */
  private callOf(n: ts.CallExpression | ts.NewExpression, depth = 0): Call | undefined {
    if (depth > 8 || ts.isOptionalChain(n) || this.asked.has(n)) return undefined; // (one that calls itself)
    this.asked.add(n);
    try {
      return this.proven(n, depth);
    } finally {
      this.asked.delete(n);
    }
  }
  private readonly asked = new Set<ts.Node>();
  private proven(n: ts.CallExpression | ts.NewExpression, depth: number): Call | undefined {
    const callee = skipOuter(n.expression);
    const args = n.arguments ?? ([] as readonly ts.Expression[]);
    const own = (x: ts.Expression) => ts.isIdentifier(x) && !this.mine(this.a.declOf(x)) && this.importOf(x) === undefined;
    if (ts.isNewExpression(n)) return own(callee) && callee.getText() === "Set" && args.length === 1 && this.primitives(args[0]!) ? { method: "Set" } : undefined;
    if (isFnNode(callee) || ts.isIdentifier(callee) || (ts.isPropertyAccessExpression(callee) && this.isSpace(skipOuter(callee.expression)))) {
      const d = isFnNode(callee) ? undefined : this.a.declOf(ts.isIdentifier(callee) ? callee : callee.name);
      const init = this.init(d);
      const fn = isFnNode(callee) ? callee : d && this.mine(d) && ts.isFunctionDeclaration(d) ? d : init && isFnNode(skipOuter(init)) ? (skipOuter(init) as FnNode) : undefined;
      const body = fn && this.single(fn, depth);
      return body && !this.formOf(body, depth + 1) ? { body } : undefined;
    }
    if (!ts.isPropertyAccessExpression(callee)) return undefined;
    const method = callee.name.text;
    const on = skipOuter(callee.expression);
    if (own(on)) {
      const name = `${on.getText()}.${method}`;
      const x = args[0] && skipOuter(args[0]);
      if (args.length !== 1 || !x) return undefined;
      if (name === "Object.freeze") return ts.isObjectLiteralExpression(x) || ts.isArrayLiteralExpression(x) ? { of: x, method: name } : undefined;
      if (name === "Object.keys") return this.shape(x) !== undefined ? { method: name } : undefined;
      return name === "JSON.stringify" && this.data(x) ? { method: name } : undefined;
    }
    const shape = this.shape(on, depth + 1);
    const list = shape === "list" || (typeof shape === "object" && ts.isArrayLiteralExpression(shape));
    if (!(list ? READS_LIST : READS_TEXT).test(method) || (!list && shape !== "primitive")) return undefined;
    if (args.some(ts.isSpreadElement)) return undefined;
    if (!list || !RUNS.test(method)) return args.some((x) => isFnNode(skipOuter(x))) ? undefined : { of: on, method };
    const run = args[0] && skipOuter(args[0]);
    if (args.length !== 1 || !run || !ts.isArrowFunction(run) || run.modifiers || ts.isBlock(run.body) || !run.parameters.every((q) => ts.isIdentifier(q.name) && !q.initializer && !q.dotDotDotToken)) return undefined;
    return this.formOf(run.body, depth + 1) ? undefined : { of: on, method, body: run.body };
  }
  /** The one expression a function returns, when that is all it does but for `const`s that nothing can change before it, or after. */
  private single(fn: FnNode, depth: number): ts.Expression | undefined {
    if (!fn.body || !(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || fn.modifiers?.some((m) => m.kind === K.AsyncKeyword) || (!ts.isArrowFunction(fn) && fn.asteriskToken)) return undefined;
    if (!fn.parameters.every((q) => ts.isIdentifier(q.name) && !q.initializer && !q.dotDotDotToken)) return undefined;
    if (!ts.isBlock(fn.body)) return fn.body;
    const st = fn.body.statements.at(-1);
    if (!st || !ts.isReturnStatement(st)) return undefined;
    const consts = fn.body.statements.slice(0, -1).every((x) => ts.isVariableStatement(x) && !!(x.declarationList.flags & ts.NodeFlags.Const) && !(x.declarationList.flags & ts.NodeFlags.Using) && x.declarationList.declarations.every((v) => {
      if (!v.initializer) return false;
      if (ts.isObjectBindingPattern(v.name)) return v.name.elements.every((el) => this.shapeOf(el) !== undefined && this.untouched(el, fn));
      return ts.isIdentifier(v.name) && !this.formOf(v.initializer, depth + 1) && this.untouched(v, fn);
    }));
    return consts ? st.expression : undefined;
  }
  /** Whether each use of a constant of a function is in its own expressions, or in a function in it that only reads it. */
  private untouched(d: ts.VariableDeclaration | ts.BindingElement, fn: FnNode): boolean {
    return this.on.refs(d, (d.name as ts.Identifier).text).every((id) => {
      let n: ts.Node = id;
      while (n !== fn && !(n !== id && isFnNode(n))) n = n.parent;
      return n === fn || isTypeOnly(id.parent) || ts.isTypeQueryNode(id.parent) || this.plainRead(id) === true;
    });
  }
  /** `form`, with a limit: a function may call itself. */
  private formOf(n: ts.Node, depth: number): ts.Node | undefined {
    if (depth > 8) return n;
    this.depth += depth;
    try {
      return this.depth > 24 ? n : this.form(n);
    } finally {
      this.depth -= depth;
    }
  }
  private depth = 0;
  /** Whether a value is a list whose elements are primitives: a method that gives one of them gives no way to change the list. */
  private primitives(e: ts.Expression): boolean {
    const s = this.shape(e);
    return s === "list" || (typeof s === "object" && ts.isArrayLiteralExpression(s) && s.elements.every((x) => (ts.isSpreadElement(x) ? this.primitives(x.expression) : !ts.isOmittedExpression(x) && this.shape(x) === "primitive")));
  }
  /** Whether a value is plain data: literals of primitives, all the way down. Nothing of it runs when it is read. */
  private data(e: ts.Expression, depth = 0): boolean {
    const s = depth > 8 ? undefined : this.shape(e);
    if (s === "primitive" || s === "list" || s === "flat") return true;
    if (!s || typeof s === "string") return false;
    if (ts.isArrayLiteralExpression(s)) return s.elements.every((x) => !ts.isOmittedExpression(x) && this.data(ts.isSpreadElement(x) ? x.expression : x, depth + 1));
    return s.properties.every((p) => (ts.isSpreadAssignment(p) ? this.data(p.expression, depth + 1) : ts.isPropertyAssignment(p) ? keyOf(p.name) !== undefined && this.data(p.initializer, depth + 1) : ts.isShorthandPropertyAssignment(p) && this.data(p.name, depth + 1)));
  }
  /** `new Resend(key)`, `Stripe(key)`: the package, when all that it is given has the forms. */
  private clientOf(e: ts.Expression): string | undefined {
    const x = skipOuter(e);
    if (!(ts.isNewExpression(x) || ts.isCallExpression(x))) return undefined;
    const callee = skipOuter(x.expression);
    const root = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(skipOuter(callee.expression)) && this.isSpace(skipOuter(callee.expression)) ? skipOuter(callee.expression) : callee;
    const m = ts.isIdentifier(root) ? this.importOf(root) : undefined;
    return m !== undefined && sharedPackage(m) && !this.mine(this.a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee)) && (x.arguments ?? []).every((y) => !this.form(y)) ? packageName(m) : undefined;
  }
  /** Whether code runs only when Better Auth calls a callback of the options: in one, or in a function only those use. */
  private inCallback(x: ts.Node, seen = new Set<ts.Node>()): boolean {
    for (let n = x.parent; n; n = n.parent) {
      if (!isFnNode(n)) continue;
      const o = outer(n);
      if (this.on.inOptions(n) && (ts.isMethodDeclaration(n) || (ts.isPropertyAssignment(o.parent) && o.parent.initializer === o))) return true;
      const d = ts.isFunctionDeclaration(n) ? n : ts.isVariableDeclaration(o.parent) && this.init(o.parent) ? o.parent : undefined;
      if (!d?.name || !ts.isIdentifier(d.name)) continue;
      if (seen.has(d)) return true;
      seen.add(d);
      const refs = this.on.refs(d, d.name.text);
      const given = (id: ts.Identifier) => {
        const v = outer(whole(id));
        return this.on.inOptions(v) && ((ts.isPropertyAssignment(v.parent) && v.parent.initializer === v) || ts.isShorthandPropertyAssignment(v.parent));
      };
      return refs.length > 0 && refs.every((id) => isTypeOnly(whole(id).parent) || given(id) || this.inCallback(id, seen));
    }
    return false;
  }
  /** `organization({ … })`, `createAccessControl(…)`, and `ac.newRole(…)` of what the second made. */
  ofBetterAuth(call: ts.CallExpression): boolean {
    const callee = skipOuter(call.expression);
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "newRole") {
      const on = skipOuter(callee.expression);
      const made = ts.isIdentifier(on) ? this.init(this.a.declOf(on)) : undefined;
      return !!made && ts.isCallExpression(skipOuter(made)) && this.ofBetterAuth(skipOuter(made) as ts.CallExpression);
    }
    const root = ts.isPropertyAccessExpression(callee) ? skipOuter(callee.expression) : callee;
    return ts.isIdentifier(root) && AUTH_PACKAGE.test(this.importOf(root) ?? "") && (root === callee || this.isSpace(root));
  }

  /** What is known of a declaration by itself. */
  private facts(d: ts.Declaration): Facts {
    let f = this.known.get(d);
    if (!f) this.known.set(d, (f = this.look(d)));
    return f;
  }
  private look(d: ts.Declaration): Facts {
    const made = (node: ts.Node): Facts => ({ problem: { node, kind: "made" }, needs: [] });
    const name = ts.isExportAssignment(d) ? undefined : (d as ts.NamedDeclaration).name;
    const text = name && ts.isIdentifier(name) ? name.text : "default";
    if (ts.isEnumDeclaration(d)) return this.held(d, d.name.text, []);
    const init = this.init(d);
    const fn = ts.isFunctionDeclaration(d) ? d : init && isFnNode(skipOuter(init)) ? (skipOuter(init) as FnNode) : undefined;
    if (fn || ts.isClassDeclaration(d)) {
      if (ts.isFunctionDeclaration(d) ? !d.body : ts.isClassDeclaration(d) && d.members.some((m) => ts.isClassStaticBlockDeclaration(m) || (ts.canHaveModifiers(m) && ts.getModifiers(m)?.some((x) => x.kind === K.StaticKeyword)))) return made(d);
      // (Called or handed on, a function stays what it is. Only a property of it could be changed, or itself.)
      for (const id of this.on.refs(d, text)) {
        const x = outer(whole(id));
        const write = writeOf(x) ?? (isTypeOnly(x.parent) ? undefined : partOf(x));
        if (write) return { problem: { node: write.parent && writeOf(outer(write)) ? writeOf(outer(write))! : write, kind: writeOf(x) || writeOf(outer(write)) ? "change" : "touch" }, needs: [] };
      }
      return { needs: this.uses(d) };
    }
    if (ts.isBindingElement(d)) return this.shapeOf(d) ? { needs: this.uses((d.parent.parent as ts.VariableDeclaration).initializer!) } : made(d);
    if (!init) return made(d);
    const odd = this.form(init);
    const needs = this.uses(init);
    const client = odd && ts.isVariableDeclaration(d) && ts.isSourceFile(d.parent.parent.parent) && this.on.imported(d) ? this.clientOf(init) : undefined;
    if (client !== undefined) {
      // (The package may keep more than the value shows, so nothing else may use it: module-effects.ts asks the rest.)
      const taken = this.takenWhole(d.getSourceFile());
      const other = taken ?? this.on.refs(d, text).find((id) => !isTypeOnly(whole(id).parent) && !ts.isTypeQueryNode(whole(id).parent) && !ts.isExportAssignment(whole(id).parent) && !this.inCallback(whole(id)));
      if (other) return { problem: { node: ts.isIdentifier(other) ? this.act(outer(whole(other))) : other, kind: "touch" }, needs };
      this.clients.set(d as ts.VariableDeclaration, client);
      return { needs };
    }
    if (odd) {
      // What touches it says more than what it is made of.
      const f = this.held(d, text, needs);
      return f.problem ? f : { problem: { node: odd, kind: "made" }, needs };
    }
    return this.shape(init) === "primitive" ? { needs } : this.held(d, text, needs);
  }
  /** The references to something that could be changed. */
  private held(d: ts.Declaration, name: string, uses: readonly ts.Declaration[]): Facts {
    const needs = [...uses];
    const taken = this.exported(d) ? this.takenWhole(d.getSourceFile()) : undefined;
    if (taken) return { problem: { node: taken, kind: "touch" }, needs };
    for (const id of this.on.refs(d, name)) {
      const problem = this.reference(id, needs);
      if (problem) return { problem, needs };
    }
    return { needs };
  }
  /** What a reference does, unless it is in the options, an export or a plain read. */
  private reference(id: ts.Identifier, needs: ts.Declaration[]): Problem | undefined {
    const x = whole(id);
    if (isTypeOnly(x.parent) || ts.isTypeQueryNode(x.parent) || ts.isExportAssignment(x.parent) || this.on.inOptions(x)) return undefined;
    const read = this.plainRead(x);
    if (read === true) return undefined;
    const act = this.act(outer(x));
    if (read) return { node: read, kind: "change" };
    const role = partOf(outer(x))?.parent;
    if (role && ts.isCallExpression(role) && this.ofBetterAuth(role)) return undefined; // `ac.newRole(…)`
    const holder = this.holder(x);
    if (holder) return void needs.push(holder);
    if (this.onlyOptions(x)) return undefined;
    return { node: act, kind: ts.isCallExpression(act) && ts.isPropertyAccessExpression(act.expression) && CHANGES.test(act.expression.name.text) ? "change" : "touch" };
  }
  /** True, or the code that writes it; undefined: neither. */
  private plainRead(x: ts.Node): true | ts.Node | undefined {
    for (;;) {
      const o = outer(x);
      const write = writeOf(o);
      if (write) return write;
      if (this.shape(x as ts.Expression) === "primitive" || this.readBy(x as ts.Expression)) return true;
      const part = partOf(o);
      if (!part) break;
      x = part;
    }
    x = outer(x);
    const p = x.parent;
    if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isExpressionStatement(p) || ts.isVoidExpression(p) || ts.isTypeOfExpression(p) || (ts.isConditionalExpression(p) && p.condition === x) || (ts.isPrefixUnaryExpression(p) && p.operator === K.ExclamationToken)) return true;
    if (!ts.isBinaryExpression(p)) return undefined;
    const op = p.operatorToken.kind;
    if (op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken || (op === K.InKeyword && p.right === x)) return true;
    return (op === K.EqualsEqualsToken || op === K.ExclamationEqualsToken) && skipOuter(p.left === x ? p.right : p.left).kind === K.NullKeyword ? true : undefined;
  }
  /** Whether a value is only read there by a call, or by a loop, that gives no way to change it. */
  private readBy(v: ts.Expression): boolean {
    const x = outer(v);
    const p = x.parent;
    if (ts.isForOfStatement(p)) return p.expression === x && this.primitives(v);
    const part = partOf(x);
    const call = part ? outer(part).parent : p;
    if (!call || !(ts.isCallExpression(call) || ts.isNewExpression(call))) return false;
    // A list of primitives, and a function written there that is not given the list: it has nothing to change it with.
    const run = part && ts.isPropertyAccessExpression(part) && RUNS.test(part.name.text) && call.arguments?.length === 1 ? skipOuter(call.arguments[0]!) : undefined;
    if (run && ts.isArrowFunction(run) && run.parameters.length <= 2 && !run.parameters.some((q) => q.dotDotDotToken) && call.expression === outer(part!) && this.primitives(v)) return true;
    const of = this.callOf(call);
    if (!of?.method) return false;
    // `LIST.map(…)`: what it answers may have the elements themselves. `Object.keys(x)`: it has none.
    if (part) return call.expression === outer(part) && of.of !== undefined && (!LISTS.test(of.method) && !/^(at|find)$/.test(of.method) && !RUNS.test(of.method) ? true : this.primitives(v));
    return /^(Object\.keys|JSON\.stringify|Set)$/.test(of.method);
  }
  /** The constant whose literal a value is written into: what holds for that one holds for this. */
  private holder(x: ts.Node): ts.Declaration | undefined {
    for (let n = outer(x); ; n = outer(n.parent)) {
      const p = n.parent;
      if ((ts.isVariableDeclaration(p) && p.initializer === n) || ts.isExportAssignment(p)) return this.init(p) ? p : undefined;
      const passes = ts.isSpreadAssignment(p) || ts.isSpreadElement(p) || ts.isObjectLiteralExpression(p) || ts.isArrayLiteralExpression(p) || (ts.isPropertyAssignment(p) && p.initializer === n) || (ts.isShorthandPropertyAssignment(p) && p.name === n) || (ts.isConditionalExpression(p) && p.condition !== n) || partOf(n) === p || (ts.isBinaryExpression(p) && CHOOSES.has(p.operatorToken.kind)) || (ts.isCallExpression(p) && p.expression !== n && (this.ofBetterAuth(p) || this.keeps(p)));
      if (!passes) return undefined;
    }
  }
  /** Whether what a call answers may have what it was given, and nothing else does: `Object.freeze({ … })`, the app's `mail(x)`. */
  private keeps(p: ts.CallExpression): boolean {
    const of = this.callOf(p);
    return !!of && (of.method === undefined || of.method === "Object.freeze");
  }
  /** Whether the function around it runs for the options alone: then what it does, it does there too. */
  private onlyOptions(x: ts.Node, seen = new Set<ts.Node>()): boolean {
    for (let n = x.parent; n; n = n.parent) {
      if (!isFnNode(n)) continue;
      const d = ts.isFunctionDeclaration(n) ? n : ts.isVariableDeclaration(outer(n).parent) ? (outer(n).parent as ts.VariableDeclaration) : undefined;
      if (!d) continue;
      if (seen.has(d)) return true;
      seen.add(d);
      const refs = d.name && ts.isIdentifier(d.name) ? this.on.refs(d, d.name.text) : [];
      return refs.length > 0 && refs.every((id) => isTypeOnly(whole(id).parent) || this.on.inOptions(id) || this.onlyOptions(id, seen));
    }
    return false;
  }
  /** What to show of a use: the call that is given it, or the code around it. */
  private act(x: ts.Node): ts.Node {
    let n = x;
    while (!ts.isCallExpression(n) && !ts.isNewExpression(n) && !ts.isStatement(n.parent) && !ts.isVariableDeclaration(n) && !isFnNode(n.parent)) n = n.parent;
    return n;
  }
  /** The constants, functions and classes of the app that code uses, but its own; of a module it loads as it runs, all. */
  uses(n: ts.Node): ts.Declaration[] {
    const out = new Set<ts.Declaration>();
    const visit = (x: ts.Node): void => {
      if (isTypeOnly(x)) return;
      if (ts.isIdentifier(x) && !((ts.isPropertyAccessExpression(x.parent) && x.parent.name === x && !this.isSpace(skipOuter(x.parent.expression))) || ((x.parent as { name?: ts.Node }).name === x && !ts.isShorthandPropertyAssignment(x.parent) && !ts.isPropertyAccessExpression(x.parent)))) {
        const d = this.a.declOf(x);
        const own = d?.getSourceFile() === n.getSourceFile() && d.pos >= n.pos && d.end <= n.end;
        if (d && !own && this.mine(d) && isHolder(d)) out.add(d);
      }
      const later = loadedBy(x);
      const module = later ? this.a.checker.getSymbolAtLocation(later) : undefined;
      for (const s of module ? this.a.checker.getExportsOfModule(module) : []) {
        const d = (s.flags & ts.SymbolFlags.Alias ? this.a.checker.getAliasedSymbol(s) : s).valueDeclaration;
        if (d && this.mine(d) && isHolder(d)) out.add(d);
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
    return [...out];
  }

  // -------------------------------------------------------------------------------------------------- what is what

  private mine(d: ts.Declaration | undefined): boolean {
    return !!d && this.on.sources().includes(d.getSourceFile());
  }
  private isSpace(e: ts.Expression): boolean {
    return ts.isIdentifier(e) && !!this.a.symbolOf(e)?.declarations?.some(ts.isNamespaceImport);
  }
  /** The module a name is imported from. */
  private importOf(id: ts.Identifier): string | undefined {
    let d: ts.Node | undefined = this.a.symbolOf(ts.isShorthandPropertyAssignment(id.parent) ? id.parent : id)?.declarations?.[0];
    if (!d || !(ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d))) return undefined;
    while (!ts.isImportDeclaration(d)) d = d.parent;
    return (d.moduleSpecifier as ts.StringLiteral).text;
  }
  /** The initializer of a `const` with one name; what `export default` exports. */
  private init(d: ts.Declaration | undefined): ts.Expression | undefined {
    if (d && ts.isExportAssignment(d) && this.mine(d)) return d.expression;
    return d && this.mine(d) && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const ? d.initializer : undefined;
  }
  /** `const { NAME } = process.env`, `const { A, ...rest } = process.env`. */
  private shapeOf(d: ts.BindingElement): Shape {
    const v = d.parent.parent;
    const flat = ts.isObjectBindingPattern(d.parent) && ts.isVariableDeclaration(v) && ts.isVariableDeclarationList(v.parent) && v.parent.flags & ts.NodeFlags.Const && v.initializer && this.shape(v.initializer) === "flat";
    if (!flat || !ts.isIdentifier(d.name) || (d.initializer && this.shape(d.initializer) !== "primitive")) return undefined;
    return d.dotDotDotToken ? "flat" : "primitive";
  }
  shape(e: ts.Expression, depth = 0): Shape {
    const x = skipOuter(e);
    if (depth > 12) return undefined;
    if (ts.isObjectLiteralExpression(x) || ts.isArrayLiteralExpression(x)) return x;
    if (ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) || ts.isBigIntLiteral(x) || ts.isTemplateExpression(x) || ts.isTypeOfExpression(x) || ts.isVoidExpression(x) || ts.isPrefixUnaryExpression(x) || x.kind === K.TrueKeyword || x.kind === K.FalseKeyword || x.kind === K.NullKeyword) return "primitive";
    if (isEnv(x)) return "flat";
    if (ts.isCallExpression(x)) {
      const of = this.ofBetterAuth(x) ? undefined : this.callOf(x, depth + 1);
      if (!of) return undefined;
      if (of.method === "Object.freeze") return this.shape(of.of!, depth + 1);
      if (of.method === undefined) return this.shape(of.body!, depth + 1);
      if (of.method === "Object.keys" || of.method === "split") return "list";
      if (of.method === "JSON.stringify" || /^(includes|(last)?[iI]ndexOf|join|some|every|findIndex)$/.test(of.method)) return "primitive";
      if (this.shape(of.of!, depth + 1) === "primitive") return "primitive"; // (a method of a string)
      if (of.method === "map") return this.shape(of.body!, depth + 1) === "primitive" ? "list" : undefined;
      if (!this.primitives(of.of!) || (of.method === "concat" && !x.arguments.every((y) => this.shape(y) === "primitive" || this.primitives(y)))) return undefined;
      return LISTS.test(of.method) ? "list" : "primitive";
    }
    const both = (l: ts.Expression, r: ts.Expression): Shape => (this.shape(l, depth + 1) === "primitive" && this.shape(r, depth + 1) === "primitive" ? "primitive" : undefined);
    if (ts.isConditionalExpression(x)) return both(x.whenTrue, x.whenFalse);
    if (ts.isBinaryExpression(x)) return COMPUTES.has(x.operatorToken.kind) ? "primitive" : CHOOSES.has(x.operatorToken.kind) ? both(x.left, x.right) : undefined;
    if ((ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) && !this.isSpace(skipOuter(x.expression))) return this.part(this.shape(x.expression, depth + 1), keyIn(x), depth);
    const id = ts.isPropertyAccessExpression(x) ? x.name : x;
    if (!ts.isIdentifier(id)) return undefined;
    if (id.text === "env" && GENERATED_SERVER.test(this.importOf(id) ?? "")) return "flat";
    const d = this.a.declOf(id);
    if (!d) return CONSTANT.test(id.text) ? "primitive" : undefined;
    if (ts.isParameter(d)) {
      // Of the function `LIST.map(…)` runs: an element of the list, or its index.
      const on = ts.isArrowFunction(d.parent) ? outer(d.parent).parent : undefined;
      const callee = on && ts.isCallExpression(on) && on.arguments.length === 1 ? skipOuter(on.expression) : undefined;
      const i = d.parent.parameters.indexOf(d);
      return callee && ts.isPropertyAccessExpression(callee) && RUNS.test(callee.name.text) && (i === 1 || (i === 0 && this.primitives(callee.expression))) ? "primitive" : undefined;
    }
    if (!this.mine(d)) return CONSTANT.test(id.text) ? "primitive" : undefined;
    if (ts.isEnumDeclaration(d)) return "flat";
    if (ts.isBindingElement(d)) return this.shapeOf(d);
    const init = this.init(d);
    return init && this.shape(init, depth + 1);
  }
  private part(of: Shape, key: string | undefined, depth: number): Shape {
    if (of === "primitive" || of === "flat" || of === "list") return of === "flat" || key === "length" || (key === undefined ? of === "primitive" : /^\d+$/.test(key)) ? "primitive" : undefined;
    if (!of || key === undefined) return undefined;
    if (ts.isArrayLiteralExpression(of)) {
      if (key === "length") return "primitive";
      const el = of.elements.some(ts.isSpreadElement) ? undefined : of.elements[Number(key)];
      return el && this.shape(el, depth + 1);
    }
    for (const p of [...of.properties].reverse()) {
      if (ts.isSpreadAssignment(p)) {
        const from = this.shape(p.expression, depth + 1);
        if (!from || typeof from === "string" || !ts.isObjectLiteralExpression(from) || depth > 12) return undefined;
        if (!this.lacks(from, key, depth + 1)) return this.part(from, key, depth + 1);
      } else if (keyOf(p.name) === undefined) return undefined;
      else if (keyOf(p.name) === key) return ts.isPropertyAssignment(p) ? this.shape(p.initializer, depth + 1) : ts.isShorthandPropertyAssignment(p) ? this.shape(p.name, depth + 1) : undefined;
    }
    return key in {} ? undefined : "primitive"; // (not there: undefined)
  }
  /** Whether an object literal surely has no property of that name of its own. */
  private lacks(of: ts.ObjectLiteralExpression, key: string, depth: number): boolean {
    return depth < 12 && of.properties.every((p) => {
      if (!ts.isSpreadAssignment(p)) return keyOf(p.name) !== undefined && keyOf(p.name) !== key;
      const from = this.shape(p.expression, depth + 1);
      return !!from && typeof from !== "string" && ts.isObjectLiteralExpression(from) && this.lacks(from, key, depth + 1);
    });
  }

  // ----------------------------------------------------------------------------------- the options and the instance

  /** The first use of a constant that holds the options themselves, but where `taken` says they are what Better Auth gets. */
  holds(d: ts.VariableDeclaration, taken: (x: ts.Node) => boolean): Problem | undefined {
    const whole_ = this.exported(d) ? this.takenWhole(d.getSourceFile()) : undefined;
    if (whole_) return { node: whole_, kind: "touch" };
    for (const id of this.on.refs(d, (d.name as ts.Identifier).text)) {
      const x = outer(whole(id));
      if (taken(id) || isTypeOnly(x.parent) || ts.isTypeQueryNode(x.parent) || ts.isExportAssignment(x.parent)) continue;
      const read = this.plainRead(whole(id));
      if (read !== true) return { node: read ?? this.act(x), kind: read ? "change" : "touch" };
    }
    return undefined;
  }
  /** The first use of a function that makes the options (`made` false) or the instance, but a call that only uses it. */
  factory(d: ts.Declaration, name: string, made: (call: ts.CallExpression) => ts.Node | undefined, seen = new Set<ts.Node>()): ts.Node | undefined {
    if (seen.has(d)) return undefined;
    seen.add(d);
    const taken = this.exported(d) ? this.takenWhole(d.getSourceFile()) : undefined;
    if (taken) return taken;
    for (const id of this.on.refs(d, name)) {
      const x = outer(whole(id));
      const p = x.parent;
      if (isTypeOnly(p) || ts.isTypeQueryNode(p) || ts.isExportAssignment(p)) continue;
      let bad: ts.Node | undefined = p;
      if (ts.isCallExpression(p) && p.expression === x) bad = made(p);
      else if (ts.isCallExpression(p)) {
        const method = this.on.clientMethod(p);
        bad = this.ofBetterAuth(p) || (method !== undefined && /^registerRoutes(Lazy)?$/.test(method)) ? undefined : method === "getAuth" ? this.instance(p, seen) : p;
      } else if (ts.isVariableDeclaration(p) && this.init(p)) bad = this.factory(p, (p.name as ts.Identifier).text, made, seen);
      if (bad) return bad;
    }
    return undefined;
  }
  /** What is done with the instance `betterAuth(...)` returned, or with an object that has it as `auth`, but calls on it. */
  instance(e: ts.Node, seen = new Set<ts.Node>()): ts.Node | undefined {
    let x = outer(e);
    while (ts.isAwaitExpression(x.parent)) x = outer(x.parent);
    const p = x.parent;
    const write = writeOf(x);
    if (write) return write;
    if (isTypeOnly(p) || ts.isTypeQueryNode(p) || ts.isExportAssignment(p) || ts.isExpressionStatement(p) || ts.isVoidExpression(p) || (ts.isPrefixUnaryExpression(p) && p.operator === K.ExclamationToken) || ts.isIfStatement(p)) return undefined;
    const part = partOf(x);
    if (part) {
      const key = keyIn(part);
      if (key === "auth") return this.instance(part, seen);
      return key === "api" || key === "handler" ? this.called(part) : key?.startsWith("$") && !writeOf(outer(part)) ? undefined : part.parent;
    }
    if (ts.isCallExpression(p) && p.expression !== x) return this.ofBetterAuth(p) ? undefined : p;
    if (ts.isVariableDeclaration(p) && p.initializer === x) return this.bound(p, seen);
    const fn = ts.isReturnStatement(p) ? this.around(p) : ts.isArrowFunction(p) && p.body === x ? p : undefined;
    if (!fn) return p;
    // (What a wrapper does besides that one call, a check that throws say, has no place in the converted app.)
    if (!this.on.builds(fn) && !this.only(fn, p, e)) return fn;
    const f = outer(fn);
    if (ts.isCallExpression(f.parent) && f.parent.expression === f) return this.instance(f.parent, seen);
    // (`registerRoutes(http, (ctx) => createAuth(ctx))`.)
    if (ts.isCallExpression(f.parent)) return this.ofBetterAuth(f.parent) || /^registerRoutes(Lazy)?$/.test(this.on.clientMethod(f.parent) ?? "") ? undefined : f.parent;
    const d = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(f.parent) && this.init(f.parent) ? f.parent : undefined;
    if (!d) return ts.isExportAssignment(f.parent) ? undefined : fn;
    if (!this.on.builds(fn) && ts.isSourceFile((ts.isFunctionDeclaration(d) ? d : d.parent.parent).parent)) this.wrappers.add(fn);
    return this.factory(d, d.name ? (d.name as ts.Identifier).text : "default", (call) => this.instance(call, seen), seen);
  }
  /** Whether the whole of a function is one call, given its own parameters or plain data: `(ctx) => createAuth(ctx)`. */
  private only(fn: FnNode, answer: ts.Node, e: ts.Node): boolean {
    const call = skipOuter(e as ts.Expression);
    const whole_ = answer === fn || (!!fn.body && ts.isBlock(fn.body) && answer.parent === fn.body && fn.body.statements.length === 1);
    const given = (x: ts.Expression) => (ts.isIdentifier(skipOuter(x)) && fn.parameters.includes(this.a.declOf(skipOuter(x)) as ts.ParameterDeclaration)) || this.data(x);
    return whole_ && ts.isCallExpression(call) && call.arguments.every(given) && !(fn as ts.FunctionExpression).asteriskToken && fn.parameters.every((q) => ts.isIdentifier(q.name) && !q.initializer);
  }
  private around(n: ts.Node): FnNode | undefined {
    let fn: ts.Node | undefined = n;
    while (fn && !isFnNode(fn)) fn = fn.parent;
    return fn as FnNode | undefined;
  }
  /** `const auth = …`, `const { api } = …`, `const { auth, headers } = …`. */
  private bound(d: ts.VariableDeclaration, seen: Set<ts.Node>): ts.Node | undefined {
    if (!(ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const)) return d;
    if (ts.isIdentifier(d.name)) {
      const open = this.exported(d) ? this.takenWhole(d.getSourceFile()) : undefined;
      if (open || seen.has(d)) return open;
      seen.add(d);
      for (const id of this.on.refs(d, d.name.text)) {
        const bad = this.instance(whole(id), seen);
        if (bad) return bad;
      }
      return undefined;
    }
    if (!ts.isObjectBindingPattern(d.name)) return d;
    for (const el of d.name.elements) {
      const key = keyOf(el.propertyName ?? el.name);
      if (key === "headers") continue;
      if (el.dotDotDotToken || !ts.isIdentifier(el.name) || (key !== "auth" && key !== "api" && key !== "handler")) return el;
      for (const id of this.on.refs(el, el.name.text)) {
        const bad = key === "auth" ? this.instance(id, seen) : this.called(id);
        if (bad) return bad;
      }
    }
    return undefined;
  }
  /** `api` or `handler` of the instance: anything but a call of it, or of what it has. */
  private called(x: ts.Node): ts.Node | undefined {
    let n = outer(x);
    for (let part = partOf(n); part; part = partOf(n)) n = outer(part);
    if (writeOf(n)) return writeOf(n);
    return (ts.isCallExpression(n.parent) && n.parent.expression === n) || ts.isExpressionStatement(n.parent) || ts.isVoidExpression(n.parent) ? undefined : n.parent;
  }

  private exported(d: ts.Declaration): boolean {
    for (let n: ts.Node = d; !ts.isSourceFile(n); n = n.parent) if (isFnNode(n)) return false;
    return true;
  }
  /** The first place that takes a module whole, where what is done with its exports is not seen. */
  private takenWhole(sf: ts.SourceFile): ts.Node | undefined {
    if (this.spaces.has(sf)) return this.spaces.get(sf);
    let out: ts.Node | undefined;
    const names = (e: ts.Node | undefined) => !!e && this.a.checker.getSymbolAtLocation(e)?.valueDeclaration === sf;
    for (const f of this.on.sources()) {
      const spaces = new Set<string>();
      for (const st of f.statements) {
        if (ts.isImportDeclaration(st) && st.importClause?.namedBindings && ts.isNamespaceImport(st.importClause.namedBindings) && names(st.moduleSpecifier)) spaces.add(st.importClause.namedBindings.name.text);
        if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamespaceExport(st.exportClause) && names(st.moduleSpecifier)) out ??= st;
      }
      if (!spaces.size && !/\b(import|require)\s*\(/.test(f.text)) continue;
      const visit = (n: ts.Node): void => {
        if (out || ts.isImportDeclaration(n) || isTypeOnly(n)) return;
        if (ts.isIdentifier(n) && spaces.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && (n.parent.expression === n || n.parent.name === n)) && this.isSpace(n)) out = n.parent;
        if (ts.isCallExpression(n) && (n.expression.kind === K.ImportKeyword || n.expression.getText() === "require") && names(n.arguments[0])) out = n;
        ts.forEachChild(n, visit);
      };
      visit(f);
    }
    this.spaces.set(sf, out);
    return out;
  }

  // -------------------------------------------------------------------------------------------------- effects

  /** Whether an expression does nothing but give a value: it calls only what is known to do nothing else. */
  pure(e: ts.Node, given: ReadonlySet<ts.Node> = new Set(), depth = 0): boolean {
    if (depth > 8) return false;
    if (isFnNode(e) || isTypeOnly(e)) return true;
    const all = (list: readonly ts.Node[]) => list.every((x) => this.pure(x, given, depth));
    if (ts.isNewExpression(e)) return /^(Set|Map|WeakMap|WeakSet|URL|Date|Headers|URLSearchParams|RegExp|Error)$/.test(e.expression.getText()) && !this.mine(this.a.declOf(e.expression)) && all(e.arguments ?? []);
    if (ts.isCallExpression(e)) return this.pureCall(e, given, depth) && all(e.arguments.filter((x) => !isFnNode(skipOuter(x))));
    if (ts.isAwaitExpression(e) || ts.isYieldExpression(e) || ts.isDeleteExpression(e) || ts.isTaggedTemplateExpression(e) || ts.isClassLike(e) || ts.isPostfixUnaryExpression(e) || ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e)) return false;
    if (ts.isPrefixUnaryExpression(e) && (e.operator === K.PlusPlusToken || e.operator === K.MinusMinusToken)) return false;
    if (ts.isBinaryExpression(e) && assigns(e.operatorToken.kind)) return false;
    return !ts.forEachChild(e, (x) => (this.pure(x, given, depth) ? undefined : true));
  }
  private pureCall(e: ts.CallExpression, given: ReadonlySet<ts.Node>, depth: number): boolean {
    const callee = skipOuter(e.expression);
    if (ts.isPropertyAccessExpression(callee) && !this.pure(callee.expression, given, depth)) return false;
    let root: ts.Expression = callee;
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = skipOuter(root.expression);
    const imp = ts.isIdentifier(root) ? this.importOf(root) : undefined;
    if (imp !== undefined && (AUTH_PACKAGE.test(imp) || DECLARES.test(imp))) return true;
    if (imp !== undefined && BUILDS.test(imp)) return !(ts.isPropertyAccessExpression(callee) ? BUILDS_NOT.test(callee.name.text) : BUILDS_NOT.test(callee.getText()));
    const d = ts.isIdentifier(root) ? this.a.declOf(root) : undefined;
    const made = this.init(d);
    if (made && root !== callee && ts.isCallExpression(skipOuter(made)) && this.ofBetterAuth(skipOuter(made) as ts.CallExpression)) return true;
    if (this.mine(d) && root === callee) {
      const f = d && ts.isFunctionDeclaration(d) ? d : made && isFnNode(skipOuter(made)) ? (skipOuter(made) as FnNode) : undefined;
      const steps = f?.body && ts.isBlock(f.body) ? f.body.statements : [];
      const ok = (x: ts.Expression | undefined) => !x || this.pure(x, given, depth + 1);
      return !!f?.body && f.parameters.every((q) => ok(q.initializer)) && (!ts.isBlock(f.body) ? ok(f.body) : steps.every((st) => (ts.isReturnStatement(st) ? ok(st.expression) : ts.isVariableStatement(st) && st.declarationList.declarations.every((v) => ok(v.initializer)))));
    }
    // A function it is given is run: only one written there, whose body is an expression like these.
    const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    const run = /^(map|filter|some|every|find|flatMap)$/.test(method) ? e.arguments[0] : /^(from|stringify|parse|replace|replaceAll)$/.test(method) ? e.arguments[1] : undefined;
    const f = run && skipOuter(run);
    if (f && !(ts.isArrowFunction(f) ? !ts.isBlock(f.body) && this.pure(f.body, new Set([...given, ...f.parameters]), depth + 1) : this.shape(f) === "primitive" || (/^(Boolean|String|Number)$/.test(f.getText()) && !this.mine(this.a.declOf(f))))) return false;
    if (!this.mine(d) && /^(Object\.(keys|values|entries|fromEntries)|JSON\.(stringify|parse)|Array\.(isArray|from|of)|String|Boolean|Number|parseInt|parseFloat|Number\.\w+|Math\.\w+|Date\.now|structuredClone|console\.\w+|crypto\.randomUUID|Symbol(\.for)?)$/.test(callee.getText())) return true;
    return ts.isPropertyAccessExpression(callee) && (this.reads(callee, given) || this.callOf(e)?.method === "Object.freeze");
  }
  /** A method of a string or of a list that reads it, by what the value is and not by its type. */
  private reads(callee: ts.PropertyAccessExpression, given: ReadonlySet<ts.Node>): boolean {
    if (!/^(split|trim|trimStart|trimEnd|toLowerCase|toUpperCase|startsWith|endsWith|includes|indexOf|slice|substring|replace|replaceAll|join|concat|at|padStart|padEnd|map|filter|some|every|find|flat|flatMap|toString|test)$/.test(callee.name.text)) return false;
    const on = skipOuter(callee.expression);
    if (ts.isCallExpression(on)) return ts.isPropertyAccessExpression(skipOuter(on.expression)) ? this.reads(skipOuter(on.expression) as ts.PropertyAccessExpression, given) : false;
    const shape = this.shape(on);
    return shape === "primitive" || shape === "list" || (!!shape && shape !== "flat" && ts.isArrayLiteralExpression(shape)) || on.kind === K.RegularExpressionLiteral || (ts.isIdentifier(on) && given.has(this.a.declOf(on)!));
  }
}

/** The text of code of the options for a message: what a string holds may be a secret, so it is left out. */
export function quiet(n: ts.Node, max = 60): string {
  const sf = n.getSourceFile();
  const start = n.getStart(sf);
  const cuts: Array<[number, number]> = [];
  const visit = (x: ts.Node): void => {
    const p = x.parent;
    const name = p && ((p as { name?: ts.Node }).name === x || (ts.isElementAccessExpression(p) && p.argumentExpression === x) || (ts.isBindingElement(p) && p.propertyName === x) || isTypeOnly(p));
    if (!name && (ts.isStringLiteralLike(x) || ts.isTemplateHead(x) || ts.isTemplateMiddle(x) || ts.isTemplateTail(x))) {
      const from = x.getStart(sf) + 1;
      const to = x.end - (ts.isTemplateHead(x) || ts.isTemplateMiddle(x) ? 2 : 1);
      if (to > from) cuts.push([from, to]);
    }
    ts.forEachChild(x, visit);
  };
  visit(n);
  let text = n.getText(sf);
  for (const [from, to] of cuts.sort((a, b) => b[0] - a[0])) text = `${text.slice(0, from - start)}…${text.slice(to - start)}`;
  const t = text.replace(/\s+/g, " ");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
