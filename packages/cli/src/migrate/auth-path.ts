// The way of Better Auth's options from where they are written to `betterAuth(...)`, and of the instance after it (#238).
// An option is carried to ember/auth.config.ts as it is written, so nothing else may have changed it: `disableSignUp` set
// by a helper, an alias, a loop or a wrapper would be lost without a word. Such code has too many forms to list, so this
// lists the ones that only read a value. Any other use of an option, of a part of it, of a plugin or of the instance is
// something the codemod did not read: a manual item, and a `todo()` that keeps the app from being deployed.

import ts from "typescript";
import { isFnNode, isTypeOnly, skipOuter, type Analysis, type FnNode } from "./analyze.ts";

/** Methods that change the array, the set or the map they are called on. */
const CHANGES = /^(push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear)$/;
/** Methods of arrays, sets, maps and strings that only read them; what they answer may be a part of it. */
const READS = /^(includes|indexOf|lastIndexOf|join|at|has|get|slice|concat|keys|values|entries|some|every|map|filter|find|findIndex|findLast|findLastIndex|flatMap|flat|forEach|reduce|reduceRight|toString|toSorted|toReversed)$/;
/** Those that take a value only to look for it. */
const LOOKS = /^(includes|indexOf|lastIndexOf|has)$/;
/** Functions of the language that keep nothing of what they are given, by name; then those whose answer has parts of it. */
const PLAIN_READS = /^(Object\.(keys|is|isFrozen)|JSON\.stringify|Array\.isArray|String|Boolean|Number|structuredClone|console\.\w+)$/;
const PASSES_ON = /^(Object\.(values|entries|freeze|fromEntries)|Array\.(from|of))$/;
/** Code that never changes the options it is given but by its own contract: Better Auth, and what is made for it. */
const AUTH_PACKAGE = /^(better-auth|@better-auth\/[^/]+|@convex-dev\/better-auth|@freecorps\/ember-auth)(\/|$)/;
const assigns = (k: ts.SyntaxKind) => k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment;
const COMPARES = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword]);

export interface PathHooks {
  /** The references to a declaration, in every file of the program that is the app's or its workspace's. */
  refs: (d: ts.Declaration, name: string) => ts.Identifier[];
  sources: () => readonly ts.SourceFile[];
  /** Whether `n` is in an options object, at a place ember/auth.config.ts takes from it. */
  inOptions: (n: ts.Node) => boolean;
  /** `betterAuth(...)` calls. */
  created: (call: ts.CallExpression) => boolean;
}
/**
 * A part of the options (`part`), a plugin made in code that is read and not carried (`plugin`), a value only the options'
 * callbacks use (`used`), or what `betterAuth()` returned.
 */
export type PathKind = "part" | "plugin" | "used" | "instance";
type Kind = PathKind;

/** Whether code is what changes a value, and not only something it was handed to. */
export const isChange = (n: ts.Node): boolean => !ts.isCallExpression(n) || (ts.isPropertyAccessExpression(n.expression) && CHANGES.test(n.expression.name.text)) || /^(Object|Reflect)\.(assign|define\w+|set\w*)$/.test(n.expression.getText());

export class OptionsPath {
  private readonly a: Analysis;
  private readonly on: PathHooks;
  private readonly memo = new Map<string, Map<ts.Node, ts.Node | undefined>>();
  private readonly whole = new Map<ts.SourceFile, ts.Node | undefined>();

  constructor(a: Analysis, on: PathHooks) {
    this.a = a;
    this.on = on;
  }

  /** The first use of what a constant holds that may change it. */
  change(d: ts.VariableDeclaration, kind: "part" | "plugin" | "used"): ts.Node | undefined {
    if (!this.isData(d.initializer)) return this.written(d);
    return this.names(d, kind);
  }
  /** What is done with the instance a `betterAuth(...)` call returned, when it is more than calling it. */
  instance(call: ts.CallExpression): ts.Node | undefined {
    return this.follow(call, "instance");
  }

