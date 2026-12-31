// A function without a `ctx` that cannot fail (`ember migrate convex`): one that hashes a text, or works on texts, and ends whatever
// it is given. Where an action has its Promise in a `Promise.all`, its value there changes nothing: `Promise.all` takes values, and no
// error comes sooner than it did, which would keep the calls after it from being started. (`hmacSha256` fails on an empty key.)
//
// "Its value" is also what `steady` says: what it reads after its first wait, when something else may have run, is nothing that may
// have changed since.
//
// It is a list of what is known to end with a value, of what the types say (a text, a number, bytes, a list of these); a type that
// does not say the truth is not looked for. All else may fail.
import ts from "typescript";
import { type Analysis, type FnNode, forEachDirect, isAsync, isFnNode, outerOf, skipOuter, writeOf } from "./analyze.ts";

const K = ts.SyntaxKind;
const set = (names: string): ReadonlySet<string> => new Set(names.split(" "));
/** Methods that end with a value on what they are of, given what `args` allows. */
const OF_TEXT = set("at charAt charCodeAt codePointAt concat endsWith includes indexOf lastIndexOf padEnd padStart replace slice split startsWith substring toLowerCase toString toUpperCase trim trimEnd trimStart");
const FORMS = set("NFC NFD NFKC NFKD");
/** `8` of `padStart(8, "0")`: the text that `padStart(1e10, "x")` would make is too long, and it fails. */
const isWidth = (e: ts.Expression): boolean => ((x) => ts.isNumericLiteral(x) && +x.text <= 10_000)(skipOuter(e));
const OF_LIST = set("at concat every filter flat flatMap forEach includes indexOf join map reverse slice some sort subarray toString");
const OF_MATH = set("abs ceil floor max min round sign trunc");
const OPERATORS = new Set([K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken, K.LessThanToken, K.LessThanEqualsToken, K.GreaterThanToken, K.GreaterThanEqualsToken, K.AmpersandToken, K.BarToken, K.CaretToken, K.LessThanLessThanToken, K.GreaterThanGreaterThanToken, K.GreaterThanGreaterThanGreaterThanToken]);
const ANY_VALUE = new Set([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken]);
const TEXT = ts.TypeFlags.StringLike;
const NUMBER = ts.TypeFlags.NumberLike;
const PLAIN = TEXT | NUMBER | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined;

/** When something is read: at the call, in a function that is called after a wait, or after a wait of its own. */
type When = false | "called" | "waited";

export class Total {
  private readonly known = new Map<FnNode, boolean>();
  private readonly reasons = new Map<FnNode, ts.Node>();
  /** The first thing, and the innermost, that is not known to end with a value, in the function that is looked at. */
  private failed: ts.Node | undefined;
  private readonly a: Analysis;
  constructor(a: Analysis) {
    this.a = a;
  }

