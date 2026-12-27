// What a convex-helpers builder keeps while a mutation runs, for its triggers to fill and its `onSuccess` to write out →
// `defineTxnState` (#240, docs/design/txn-state.md §3 "Codemod mapping"). It is written in one of two ways:
//
//   input: async (ctx) => {
//     const touched = new Set<Id<"books">>();
//     return { ctx: triggers.wrapDB({ ...ctx, touched }), args: {}, onSuccess: async () => { await reindex(ctx, touched); } };
//   }
//
//   input: async (ctx) => {
//     const runs = createRuns();
//     const wrapped = triggers.wrapDB({ ...ctx, ...runs });
//     return { ctx: wrapped, args: {}, onSuccess: async () => { await flushAll(wrapped, runs); } };
//   }
//
// In the first each key that a trigger reads becomes a state (`Maker`). `onSuccess` does nothing but flush them, each once, one after the
// other: `await f(ctx, value)`. A check of one value after its flush (`if (touched.size) throw …`) stays, word for word, at the end of it.
//
// In the second the object becomes one state, `keep: true`, and its flush is the app's own `onSuccess`, moved there as it is written
// (`readObject`): the order, the counts and what it checks at the end are the app's. The value is the mutation's until it commits, as in
// Convex: whoever asks for it in the flush, or after it, gets the same one.
//
// In both:
//
// - What makes a value is one of the language and nothing else: literals, `new Set/Map/Array(…)` of such, or a function whose whole
//   body is one `return` of those (`isFresh`).
// - The builder asks for it itself, in a `.use()`: in Convex `onSuccess` ran in each of its mutations, also where nothing used the value.
// - A flush reads nothing of `ctx` that a builder added, but for these.
// - Every `ctx.<key>` of the app is a read, in a converted file, and a `ctx` that has them is only used by a member's name, or handed to
//   functions that are followed (trigger-writes.ts, `strayUse`). Two answers to one question: that one follows the values, and
//   `readsOf` looks at every member of that name in the app, where a type may say that it could be one, and never that a value is none.
//
// Each is a list of what is accepted. Anything else is a reason, and the builder refuses as before (builders.ts).

import ts from "typescript";
import { inType, isAsync, isFnNode, keyOf, norm, paramsOf, skipOuter, usesArguments, type Analysis, type FnNode } from "./analyze.ts";
import { CUSTOM_BUILDERS } from "./apis.ts";
import { CONVEX, PICKS } from "./ctx-parts.ts";
import { Packaged } from "./packaged.ts";
import { readsOutside, strayUse } from "./trigger-writes.ts";
import { appStates, constantOf, ctxReads, freshName, isAssigned, isCtxMember, isMemberName, isTopLevel, madeWith, onlyDecl, outer, readFn, triggerFns, triggerReads, usedApart, usesOf, writtenBy } from "./builders.ts";

export interface State {
  key: string;
  /** The constant it becomes, or that of the object it is in (`nameStates`, once all of the app's are known). */
  name: string;
  /** What `defineTxnState` calls it: its key. */
  label: string;
  /** Its declaration goes before this statement. */
  at: ts.Statement;
  create: string;
  /** `(ctx, value) => …` */
  flush?: string;
  order?: number;
  /** The object that has it, and all the others: one value of the transaction. */
  of?: Kept;
}
/** `const runs = createRuns()`, and the `onSuccess` that writes it out: `defineTxnState("runs", { create, flush, keep: true })`. */
export interface Kept {
  name: string;
  /** What `defineTxnState` calls it: the app's own name for it, `runs`. */
  label: string;
  at: ts.Statement;
  /** The function they are in. */
  input: FnNode;
  made: ts.Expression;
  type?: ts.TypeNode;
  /** What `onSuccess` does, and what it calls the `ctx` and the object. */
  flush?: { body: ts.ConciseBody; names: readonly string[] };
}
export interface BuilderStates {
  states: State[];
  /** What the builder does not do any more: nothing in it is read, and it is taken out where the builder stays. */
  gone: ReadonlySet<ts.Node>;
  /** The same of what is read all the same: it moves to the flush. */
  moved: ReadonlySet<ts.Node>;
  /** The functions that flush, which parameter of each is `ctx`, and the `Triggers` whose triggers that `ctx` fires in Convex. */
  flushes: Array<{ fn: FnNode; at: number; fires: ts.VariableDeclaration | false }>;
  /** The constant that has all of them, and the literal it is made by. */
  object?: Pick<Whole, "d" | "literal">;
  /** `withRuns(ctx).ctx`, in a function that only tests call. */
  tests: readonly ForTests[];
  /** Nothing else is left of the builder. */
  whole: boolean;
}
type Result = BuilderStates | { why: string };
export interface ForTests {
  at: ts.PropertyAccessExpression;
  ctx: ts.Identifier;
  fn: FnNode;
}
/** Whether something writes it out. */
export const isFlushed = (s: State): boolean => !!(s.flush ?? s.of?.flush);
/** The constants of some: one that has several of them is there once. */
export const namesOf = (states: readonly State[]): string[] => [...new Set(states.map((s) => s.name))];
/** What `ctx.<key>` is now, after the `ctx.`. */
export const readText = (s: State): string => `txn.get(${s.name})${s.of ? `.${s.key}` : ""}`;

/** `ctx.<key>`, and the types of a `ctx` that has it, wherever they are written: no `ctx` has it any more. */
export interface StateReads {
  reads: ts.PropertyAccessExpression[];
  types: Set<ts.TypeNode>;
}

const WHY = {
  create: (key: string) => `what makes \`${key}\` is more than literals and \`new Set()\`, \`new Map()\` or \`new Array()\` of them, there or in a function whose whole body is one \`return\` of that: it would run at another time, or not at all`,
  over: (what: string) => `\`${what}\` in the literal given to \`wrapDB\` may add, or replace, what the triggers read: write each key there, or in one object whose keys can be read (a literal, or \`Object.fromEntries(Object.keys(RECORD).map((key) => [key, …]))\` over a literal of the module that nothing changes)`,
  mixed: (key: string) => `\`${key}\` is by itself in the literal given to \`wrapDB\`, and others are in an object that is spread there: put all of them in that object`,
  used: (key: string) => `\`input\` uses \`${key}\` for more than its \`ctx\` and \`onSuccess\``,
  flush: (what: string) => `in \`onSuccess\`, \`${what}\` is not a call that flushes one of them, always, with its \`ctx\` and its value`,
  check: (what: string) => `in \`onSuccess\`, \`${what}\` is a check that cannot be kept in the flush of one value: it must come after that flush, ask only about that value (a comparison with a literal, or a function that returns one), and \`throw new Error("…")\``,
  hook: "`onSuccess` is not a function without parameters that is written in what `input` returns: what it does becomes the flush, which has the `ctx` and the object, and neither the `args` nor the `result`",
  local: (name: string) => `\`onSuccess\` uses \`${name}\` of \`input\`: what it does becomes the flush, which has the \`ctx\` that \`wrapDB\` made and the object, and nothing else that is made there`,
  raw: (name: string) => `\`onSuccess\` uses \`${name}\`, the \`ctx\` that \`input\` was given: it has none of the values, and its writes run no trigger, as every write does in Ember. Use the one that \`wrapDB\` made`,
  place: (key: string, type: string, at: string, where: string) => `the type \`${type}\` in \`${at}\` (${where}) is that of a \`ctx\` with \`${key}\`, or made from one. No \`ctx\` has it in Ember, and the codemod does not know how to take it off there: write that type without it, or as that of a parameter, a variable or a member`,
  type: (key: string, type: string) => `the type written for \`${key}\` in \`input\` (\`${type}\`) uses a name of that function, and what makes it moves out of it: write that type at the top level of the module`,
  changed: (key: string, what: string, where: string) => `\`${what}\` (${where}) may put another value in \`${key}\`: \`ctx\` has the one from before, and in Ember both are the same object`,
  reads: (what: string, field: string) => `\`${what}\` reads ${field} of its \`ctx\`, which Convex does not give it and a builder may: a flush has the \`ctx\` of every mutation`,
  use: (what: string, where: string) => `\`${what}\` (${where}) uses a \`ctx\` that has it in a way that is neither a read that can be rewritten, nor another member's name, nor an argument of functions that are followed`,
  packaged: (what: string, where: string) => `\`${what}\` (${where}) gives a \`ctx\` that has it to a package that may run a function of the app with it, or give it back: write each thing that the app gives that package in place, or in a constant that nothing else uses: a text or a number, or a literal of them. No type is enough (a \`{ name: string }\` may have a callback too). And where its answer is handed on whole, it may be an object of the app too: write the options in the call, or read the members of the answer (\`const { ok } = …\`)`,
  hidden: "not every function built with it can be seen",
  apart: (what: string, where: string) => `\`${what}\` (${where}) uses the function that makes it for something else than the \`input\` of a builder: what calls it by itself is given a \`ctx\` of its own, and says itself whether \`onSuccess\` runs`,
  twice: (key: string) => `\`onSuccess\` flushes \`${key}\` more than once`,
  shape: "`input` does not return one object literal, with what it keeps in the literal given to `wrapDB`",
  several: (key: string) => `another builder adds \`${key}\` too: make both from one \`{ args, input }\``,
  read: (key: string, where: string) => `\`${key}\` is used at ${where} in a way that is not a read of \`ctx.${key}\``,
  refills: (key: string, what: string, own: boolean) => `\`${what}\`, or a trigger that its writes run, uses \`${key}\` ${own ? "while it is" : "after it was"} flushed. In Convex nothing writes out what is added then, and in Ember every such call fails (\`TxnStateFlushed\`): write to a table without that trigger${own ? "" : `, or flush \`${key}\` last`}. (Or keep all of them in one object, \`{ ...ctx, ...runs }\`, which is the mutation's until it ends)`,
  outside: (key: string, where: string, by: string) => `\`ctx.${key}\` is read at ${where} for ${by} too, which is no mutation: only a mutation has \`ctx.txn\``,
  files: (key: string) => `what makes \`${key}\` and what flushes it are not in one module`,
};

/** The object literal of an expression, or of the constant it names. */
const literalOf = (a: Analysis, e: ts.Expression): ts.ObjectLiteralExpression | undefined => {
  const x = skipOuter(e);
  const y = ts.isIdentifier(x) ? constantOf(a, x) : x;
  const o = y && skipOuter(y);
  return o && ts.isObjectLiteralExpression(o) ? o : undefined;
};
const valueOf = (p: ts.ObjectLiteralElementLike): ts.Expression | undefined => (ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined);
const statementOf = (n: ts.Node): ts.Statement => {
  let x = n;
  while (!ts.isSourceFile(x.parent)) x = x.parent;
  return x as ts.Statement;
};
const isIn = (n: ts.Node, of: ts.Node): boolean => n.getSourceFile() === of.getSourceFile() && of.pos <= n.pos && n.end <= of.end;
const isConstant = (d: ts.VariableDeclaration): boolean => ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
/** The one expression a function answers. */
const answerOf = (a: Analysis, fn: FnNode): ts.Expression | undefined => {
  const all = a.returnsOf(fn);
  return all.length === 1 && all[0] ? all[0] : undefined;
};
/** The expression that is all a function does. */
const wholeOf = (fn: FnNode): ts.Expression | undefined => {
  if (!fn.body || isAsync(fn) || fn.asteriskToken || usesArguments(fn)) return undefined;
  if (!ts.isBlock(fn.body)) return fn.body;
  const [only, more] = fn.body.statements;
  return only && !more && ts.isReturnStatement(only) ? only.expression : undefined;
};
/** Every function that a callee may be: by its name, or a member of a record of the app. */
const fnsAt = (a: Analysis, callee: ts.Expression): readonly FnNode[] => {
  const x = skipOuter(callee);
  if (ts.isIdentifier(x)) return [readFn(a, x) ?? []].flat();
  if ((!ts.isPropertyAccessExpression(x) && !ts.isElementAccessExpression(x)) || x.questionDotToken) return [];
  return a.callers.records.calledAt(x) ?? [];
};