  /** A value of the options' own kind: not a client or a mailer made by a class or by a package, or a function. */
  private isData(e: ts.Expression | undefined, depth = 0): boolean {
    if (!e || depth > 8) return true;
    const x = skipOuter(e);
    if (isFnNode(x)) return false;
    if (ts.isPropertyAccessExpression(x) && x.getText() === "process.env") return false;
    if (ts.isNewExpression(x)) return /^(Set|Map|Array|Object)$/.test(x.expression.getText());
    if (ts.isIdentifier(x)) {
      const init = this.a.constInit(x);
      return !init || this.isData(init, depth + 1);
    }
    if (!ts.isCallExpression(x)) return true;
    let root: ts.Expression = skipOuter(x.expression);
    const imp = this.a.importOf(root);
    if (imp) return imp.module.startsWith(".") || AUTH_PACKAGE.test(imp.module) || !!this.a.functionOf(root);
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = skipOuter(root.expression);
    return !(ts.isIdentifier(root) && this.a.importOf(root) && !this.a.importOf(root)!.module.startsWith("."));
  }

  /** The names a declaration gives what it holds, and every use of each. */
  private names(d: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement, kind: Kind): ts.Node | undefined {
    if (!ts.isIdentifier(d.name)) {
      for (const el of d.name.elements) {
        if (!ts.isBindingElement(el)) continue;
        // (`const { api } = auth`: its calls are what is asked of the instance.)
        const key = (el.propertyName ?? el.name).getText();
        const bad = kind === "instance" && /^(api|handler)$/.test(key) && ts.isIdentifier(el.name) ? this.called(el, el.name.text) : this.names(el, kind === "instance" ? "part" : kind);
        if (bad) return bad;
      }
      return undefined;
    }
    let memo = this.memo.get(kind);
    if (!memo) this.memo.set(kind, (memo = new Map()));
    if (memo.has(d)) return memo.get(d);
    memo.set(d, undefined);
    if (ts.isVariableDeclaration(d) && kind !== "instance") {
      const st = d.parent.parent;
      const open = ts.isVariableStatement(st) && ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) && !this.isFixed(d.name) ? this.takenWhole(d.getSourceFile()) : undefined;
      if (open) memo.set(d, open);
      if (open) return open;
    }
    for (const id of this.on.refs(d, d.name.text)) {
      const x = ts.isPropertyAccessExpression(id.parent) && id.parent.name === id ? id.parent : id;
      const bad = ts.isShorthandPropertyAssignment(id.parent) ? this.value(id.parent, kind) : this.follow(x, kind);
      if (!bad) continue;
      memo.set(d, bad);
      return bad;
    }
    return undefined;
  }
  /** `api` or `handler` taken from the instance: any use of it but a call. */
  private called(d: ts.BindingElement, name: string): ts.Node | undefined {
    return this.on.refs(d, name).find((id) => {
      let n: ts.Node = id;
      while (ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n) n = n.parent;
      return !(ts.isCallExpression(n.parent) && n.parent.expression === n);
    })?.parent;
  }
  /** The first place that takes a module whole, where what is done with its exports is not seen. */
  private takenWhole(sf: ts.SourceFile): ts.Node | undefined {
    if (this.whole.has(sf)) return this.whole.get(sf);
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
        if (ts.isIdentifier(n) && spaces.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && (n.parent.expression === n || n.parent.name === n)) && this.a.symbolOf(n)?.declarations?.some(ts.isNamespaceImport)) out = n.parent;
        if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText() === "require") && names(n.arguments[0])) out = n;
        ts.forEachChild(n, visit);
      };
      visit(f);
    }
    this.whole.set(sf, out);
    return out;
  }

  /** What becomes of a value where it is used: the code that may change it, or undefined when it is only read. */
  private follow(e: ts.Expression, kind: Kind): ts.Node | undefined {
    let x: ts.Node = e;
    while (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isNonNullExpression(x.parent) || ts.isSatisfiesExpression(x.parent) || ts.isTypeAssertionExpression(x.parent) || ts.isAwaitExpression(x.parent)) x = x.parent;
    const p = x.parent;
    const write = this.writes(x);
    if (write) return write;
    if (ts.isTypeQueryNode(p) || isTypeOnly(p) || (kind !== "instance" && this.isFixed(x as ts.Expression))) return undefined;
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x) return this.member(p, kind);
    if (ts.isCallExpression(p) && p.expression === x) return p; // (a value that is called has its own `this`)
    if (ts.isCallExpression(p) || ts.isNewExpression(p)) return this.given(p, x as ts.Expression, kind);
    if (ts.isForOfStatement(p) && p.expression === x) return this.elements(x as ts.Expression) ? undefined : ts.isVariableDeclarationList(p.initializer) ? this.names(p.initializer.declarations[0]!, kind) : p;
    return this.value(x, kind);
  }
  /** The same for a value in a place that keeps it: a literal, a constant, what a function returns. */
  private value(x: ts.Node, kind: Kind): ts.Node | undefined {
    const p = x.parent;
    // In the options themselves: what the place does is carried with it.
    if (this.carried(x, kind)) return undefined;
    if (ts.isShorthandPropertyAssignment(x) || ts.isPropertyAssignment(x) || ts.isSpreadAssignment(x)) return kind === "instance" ? x : this.follow(p as ts.Expression, kind);
    if ((ts.isPropertyAssignment(p) && p.initializer === x) || ts.isSpreadAssignment(p)) return this.value(p, kind);
    if (ts.isArrayLiteralExpression(p) || ts.isSpreadElement(p)) return kind === "instance" ? p : this.follow(p as ts.Expression, kind);
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p) || ts.isTypeOfExpression(p) || ts.isTemplateSpan(p) || ts.isExportAssignment(p) || ts.isForInStatement(p)) return undefined;
    if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isPrefixUnaryExpression(p)) return undefined;
    if (ts.isConditionalExpression(p)) return p.condition === x ? undefined : this.follow(p, kind);
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (COMPARES.has(op) || (op === ts.SyntaxKind.CommaToken && p.left === x)) return undefined;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.CommaToken) return this.follow(p, kind);
      return p;
    }
    if (ts.isVariableDeclaration(p) && p.initializer === x) return ts.isVariableDeclarationList(p.parent) && p.parent.flags & ts.NodeFlags.Const ? this.names(p, kind) : p;
    if (ts.isReturnStatement(p)) {
      let fn: ts.Node = p;
      while (!isFnNode(fn) && fn.parent) fn = fn.parent;
      return isFnNode(fn) ? this.answered(fn, kind) : p;
    }
    if (isFnNode(p) && p.body === x) return this.answered(p, kind);
    return p;
  }
  /** Whether a place is in the options, whose text is carried. (Of a plugin's own code, only the list itself is.) */
  private carried(x: ts.Node, kind: Kind): boolean {
    if (kind === "instance" || !this.on.inOptions(x)) return false;
    if (kind !== "plugin") return true;
    for (let p = x.parent; p && this.on.inOptions(p); p = p.parent) if (isFnNode(p)) return false;
    return true;
  }
  /** What a function returns: the value goes to each place that calls it. */
  private answered(fn: FnNode, kind: Kind): ts.Node | undefined {
    if (kind !== "plugin" && this.carried(fn, kind)) return undefined;
    let x: ts.Node = fn;
    while (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isSatisfiesExpression(x.parent)) x = x.parent;
    const p = x.parent;
    if (ts.isCallExpression(p) && p.expression === x) return this.follow(p, kind);
    if (ts.isCallExpression(p)) return ts.isPropertyAccessExpression(p.expression) && READS.test(p.expression.name.text) ? this.follow(p, kind) : p;
    const d = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) ? p : undefined;
    if (!d) return ts.isExportAssignment(p) ? undefined : fn;
    let memo = this.memo.get(`${kind} of`);
    if (!memo) this.memo.set(`${kind} of`, (memo = new Map()));
    if (memo.has(d)) return memo.get(d);
    memo.set(d, undefined);
    for (const id of this.on.refs(d, d.name ? (d.name as ts.Identifier).text : "default")) {
      let y: ts.Node = ts.isPropertyAccessExpression(id.parent) && id.parent.name === id ? id.parent : id;
      while (ts.isParenthesizedExpression(y.parent) || ts.isAsExpression(y.parent)) y = y.parent;
      // (Named and not called, `registerRoutes(http, createAuth)`, it is what is done with the function that counts.)
      const bad = ts.isCallExpression(y.parent) && y.parent.expression === y ? this.follow(y.parent, kind) : undefined;
      if (!bad) continue;
      memo.set(d, bad);
      return bad;
    }
    return undefined;
  }

  /** `x.name`: a part of it, or a method called on it. */
  private member(p: ts.PropertyAccessExpression | ts.ElementAccessExpression, kind: Kind): ts.Node | undefined {
    const name = ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : undefined;
    if (kind === "instance") {
      if (name !== "api" && name !== "handler" && !name?.startsWith("$ERROR")) return this.follow(p, "part");
      const write = this.writes(p);
      if (write) return write;
      let n: ts.Node = p;
      while (ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n) n = n.parent;
      if (this.writes(n)) return this.writes(n);
      return (ts.isCallExpression(n.parent) && n.parent.expression === n) || ts.isExpressionStatement(n.parent) || ts.isVoidExpression(n.parent) || name.startsWith("$") ? undefined : n.parent;
    }
    const call = ts.isCallExpression(p.parent) && p.parent.expression === p ? p.parent : undefined;
    if (!call) return this.follow(p, kind);
    const on = skipOuter(p.expression);
    if (name === undefined || !READS.test(name) || !this.isList(on)) return name === "newRole" ? undefined : call;
    if (this.elements(on)) return undefined;
    const fn = call.arguments[0] && skipOuter(call.arguments[0]);
    if (fn && isFnNode(fn)) {
      if (fn.parameters.length > 2) return call;
      for (const q of fn.parameters.slice(0, 2)) {
        const bad = this.names(q, kind);
        if (bad) return bad;
      }
    } else if (fn && call.arguments.some((y) => this.a.checker.getTypeAtLocation(y).getCallSignatures().length)) return call;
    return this.follow(call, kind);
  }
  /** `f(x)`, `new C(x)`. */
  private given(call: ts.CallExpression | ts.NewExpression, x: ts.Expression, kind: Kind): ts.Node | undefined {
    if (kind !== "plugin" && this.carried(call, kind)) return undefined;
    if (ts.isCallExpression(call) && this.on.created(call)) return undefined;
    const callee = skipOuter(call.expression);
    if (AUTH_PACKAGE.test(this.a.importOf(callee)?.module ?? "")) return kind === "instance" ? undefined : this.follow(call, kind);
    if (kind === "instance") return call;
    const name = callee.getText();
    let root: ts.Expression = callee;
    while (ts.isPropertyAccessExpression(root)) root = skipOuter(root.expression);
    const own = ts.isIdentifier(root) && this.a.symbolOf(root)?.declarations?.some((d) => !d.getSourceFile().isDeclarationFile);
    if (!own && PLAIN_READS.test(name)) return undefined;
    if (!own && PASSES_ON.test(name)) return this.elements(x) ? undefined : this.follow(call, kind);
    if (ts.isNewExpression(call)) return !own && /^(Set|Map|WeakSet)$/.test(name) ? (this.elements(x) ? undefined : this.follow(call, kind)) : call;
    if (ts.isPropertyAccessExpression(callee) && this.isList(callee.expression)) {
      if (LOOKS.test(callee.name.text)) return undefined;
      if (callee.name.text === "concat") return this.follow(call, kind);
    }
    // What only a callback of the options uses may go to a function of the app that only reads it.
    if (kind !== "used" || call.arguments.some(ts.isSpreadElement)) return call;
    const f = this.a.functionOf(callee);
    const q = f?.parameters[call.arguments.findIndex((y) => skipOuter(y) === skipOuter(x))];
    return q && !q.dotDotDotToken && !f!.parameters.some((r) => ts.isIdentifier(r.name) && r.name.text === "this") ? this.names(q, kind) && call : call;
  }

  /** `x = …`, `x.y = …`, `delete x.y`, `x.y++`, `[x.y] = …`. */
  private writes(x: ts.Node): ts.Node | undefined {
    const p = x.parent;
    if (ts.isBinaryExpression(p) && p.left === x && assigns(p.operatorToken.kind)) return p;
    if (ts.isDeleteExpression(p) || ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken))) return p;
    if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === x) return p;
    // The target of a destructuring assignment.
    let n: ts.Node = x;
    while (ts.isArrayLiteralExpression(n.parent) || ts.isSpreadElement(n.parent) || ts.isObjectLiteralExpression(n.parent) || ts.isSpreadAssignment(n.parent) || ts.isParenthesizedExpression(n.parent) || ((ts.isPropertyAssignment(n.parent) || ts.isShorthandPropertyAssignment(n.parent)) && n.parent.name !== n)) n = n.parent;
    return n !== x && ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? n.parent : undefined;
  }
  /** A client, a mailer, a function: what is written through its name, or handed to a call made for its effect. */
  private written(d: ts.VariableDeclaration): ts.Node | undefined {
    if (!ts.isIdentifier(d.name)) return undefined;
    for (const id of this.on.refs(d, d.name.text)) {
      let n: ts.Node = id;
      while (((ts.isPropertyAccessExpression(n.parent) || ts.isElementAccessExpression(n.parent)) && n.parent.expression === n) || ts.isParenthesizedExpression(n.parent) || ts.isNonNullExpression(n.parent) || ts.isAsExpression(n.parent)) n = n.parent;
      const write = this.writes(n);
      if (write) return write;
      const p = n.parent;
      if (!ts.isCallExpression(p)) continue;
      if (p.expression === n && n !== id && ts.isPropertyAccessExpression(n) && CHANGES.test(n.name.text)) return p;
      if (p.expression !== n && (ts.isExpressionStatement(p.parent) || /^(Object|Reflect)\.(assign|define\w+|set\w*)$/.test(p.expression.getText()))) return p;
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------------------------------- types

  /** A value nothing can change: a string, a number, a function. */
  private isFixed(e: ts.Expression): boolean {
    const c = this.a.checker;
    const t = c.getTypeAtLocation(e);
    return (t.isUnion() ? t.types : [t]).every((x) => isPrimitive(x) || (x.getCallSignatures().length > 0 && !x.getProperties().length));
  }
  private isList(e: ts.Expression): boolean {
    const c = this.a.checker;
    const t = c.getTypeAtLocation(e);
    return (t.isUnion() ? t.types : [t]).every((x) => isPrimitive(x) || c.isArrayType(x) || c.isTupleType(x) || /^(Readonly)?(Array|Set|Map)$/.test(x.symbol?.name ?? ""));
  }
  /** Whether what an array, a set or a map holds cannot be changed. */
  private elements(e: ts.Expression): boolean {
    const c = this.a.checker;
    const t = c.getTypeAtLocation(e);
    return this.isList(e) && (t.isUnion() ? t.types : [t]).every((x) => isPrimitive(x) || c.getTypeArguments(x as ts.TypeReference).every((y) => (y.isUnion() ? y.types : [y]).every(isPrimitive)));
  }

  // -------------------------------------------------------------------------------------------------- effects

  /** Whether an expression does nothing but give a value: it calls only what is known to do nothing else. */
  effectFree(e: ts.Expression, depth = 0): boolean {
    let ok = depth < 8;
    const visit = (n: ts.Node): void => {
      if (!ok || isFnNode(n) || isTypeOnly(n)) return;
      if (ts.isAwaitExpression(n) || ts.isDeleteExpression(n) || ts.isYieldExpression(n) || ts.isTaggedTemplateExpression(n) || (ts.isBinaryExpression(n) && assigns(n.operatorToken.kind)) || ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken))) ok = false;
      else if (ts.isNewExpression(n)) ok = /^(Set|Map|URL|Date|Headers|URLSearchParams|RegExp)$/.test(n.expression.getText());
      else if (ts.isCallExpression(n)) ok = this.freeCall(n, depth);
      if (ok) ts.forEachChild(n, visit);
    };
    visit(e);
    return ok;
  }
  private freeCall(n: ts.CallExpression, depth: number): boolean {
    const callee = skipOuter(n.expression);
    const f = this.a.functionOf(callee);
    if (f?.body) {
      const steps = ts.isBlock(f.body) ? f.body.statements : undefined;
      const free = (x: ts.Expression | undefined) => !x || this.effectFree(x, depth + 1);
      if (f.parameters.some((q) => !free(q.initializer))) return false;
      return !steps ? free(f.body as ts.Expression) : steps.every((st) => (ts.isReturnStatement(st) ? free(st.expression) : ts.isVariableStatement(st) && st.declarationList.declarations.every((d) => free(d.initializer))));
    }
    if (AUTH_PACKAGE.test(this.a.importOf(callee)?.module ?? "")) return true;
    if (PLAIN_READS.test(callee.getText()) || PASSES_ON.test(callee.getText())) return true;
    if (!ts.isPropertyAccessExpression(callee)) return false;
    const on = skipOuter(callee.expression);
    if (this.isList(on)) return !CHANGES.test(callee.name.text) || isPrimitive(this.a.checker.getTypeAtLocation(on));
    return /^(Math|JSON|URL)\./.test(callee.getText());
  }
}

export function isPrimitive(t: ts.Type): boolean {
  const F = ts.TypeFlags;
  return t.isUnion() ? t.types.every(isPrimitive) : !!(t.flags & (F.StringLike | F.NumberLike | F.BooleanLike | F.BigIntLike | F.ESSymbolLike | F.EnumLike | F.Undefined | F.Null | F.Void | F.Never));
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