  /** Whether a call of `f` ends with a value, or its Promise does. */
  is(f: FnNode): boolean {
    const hit = this.known.get(f);
    if (hit !== undefined) return hit;
    this.known.set(f, false); // (one that calls itself may not end)
    const { body } = f;
    const [outer, kept] = [this.failed, this.keeping];
    this.failed = undefined;
    this.keeping = false;
    const own = !!body && !(f as ts.FunctionDeclaration).asteriskToken && f.parameters.every((p) => ts.isIdentifier(p.name) && !p.dotDotDotToken && (!p.initializer || this.value(p.initializer)));
    const out = own && (ts.isBlock(body) ? this.steps(body) : this.value(body));
    this.known.set(f, out);
    if (!out) this.reasons.set(f, this.failed ?? f);
    this.failed = outer;
    this.keeping = kept;
    return out;
  }
  private readonly said = new Map<FnNode, boolean>();
  /**
   * `is`, of a function whose types are what its values are: there is no cast in it, no `x!` and nothing of the type `any`, and what
   * it has from outside is a text, a number or a `RegExp` that is written there. Whoever calls it says that of what it is given.
   */
  isPlainly(f: FnNode): boolean {
    const hit = this.said.get(f);
    if (hit !== undefined) return hit;
    this.said.set(f, false); // (one that calls itself)
    const look = (n: ts.Node): boolean => this.claimsNothing(n, (x) => x === f.name || this.isOwnOrSaid(x, f));
    const out = this.is(f) && f.parameters.every(look) && look(f.body!);
    this.said.set(f, out);
    return out;
  }
  /** `ids.map((id) => ({ id }))`, `title.trim()`: the same of a call that stands in a function. `isSaid` tells it of a name from outside of `e`. */
  isPlainCall(e: ts.CallExpression, isSaid: (x: ts.Identifier) => boolean): boolean {
    const [outer, kept] = [this.failed, this.keeping];
    this.keeping = false;
    const out = this.value(e) && this.claimsNothing(e, (x) => this.isOwnOrSaid(x, e) || isSaid(x));
    this.failed = outer;
    this.keeping = kept;
    return out;
  }
  private claimsNothing(n: ts.Node, isSaid: (x: ts.Identifier) => boolean): boolean {
    if (ts.isTypeNode(n)) return true;
    if (ts.isNonNullExpression(n) || (ts.isVariableDeclaration(n) && n.exclamationToken) || ts.isTypeAssertionExpression(n) || (ts.isAsExpression(n) && !ts.isConstTypeReference(n.type))) return false;
    if (ts.isExpression(n) && this.a.checker.getTypeAtLocation(n).flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
    if (ts.isPropertyAccessExpression(n)) return this.claimsNothing(n.expression, isSaid);
    if (ts.isIdentifier(n)) return isSaid(n);
    return !ts.forEachChild(n, (x) => !this.claimsNothing(x, isSaid));
  }
  /** Whether what `x`, in `f`, names is of `f`, of the language, a function such as it, or a `const` of a literal. */
  private isOwnOrSaid(x: ts.Identifier, f: ts.Node): boolean {
    const d = this.a.declOf(x);
    if (!d || !this.a.inProject(d) || isIn(d, f)) return true;
    const g = this.a.functionOf(x);
    if (g) return this.isPlainly(g);
    const e = this.a.constInit(x);
    return !!e && (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e) || ts.isRegularExpressionLiteral(e));
  }
  /** Whether maps, sets and what is on a ctx are looked at: in the statement that is asked for, and in no function that it calls. */
  private keeping = false;
  /**
   * Whether a statement cannot fail: `if (!all) { all = new Map(); memos.set(ctx.db, all); }`. It says nothing of who else may see
   * what it puts there (which `is` does not accept).
   */
  ends(n: ts.Statement): boolean {
    const [outer, kept] = [this.failed, this.keeping];
    this.keeping = true;
    const out = this.steps(n);
    this.failed = outer;
    this.keeping = kept;
    return out;
  }
  /**
   * `kinds.has("loan")`, `memos.set(ctx.db, all)`, of a `Map`, a `Set` or a `WeakMap` of the library that is there by its type: made
   * where its `const` is, or in an app where nothing else has a method of that name. A `WeakMap` takes nothing but an object for a key.
   */
  isOfSets(x: ts.CallExpression): boolean {
    const callee = x.expression;
    if (x.questionDotToken || !ts.isPropertyAccessExpression(callee) || callee.questionDotToken || x.arguments.some(ts.isSpreadElement)) return false;
    const on = ts.isParenthesizedExpression(callee.expression) ? callee.expression.expression : callee.expression;
    const method = callee.name.text;
    if (!/^(has|get|set|add)$/.test(method) || (!ts.isIdentifier(on) && !ts.isPropertyAccessExpression(on))) return false;
    const { checker, program } = this.a;
    const t = checker.getTypeAtLocation(on);
    const names = (t.isUnion() ? t.types : [t]).map((p) => (p.symbol?.declarations?.some((d) => program.isSourceFileDefaultLibrary(d.getSourceFile())) ? p.symbol.name : ""));
    if (!names.every((name) => /^(Readonly)?(Set|Map)$|^WeakMap$/.test(name)) || !t.getProperty(method)) return false;
    const init = ts.isIdentifier(on) ? this.a.constInit(on) : undefined;
    if (!(init && this.isNewSet(skipOuter(init))) && this.a.callers.records.membersOf(method).length) return false;
    return method !== "set" || !names.includes("WeakMap") || (!!x.arguments[0] && this.isObject(x.arguments[0]));
  }
  /** `new Map()`, `new Set()`, `new WeakMap()`: with nothing to go over. */
  private isNewSet(x: ts.Expression): boolean {
    return ts.isNewExpression(x) && !x.arguments?.length && ts.isIdentifier(x.expression) && /^(Map|Set|WeakMap)$/.test(x.expression.text) && !this.isMine(x.expression);
  }
  private isObject(e: ts.Expression): boolean {
    if (this.a.ctxPath(e)) return true;
    const t = this.a.checker.getTypeAtLocation(e);
    return (t.isUnion() ? t.types : [t]).every((p) => !!(p.flags & (ts.TypeFlags.Object | ts.TypeFlags.NonPrimitive)));
  }
  /** What of `f`, or of a function that it calls, may fail. */
  why(f: FnNode): ts.Node | undefined {
    return this.is(f) ? undefined : (this.reasons.get(f) ?? f);
  }