// ------------------------------------------------------------------------------------------------ what makes them

/** Whether an expression, with the types written in it, or a type means the same at the top level of its module. */
function hoists(a: Analysis, e: ts.Expression | ts.TypeNode): boolean {
  let ok = true;
  const visit = (n: ts.Node): void => {
    if (n.kind === ts.SyntaxKind.ThisKeyword || ts.isAwaitExpression(n) || (isFnNode(n) && isAsync(n))) ok = false;
    if (ts.isIdentifier(n) && !isMemberName(n)) {
      const d = a.symbolOf(n)?.declarations?.[0];
      if (d && !isIn(d, e) && d.getSourceFile() === e.getSourceFile() && !isTopLevel(d) && !ts.isImportSpecifier(d) && !ts.isImportClause(d) && !ts.isNamespaceImport(d)) ok = false;
    }
    ts.forEachChild(n, visit);
  };
  visit(e);
  return ok;
}
/** A name of the language: `Set`, that no declaration of the app or import is. */
function isGlobal(a: Analysis, e: ts.Expression, ...names: string[]): boolean {
  const s = ts.isIdentifier(e) && names.includes(e.text) ? a.checker.getSymbolAtLocation(e) : undefined;
  return !!s && !(s.flags & ts.SymbolFlags.Alias) && !!s.declarations?.length && s.declarations.every((d) => d.getSourceFile().isDeclarationFile && !a.inProject(d));
}
/**
 * Whether an expression makes a value, does nothing else and makes another each time: literals, `new Set/Map/Array(…)` of such, a call of
 * a function whose whole body is one `return` of those.
 */
function isFresh(a: Analysis, e: ts.Expression, depth = 0): boolean {
  const x = skipOuter(e);
  const all = (xs: readonly ts.Expression[]) => xs.every((y) => !ts.isSpreadElement(y) && !ts.isOmittedExpression(y) && isFresh(a, y, depth + 1));
  if (depth > 8) return false;
  if (ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(x.kind)) return true;
  if (ts.isIdentifier(x)) return x.text === "undefined";
  if (ts.isPrefixUnaryExpression(x)) return x.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(x.operand);
  if (ts.isArrayLiteralExpression(x)) return all(x.elements);
  if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && ![undefined, "__proto__"].includes(keyOf(p.name)) && isFresh(a, p.initializer, depth + 1));
  if (ts.isNewExpression(x)) return isGlobal(a, x.expression, "Set", "Map", "Array") && all(x.arguments ?? []);
  if (!ts.isCallExpression(x) || x.arguments.length || x.questionDotToken) return false;
  // (`RUNS.words.create()`)
  return makesFresh(a, fnsAt(a, x.expression), depth);
}
/** Whether each of what may be called does. */
const makesFresh = (a: Analysis, fns: readonly FnNode[], depth = 0): boolean =>
  fns.length > 0 && fns.every((f) => {
    const whole = paramsOf(f).length ? undefined : wholeOf(f);
    return !!whole && isFresh(a, whole, depth + 1);
  });

/** `Object.keys(x)` → x */
function objectCall(a: Analysis, e: ts.Expression, name: string): ts.Expression | undefined {
  const x = skipOuter(e);
  if (!ts.isCallExpression(x) || x.arguments.length !== 1) return undefined;
  const callee = skipOuter(x.expression);
  return ts.isPropertyAccessExpression(callee) && callee.name.text === name && isGlobal(a, callee.expression, "Object") ? x.arguments[0] : undefined;
}
/** What `Uses` follows: a record of the module, one of its entries, lists of its entries, of `[key, entry]` and of its keys. */
type Followed = "record" | "entry" | "entries" | "pairs" | "keys";
/** What `Object.keys(RECORD)` and the like give. */
const LISTS = { keys: "keys", values: "entries", entries: "pairs" } as const;
/** Methods of a list that call a function for each of its elements, which they give first, and last the list. */
const EACH = new Set(["map", "forEach", "filter", "some", "every"]);
/** Methods of a list of texts that leave it as it is. */
const READS_LIST = new Set(["includes", "indexOf", "join", "slice", "concat", "at"]);
/** What a list of each has. */
const ONE_OF = { keys: "key", entries: "entry", pairs: "pair" } as const;
const usesThis = (n: ts.Node): boolean => n.kind === ts.SyntaxKind.ThisKeyword || n.kind === ts.SyntaxKind.SuperKeyword || !!ts.forEachChild(n, (x) => usesThis(x) || undefined);
/** The uses of an object of the app that leave it as it is. */
class Uses {
  private readonly read = new Map<string, Map<ts.Node, boolean>>();
  private readonly a: Analysis;
  /** The functions that the entries of the record have by a name; undefined where one of them has none that is known. */
  private readonly membersOf: (name: string) => readonly FnNode[] | undefined;
  constructor(a: Analysis, membersOf: Uses["membersOf"] = () => undefined) {
    this.a = a;
    this.membersOf = membersOf;
  }
  /**
   * Whether nothing changes a record of the module: every use of it, and of what is taken from it (the list of its keys too), is one that
   * is written here as one that reads.
   */
  isOnlyRead(d: ts.VariableDeclaration): boolean {
    return this.isNameRead(d.name, "record");
  }
  /** `own`, `{ loans, shelves }` of a record, `{ flush }` of an entry, `[key, own]` of a pair (`is`: of what the name is given). */
  private isNameRead(name: ts.BindingName, is: Followed | "pair" | "key"): boolean {
    if (is === "key") return true;
    if (ts.isIdentifier(name)) return is !== "pair" && this.every(name, is, (u) => this.isRead(u, is));
    const all = [...name.elements].filter((e): e is ts.BindingElement => ts.isBindingElement(e));
    if (all.some((e) => e.dotDotDotToken || e.initializer)) return false;
    if (ts.isArrayBindingPattern(name)) return is === "pair" && name.elements.every((e, i) => ts.isOmittedExpression(e) || (i < 2 && this.isNameRead(e.name, i ? "entry" : "key")));
    return is === "entry" || (is === "record" && all.every((e) => this.isNameRead(e.name, "entry")));
  }
  private isRead(u: ts.Node, is: Followed): boolean {
    // (`Lists.RUNS`, of a namespace.)
    return inType(u) || this.isValueRead(outer(ts.isPropertyAccessExpression(u.parent) && u.parent.name === u ? u.parent : u), is);
  }
  /** The same of an expression, as it stands with its casts. */
  private isValueRead(x: ts.Node, is: Followed): boolean {
    const p = x.parent;
    const isList = is !== "record" && is !== "entry";
    if (ts.isVariableDeclaration(p)) return p.initializer === x && isConstant(p) && this.isNameRead(p.name, is);
    if (ts.isIfStatement(p) || ts.isPrefixUnaryExpression(p)) return ts.isIfStatement(p) || p.operator === ts.SyntaxKind.ExclamationToken;
    if (ts.isBinaryExpression(p)) return [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(p.operatorToken.kind) || (is === "record" && p.operatorToken.kind === ts.SyntaxKind.InKeyword && p.right === x);
    if (is === "keys" && (ts.isSpreadElement(p) || ts.isTemplateSpan(p))) return true;
    if (isList && ts.isForOfStatement(p)) return p.expression === x && ts.isVariableDeclarationList(p.initializer) && this.isNameRead(p.initializer.declarations[0]!.name, ONE_OF[is]);
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x) return isList ? this.isListRead(p, is) : this.isMemberRead(outer(p), is);
    if (!ts.isCallExpression(p)) return false;
    if (is === "record") for (const [name, list] of Object.entries(LISTS)) if (objectCall(this.a, p, name) === x) return this.isValueRead(outer(p), list);
    return this.isTaken(p, x, (at) => !at.initializer && this.isNameRead(at.name, is));
  }
  /** `RUNS.loans`, `RUNS[key]`: an entry. `own.flush`: not written, and where it is called it does not have the entry as its `this`. */
  private isMemberRead(m: ts.Node, is: "record" | "entry"): boolean {
    if (is === "record") return this.isValueRead(m, "entry");
    const isCalled = (ts.isCallExpression(m.parent) && m.parent.expression === m) || (ts.isTaggedTemplateExpression(m.parent) && m.parent.tag === m);
    if (isAssigned(m) || ts.isDeleteExpression(m.parent)) return false;
    const of = skipOuter(m as ts.Expression);
    return !isCalled || (ts.isPropertyAccessExpression(of) && this.membersOf(of.name.text)?.some(usesThis) === false);
  }
  /** `list.length`, `list[0]` of keys, and the methods that only read one. */
  private isListRead(p: ts.PropertyAccessExpression | ts.ElementAccessExpression, is: "entries" | "pairs" | "keys"): boolean {
    const m = outer(p);
    const call = ts.isCallExpression(m.parent) && m.parent.expression === m ? m.parent : undefined;
    if (!call) return !isAssigned(m) && !ts.isDeleteExpression(m.parent) && (is === "keys" || (ts.isPropertyAccessExpression(p) && p.name.text === "length"));
    if (!ts.isPropertyAccessExpression(p) || p.questionDotToken) return false;
    const name = p.name.text;
    if (!EACH.has(name)) return is === "keys" && READS_LIST.has(name);
    const f = call.arguments.length === 1 ? readFn(this.a, call.arguments[0]!) : undefined;
    // (The third is the list.)
    const [one, , ...more] = f ? paramsOf(f) : [];
    if (!f || more.length || usesArguments(f) || paramsOf(f).some((x) => x.dotDotDotToken || x.initializer)) return false;
    return (!one || this.isNameRead(one.name, ONE_OF[is])) && (name !== "filter" || is === "keys" || this.isValueRead(outer(call), is));
  }
  /**
   * The first use of an object that may put another value in one of its members, where `ctx` has a copy of them: each of the others reads a
   * member, whatever is done with that, copies them, or gives the object to a function of the app that does no more.
   */
  rebinds(d: ts.VariableDeclaration | ts.ParameterDeclaration): ts.Node | undefined {
    let at: ts.Node | undefined;
    const isFine = (u: ts.Node): boolean => {
      const x = outer(u);
      const p = x.parent;
      const isMember = (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x;
      const ok = inType(u) || ts.isSpreadAssignment(p)
        || (isMember && !isAssigned(p) && !ts.isDeleteExpression(outer(p).parent))
        || (ts.isVariableDeclaration(p) && p.initializer === x && (ts.isObjectBindingPattern(p.name) || (isConstant(p) && ts.isIdentifier(p.name) && this.every(p.name, "copied", isFine))))
        || (ts.isCallExpression(p) && (["keys", "entries", "values"].some((name) => objectCall(this.a, p, name) === x) || this.isTaken(p, x, (to) => ts.isObjectBindingPattern(to.name) || this.every(to.name, "copied", isFine))));
      if (!ok) at ??= p;
      return ok;
    };
    return this.every(d.name, "copied", isFine) ? undefined : (at ?? d);
  }
  /** Whether an argument is given to a function of the app, in a parameter for which `ok` holds. */
  private isTaken(call: ts.CallExpression, x: ts.Node, ok: (at: ts.ParameterDeclaration) => boolean): boolean {
    const f = readFn(this.a, call.expression);
    const at = f && paramsOf(f)[call.arguments.indexOf(x as ts.Expression)];
    return !!at && !call.arguments.some(ts.isSpreadElement) && !at.dotDotDotToken && !usesArguments(f) && ok(at);
  }
  private every(name: ts.BindingName, is: Followed | "copied", isFine: (u: ts.Node) => boolean): boolean {
    let of = this.read.get(is);
    if (!of) this.read.set(is, (of = new Map()));
    const known = of.get(name);
    if (known !== undefined) return known;
    // (One that is given to the function it is a parameter of.)
    of.set(name, true);
    const ok = !!usesOf(this.a, name)?.every(isFine);
    of.set(name, ok);
    return ok;
  }
}

/** `...runs`, or `...createRuns()`. */
interface Whole {
  spread: ts.SpreadAssignment;
  made: ts.Expression;
  keys: string[];
  /** The constant of `input` that has it. */
  d?: ts.VariableDeclaration;
  /** The literal it is. */
  literal?: ts.ObjectLiteralExpression;
}
/** The keys of what makes an object, each value fresh; `why`: of one that is not. Undefined: they cannot be read. */
function keysMade(a: Analysis, e: ts.Expression): { keys: string[]; why?: string; literal?: ts.ObjectLiteralExpression } | undefined {
  const x = skipOuter(e);
  const checked = (keys: ReadonlyArray<string | undefined>, isMade: (key: string) => boolean) => {
    if (!keys.length || keys.some((k) => k === undefined || k === "__proto__") || new Set(keys).size !== keys.length) return undefined;
    const bad = (keys as string[]).find((k) => !isMade(k));
    return { keys: keys as string[], ...(bad === undefined ? {} : { why: WHY.create(bad) }) };
  };
  if (ts.isObjectLiteralExpression(x)) {
    const values = new Map(x.properties.map((p) => [ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name)) ? undefined : keyOf(p.name), valueOf(p)]));
    const out = checked(values.size === x.properties.length ? [...values.keys()] : [], (k) => !!values.get(k) && isFresh(a, values.get(k)!));
    return out && { ...out, literal: x };
  }
  // `Object.fromEntries(Object.keys(RUNS).map((key) => [key, RUNS[key].create()]))`
  const from = objectCall(a, x, "fromEntries");
  const map = from && skipOuter(from);
  const callee = map && ts.isCallExpression(map) && map.arguments.length === 1 ? skipOuter(map.expression) : undefined;
  const f = callee && ts.isPropertyAccessExpression(callee) && callee.name.text === "map" ? readFn(a, (map as ts.CallExpression).arguments[0]!) : undefined;
  const answer = f && paramsOf(f).length === 1 ? wholeOf(f) : undefined;
  const pair = answer && skipOuter(answer);
  if (!f || !pair || !ts.isArrayLiteralExpression(pair) || pair.elements.length !== 2) return undefined;
  let list = skipOuter((callee as ts.PropertyAccessExpression).expression);
  if (ts.isIdentifier(list)) {
    const d = onlyDecl(a, list);
    const init = constantOf(a, list);
    if (!init || !d || !isTopLevel(d)) return undefined;
    list = skipOuter(init);
  }
  const ofEntries = objectCall(a, list, "entries");
  const of = ofEntries ?? objectCall(a, list, "keys");
  const record = of && skipOuter(of);
  const d = record && ts.isIdentifier(record) ? onlyDecl(a, record) : undefined;
  const init = record && ts.isIdentifier(record) ? constantOf(a, record) : undefined;
  const o = init && skipOuter(objectCall(a, init, "freeze") ?? init);
  if (!d || !o || !ts.isObjectLiteralExpression(o) || !isTopLevel(d)) return undefined;
  const keys = o.properties.map((p) => (ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name)) ? undefined : keyOf(p.name)));
  const membersOf = (name: string): readonly FnNode[] | undefined => {
    const all = keys.map((k) => (k === undefined ? undefined : a.callers.records.valuesSoFar(record!, [k, name])));
    return all.every((fns) => fns?.length) ? all.flatMap((fns) => fns!) : undefined;
  };
  if (!new Uses(a, membersOf).isOnlyRead(d as ts.VariableDeclaration)) return undefined;
  // (The key of each pair is that of the record.)
  const param = paramsOf(f)[0]!;
  const name = ofEntries && ts.isArrayBindingPattern(param.name) ? param.name.elements[0] : ofEntries ? undefined : param;
  const key = name && !ts.isOmittedExpression(name) && !name.dotDotDotToken && !name.initializer && ts.isIdentifier(name.name) ? name.name : undefined;
  const at = skipOuter(pair.elements[0]!);
  if (!key || !ts.isIdentifier(at) || a.symbolOf(at) !== a.checker.getSymbolAtLocation(key)) return undefined;
  // (`([key, run]) => [key, run.create()]`: a member of the entry under that key.)
  const own = ofEntries && ts.isArrayBindingPattern(param.name) ? param.name.elements[1] : undefined;
  const call = skipOuter(pair.elements[1]!);
  const member = ts.isCallExpression(call) && !call.arguments.length && !call.questionDotToken ? skipOuter(call.expression) : undefined;
  const on = member && ts.isPropertyAccessExpression(member) && !member.questionDotToken ? skipOuter(member.expression) : undefined;
  const isOwn = on && ts.isIdentifier(on) && own && !ts.isOmittedExpression(own) && !own.dotDotDotToken && !own.initializer && a.symbolOf(on) === a.checker.getSymbolAtLocation(own.name);
  const isMade = !isOwn && isFresh(a, call);
  return checked(keys, (k) => (isOwn ? makesFresh(a, a.callers.records.valuesSoFar(record!, [k, (member as ts.PropertyAccessExpression).name.text]) ?? []) : isMade));
}

