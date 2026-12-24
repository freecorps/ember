// A function without a `ctx` that cannot fail (`ember migrate convex`): one that hashes a text, or works on texts, and ends whatever
// it is given. Where an action has its Promise in a `Promise.all`, its value there changes nothing: `Promise.all` takes values, and no
// error comes sooner than it did, which would keep the calls after it from being started. (`hmacSha256` fails on an empty key.)
//
// It is a list of what is known to end with a value, of what the types say (a text, a number, bytes, a list of these); a type that
// does not say the truth is not looked for. All else may fail.
import ts from "typescript";
import { type Analysis, type FnNode, isAsync, isFnNode, skipOuter } from "./analyze.ts";

const K = ts.SyntaxKind;
const set = (names: string): ReadonlySet<string> => new Set(names.split(" "));
/** Methods that end with a value on what they are of, given what `args` allows. */
const OF_TEXT = set("at charAt charCodeAt codePointAt concat endsWith includes indexOf lastIndexOf padEnd padStart replace slice split startsWith substring toLowerCase toString toUpperCase trim trimEnd trimStart");
const OF_LIST = set("at concat every filter flat flatMap forEach includes indexOf join map reverse slice some sort subarray toString");
const OPERATORS = new Set([K.PlusToken, K.MinusToken, K.AsteriskToken, K.SlashToken, K.PercentToken, K.LessThanToken, K.LessThanEqualsToken, K.GreaterThanToken, K.GreaterThanEqualsToken, K.AmpersandToken, K.BarToken, K.CaretToken, K.LessThanLessThanToken, K.GreaterThanGreaterThanToken, K.GreaterThanGreaterThanGreaterThanToken]);
const ANY_VALUE = new Set([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken]);
const TEXT = ts.TypeFlags.StringLike;
const NUMBER = ts.TypeFlags.NumberLike;
const PLAIN = TEXT | NUMBER | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined;

export class Total {
  private readonly known = new Map<FnNode, boolean>();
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
    const own = !!body && !(f as ts.FunctionDeclaration).asteriskToken && f.parameters.every((p) => ts.isIdentifier(p.name) && !p.dotDotDotToken && (!p.initializer || this.value(p.initializer)));
    const out = own && (ts.isBlock(body) ? this.steps(body) : this.value(body));
    this.known.set(f, out);
    return out;
  }

  private steps(n: ts.Statement): boolean {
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

  private value(e: ts.Expression): boolean {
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
  /** A name that has its value by then: a parameter, or a `const` that is written above, or in the module. */
  private name(x: ts.Identifier): boolean {
    if (x.text === "undefined") return true;
    const d = this.a.declOf(x);
    if (!d) return false;
    if (ts.isParameter(d) || ts.isImportSpecifier(d)) return true;
    return ts.isVariableDeclaration(d) && (!d.initializer || d.getSourceFile() !== x.getSourceFile() || d.end <= x.pos || ts.isSourceFile(d.parent.parent.parent));
  }
  /** `text.length`, `loan.book` of an object that is there, whose type declares a property and no accessor. */
  private member(x: ts.PropertyAccessExpression): boolean {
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
    if (f) return all && this.is(f);
    const callee = skipOuter(x.expression);
    if (ts.isIdentifier(callee)) return !this.isMine(callee) && all && args.length === 1 && ((callee.text === "String" && this.isOf(args[0]!, PLAIN)) || (callee.text === "btoa" && this.isBinary(args[0]!)));
    if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken) return false;
    const on = skipOuter(callee.expression);
    const method = callee.name.text;
    if (ts.isIdentifier(on) && !this.isMine(on)) {
      if (on.text === "Array" && method === "from") return all && !!args[0] && this.isList(args[0]) && this.runs(args[1]) && args.length <= 2;
      if (on.text === "Buffer" && method === "from") return all && args.length === 1 && ["ArrayBuffer", "Uint8Array", "Buffer"].some((n) => this.isNamed(args[0]!, n));
      if (on.text === "JSON" && method === "stringify") return all && args.length === 1 && this.isData(this.a.checker.getTypeAtLocation(args[0]!));
      if (on.text === "String" && method === "fromCharCode") return this.isBinary(x);
    }
    if (!all || !this.value(on)) return false;
    if (method === "encode" && this.isNamed(on, "TextEncoder")) return args.length === 1 && this.isOf(args[0]!, TEXT);
    if (this.isNamed(on, "Buffer") && method === "toString") return args.length <= 1 && (!args[0] || /^(hex|base64|base64url)$/.test(textOf(args[0]) ?? ""));
    // (`(5).toString(99)` fails.)
    if (this.isOf(on, NUMBER)) return method === "toString" && (!args[0] || (ts.isNumericLiteral(skipOuter(args[0])) && +(skipOuter(args[0]) as ts.NumericLiteral).text >= 2 && +(skipOuter(args[0]) as ts.NumericLiteral).text <= 36));
    if (this.isOf(on, TEXT)) return OF_TEXT.has(method) && args.every((y) => this.isOf(y, TEXT | NUMBER) || this.isNamed(y, "RegExp")) && !(method.startsWith("pad") && !ts.isNumericLiteral(skipOuter(args[0]!)));
    // (A frozen list has no `sort`.)
    if ((method === "sort" || method === "reverse") && !ts.isArrayLiteralExpression(on) && !ts.isCallExpression(on)) return false;
    return this.isList(on) && OF_LIST.has(method) && (method !== "join" || this.isPlainList(on)) && args.every((y) => (this.a.functionOf(y) || isFnNode(skipOuter(y)) ? this.runs(y) : !ts.isIdentifier(skipOuter(y)) || !this.a.checker.getTypeAtLocation(y).getCallSignatures().length));
  }
  /** `String.fromCharCode(...hash)`: a text of bytes, of so few that they are arguments. */
  private isBinary(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const [of] = ts.isCallExpression(x) && x.arguments.length === 1 ? x.arguments : [];
    if (!of || !ts.isSpreadElement(of) || (x as ts.CallExpression).expression.getText() !== "String.fromCharCode") return false;
    const digest = (y: ts.Expression, depth = 0): boolean => {
      const z = skipOuter(y);
      if (ts.isIdentifier(z) && depth < 4) return !!this.a.constInit(z) && digest(this.a.constInit(z)!, depth + 1);
      if (ts.isNewExpression(z)) return this.made(z) && digest(z.arguments![0]!, depth + 1);
      return ts.isAwaitExpression(z) ? digest(z.expression, depth) : ts.isCallExpression(z) && this.a.cryptoPlan(z)?.fn === "sha256" && this.value(z);
    };
    return digest(of.expression);
  }
  /** A function that a method of a list calls. */
  private runs(e: ts.Expression | undefined): boolean {
    if (!e) return true;
    const f = this.a.functionOf(e) ?? (isFnNode(skipOuter(e)) ? (skipOuter(e) as FnNode) : undefined);
    return !!f && !isAsync(f) && this.is(f);
  }

  // ------------------------------------------------------------------------------------------------ what the types say

  private isMine(x: ts.Identifier): boolean {
    const d = this.a.declOf(x);
    return !!d && this.a.inProject(d);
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
const textOf = (e: ts.Expression): string | undefined => (ts.isStringLiteralLike(skipOuter(e)) ? (skipOuter(e) as ts.StringLiteralLike).text : undefined);