  // ------------------------------------------------------------------------------------- what else may change

  private readonly hashing = new Map<FnNode, boolean>();
  /** Whether `f` hashes, or a function that it calls does. */
  hashes(f: FnNode): boolean {
    const hit = this.hashing.get(f);
    if (hit !== undefined) return hit;
    this.hashing.set(f, false);
    const look = (n: ts.Node): boolean => {
      const g = ts.isCallExpression(n) ? this.a.functionOf(skipOuter(n.expression)) : undefined;
      return (ts.isCallExpression(n) && !!this.a.subtleMethod(n)) || (!!g && this.hashes(g)) || !!ts.forEachChild(n, look);
    };
    const out = look(f);
    this.hashing.set(f, out);
    return out;
  }
  private readonly read = new Map<FnNode, Map<boolean, ts.Node | undefined>>();
  /**
   * What `f`, which cannot fail (`is`), reads when something else may have changed it: after its first `await`, or anywhere if it is
   * called after one (`isLate`; what it is given then is asked of who gives it). Until then nothing else runs, in Convex too. A text
   * or a number that has one value is no such thing, nor is what it made itself of these.
   */
  unsteady(f: FnNode, isLate = false): ts.Node | undefined {
    const of = this.read.get(f) ?? new Map<boolean, ts.Node | undefined>();
    this.read.set(f, of);
    if (of.has(isLate)) return of.get(isLate);
    of.set(isLate, undefined);
    const waits: ts.Node[] = [];
    forEachDirect(f, (n) => void (ts.isAwaitExpression(n) && waits.push(n)));
    const loops = (n: ts.Node): boolean => n !== f && ((ts.isForOfStatement(n) && waits.some((w) => isIn(w, n))) || loops(n.parent));
    const after = (n: ts.Node): When => (waits.some((w) => w.end <= n.pos) || loops(n) ? "waited" : isLate && "called");
    const look = (n: ts.Node, late: When): ts.Node | undefined => {
      if (ts.isTypeNode(n)) return undefined;
      if (isFnNode(n) && n !== f) {
        const p = outerOf(n).parent;
        // (One that has a name is asked where it is called.)
        if (ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(n)) return undefined;
        if (late !== "waited") late = ts.isCallExpression(p) ? after(n) : waits.length ? "waited" : late;
      }
      if (ts.isPropertyAccessExpression(n)) return look(n.expression, late);
      if (ts.isPropertyAssignment(n)) return look(n.initializer, late);
      if (ts.isIdentifier(n)) return this.changes(n, f, late === "waited" ? late : after(n) || late);
      return ts.forEachChild(n, (x) => (isDeclName(x) ? undefined : look(x, late)));
    };
    const out = look(f, isLate && "called");
    of.set(isLate, out);
    return out;
  }
  /** `x`, in `f`, if it may give something else than when `f` was called. */
  private changes(x: ts.Identifier, f: FnNode, late: When): ts.Node | undefined {
    const g = this.a.functionOf(x);
    if (g) return this.unsteady(g, !!late);
    const d = this.a.declOf(x);
    if (!late || !d || !this.a.inProject(d)) return undefined;
    if (!(ts.isVariableDeclaration(d) || ts.isParameter(d)) || !ts.isIdentifier(d.name)) return x;
    const isConst = ts.isVariableDeclaration(d) && !!(d.parent.flags & ts.NodeFlags.Const);
    if (this.isOf(x, PLAIN)) return isConst || isIn(d, f) || (ts.isParameter(d) && !this.a.reassigned(d)) ? undefined : x;
    if (ts.isParameter(d) && isIn(d, f) && late === "called") return undefined;
    if (isConst && d.initializer && this.isEncoder(d.initializer)) return undefined;
    if (!ts.isVariableDeclaration(d) || !isIn(d, f) || !d.initializer) return x;
    const made = [d.initializer, ...this.a.refsOf(d).map(writeOf)].every((e) => !e || (e !== "other" && this.isMade(e, f, late)));
    return made ? undefined : x;
  }
  private readonly making = new Set<ts.Node>();
  /** Whether nothing else has what `e` gives, nor anything in it: it is made there, of texts, of numbers and of what `f` made. */
  private isMade(e: ts.Expression, f: FnNode, late: When): boolean {
    if (this.making.has(e)) return true; // (`d = d.slice(1)`)
    this.making.add(e);
    const look = (n: ts.Node): boolean => {
      if (ts.isTypeNode(n) || (ts.isExpression(n) && this.isOf(n, PLAIN))) return true;
      if (ts.isPropertyAccessExpression(n)) return look(n.expression);
      if (ts.isPropertyAssignment(n)) return look(n.initializer);
      return ts.isIdentifier(n) ? !this.changes(n, f, late) : !ts.forEachChild(n, (x) => !isDeclName(x) && !look(x));
    };
    const out = look(e);
    this.making.delete(e);
    return out;
  }
  private isEncoder(e: ts.Expression): boolean {
    const x = skipOuter(e);
    return ts.isNewExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === "TextEncoder" && !this.isMine(x.expression);
  }