/** What a name or an expression is, while `onSuccess` is read. */
type Value = { is: "ctx"; fires: boolean } | { is: "value"; key: string };
type Scope = Map<ts.Symbol, Value>;

/** One flush. `callee(args)`: what flushes it; `checks`: what follows it there, with the names of the module that they use (`names`). */
interface Flush {
  key: string;
  callee: string;
  args: ReadonlyArray<"ctx" | "state">;
  checks: Array<(state: string) => string>;
  names: Set<string>;
  at: ts.Statement;
  fn: FnNode;
  arg: number;
  fires: boolean;
}

class Maker {
  readonly gone = new Set<ts.Node>();
  readonly made = new Map<string, { create: string; at: ts.Statement }>();
  /** The object that has all of them. */
  whole: Whole | undefined;
  /** Its flushes in their order. */
  readonly order: Flush[] = [];
  why: string | undefined;
  /** The constants of `input` that hold a value of a key, or all of them. */
  private readonly held = new Map<ts.Symbol, string>();
  private readonly helpers = new Set<FnNode>();
  private readonly a: Analysis;
  constructor(a: Analysis) {
    this.a = a;
  }
  private fail(why: string): undefined {
    this.why ??= why;
    return undefined;
  }

  /** Whether a type that is written there, of the constant or in a cast, uses a name of `input`'s own. */
  private isTypedWithin(key: string, e: ts.Expression, type: ts.TypeNode | undefined): boolean {
    const own = type && !hoists(this.a, type) ? type : hoists(this.a, e) ? undefined : e;
    if (own) this.fail(WHY.type(key, norm(own, 40)));
    return !!own;
  }
  /** A key and what makes its value, as `input` writes it. */
  private make(key: string, e: ts.Expression, type?: ts.TypeNode): void {
    if (this.made.has(key) || !isFresh(this.a, e) || !hoists(this.a, skipOuter(e))) return void this.fail(WHY.create(key));
    if (this.isTypedWithin(key, e, type)) return;
    const body = ts.isObjectLiteralExpression(skipOuter(e)) ? `(${e.getText()})` : e.getText();
    this.made.set(key, { create: `()${type ? `: ${type.getText()}` : ""} => ${body}`, at: statementOf(e) });
  }

  /** The keys of the literal given to `wrapDB`: those the triggers read. */
  keys(o: ts.ObjectLiteralExpression, wanted: ReadonlySet<string>, ctx: ts.Symbol | undefined): void {
    /** What else is there. */
    const others = new Set<string>();
    for (const p of o.properties) {
      if (ts.isSpreadAssignment(p)) {
        const x = skipOuter(p.expression);
        if (ctx && this.a.symbolOf(x) === ctx) continue;
        this.spread(p, wanted, others);
        continue;
      }
      const key = keyOf(p.name);
      if (key !== undefined) others.add(key);
      if (key === undefined || !wanted.has(key)) continue;
      const value = valueOf(p);
      const x = value && skipOuter(value);
      const d = x && ts.isIdentifier(x) ? onlyDecl(this.a, x) : undefined;
      this.gone.add(p);
      // A constant of `input` that holds it. (One of the module is shared by every mutation.)
      if (d && ts.isVariableDeclaration(d) && !isTopLevel(d) && constantOf(this.a, x as ts.Identifier)) {
        this.make(key, d.initializer!, d.type);
        const st = this.hold(d, key);
        if (st) this.gone.add(st);
      } else if (value && !(x && ts.isIdentifier(x))) this.make(key, value);
      else this.fail(WHY.create(key));
    }
    const [one] = this.made.keys();
    const both = this.whole?.keys.find((k) => others.has(k));
    if (this.whole && one !== undefined) this.fail(WHY.mixed(one));
    else if (both !== undefined) this.fail(WHY.over(both));
  }
  /** `...runs`: an object with what the triggers read, or one of the builder's own. */
  private spread(p: ts.SpreadAssignment, wanted: ReadonlySet<string>, others: Set<string>): void {
    const x = skipOuter(p.expression);
    const own = (names: ReadonlyArray<string | undefined> | undefined): boolean => {
      // (`...more`, after it, may put another in its place.)
      if (!names || names.some((k) => k === undefined || wanted.has(k))) return false;
      for (const k of names) others.add(k!);
      return true;
    };
    if (own(literalOf(this.a, x)?.properties.map((y) => keyOf(y.name)))) return;
    const d = ts.isIdentifier(x) ? onlyDecl(this.a, x) : undefined;
    const made = ts.isIdentifier(x) ? constantOf(this.a, x) : p.expression;
    const from = made && skipOuter(made);
    const unknown = () => void this.fail(WHY.over(norm(p, 40)));
    if (!from) return unknown();
    let answer: ts.Expression | undefined = from;
    if (ts.isCallExpression(from)) {
      const f = from.arguments.length || from.questionDotToken || !ts.isIdentifier(skipOuter(from.expression)) ? undefined : readFn(this.a, from.expression);
      const says = f && !paramsOf(f).length && !isAsync(f) ? answerOf(this.a, f) : undefined;
      // (One that makes none of them is the builder's own.)
      if (says && own(literalOf(this.a, says)?.properties.map((y) => keyOf(y.name)))) return;
      answer = f && !paramsOf(f).length ? wholeOf(f) : undefined;
    }
    const all = answer && keysMade(this.a, answer);
    if (!all || (d && isTopLevel(d)) || all.keys.some(isCtxMember)) return unknown();
    if (own(all.keys)) return;
    if (this.whole) return void this.fail(WHY.mixed(all.keys[0]!));
    if (all.why || !hoists(this.a, from)) return void this.fail(all.why ?? WHY.create(all.keys[0]!));
    if (this.isTypedWithin(ts.isIdentifier(x) ? x.text : all.keys[0]!, made!, (d as ts.VariableDeclaration | undefined)?.type)) return;
    this.whole = { spread: p, made: made!, keys: all.keys, ...(d ? { d: d as ts.VariableDeclaration } : {}), ...(all.literal ? { literal: all.literal } : {}) };
    if (d) this.hold(d as ts.VariableDeclaration, all.keys[0]!);
  }
  private hold(d: ts.VariableDeclaration, key: string): ts.VariableStatement | undefined {
    const s = this.a.checker.getSymbolAtLocation(d.name);
    const st = d.parent.parent;
    if (!s || !ts.isVariableStatement(st) || st.declarationList.declarations.length !== 1) return this.fail(WHY.create(key));
    this.held.set(s, key);
    return st;
  }
  /** Each constant is read by the literal and by `onSuccess`, and nowhere else. */
  heldElsewhere(within: readonly ts.Node[]): void {
    for (const [s, key] of this.held) for (const u of usesOf(this.a, (s.valueDeclaration as ts.VariableDeclaration).name) ?? [s.valueDeclaration!]) if (!within.some((w) => isIn(u, w))) this.fail(WHY.used(this.whole ? u.getText() : key));
  }

  // ------------------------------------------------------------------------------------------------ what flushes them

  private bind(name: ts.BindingName, v: Value | undefined, scope: Scope): void {
    const s = ts.isIdentifier(name) ? this.a.checker.getSymbolAtLocation(name) : undefined;
    if (s && v) scope.set(s, v);
  }
  private value(e: ts.Expression, scope: Scope, depth = 0): Value | undefined {
    const x = skipOuter(e);
    if (depth > 8) return undefined;
    if (ts.isIdentifier(x)) {
      const s = this.a.symbolOf(x);
      const known = s && scope.get(s);
      const key = s && this.held.get(s);
      if (known || key) return known || { is: "value", key: key! };
      const init = constantOf(this.a, x);
      return init && this.value(init, scope, depth + 1);
    }
    if ((!ts.isPropertyAccessExpression(x) && !ts.isElementAccessExpression(x)) || x.questionDotToken) return undefined;
    const by = ts.isPropertyAccessExpression(x) ? x.name.text : ts.isStringLiteralLike(skipOuter(x.argumentExpression)) ? (skipOuter(x.argumentExpression) as ts.StringLiteralLike).text : undefined;
    const of = by === undefined || !this.made.has(by) ? undefined : this.value(x.expression, scope, depth + 1);
    return of?.is === "ctx" && of.fires ? { is: "value", key: by! } : undefined;
  }