  // --------------------------------------------------------------------------------------------- what may fail

  private steps(n: ts.Statement): boolean {
    const out = this.isStep(n);
    if (!out) this.failed ??= n;
    return out;
  }
  private value(e: ts.Expression): boolean {
    const out = this.isValue(e);
    if (!out) this.failed ??= skipOuter(e);
    return out;
  }
  private isStep(n: ts.Statement): boolean {
    if (ts.isBlock(n)) return n.statements.every((s) => this.steps(s));
    if (ts.isReturnStatement(n)) return !n.expression || this.value(n.expression);
    if (ts.isVariableStatement(n)) return this.names(n.declarationList);
    if (ts.isIfStatement(n)) return this.value(n.expression) && this.steps(n.thenStatement) && (!n.elseStatement || this.steps(n.elseStatement));
    // (`for (const byte of bytes) out += byte.toString(16)`)
    if (ts.isForOfStatement(n)) return !n.awaitModifier && ts.isVariableDeclarationList(n.initializer) && this.names(n.initializer) && this.isList(n.expression) && this.value(n.expression) && this.steps(n.statement);
    if (!ts.isExpressionStatement(n)) return ts.isEmptyStatement(n) || ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n);
    const x = skipOuter(n.expression);
    const isKept = ts.isBinaryExpression(x) && (x.operatorToken.kind === K.EqualsToken || x.operatorToken.kind === K.PlusEqualsToken) && ts.isIdentifier(skipOuter(x.left)) && ts.isVariableDeclaration(this.a.declOf(skipOuter(x.left)) ?? x);
    return isKept ? this.value(x.right) && (x.operatorToken.kind === K.EqualsToken || (this.isOf(x.left, PLAIN) && this.isOf(x.right, PLAIN))) && this.isOwn(skipOuter(x.left) as ts.Identifier) : this.value(x);
  }
  private names(l: ts.VariableDeclarationList): boolean {
    return l.declarations.every((d) => ts.isIdentifier(d.name) && (!d.initializer || this.value(d.initializer)));
  }
  /** A `let` of the function that writes to it. */
  private isOwn(x: ts.Identifier): boolean {
    const d = this.a.declOf(x);
    const home = (n: ts.Node | undefined): ts.Node | undefined => (!n || isFnNode(n) ? n : home(n.parent));
    return !!d && ts.isVariableDeclarationList(d.parent) && !(d.parent.flags & ts.NodeFlags.Const) && !!home(d) && home(d) === home(x);
  }

  private isValue(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) || x.kind === K.TrueKeyword || x.kind === K.FalseKeyword || x.kind === K.NullKeyword || ts.isRegularExpressionLiteral(x) || isFnNode(x)) return true;
    if (ts.isIdentifier(x)) return this.name(x);
    if (ts.isTemplateExpression(x)) return x.templateSpans.every((s) => this.isOf(s.expression, PLAIN) && this.value(s.expression));
    if (ts.isAwaitExpression(x)) return this.value(x.expression);
    if (ts.isConditionalExpression(x)) return [x.condition, x.whenTrue, x.whenFalse].every((y) => this.value(y));
    if (ts.isPrefixUnaryExpression(x)) return x.operator === K.ExclamationToken || (x.operator === K.MinusToken && this.isOf(x.operand, NUMBER)) ? this.value(x.operand) : false;
    if (ts.isBinaryExpression(x)) return (ANY_VALUE.has(x.operatorToken.kind) || (OPERATORS.has(x.operatorToken.kind) && this.isOf(x.left, PLAIN) && this.isOf(x.right, PLAIN))) && this.value(x.left) && this.value(x.right);
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => (ts.isSpreadElement(y) ? this.isList(y.expression) && this.value(y.expression) : ts.isOmittedExpression(y) || this.value(y)));
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => (ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) ? this.value(p.initializer) : ts.isShorthandPropertyAssignment(p) && this.name(p.name)));
    if (ts.isPropertyAccessExpression(x)) return this.member(x);
    if (ts.isNewExpression(x)) return this.made(x);
    return ts.isCallExpression(x) && this.call(x);
  }
  /** A name that has its value by then: a parameter, or a `const` that is written above, or in the module, or a part of one of these. */
  private name(x: ts.Identifier): boolean {
    if (x.text === "undefined") return true;
    let d: ts.Node | undefined = this.a.declOf(x);
    while (d && ts.isBindingElement(d)) d = d.parent.parent;
    if (!d) return false;
    if (ts.isParameter(d) || ts.isImportSpecifier(d)) return true;
    return ts.isVariableDeclaration(d) && (!d.initializer || d.getSourceFile() !== x.getSourceFile() || d.end <= x.pos || ts.isSourceFile(d.parent.parent.parent));
  }
  /** `text.length`, `loan.book` of an object that is there, whose type declares a property and no accessor. */
  private member(x: ts.PropertyAccessExpression): boolean {
    if (this.keeping && this.a.ctxPath(x)) return true;
    const { checker } = this.a;
    const of = checker.getTypeAtLocation(x.expression);
    if (!this.value(x.expression) || of.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
    if ((of.isUnion() ? of.types : [of]).some((t) => t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) && !x.questionDotToken) return false;
    if (x.name.text === "length") return this.isOf(x.expression, TEXT) || this.isList(x.expression);
    const ds = checker.getSymbolAtLocation(x.name)?.declarations;
    return !!ds?.length && ds.every((d) => (ts.isPropertySignature(d) || ts.isPropertyAssignment(d) || ts.isShorthandPropertyAssignment(d)) && !this.a.program.isSourceFileDefaultLibrary(d.getSourceFile()));
  }
  private made(x: ts.NewExpression): boolean {
    const args = x.arguments ?? [];
    if (this.keeping && this.isNewSet(x)) return true;
    if (!ts.isIdentifier(x.expression) || this.isMine(x.expression)) return false;
    if (x.expression.text === "TextEncoder") return !args.length;
    return x.expression.text === "Uint8Array" && args.length === 1 && (this.isNamed(args[0]!, "ArrayBuffer") || this.isNamed(args[0]!, "Uint8Array")) && this.value(args[0]!);
  }
  private call(x: ts.CallExpression): boolean {
    const args = x.arguments;
    if (x.questionDotToken) return false;
    if (this.a.subtleMethod(x)) return this.a.cryptoPlan(x)?.fn === "sha256" && this.value(args[1]!);
    const all = args.every((y) => !ts.isSpreadElement(y) && this.value(y));
    const f = this.a.functionOf(skipOuter(x.expression));
    if (f) {
      const isOk = this.is(f);
      if (all && !isOk) this.failed ??= this.reasons.get(f);
      return all && isOk;
    }
    const callee = skipOuter(x.expression);
    if (ts.isIdentifier(callee)) return !this.isMine(callee) && all && args.length === 1 && ((/^(String|Number|Boolean)$/.test(callee.text) && this.isOf(args[0]!, PLAIN)) || (callee.text === "btoa" && this.isBinary(args[0]!)));
    if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken) return false;
    const on = skipOuter(callee.expression);
    if (this.keeping && this.isOfSets(x)) return all && this.value(on);
    const method = callee.name.text;
    if (ts.isIdentifier(on) && !this.isMine(on)) {
      if (on.text === "Math" && OF_MATH.has(method)) return all && args.every((y) => this.isOf(y, PLAIN));
      if (on.text === "Array" && method === "from") return all && !!args[0] && this.isList(args[0]) && this.runs(args[1]) && args.length <= 2;
      if (on.text === "Buffer" && method === "from") return all && args.length === 1 && ["ArrayBuffer", "Uint8Array", "Buffer"].some((n) => this.isNamed(args[0]!, n));
      if (on.text === "JSON" && method === "stringify") return all && args.length === 1 && this.isData(this.a.checker.getTypeAtLocation(args[0]!));
      if (on.text === "String" && method === "fromCharCode") return this.isDigest(x) || (all && args.every((y) => this.isOf(y, PLAIN)));
    }
    if (!all || !this.value(on)) return false;
    if (method === "encode" && this.isNamed(on, "TextEncoder")) return args.length === 1 && this.isOf(args[0]!, TEXT);
    if (this.isNamed(on, "Buffer") && method === "toString") return args.length <= 1 && (!args[0] || /^(hex|base64|base64url)$/.test(textOf(args[0]) ?? ""));
    // (`(5).toString(99)` fails.)
    if (this.isOf(on, NUMBER)) return method === "toString" && (!args[0] || (ts.isNumericLiteral(skipOuter(args[0])) && +(skipOuter(args[0]) as ts.NumericLiteral).text >= 2 && +(skipOuter(args[0]) as ts.NumericLiteral).text <= 36));
    // (`normalize(form)` of a form that is none of these fails.)
    if (method === "normalize" && this.isOf(on, TEXT)) return !args.length || (args.length === 1 && ts.isStringLiteralLike(skipOuter(args[0]!)) && FORMS.has(textOf(args[0]!) ?? ""));
    // (`replaceAll` of a `RegExp` that is not global fails.)
    if (this.isOf(on, TEXT)) return (OF_TEXT.has(method) || (method === "replaceAll" && this.isOf(args[0] ?? on, TEXT))) && args.every((y) => this.isOf(y, TEXT | NUMBER) || this.isNamed(y, "RegExp")) && (!method.startsWith("pad") || (!!args[0] && isWidth(args[0])));
    // (A frozen list has no `sort`.)
    if ((method === "sort" || method === "reverse") && !ts.isArrayLiteralExpression(on) && !ts.isCallExpression(on)) return false;
    return this.isList(on) && OF_LIST.has(method) && (method !== "join" || this.isPlainList(on)) && args.every((y) => (this.a.functionOf(y) || isFnNode(skipOuter(y)) ? this.runs(y) : this.isNoFunction(this.a.checker.getTypeAtLocation(y))));
  }
  /**
   * A text that `btoa` takes: each character is a byte. `String.fromCharCode(b)` with `b` of a `Uint8Array`, what is made of that by
   * `+`, by `+=` in a loop or by the `join` of a list, and texts written there.
   */
  private isBinary(e: ts.Expression, asked = new Set<ts.Node>()): boolean {
    const x = skipOuter(e);
    const is = (y: ts.Expression) => this.isBinary(y, asked);
    if (ts.isStringLiteralLike(x)) return isLatin(x.text);
    if (ts.isTemplateExpression(x)) return isLatin(x.head.text) && x.templateSpans.every((s) => isLatin(s.literal.text) && is(s.expression));
    if (ts.isConditionalExpression(x)) return is(x.whenTrue) && is(x.whenFalse);
    if (ts.isBinaryExpression(x)) return x.operatorToken.kind === K.PlusToken && is(x.left) && is(x.right);
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      if (!d || !ts.isVariableDeclaration(d) || !d.initializer || !ts.isIdentifier(d.name)) return false;
      if (asked.has(d)) return true; // (`binary = binary + ...`)
      asked.add(d);
      return is(d.initializer) && (isLocal(d) || !!(d.parent.flags & ts.NodeFlags.Const)) && this.a.refsOf(d).every((r) => this.keepsBinary(r, is));
    }
    if (!ts.isCallExpression(x)) return false;
    if (isFromCharCode(x)) return this.isDigest(x) || (!this.isMine((x.expression as ts.PropertyAccessExpression).expression as ts.Identifier) && x.arguments.every((y) => this.isByte(y)));
    const callee = skipOuter(x.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "join" || x.arguments.length !== 1 || !is(x.arguments[0]!)) return false;
    const each = this.eachByte(callee.expression);
    return !!each && ts.isArrowFunction(each) && !ts.isBlock(each.body) && is(each.body);
  }
  /** What a use of a text of bytes puts in it. */
  private keepsBinary(r: ts.Identifier, is: (y: ts.Expression) => boolean): boolean {
    const to = writeOf(r);
    if (to !== "other") return !to || is(to);
    const p = outerOf(r).parent;
    return ts.isBinaryExpression(p) && p.operatorToken.kind === K.PlusEqualsToken && is(p.right);
  }
  /** `b` of `for (const b of bytes)`, or of the function that is given each of `bytes`. */
  private isByte(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d)) || !ts.isIdentifier(d.name) || this.a.refsOf(d).some((r) => writeOf(r))) return false;
    if (ts.isVariableDeclaration(d)) return ts.isForOfStatement(d.parent.parent) && d.parent.parent.initializer === d.parent && this.isBytes(d.parent.parent.expression);
    const f = d.parent;
    const by = ts.isArrowFunction(f) && f.parameters[0] === d && !d.initializer && !d.dotDotDotToken ? outerOf(f).parent : undefined;
    return !!by && ts.isCallExpression(by) && this.eachByte(by) === f;
  }
  /** The function that `Array.from(bytes, f)`, `Array.from(bytes).map(f)` or `[...bytes].map(f)` calls with each byte. */
  private eachByte(e: ts.Expression): ts.Expression | undefined {
    const x = skipOuter(e);
    if (!ts.isCallExpression(x)) return undefined;
    const from = this.isFrom(x);
    if (from) return x.arguments.length === 2 ? skipOuter(x.arguments[1]!) : undefined;
    const callee = skipOuter(x.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "map" || x.arguments.length !== 1) return undefined;
    const on = skipOuter(callee.expression);
    const isAll = ts.isArrayLiteralExpression(on) ? on.elements.length === 1 && ts.isSpreadElement(on.elements[0]!) && this.isBytes(on.elements[0].expression) : ts.isCallExpression(on) && on.arguments.length === 1 && this.isFrom(on);
    return isAll ? skipOuter(x.arguments[0]!) : undefined;
  }
  /** `Array.from(bytes)`, with a function or without. */
  private isFrom(x: ts.CallExpression): boolean {
    const callee = skipOuter(x.expression);
    return ts.isPropertyAccessExpression(callee) && callee.name.text === "from" && ts.isIdentifier(callee.expression) && callee.expression.text === "Array" && !this.isMine(callee.expression) && !!x.arguments[0] && this.isBytes(x.arguments[0]);
  }
  private isBytes(e: ts.Expression): boolean {
    return this.isNamed(e, "Uint8Array") || this.isNamed(e, "Buffer");
  }
  /** `String.fromCharCode(...hash)`: so few bytes that they are arguments. (Some 100,000 are too many: a `RangeError`.) */
  private isDigest(x: ts.CallExpression): boolean {
    const [of] = x.arguments.length === 1 ? x.arguments : [];
    if (!of || !ts.isSpreadElement(of) || !isFromCharCode(x)) return false;
    const digest = (y: ts.Expression, depth = 0): boolean => {
      const z = skipOuter(y);
      if (ts.isIdentifier(z) && depth < 4) return !!this.a.constInit(z) && digest(this.a.constInit(z)!, depth + 1);
      if (ts.isNewExpression(z)) return this.made(z) && digest(z.arguments![0]!, depth + 1);
      return ts.isAwaitExpression(z) ? digest(z.expression, depth) : ts.isCallExpression(z) && this.a.cryptoPlan(z)?.fn === "sha256" && this.value(z);
    };
    return digest(of.expression);
  }
  /** Whether a type says that what a method of a list is given is no function, which that would call: `pads.concat(more)`, and not `names.map(kit.see)`, of which it is not known what it runs. */
  private isNoFunction(t: ts.Type): boolean {
    return (t.isUnion() ? t.types : [t]).every((p) => !!(p.flags & PLAIN) || (!!(p.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) && !p.getCallSignatures().length && p.getProperties().length > 0));
  }
  /** A function that a method of a list calls. */
  private runs(e: ts.Expression | undefined): boolean {
    if (!e) return true;
    const f = this.a.functionOf(e) ?? (isFnNode(skipOuter(e)) ? (skipOuter(e) as FnNode) : undefined);
    return !!f && !isAsync(f) && this.is(f);
  }

  // ------------------------------------------------------------------------------------------------ what the types say

  /** Whether a name of the language is one that the app declares, or imports. */
  private isMine(x: ts.Identifier): boolean {
    return !this.a.isGlobal(x);
  }
  /** Whether each type that `e` may have is one of `flags`; a branded text is a text. */
  private isOf(e: ts.Expression, flags: ts.TypeFlags): boolean {
    const is = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(is) : t.isIntersection() ? t.types.some(is) : !!(t.flags & flags));
    return is(this.a.checker.getTypeAtLocation(skipOuter(e))); // (what is under a cast)
  }
  private isNamed(e: ts.Expression, name: string): boolean {
    const s = this.a.checker.getTypeAtLocation(skipOuter(e)).getSymbol();
    return s?.name === name && !s.declarations?.some((d) => this.a.inProject(d));
  }
  private isList(e: ts.Expression): boolean {
    const { checker } = this.a;
    const t = checker.getTypeAtLocation(skipOuter(e));
    return checker.isArrayType(t) || checker.isTupleType(t) || this.isNamed(e, "Uint8Array") || this.isNamed(e, "Buffer");
  }
  private isPlainList(e: ts.Expression): boolean {
    const t = this.a.checker.getTypeAtLocation(e);
    return !(this.a.checker.isArrayType(t) || this.a.checker.isTupleType(t)) || this.isData(t);
  }
  /** What `JSON.stringify` takes whatever it holds: no `bigint`, and nothing of a type that does not say what it is. */
  private isData(t: ts.Type, depth = 0): boolean {
    const { checker } = this.a;
    if (t.flags & PLAIN) return true;
    if (depth > 4) return false;
    if (t.isUnion()) return t.types.every((y) => this.isData(y, depth));
    if (t.isIntersection()) return t.types.some((y) => !!(y.flags & PLAIN));
    if (checker.isArrayType(t) || checker.isTupleType(t)) return checker.getTypeArguments(t as ts.TypeReference).every((y) => this.isData(y, depth + 1));
    if (!(t.flags & ts.TypeFlags.Object) || t.getCallSignatures().length || t.symbol?.declarations?.some((d) => ts.isClassLike(d) || !this.a.inProject(d))) return false;
    return t.getProperties().length > 0 && !checker.getIndexInfosOfType(t).length && t.getProperties().every((p) => p.name !== "toJSON" && this.isData(checker.getTypeOfSymbol(p), depth + 1));
  }
}
/** `x` of `const x = ...`, or of a parameter. */
const isDeclName = (n: ts.Node): boolean => (ts.isVariableDeclaration(n.parent) || ts.isParameter(n.parent) || isFnNode(n.parent)) && n.parent.name === n;
const isIn = (n: ts.Node, of: ts.Node): boolean => n.getSourceFile() === of.getSourceFile() && n.pos >= of.pos && n.end <= of.end;
const isLatin = (text: string): boolean => [...text].every((c) => c.codePointAt(0)! < 256);
const isFromCharCode = (x: ts.CallExpression): boolean => {
  const callee = skipOuter(x.expression);
  return ts.isPropertyAccessExpression(callee) && callee.name.text === "fromCharCode" && ts.isIdentifier(callee.expression) && callee.expression.text === "String";
};
/** Of a function: every use of it is in that file. */
const isLocal = (d: ts.VariableDeclaration): boolean => {
  let p: ts.Node = d;
  while (!isFnNode(p) && !ts.isSourceFile(p)) p = p.parent;
  return isFnNode(p);
};
const textOf = (e: ts.Expression): string | undefined => (ts.isStringLiteralLike(skipOuter(e)) ? (skipOuter(e) as ts.StringLiteralLike).text : undefined);