  /** Reads the statements of `onSuccess`, and of the functions it calls to flush: these forms, and no other. */
  run(fn: FnNode, scope: Scope, depth = 0): void {
    if (depth > 4 || !fn.body || fn.asteriskToken || usesArguments(fn)) return void this.fail(WHY.flush(norm(fn, 40)));
    if (!ts.isBlock(fn.body)) return this.flush(fn.body, scope, depth, true);
    const { statements } = fn.body;
    for (const s of statements) {
      // (Anywhere else it ends the function, and what follows never runs.)
      if (ts.isReturnStatement(s) && s === statements.at(-1)) s.expression && this.flush(s.expression, scope, depth, true);
      else this.statement(s, scope, depth);
    }
  }
  private statement(s: ts.Statement, scope: Scope, depth: number): void {
    if (this.why || ts.isEmptyStatement(s)) return;
    if (ts.isExpressionStatement(s)) return this.flush(s.expression, scope, depth, false);
    if (ts.isVariableStatement(s) && s.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of s.declarationList.declarations) if (!ts.isIdentifier(d.name) || !d.initializer || !this.value(d.initializer, scope)) this.fail(WHY.flush(norm(s, 60)));
      return;
    }
    if (ts.isIfStatement(s)) return this.check(s, scope);
    this.fail(WHY.flush(norm(s, 60)));
  }

  /** `if (touched.size) throw …`, once that value was flushed: the same words, at the end of its flush. */
  private check(s: ts.IfStatement, scope: Scope): void {
    const then = ts.isBlock(s.thenStatement) ? s.thenStatement.statements : [s.thenStatement];
    const thrown = then.length === 1 && ts.isThrowStatement(then[0]!) ? skipOuter(then[0].expression) : undefined;
    const keys = new Set<string>();
    const isAsked = this.asks(s.expression, scope, keys);
    const [key] = keys;
    const flushed = this.order.find((o) => o.key === key);
    if (!isAsked || keys.size !== 1 || !flushed || s.elseStatement || !thrown || !ts.isNewExpression(thrown) || !isGlobal(this.a, thrown.expression, "Error") || thrown.arguments?.length !== 1 || !this.isText(thrown.arguments[0]!) || !this.isThere(s.expression, scope, flushed.at)) {
      // (A flush that depends on something is no check.)
      return void this.fail((thrown ? WHY.check : WHY.flush)(norm(s, 60)));
    }
    flushed.checks.push((state) => `if (${this.textOf(s.expression, scope, state)}) throw ${thrown.getText()};`);
    this.namesIn(s, scope, flushed.names);
  }
  /** Whether an expression asks about values that are kept (`keys`), and nothing else. */
  private asks(e: ts.Expression, scope: Scope, keys: Set<string>, depth = 0): boolean {
    const x = skipOuter(e);
    if (depth > 8) return false;
    const v = this.value(x, scope);
    if (v) return v.is === "value" && !!keys.add(v.key);
    const to = (y: ts.Expression) => this.asks(y, scope, keys, depth + 1);
    if (ts.isNumericLiteral(x) || ts.isStringLiteralLike(x) || x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword) return true;
    if (ts.isPropertyAccessExpression(x)) return !x.questionDotToken && to(x.expression);
    if (ts.isPrefixUnaryExpression(x)) return x.operator === ts.SyntaxKind.ExclamationToken && to(x.operand);
    if (ts.isBinaryExpression(x)) return COMPARES.has(x.operatorToken.kind) && to(x.left) && to(x.right);
    if (!ts.isCallExpression(x) || x.questionDotToken) return false;
    const [fn, more] = fnsAt(this.a, x.expression);
    const whole = fn && !more && wholeOf(fn);
    if (!whole || paramsOf(fn).length !== x.arguments.length || paramsOf(fn).some((p) => p.dotDotDotToken || p.initializer || !ts.isIdentifier(p.name))) return false;
    const given = x.arguments.map((y) => this.value(y, scope));
    if (given.some((y) => y?.is !== "value")) return false;
    const inner: Scope = new Map();
    paramsOf(fn).forEach((p, i) => this.bind(p.name, given[i], inner));
    return this.asks(whole, inner, keys, depth + 1);
  }
  /** What an error says: strings. */
  private isText(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (ts.isStringLiteralLike(x)) return true;
    return ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken && this.isText(x.left) && this.isText(x.right);
  }
  /** Whether the functions of the app an expression names can be named where the state is. */
  private isThere(e: ts.Expression, scope: Scope, at: ts.Statement): boolean {
    let ok = true;
    const visit = (n: ts.Node): void => {
      if (ts.isExpression(n) && this.value(n, scope)) return;
      if (ts.isPropertyAccessExpression(n)) return visit(n.expression);
      if (ts.isIdentifier(n)) ok &&= !!this.topLevel(n) && n.getSourceFile() === at.getSourceFile();
      ts.forEachChild(n, visit);
    };
    visit(e);
    return ok;
  }
  /** The names that an expression asks its module for. */
  private namesIn(e: ts.Node, scope: Scope, to: Set<string>): void {
    const visit = (n: ts.Node): void => {
      if (ts.isExpression(n) && this.value(n, scope)) return;
      if (ts.isIdentifier(n)) to.add(n.text);
      ts.forEachChild(n, visit);
    };
    visit(e);
  }
  /** The same words, with what they call the value where the flush is written. */
  private textOf(e: ts.Expression, scope: Scope, state: string): string {
    const start = e.getStart();
    let out = e.getText();
    const at: Array<[number, number]> = [];
    const visit = (n: ts.Node): void => {
      if (ts.isExpression(n) && this.value(n, scope)?.is === "value") return void at.push([n.getStart() - start, n.end - start]);
      if (ts.isPropertyAccessExpression(n)) return visit(n.expression);
      ts.forEachChild(n, visit);
    };
    visit(e);
    for (const [from, to] of at.reverse()) out = out.slice(0, from) + state + out.slice(to);
    return out;
  }
  /** `await reindex(ctx, touched)`; `answered`: what the function answers, that its caller waits for. */
  private flush(e: ts.Expression, scope: Scope, depth: number, answered: boolean): void {
    const x = skipOuter(e);
    const call = ts.isAwaitExpression(x) ? skipOuter(x.expression) : x;
    const bad = () => void this.fail(WHY.flush(norm(e, 60)));
    if ((call === x && !answered) || !ts.isCallExpression(call) || call.questionDotToken || call.arguments.some(ts.isSpreadElement)) return bad();
    const callee = skipOuter(call.expression);
    const args = call.arguments.map((y) => this.value(y, scope));
    const [fn, more] = fnsAt(this.a, callee);
    if (!fn || more || fn.asteriskToken) return bad();
    const ctxAt = args.findIndex((v) => v?.is === "ctx");
    const values = args.flatMap((v) => (v?.is === "value" ? [v.key] : []));
    if (args.length === 2 && ctxAt >= 0 && values.length === 1 && paramsOf(fn).length >= args.length) {
      const [key] = values as [string];
      if (this.order.some((o) => o.key === key)) return void this.fail(WHY.twice(key));
      // (`RUNS.words.flush`: the record is one of the module.)
      let root: ts.Expression = callee;
      while (ts.isPropertyAccessExpression(root)) root = skipOuter(root.expression);
      if (!ts.isIdentifier(root) || !this.topLevel(root)) return bad();
      const names = new Set<string>();
      this.namesIn(callee, scope, names);
      this.order.push({ key, callee: callee.getText(), args: args.map((v) => (v!.is === "ctx" ? "ctx" : "state")), checks: [], names, at: statementOf(call), fn, arg: ctxAt, fires: (args[ctxAt] as { fires: boolean }).fires });
      return;
    }
    // One that flushes several: read as if it were written here.
    if (!ts.isIdentifier(callee) || args.some((v) => !v) || !args.length || paramsOf(fn).some((p) => p.dotDotDotToken || p.initializer || !ts.isIdentifier(p.name))) return bad();
    const inner: Scope = new Map();
    paramsOf(fn).forEach((p, i) => this.bind(p.name, args[i], inner));
    this.helpers.add(fn);
    this.run(fn, inner, depth + 1);
  }
  /** A name of its module, which code at the top level of the file that calls it may use. */
  private topLevel(id: ts.Identifier): ts.Declaration | undefined {
    const d = this.a.symbolOf(id)?.declarations?.[0];
    return d && (ts.isImportSpecifier(d) || isTopLevel(d)) ? d : undefined;
  }

  /** The functions that only flushed them go too: whoever else calls one would find nothing. */
  dropHelpers(within: readonly ts.Node[]): void {
    const statements = [...this.helpers].map((f) => statementOf(f));
    for (const f of this.helpers) {
      const st = statementOf(f);
      const name = ts.isFunctionDeclaration(f) ? f.name : ts.isVariableStatement(st) && st.declarationList.declarations.length === 1 ? st.declarationList.declarations[0]!.name : undefined;
      const uses = name && ts.isIdentifier(name) ? usesOf(this.a, name) : undefined;
      if (uses?.every((u) => [...within, ...statements].some((w) => isIn(u, w)))) this.gone.add(st);
      else this.fail(WHY.used(name?.getText() ?? norm(f, 40)));
    }
  }
}
const COMPARES: ReadonlySet<ts.SyntaxKind> = new Set([ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
const callText = (f: Flush, ctx = "ctx", state = "state"): string => `${f.callee}(${f.args.map((x) => (x === "ctx" ? ctx : state)).join(", ")})`;
/** Its parameters hide no name that it uses. */
function flushText(a: Analysis, f: Flush): string {
  const ctx = freshName(a, "ctx", [], [...f.names]);
  const state = freshName(a, "state", [], [...f.names]);
  const call = callText(f, ctx, state);
  return `(${ctx}, ${state}) => ${f.checks.length ? `{\n    ${[`${call};`, ...f.checks.map((x) => x(state))].join("\n    ")}\n  }` : call}`;
}

/** What `input` answers, as far as it is read here. */
interface Answer {
  input: FnNode;
  answer: ts.Expression;
  /** The literal given to `wrapDB`. */
  given: ts.ObjectLiteralExpression;
  /** The constant that has what `wrapDB` made. */
  wrapped?: ts.Identifier;
  hook?: ts.ObjectLiteralElementLike;
  /** Its own `ctx`. */
  raw: ts.Symbol | undefined;
  isEmpty: boolean;
}

/**
 * What a `{ args, input }` keeps for its triggers. Undefined: its triggers read nothing it adds, or something that is not
 * there to be kept (`triggerReads` says so).
 */
function readStates(a: Analysis, fn: FnNode, isEmpty: boolean): Result | undefined {
  // `return { ctx: triggers.wrapDB({ ...ctx, touched }), args: {}, onSuccess }`
  const answer = answerOf(a, fn);
  const o = answer && skipOuter(answer);
  if (!o || !ts.isObjectLiteralExpression(o)) return undefined;
  const prop = (key: string) => o.properties.find((p) => keyOf(p.name) === key);
  const held = prop("ctx");
  const ctxValue = held && valueOf(held);
  if (!ctxValue) return undefined;
  let wrapped = skipOuter(ctxValue);
  let name: ts.Identifier | undefined;
  if (ts.isIdentifier(wrapped)) {
    const init = constantOf(a, wrapped);
    if (!a.symbolOf(wrapped) || !init) return undefined;
    name = wrapped;
    wrapped = skipOuter(init);
  }
  if (!ts.isCallExpression(wrapped) || !a.isWrapDB(wrapped)) return undefined;
  const given = skipOuter(wrapped.arguments[0]!);
  if (!ts.isObjectLiteralExpression(given)) return undefined;
  const registry = a.registryOf((skipOuter(wrapped.expression) as ts.PropertyAccessExpression).expression);
  const reads = new Set(registry ? triggerFns(a, registry).flatMap((f) => triggerReads(a, f)).filter((x) => x !== "ctx" && x !== "innerDb") : []);
  if (!reads.size) return undefined;

  const m = new Maker(a);
  const own = paramsOf(fn)[0]?.name;
  const raw = own && a.checker.getSymbolAtLocation(own);
  m.keys(given, reads, raw);
  if (!m.made.size && !m.whole && !m.why) return undefined;
  if (m.why) return { why: m.why };
  const hook = prop("onSuccess");
  const of: Answer = { input: fn, answer: answer!, given, raw, isEmpty, ...(name ? { wrapped: name } : {}), ...(hook ? { hook } : {}) };
  return m.whole ? readObject(a, m, m.whole, of) : readEach(a, m, of, registry);
}
/** What is left of the builder: whether that is nothing. */
function isWhole(a: Analysis, { input, answer, given, raw, isEmpty }: Answer, gone: ReadonlySet<ts.Node>): boolean {
  return isEmpty && given.properties.every((p) => gone.has(p) || (ts.isSpreadAssignment(p) && a.symbolOf(skipOuter(p.expression)) === raw)) && isOnly(input, gone, answer);
}

/** Each value by itself: a state for each key. */
function readEach(a: Analysis, m: Maker, of: Answer, registry: ts.VariableDeclaration | undefined): Result {
  const { hook, raw } = of;
  const inline = hook && (ts.isMethodDeclaration(hook) ? hook : valueOf(hook));
  const after = inline && (ts.isMethodDeclaration(inline) ? inline : readFn(a, inline));
  if (hook && (!after || paramsOf(after).length > 1)) return { why: WHY.shape };
  if (hook && after) {
    const scope: Scope = new Map();
    if (raw) scope.set(raw, { is: "ctx", fires: false });
    if (of.wrapped) scope.set(a.symbolOf(of.wrapped)!, { is: "ctx", fires: true });
    const got = paramsOf(after)[0]?.name;
    if (got && ts.isObjectBindingPattern(got)) {
      // (convex-helpers gives it the ctx that `input` got.)
      for (const x of got.elements) {
        const s = keyOf(x.propertyName ?? x.name) === "ctx" ? a.checker.getSymbolAtLocation(x.name) : undefined;
        if (s) scope.set(s, { is: "ctx", fires: false });
      }
    }
    m.run(after, scope);
    m.gone.add(hook);
  }
  const within = [...m.gone];
  m.heldElsewhere(within);
  m.dropHelpers(within);
  if (m.why) return { why: m.why };

  // In Ember a flush has the `ctx` of every mutation: nothing of a builder's but the states.
  for (const f of m.order) {
    const field = triggerReads(a, f.fn, f.arg).find((x) => !(f.fires && m.made.has(x)));
    if (field) return { why: WHY.reads(callText(f), field === "ctx" ? "what is not known" : `\`${field}\``) };
  }
  // In Convex a value that a flush fills again, itself or through a trigger, stays there: in Ember its own is written out as
  // well, and with one flushed before the mutation fails (`TxnStateFlushed`), also where a check after it would let it through.
  // (In Ember a write runs the triggers of every `Triggers`.)
  for (const [i, f] of m.order.entries()) {
    const before = new Set(m.order.slice(0, i + 1).map((x) => x.key));
    const run = new Set<FnNode>();
    const fire = (from: FnNode, at: number): void => {
      const tables = writtenBy(a, from, at);
      for (const r of a.triggerRegistrations) if (r.fn && !run.has(r.fn) && (tables.has(r.table) || tables.has(undefined))) {
        run.add(r.fn);
        fire(r.fn, 0);
      }
    };
    if (f.fires) fire(f.fn, f.arg);
    const reads = [...(f.fires ? triggerReads(a, f.fn, f.arg) : []), ...[...run].flatMap((t) => triggerReads(a, t))];
    const again = reads.find((key) => before.has(key));
    if (again) return { why: WHY.refills(again, callText(f), again === f.key) };
  }

  const states: State[] = [];
  for (const [key, made] of m.made) {
    const i = m.order.findIndex((x) => x.key === key);
    const flushed = m.order[i];
    if (flushed && flushed.at.getSourceFile() !== made.at.getSourceFile()) return { why: WHY.files(key) };
    states.push({ key, name: "", label: key, at: made.at, create: made.create, ...(flushed ? { flush: flushText(a, flushed), ...(m.order.length > 1 ? { order: i + 1 } : {}) } : {}) });
  }
  return { states, gone: m.gone, moved: new Set(), flushes: m.order.map((x) => ({ fn: x.fn, at: x.arg, fires: x.fires && registry! })), whole: isWhole(a, of, m.gone), tests: [] };
}

/** One object with all of them: one state, that `onSuccess` writes out as it is written. */
function readObject(a: Analysis, m: Maker, whole: Whole, of: Answer): Result {
  const { hook, input } = of;
  const { d, spread, keys } = whole;
  const inline = hook && (ts.isMethodDeclaration(hook) ? hook : valueOf(hook) && skipOuter(valueOf(hook)!));
  if (hook && (!inline || !isFnNode(inline) || !inline.body || paramsOf(inline).length || inline.asteriskToken || usesArguments(inline))) return { why: WHY.hook };
  const body = inline && (inline as FnNode).body;
  const st = d && (d.parent.parent as ts.VariableStatement);
  const moved = new Set<ts.Node>([spread, ...(st ? [st] : []), ...(hook ? [hook] : [])]);
  m.heldElsewhere([...moved]);
  if (m.why) return { why: m.why };
  const wrapped = of.wrapped && onlyDecl(a, of.wrapped);

  // What it uses of `input`: the two that a flush is given.
  const used = new Set<ts.Declaration>();
  let why: string | undefined;
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && !isMemberName(n)) {
      const by = a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? n.parent : n)?.declarations?.[0];
      if (by && by.getSourceFile() === n.getSourceFile() && !isIn(by, inline!) && !isTopLevel(by)) {
        if (by === d || by === wrapped) used.add(by);
        else why ??= (by === paramsOf(input)[0] ? WHY.raw : WHY.local)(n.text);
      }
    }
    ts.forEachChild(n, visit);
  };
  if (body) visit(body);
  if (why) return { why };
  if (d) {
    const at = new Uses(a).rebinds(d);
    if (at) return { why: WHY.changed(d.name.getText(), norm(at, 60), a.where(at)) };
  }
  const s = of.wrapped && a.symbolOf(of.wrapped);
  const field = body && s ? ctxReads(a, body, s).find((x) => !keys.includes(x)) : undefined;
  if (field) return { why: WHY.reads("onSuccess", field === "ctx" ? "what is not known" : `\`${field}\``) };

  const at = statementOf(whole.made);
  const made = skipOuter(whole.made);
  const label = d ? d.name.getText() : ts.isCallExpression(made) ? made.expression.getText() : "kept";
  const names = body && used.has(d!) ? [used.has(wrapped!) ? of.wrapped!.text : freshName(a, "ctx", [body], [d!.name.getText()]), d!.name.getText()] : used.size ? [of.wrapped!.text] : [];
  const kept: Kept = { name: "", label, at, input, made: whole.made, ...(d?.type ? { type: d.type } : {}), ...(body ? { flush: { body, names } } : {}) };
  return { states: keys.map((key) => ({ key, name: "", label, at, create: "", of: kept })), gone: new Set(), moved, object: whole, flushes: [], whole: isWhole(a, of, moved), tests: [] };
}
/** Whether `input` does nothing but make them and answer. */
function isOnly(fn: FnNode, gone: ReadonlySet<ts.Node>, answer: ts.Expression): boolean {
  if (!fn.body || !ts.isBlock(fn.body)) return true;
  return fn.body.statements.every((s) => gone.has(s) || (ts.isReturnStatement(s) && !!s.expression && skipOuter(s.expression) === skipOuter(answer)) || (ts.isVariableStatement(s) && s.declarationList.declarations.every((d) => !!d.initializer && ts.isCallExpression(skipOuter(d.initializer)) && /\.wrapDB$/.test((skipOuter(d.initializer) as ts.CallExpression).expression.getText()))));
}


// ------------------------------------------------------------------------------------------------ the whole app

interface Known {
  /** By the function `input` is. */
  by: Map<FnNode, Result | undefined>;
  reads: Map<string, StateReads>;
}
const known = new WeakMap<Analysis, Known>();

/** What the function of a `{ args, input }` keeps for triggers; `isEmpty`: it declares no arguments. */
export function statesOf(a: Analysis, fn: FnNode, isEmpty: boolean): Result | undefined {
  let k = known.get(a);
  if (!k) known.set(a, (k = { by: new Map(), reads: new Map() }));
  if (k.by.has(fn)) return k.by.get(fn);
  let out = readStates(a, fn, isEmpty);
  k.by.set(fn, out);
  if (out && !("why" in out)) {
    const all = out;
    const given = givenTo(fn);
    const reads = new Set<ts.Node>();
    const { gone, moved } = out;
    for (const s of out.states) {
      const r = readsOf(a, s.key, new Set([...gone, ...[...moved].filter((n) => ts.isSpreadAssignment(n) || ts.isStatement(n))]), fn, given, out.object);
      if ("why" in r) {
        out = r;
        break;
      }
      k.reads.set(s.key, r);
      for (const x of r.reads) reads.add(x);
    }
    const tests: ForTests[] = [];
    const apart = out === all ? usedApart(a, fn, (u) => {
      const of = all.whole ? forTests(a, u) : undefined;
      return !!of && !!tests.push(of);
    }) : undefined;
    all.tests = tests;
    if (apart) out = { why: WHY.apart(norm(outer(apart).parent, 60), a.where(apart)) };
    const made = out === all ? madeWith(a, fn) : undefined;
    const stray = made && strayUse(a, fn, all, reads, made);
    if (stray) out = { why: (Packaged.isCall(a, stray) ? WHY.packaged : WHY.use)(norm(stray, 60), a.where(stray)) };
    else if (out === all && !made) out = { why: WHY.hidden };
    k.by.set(fn, out);
  }
  return out;
}
/**
 * `return withRuns(ctx).ctx;`, in a function that no code of the app calls: only its tests do. In Ember its own `ctx` is that one. (What its
 * triggers fill is flushed there, which that function did not do: the item says so.)
 */
function forTests(a: Analysis, u: ts.Identifier): ForTests | undefined {
  let x = outer(u);
  const call = x.parent;
  if (!ts.isCallExpression(call) || call.expression !== x || call.arguments.length !== 1) return undefined;
  const [ctx] = call.arguments;
  x = outer(call);
  if (ts.isAwaitExpression(x.parent)) x = outer(x.parent);
  const at = x.parent;
  const fn = ts.findAncestor(at, isFnNode) as FnNode | undefined;
  if (!fn || !ts.isPropertyAccessExpression(at) || at.expression !== x || at.name.text !== "ctx" || at.questionDotToken || isAssigned(at)) return undefined;
  const d = ctx && ts.isIdentifier(ctx) ? onlyDecl(a, ctx) : undefined;
  if (!d || !ts.isParameter(d) || d.parent !== fn || d.initializer || d.dotDotDotToken || !usesOf(a, d.name)?.every((y) => !isAssigned(y))) return undefined;
  // `return withRuns(ctx).ctx`: its type is that of `ctx` then, so no other may be said of it.
  const to = outer(at).parent;
  if (!ts.isReturnStatement(to) && to !== fn && !(ts.isVariableDeclaration(to) && !to.type && isConstant(to) && !fn.type)) return undefined;
  const st = outer(fn).parent;
  if (ts.isVariableDeclaration(st) && st.type) return undefined;
  const name = ts.isFunctionDeclaration(fn) ? fn.name : ts.isVariableDeclaration(st) && isConstant(st) && ts.isIdentifier(st.name) ? st.name : undefined;
  return name && isTopLevel(ts.isFunctionDeclaration(fn) ? fn : st) && usesOf(a, name)?.every(inType) ? { at, ctx: ctx as ts.Identifier, fn } : undefined;
}

/**
 * The key an expression is a value of, where it is what a mutation keeps for its triggers and nothing else: `ctx.touched`, a member of the object that
 * a function is given it in, a parameter that every call gives one. It is an object that each mutation makes, and that ends with it.
 */
export function keptKey(a: Analysis, e: ts.Expression, seen: readonly ts.Node[] = []): string | undefined {
  const x = skipOuter(e);
  const same = (all: ReadonlyArray<ts.Expression | undefined> | undefined, d: ts.Node): string | undefined => {
    if (seen.includes(d) || !all?.length) return undefined;
    const keys = new Set(all.map((y) => y && keptKey(a, y, [...seen, d])));
    return keys.size === 1 ? [...keys][0] : undefined;
  };
  if (ts.isIdentifier(x)) {
    const d = onlyDecl(a, x);
    const init = constantOf(a, x);
    if (d && init) return same([init], d);
    if (d && ts.isParameter(d)) return same(argumentsOf(a, d), d);
    // `({ db, touched }) => …`, of an object written in each call.
    const of = d && ts.isBindingElement(d) && !d.dotDotDotToken && !d.initializer && usesOf(a, x)?.every((u) => !isAssigned(u)) ? d.parent.parent : undefined;
    const key = of && keyOf((d as ts.BindingElement).propertyName ?? (d as ts.BindingElement).name);
    return of && key !== undefined && ts.isParameter(of) && givenObjects(a, of, key) ? same(argumentsOf(a, of)?.map((y) => partOf(y, key)), of) : undefined;
  }
  if (!ts.isPropertyAccessExpression(x) || x.questionDotToken) return undefined;
  const key = x.name.text;
  const on = skipOuter(x.expression);
  const d = ts.isIdentifier(on) ? onlyDecl(a, on) : undefined;
  if (d && ts.isParameter(d) && givenObjects(a, d, key)) return same(argumentsOf(a, d)?.map((y) => partOf(y, key)), d);
  return a.ctxPath(on)?.length === 1 && keepsData(a, key) ? key : undefined;
}
/** What `{ db: ctx.innerDb, touched: ctx.touched }` has under a key. */
const partOf = (e: ts.Expression, key: string): ts.Expression | undefined => {
  const o = skipOuter(e);
  const p = ts.isObjectLiteralExpression(o) ? o.properties.find((x) => keyOf(x.name) === key) : undefined;
  return p && valueOf(p);
};

/** The module-level `WeakMap`s keyed by something that did not become a state after all: it is not known then that the key ends with the mutation. */
export function keptCachesItems(a: Analysis): void {
  if (!a.caches.byKept.length) return;
  const states = new Set(appStates(a).states.map((s) => s.key));
  for (const { keys, at, name, use, s } of a.caches.byKept) if ([...keys].some((k) => !states.has(k))) a.moduleState(s ?? { at, name, use, refs: [] });
}

const objects = new WeakMap<Analysis, Map<string, boolean>>();
/**
 * Whether every call gives a parameter an object that is written there, `note({ db: ctx.innerDb, touched: ctx.touched }, id)`, which has `key`: what the
 * function calls `c.touched` is that member, and no `ctx`'s.
 */
export function givenObjects(a: Analysis, param: ts.ParameterDeclaration, key: string): boolean {
  let all = objects.get(a);
  if (!all) objects.set(a, (all = new Map()));
  const id = `${key} ${param.getSourceFile().fileName}:${param.pos}`;
  const hit = all.get(id);
  if (hit !== undefined) return hit;
  // (One that calls itself.)
  all.set(id, false);
  const given = argumentsOf(a, param);
  const ok = !!given?.length && given.every((e) => {
    const x = skipOuter(e);
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((p) => !ts.isSpreadAssignment(p) && keyOf(p.name) !== undefined) && x.properties.some((p) => keyOf(p.name) === key);
    const d = ts.isIdentifier(x) ? onlyDecl(a, x) : undefined;
    return !!d && ts.isParameter(d) && ts.isIdentifier(d.name) && givenObjects(a, d, key);
  });
  all.set(id, ok);
  return ok;
}
/** Whether an expression is a `ctx`, also by a parameter of another type (`ctx: object`) that every call gives one. */
function isCtx(a: Analysis, e: ts.Expression, seen: readonly ts.Node[] = []): boolean {
  const path = a.ctxPath(e);
  if (path) return path.length === 1;
  const x = skipOuter(e);
  const d = ts.isIdentifier(x) ? onlyDecl(a, x) : undefined;
  if (!d || !ts.isParameter(d) || seen.includes(d)) return false;
  const given = argumentsOf(a, d);
  return !!given?.length && given.every((y) => isCtx(a, y, [...seen, d]));
}
/** What every call of its function gives a parameter; undefined when one may not be seen, or it is written to. */
function argumentsOf(a: Analysis, param: ts.ParameterDeclaration): ts.Expression[] | undefined {
  const fn = param.parent;
  if (!isFnNode(fn) || ts.isMethodDeclaration(fn) || param.dotDotDotToken || param.initializer || usesArguments(fn)) return undefined;
  if (ts.isIdentifier(param.name) && !usesOf(a, param.name)?.every((u) => !isAssigned(u))) return undefined;
  const held = outer(fn).parent;
  const name = ts.isFunctionDeclaration(fn) ? fn.name : ts.isVariableDeclaration(held) && isConstant(held) && ts.isIdentifier(held.name) ? held.name : undefined;
  const uses = name && usesOf(a, name)?.filter((u) => !inType(u));
  const i = fn.parameters.indexOf(param);
  const out: ts.Expression[] = [];
  for (const u of uses ?? []) {
    const call = outer(u).parent;
    if (!ts.isCallExpression(call) || call.expression !== outer(u) || call.arguments.some(ts.isSpreadElement) || !call.arguments[i]) return undefined;
    out.push(call.arguments[i]);
  }
  return uses && out;
}

/** Where the app reads `ctx.<key>`. */
export const readsOfState = (a: Analysis, key: string): StateReads => known.get(a)?.reads.get(key) ?? { reads: [], types: new Set() };

/**
 * The names of all of them, each given once: that of the constant (`touchedState`, which no file of the app has), and what `defineTxnState` calls it, for an app has no two of one name. In
 * the order of the files' paths and of what is written in them.
 */
export function nameStates(a: Analysis, states: readonly State[]): void {
  const given = new Set<string>();
  const give = (base: string, isTaken = (_: string): boolean => false): string => {
    let name = base;
    for (let i = 2; given.has(name) || isTaken(name); i++) name = `${base}${i}`;
    given.add(name);
    return name;
  };
  const inText = (name: string) => a.program.getSourceFiles().some((sf) => a.files.has(sf.fileName) && new RegExp(`(^|[^\\w$])${name.replace(/\$/g, "\\$")}($|[^\\w$])`).test(sf.text));
  const constant = (of: string) => give(`${of.replace(/[^A-Za-z0-9_$]/g, "_").replace(/^(\d)/, "_$1")}State`, inText);
  const [file, pos] = [(s: State) => a.rel(s.at.getSourceFile().fileName), (s: State) => (s.of?.made ?? s.at).pos];
  for (const s of [...states].sort((x, y) => (file(x) === file(y) ? pos(x) - pos(y) : file(x) < file(y) ? -1 : 1))) {
    if (!s.of) [s.label, s.name] = [give(s.key), constant(s.key)];
    else if (!s.of.name) [s.of.label, s.of.name] = [give(s.of.label), constant(s.of.label)];
    s.name = s.of?.name ?? s.name;
  }
}

/**
 * The builders that give the triggers of `registry` one of `keys`, as an item names them: those that write it in what they give `wrapDB`,
 * or, where none does, those that give it an object whose keys are not read.
 */
export function buildersThatAdd(a: Analysis, registry: ts.Symbol, keys: readonly string[]): string[] {
  const [sure, maybe] = [new Set<string>(), new Set<string>()];
  /** What the functions of a customization give to `wrapDB`. */
  const given = (fn: FnNode, seen: Set<FnNode>): ts.Expression[] => {
    const out: ts.Expression[] = [];
    if (seen.has(fn) || seen.size > 20) return out;
    seen.add(fn);
    const visit = (n: ts.Node): void => {
      ts.forEachChild(n, visit);
      if (!ts.isCallExpression(n)) return;
      const callee = skipOuter(n.expression);
      const f = ts.isIdentifier(callee) ? readFn(a, callee) : undefined;
      if (f) out.push(...given(f, seen));
      else if (n.arguments[0] && ts.isPropertyAccessExpression(callee) && callee.name.text === "wrapDB" && a.registryOf(callee.expression) === registry.valueDeclaration) out.push(n.arguments[0]);
    };
    visit(fn);
    return out;
  };
  const visit = (n: ts.Node): void => {
    ts.forEachChild(n, visit);
    const fn = ts.isCallExpression(n) && n.arguments[1] && CUSTOM_BUILDERS.has(a.importOf(n.expression)?.name ?? "") ? a.middlewareOf(n.arguments[1]) : undefined;
    for (const e of fn ? given(fn, new Set()) : []) {
      const has = (o: ts.ObjectLiteralExpression | undefined): boolean => !!o?.properties.some((p) => keys.includes(keyOf(p.name) ?? ""));
      const spread = [...(literalOf(a, e)?.properties ?? [])].filter((p): p is ts.SpreadAssignment => ts.isSpreadAssignment(p) && !a.isOwnCtx(p.expression));
      const name = `\`${a.nameOf(n as ts.CallExpression)}\` (${a.where(n)})`;
      if (has(literalOf(a, e)) || spread.some((p) => has(literalOf(a, p.expression)))) sure.add(name);
      else if (spread.length) maybe.add(name);
    }
  };
  a.eachFile(visit, (sf) => a.files.has(sf.fileName) && !sf.isDeclarationFile);
  return [...(sure.size ? sure : maybe)];
}

/** What the other builders add to `ctx`: each function of a customization, with the keys of what it answers. */
const adds = new WeakMap<Analysis, Map<FnNode, Set<string>>>();
function addedKeys(a: Analysis): ReadonlyMap<FnNode, ReadonlySet<string>> {
  let all = adds.get(a);
  if (all) return all;
  adds.set(a, (all = new Map()));
  const keys = (e: ts.Expression, to: Set<string>, depth = 0): void => {
    const x = skipOuter(e);
    if (ts.isCallExpression(x) && a.isWrapDB(x)) return keys(x.arguments[0]!, to, depth + 1);
    for (const p of (depth < 8 && literalOf(a, x)?.properties) || []) {
      if (ts.isSpreadAssignment(p)) keys(p.expression, to, depth + 1);
      const key = keyOf(p.name);
      if (key !== undefined) to.add(key);
      const v = key === "ctx" ? valueOf(p) : undefined;
      if (v) keys(v, to, depth + 1);
    }
  };
  const from = (e: ts.Expression | undefined, depth = 0): void => {
    const f = e && readFn(a, e);
    if (f) {
      const to = new Set<string>();
      for (const r of a.returnsOf(f)) if (r) keys(r, to);
      return void all!.set(f, to);
    }
    const x = e && skipOuter(e);
    if (!x || depth > 8) return;
    if (ts.isIdentifier(x)) return from(constantOf(a, x), depth + 1);
    if (ts.isCallExpression(x)) for (const y of x.arguments) from(y, depth + 1);
    for (const p of ts.isObjectLiteralExpression(x) ? x.properties : []) {
      if (ts.isMethodDeclaration(p)) {
        const to = new Set<string>();
        for (const r of a.returnsOf(p)) if (r) keys(r, to);
        all!.set(p, to);
      } else from(valueOf(p), depth + 1);
    }
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && CUSTOM_BUILDERS.has(a.importOf(n.expression)?.name ?? "")) from(n.arguments[1]);
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit, (sf) => a.files.has(sf.fileName) && !sf.isDeclarationFile);
  return all;
}

/** The literal given to `wrapDB`: what the `ctx` is that has them. */
function givenTo(input: FnNode): ts.ObjectLiteralExpression | undefined {
  let out: ts.ObjectLiteralExpression | undefined;
  const visit = (n: ts.Node): void => {
    const e = ts.isCallExpression(n) && /\bwrapDB$/.test(n.expression.getText()) && n.arguments[0] ? skipOuter(n.arguments[0]) : undefined;
    if (e && ts.isObjectLiteralExpression(e)) out ??= e;
    ts.forEachChild(n, visit);
  };
  visit(input);
  return out;
}
/** `C` of `<C extends LoanCtx>(ctx: C)`: the constraint, which says what `C` has. */
function boundOf(a: Analysis, type: ts.TypeNode): ts.TypeNode {
  const d = ts.isTypeReferenceNode(type) ? a.checker.getTypeFromTypeNode(type).symbol?.declarations?.[0] : undefined;
  return d && ts.isTypeParameterDeclaration(d) && d.constraint ? d.constraint : type;
}
/**
 * The type of a `ctx` that has a kept value, by where it is written. `"off"`: it says there what a value is, and loses the key. `"part"`: it
 * is a part of another type, which is looked at where that one is written (`type LoanCtx = MutationCtx & Kept`, `LoanCtx["db"]`,
 * `Pick<LoanCtx, "db">`). Any other place is not known, and refuses.
 */
function placeOf(a: Analysis, n: ts.TypeNode): "off" | "part" | undefined {
  const p = n.parent;
  if (ts.isParenthesizedTypeNode(p)) return placeOf(a, p);
  if (ts.isIntersectionTypeNode(p) || ts.isTypeAliasDeclaration(p) || (ts.isTypeOperatorNode(p) && p.operator === ts.SyntaxKind.KeyOfKeyword) || (ts.isIndexedAccessTypeNode(p) && p.objectType === n)) return "part";
  if (ts.isTypeReferenceNode(p) || ts.isExpressionWithTypeArguments(p)) return isPick(p) ? "part" : "off";
  if (ts.isCallExpression(p) || ts.isNewExpression(p) || ts.isUnionTypeNode(p) || ts.isArrayTypeNode(p) || ts.isTupleTypeNode(p) || ts.isOptionalTypeNode(p)) return "off";
  if (ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isFunctionLike(p) || ts.isNamedTupleMember(p) || ts.isMappedTypeNode(p)) return p.type === n ? "off" : undefined;
  if (ts.isTypeParameterDeclaration(p)) return p.constraint === n || p.default === n ? "off" : undefined;
  if (ts.isConditionalTypeNode(p)) return p.trueType === n || p.falseType === n ? "off" : undefined;
  // (`ctx as LoanCtx`)
  return (ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isTypeAssertionExpression(p)) && isCtx(a, p.expression) ? "off" : undefined;
}
/** `Pick<LoanCtx, …>`: which members of another type it has. */
const isPick = (n: ts.Node): n is ts.NodeWithTypeArguments => {
  const name = ts.isTypeReferenceNode(n) ? n.typeName : ts.isExpressionWithTypeArguments(n) ? n.expression : undefined;
  return !!name && ts.isIdentifier(name) && (PICKS.has(name.text) || name.text === "Extract" || name.text === "Exclude");
};
/** The files the app wrote, also those outside its folder that are not converted. */
const isWritten = (sf: ts.SourceFile): boolean => !sf.isDeclarationFile && !/\/(node_modules|_generated)\//.test(sf.fileName);

/** Every `ctx.<key>` of the app; why not, when one is something else, or may be. */
function readsOf(a: Analysis, key: string, gone: ReadonlySet<ts.Node>, input: FnNode, given: ts.ObjectLiteralExpression | undefined, object?: BuilderStates["object"]): StateReads | { why: string } {
  const { checker } = a;
  const out: StateReads = { reads: [], types: new Set() };
  let why = [...addedKeys(a)].some(([f, keys]) => f !== input && keys.has(key)) ? WHY.several(key) : undefined;
  const bad = (n: ts.Node) => void (why ??= WHY.read(key, a.where(n)));
  const ctx = given && checker.getTypeAtLocation(given);
  const kept = ctx && checker.getPropertyOfType(ctx, key);
  const isAny = (t: ts.Type) => !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
  /** Whether what is kept may be of a type. */
  const isValue = (type: ts.Type): boolean => {
    const [asked, has] = [type, kept ? checker.getTypeOfSymbol(kept) : type].map((t) => checker.getNonNullableType(t)) as [ts.Type, ts.Type];
    return isAny(asked) || isAny(has) || checker.isTypeAssignableTo(has, asked) || checker.isTypeAssignableTo(asked, has);
  };
  /**
   * Whether a value of a type may be that `ctx`: it asks for nothing that it does not have. (Whatever it says: `{ touched?: Set<string> }`
   * is what a helper calls its `ctx`.)
   */
  const mayBe = (type: ts.Type): boolean => {
    const t = checker.getNonNullableType(checker.getBaseConstraintOfType(type) ?? type);
    if (isAny(t) || !ctx || isAny(ctx) || !kept) return true;
    if (t.isUnion()) return t.types.some(mayBe);
    const p = checker.getPropertyOfType(t, key);
    if (!p) return true;
    if (!checker.getPropertiesOfType(t).every((x) => x.flags & ts.SymbolFlags.Optional || checker.getPropertyOfType(ctx, x.name))) return false;
    return isValue(checker.getTypeOfSymbol(p));
  };
  /** Of an object of the app that is written there, or of the class it is asked in: no `ctx`. */
  const isOther = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
    const o = init && skipOuter(init);
    if (o && ts.isObjectLiteralExpression(o)) return !gone.has(o) && !o.properties.some(ts.isSpreadAssignment) && o.properties.some((p) => keyOf(p.name) === key);
    const f = x.kind === ts.SyntaxKind.ThisKeyword ? ts.findAncestor(x, (n) => ts.isFunctionLike(n) && !ts.isArrowFunction(n)) : undefined;
    return !!f && ts.isClassLike(f.parent);
  };
  /** `put({ touched: new Set() } as LoanCtx)`: an object of the app that a helper may take for a `ctx`. One in a constant whose members are all that is read is none. */
  const isMadeUp = (o: ts.ObjectLiteralExpression): boolean => {
    const p = o.properties.find((x) => keyOf(x.name) === key && !gone.has(x));
    const value = p && valueOf(p);
    const type = value && checker.getTypeAtLocation(skipOuter(value));
    // (`{ touched: { create, flush } }` is the record that makes them: what is kept is data.)
    const isMaker = type?.getProperties().some((x) => !!x.valueDeclaration && a.inProject(x.valueDeclaration) && checker.getTypeOfSymbol(x).getCallSignatures().length > 0);
    if (!p || isMaker || (type && !isValue(type))) return false;
    const d = outer(o).parent;
    const uses = ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && a.inProject(d) ? usesOf(a, d.name) : undefined;
    return !uses?.every((u) => ts.isPropertyAccessExpression(outer(u).parent) && (outer(u).parent as ts.PropertyAccessExpression).expression === outer(u));
  };
  /** `c`, of `const note = (c: { db: Db; touched: Set<string> }) => …` whose every call gives it an object written there. */
  const isPart = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? onlyDecl(a, x) : undefined;
    return !!d && ((ts.isParameter(d) && givenObjects(a, d, key)) || isObject(d));
  };
  /** `runs`, the object that has all of them, and a parameter that is given nothing else. */
  const isObject = (d: ts.Declaration, seen: readonly ts.Declaration[] = []): boolean =>
    !!object?.d && (d === object.d || (ts.isParameter(d) && !seen.includes(d) && !!argumentsOf(a, d)?.length && argumentsOf(a, d)!.every((e) => {
      const by = ts.isIdentifier(skipOuter(e)) ? onlyDecl(a, skipOuter(e) as ts.Identifier) : undefined;
      return !!by && isObject(by, [...seen, d]);
    })));
  const isGiven = (o: ts.ObjectLiteralExpression): boolean => {
    const call = outer(o).parent;
    const f = ts.isCallExpression(call) ? readFn(a, call.expression) : undefined;
    const param = f && paramsOf(f)[(call as ts.CallExpression).arguments.indexOf(outer(o) as ts.Expression)];
    return !!param && givenObjects(a, param, key);
  };
  const isRead = (e: ts.Expression) => !isOther(e) && mayBe(checker.getTypeAtLocation(e));
  /** Whether a type has it, and the `db` of Convex: `all` that a `ctx` has, or some. */
  const ofCtx = (n: ts.TypeNode): "all" | "some" | undefined => {
    const t = checker.getTypeFromTypeNode(n);
    // (`C`, whose constraint has it, and `LoanCtx | null`, whose parts are looked at.)
    if (t.flags & ts.TypeFlags.TypeParameter || t.isUnion() || !checker.getPropertyOfType(t, key)) return undefined;
    const db = checker.getPropertyOfType(t, "db");
    const parts = (x: ts.Type): ts.Type[] => (x.isUnionOrIntersection() ? x.types.flatMap(parts) : [x]);
    if (db && parts(checker.getTypeOfSymbol(db)).some((x) => x.symbol?.declarations?.some((d) => CONVEX.test(d.getSourceFile().fileName)))) return ["auth", "storage"].every((x) => checker.getPropertyOfType(t, x)) ? "all" : "some";
    // (`Pick<LoanCtx, "touched">`)
    return isPick(n) && n.typeArguments?.[0] && ofCtx(n.typeArguments[0]) ? "some" : undefined;
  };
  /** `LoanCtx`, wherever it is written. */
  const typesOf = (n: ts.Node): void => {
    // (`ctx: LoanCtx` of a tuple is no type by itself, nor is what a class extends.)
    const is = ts.isTypeNode(n) && !ts.isNamedTupleMember(n) && !ts.isOptionalTypeNode(n) && !ts.isRestTypeNode(n) && !ts.isExpressionWithTypeArguments(n) ? ofCtx(n) : undefined;
    const at = is && placeOf(a, n as ts.TypeNode);
    if (is && at !== "part") {
      let whole: ts.Node = n;
      while (ts.isUnionTypeNode(whole.parent) || ts.isParenthesizedTypeNode(whole.parent)) whole = whole.parent;
      const p = whole.parent;
      const isObjects = ts.isParameter(p) && givenObjects(a, p, key);
      const cast = ts.isAsExpression(p) || ts.isTypeAssertionExpression(p) ? outer(p).parent : undefined;
      // `{ db: Db; touched: Set<string> }` may be that of an object of the app: a parameter, a variable and a cast say it by what they are
      // given (`visit`). (`(ctx as { db: Db; touched: Set<string> }).touched` is written anew as a whole.)
      const isSeen = is === "some" && (ts.isParameter(p) || ts.isVariableDeclaration(p) || (!!cast && ts.isPropertyAccessExpression(cast) && cast.name.text === key));
      if (!isObjects && !isSeen) {
        if (at && (is === "all" || cast)) return void out.types.add(n as ts.TypeNode);
        why ??= WHY.place(key, norm(n, 60), norm(p, 80), a.where(n));
      }
    }
    ts.forEachChild(n, typesOf);
  };
  /** Whether a parameter in the type of a function, which has it, is given a `ctx`, and whether something else. */
  const told = new Map<ts.ParameterDeclaration, Set<boolean>>();
  /** `run(ctx, body)`, of a `run` whose type says so: `(ctx: { db: Db; touched: Set<string> }, body: string) => void` is less than a `ctx`. */
  const ofValue = (call: ts.CallExpression): void => {
    const all = call.arguments.map((e) => isCtx(a, e));
    for (const [i, p] of (checker.getResolvedSignature(call)?.parameters ?? []).entries()) {
      const d = p.valueDeclaration;
      if (all[i] === undefined || !d || !ts.isParameter(d) || !d.type || !a.inProject(d) || (d.parent as ts.FunctionLikeDeclaration).body || !checker.getPropertyOfType(checker.getTypeFromTypeNode(d.type), key)) continue;
      told.set(d, (told.get(d) ?? new Set()).add(all[i]));
    }
  };
  const visit = (n: ts.Node): void => {
    if (gone.has(n) || (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n))) return;
    if (ts.isPropertyAccessExpression(n) && n.name.text === key && isPart(n.expression)) {
      // (It has none of the `ctx`.)
    } else if (ts.isPropertyAccessExpression(n) && n.name.text === key) {
      if (isCtx(a, n.expression) && a.inProject(n)) {
        if (isAssigned(n) || ts.isDeleteExpression(outer(n).parent)) bad(n);
        else {
          const by = readsOutside(a).get(n);
          if (by) why ??= WHY.outside(key, a.where(n), by);
          out.reads.push(n);
        }
      } else if (a.ctxPath(n.expression) || isRead(n.expression)) bad(n);
    } else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === key) {
      if (a.ctxPath(n.expression) || isRead(n.expression)) bad(n);
    } else if (ts.isElementAccessExpression(n) && isCtx(a, n.expression) && !ts.isStringLiteralLike(n.argumentExpression)) bad(n);
    else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && !n.dotDotDotToken && keyOf(n.propertyName ?? n.name) === key) {
      const of = n.parent.parent;
      const from = ts.isVariableDeclaration(of) ? of.initializer : undefined;
      if (from ? isPart(from) : ts.isParameter(of) && (givenObjects(a, of, key) || isObject(of))) return ts.forEachChild(n, visit);
      if (from ? isCtx(a, from) || isRead(from) : mayBe(checker.getTypeAtLocation(n.parent))) bad(n);
    } else if (ts.isObjectLiteralExpression(n) && n !== object?.literal && !isAssigned(n) && !isGiven(n) && (isMadeUp(n) || (n.properties.some((p) => keyOf(p.name) === key && !gone.has(p)) && n.properties.some((p) => ts.isSpreadAssignment(p) && isCtx(a, p.expression))))) bad(n);
    else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword && ts.isStringLiteralLike(skipOuter(n.left)) && (skipOuter(n.left) as ts.StringLiteralLike).text === key) bad(n);
    else if (ts.isParameter(n) && n.type && a.inProject(n) && n !== paramsOf(input)[0] && ts.isIdentifier(n.name) && (a.ctxPath(n.name) || isCtx(a, n.name)) && !givenObjects(a, n, key) && checker.getTypeAtLocation(n).getProperty(key)) out.types.add(boundOf(a, n.type));
    else if (ts.isVariableDeclaration(n) && n.type && n.initializer && a.inProject(n) && isCtx(a, n.initializer) && checker.getTypeAtLocation(n).getProperty(key)) out.types.add(n.type);
    else if (ts.isCallExpression(n) && a.inProject(n)) ofValue(n);
    ts.forEachChild(n, visit);
  };
  a.eachFile(visit, isWritten);
  for (const [d, is] of told) {
    if (is.size > 1) bad(d);
    if (is.has(true)) out.types.add(d.type!);
  }
  a.eachFile((sf) => typesOf(sf), (sf) => a.files.has(sf.fileName) && !sf.isDeclarationFile);
  return why ? { why } : out;
}

const data = new WeakMap<Analysis, Map<string, boolean>>();
/** Whether what the app puts on a `ctx` under this name is data and nothing else, wherever it does: it writes to no table. */
export function keepsData(a: Analysis, key: string): boolean {
  let all = data.get(a);
  if (!all) {
    const made: Map<string, boolean> = (all = new Map());
    data.set(a, made);
    const every = new Set(a.triggerRegistrations.flatMap((r) => (r.fn ? triggerReads(a, r.fn) : [])));
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && a.isWrapDB(n) && a.ctxPath(n.arguments[0]!)?.length !== 1) {
        const o = literalOf(a, n.arguments[0]!);
        const fn = ts.findAncestor(n, isFnNode);
        const own = paramsOf(fn)[0]?.name;
        for (const k of every) {
          const m = new Maker(a);
          if (o) m.keys(o, new Set([k]), own && a.checker.getSymbolAtLocation(own));
          // (`box.ctx = running`, once it was made.)
          if (o) m.heldElsewhere([o, ...m.gone, ...(fn ? a.hooksOf(fn) : [])]);
          if (!o || m.why || m.made.has(k) || m.whole) made.set(k, made.get(k) !== false && !!o && !m.why);
        }
      }
      ts.forEachChild(n, visit);
    };
    a.eachFile(visit, (sf) => a.files.has(sf.fileName) && !sf.isDeclarationFile);
  }
  return all.get(key) ?? false;
}
