// The options that an app gives the classes and the functions of a component with a `/convex` entry (`ember migrate convex`, #239): each
// is one that the entry takes, with a value it takes, or it is an item. What it takes is read from its types (component-entries.ts);
// the values that only the code refuses are here, by hand.

import ts from "typescript";
import { isAsync, keyOf, lastOf, norm, outerOf, skipOuter, writeOf, type Analysis, type FnNode } from "./analyze.ts";
import type { EntryModule, OptionShape } from "./component-calls.ts";

type Value = string | number | boolean | null | undefined;
/** What the options are given to. */
interface To {
  of: EntryModule;
  name: string;
  /** Whether a field that it does not have is refused there, and not only never read. */
  isStrict: boolean;
  /** Whether it takes all that Convex's does: what is not read here is no item. */
  isAll: boolean;
}
interface Rule {
  takes: string;
  is: (v: Value) => boolean;
  /** A value that is not read in the code is let be: a call with one that is refused fails, and says why. */
  isLoose?: true;
  /** A number that is not read in the code is let be, where it is written out as this option: what Convex takes is taken as it is there. */
  isAnyNumber?: true;
}
const above = (n: number, takes: string): Rule => ({ takes, is: (v) => typeof v === "number" && v > n && Number.isFinite(v) });
const from = (n: number, takes: string): Rule => ({ takes, is: (v) => typeof v === "number" && v >= n && Number.isFinite(v) });
const whole = (max: number): Rule => ({ takes: `a whole number from 1 to ${max}`, is: (v) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max });
const only = (value: Value, takes = `only \`${JSON.stringify(value)}\``): Rule => ({ takes, is: (v) => v === value });
/** By the Convex package and the option's name, wherever it is in what is given. A function that is given for one is no value: refused. */
const VALUES: Readonly<Record<string, Readonly<Record<string, Rule>>>> = {
  "@convex-dev/workpool": { maxParallelism: whole(1000), maxAttempts: whole(Number.MAX_SAFE_INTEGER), base: { takes: "a number from 1 up", is: (v) => typeof v === "number" && v >= 1 } },
  "@convex-dev/rate-limiter": { rate: { ...from(0, "a number from 0 up"), isAnyNumber: true }, period: { ...above(0, "a number above 0"), isAnyNumber: true }, capacity: { ...from(0, "a number from 0 up"), isAnyNumber: true }, shards: only(1), applyUpdates: only("transactionally") },
  "@convex-dev/migrations": { batchSize: { ...whole(4096), isLoose: true }, defaultBatchSize: { ...whole(4096), isLoose: true } },
  "@convex-dev/agent": { vectorSearch: only(false), textSearch: only(false, "only `false`, unless the component is installed with `{ config: { search: true } }`") },
};
/** What Convex's have and the entries have not: looked for by the type of what is no literal. (Of a literal, every key is looked at.) */
const NOT_THERE: Readonly<Record<string, ReadonlySet<string>>> = {
  "@convex-dev/agent": new Set(["agentForToolCtx", "createStream", "embedding", "embeddingModel", "embeddings", "endsFromHooks", "failPendingSteps", "fileIds", "generate", "getEmbedding", "idempotencyKey", "onSaveMessages", "pendingMessageId", "previousStep", "textEmbeddingModel"]),
};
/**
 * The functions whose options are not all of Convex's (by hand, by its published types). Of the others, options that are not read here
 * are no item, unless a value of `VALUES` may be among them.
 */
const DIFFERS: Readonly<Record<string, ReadonlySet<string>>> = {
  "@convex-dev/agent": new Set(["Agent", "Agent.saveMessage", "Agent.saveMessages", "Agent.saveObject", "Agent.saveStep", "Agent.updateMessage", "fetchContextMessages", "fetchContextWithPrompt", "saveMessage", "saveMessages", "startGeneration"]),
};
/** Numbers that the entries export. */
const NUMBERS: Readonly<Record<string, number>> = { SECOND: 1000, MINUTE: 60_000, HOUR: 3_600_000, DAY: 86_400_000, WEEK: 604_800_000 };
/** The methods of the thread that `continueThread` and `createThread` give: those of `Agent`, without the ctx and the thread. */
const OF_THREAD = new Set(["generateText", "streamText", "generateObject", "streamObject"]);
/** What a function of a component is given to: its arguments come after it. */
const RUNS = new Set(["runQuery", "runMutation", "runAction"]);

export class ComponentOptions {
  private readonly a: Analysis;
  private readonly said = new Set<string>();
  constructor(a: Analysis) {
    this.a = a;
  }

  /** The items of a `new`, a `super` or a call. */
  look(n: ts.CallExpression | ts.NewExpression): void {
    const made = ts.isNewExpression(n) ? this.a.components.classOf(n.expression) : n.expression.kind === ts.SyntaxKind.SuperKeyword ? this.a.components.classOf(baseOf(n)) : undefined;
    if (made) return this.given(n, made.of, made.name, made.of.entry.options[made.name] ?? []);
    if (!ts.isCallExpression(n)) return;
    const c = this.a.components.called(n);
    if (c) return this.given(n, c.of, c.name, c.of.entry.options[c.name] ?? []);
    const agent = this.a.components.used("@convex-dev/agent");
    const callee = skipOuter(n.expression);
    if (!agent || !ts.isPropertyAccessExpression(callee) || !OF_THREAD.has(callee.name.text)) return;
    const name = `Agent.${callee.name.text}`;
    const all = agent.entry.options[name] ?? [];
    // (`thread.streamText({ prompt }, options)`; of an agent that is not followed: `agent.streamText(ctx, { threadId }, { prompt }, options)`.)
    this.given(n, agent, name, n.arguments.length > 2 ? all : all.slice(2));
  }
  private given(n: ts.CallExpression | ts.NewExpression, of: EntryModule, name: string, shapes: ReadonlyArray<OptionShape | undefined>): void {
    const args = n.arguments ?? [];
    const at = args.findIndex(ts.isSpreadElement);
    const to = (shape: OptionShape): To => ({ of, name, isStrict: false, isAll: !DIFFERS[of.from]?.has(name) && !hasRule(shape, VALUES[of.from] ?? {}) });
    if (at >= 0 && shapes.some((s, i) => s !== undefined && i >= at && !to(s).isAll)) return this.unread(args[at]!, { of, name, isAll: false });
    shapes.forEach((shape, i) => shape !== undefined && args[i] && this.check(args[i], shape, to(shape)));
  }
  /** `ctx.runMutation(components.workpool.lib.cancel, args)`, whose args are checked field by field; false: not given to one of these. */
  ofFunction(ref: ts.Expression, of: EntryModule, name: string, shape: OptionShape): boolean {
    const call = ref.parent;
    const callee = ts.isCallExpression(call) ? skipOuter(call.expression) : undefined;
    if (!callee || !ts.isPropertyAccessExpression(callee)) return false;
    const args = (call as ts.CallExpression).arguments;
    const at = RUNS.has(callee.name.text) ? 0 : callee.name.text === "runAfter" || callee.name.text === "runAt" ? 1 : -1;
    if (at < 0 || args[at] !== ref) return false;
    if (args[at + 1]) this.check(args[at + 1]!, shape, { of, name, isStrict: true, isAll: false });
    return true;
  }

  private check(e: ts.Expression, shape: OptionShape, to: To, key = "", depth = 0): void {
    if (depth > 24) return this.unread(e, to);
    const rule = key && Object.hasOwn(VALUES[to.of.from] ?? {}, key) ? VALUES[to.of.from]![key]! : Array.isArray(shape) ? oneOf(shape as readonly Value[]) : undefined;
    if (rule) return this.value(e, rule, to, key);
    if (shape === 1 || Array.isArray(shape)) return;
    const of = shape as Readonly<Record<string, OptionShape>>;
    const x = skipOuter(e);
    const again = (y: ts.Expression) => this.check(y, shape, to, key, depth + 1);
    if (ts.isConditionalExpression(x)) return void [x.whenTrue, x.whenFalse].forEach(again);
    if (ts.isBinaryExpression(x) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(x.operatorToken.kind)) {
      // (`...(late && { runAfter: 10 })`: what is spread of a text or a number has no option.)
      return void [...(x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [] : [x.left]), x.right].forEach(again);
    }
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    if (init && (isLiteral(init) || this.returned(init))) return this.isLeftAlone(this.a.declOf(x as ts.Identifier)!) ? again(init) : this.unread(x, to);
    const member = this.memberOf(x);
    if (member) return again(member);
    const made = this.returned(x);
    if (made) return this.isNew(made.of, shape, `${to.of.from} ${to.name} ${key}`) ? made.all.forEach(again) : undefined;
    if (ts.isArrayLiteralExpression(x) && of["*"]) return x.elements.forEach((y) => (ts.isSpreadElement(y) ? again(y.expression) : this.check(y, of["*"]!, to, "", depth + 1)));
    if (!ts.isObjectLiteralExpression(x)) return this.typed(x, shape, to);
    for (const p of x.properties) {
      if (ts.isSpreadAssignment(p)) {
        again(p.expression);
        continue;
      }
      const name = keyOf(p.name);
      if (name === undefined && !of["*"]) this.unread(p, to);
      const inner = of["*"] ?? (name !== undefined && Object.hasOwn(of, name) ? of[name] : undefined);
      if (inner === undefined) {
        if (name !== undefined) this.missing(p, name, to);
        continue;
      }
      const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
      const on = of["*"] ? "" : name!;
      if (value) this.check(value, inner, to, on, depth + 1);
      // (A method: `maxParallelism() { … }`.)
      else if (on && Object.hasOwn(VALUES[to.of.from] ?? {}, on)) this.refused(p, on, VALUES[to.of.from]![on]!, to);
    }
  }
  /** `perDay(plan)`, of a function of the app each of whose returns is an object that is written there: a new one for each call. */
  private returned(e: ts.Expression): { of: FnNode; all: ts.Expression[] } | undefined {
    const x = skipOuter(e);
    const callee = ts.isCallExpression(x) && !x.questionDotToken ? skipOuter(x.expression) : undefined;
    // (By its own name: a member of an object or of a class may be another function's by then.)
    const of = callee && ts.isIdentifier(callee) ? this.a.functionOf(callee) : undefined;
    if (!of || isAsync(of) || (!ts.isArrowFunction(of) && of.asteriskToken)) return undefined;
    const all = this.a.returnsOf(of);
    return all.length && all.every((r) => r !== null && ts.isObjectLiteralExpression(skipOuter(r))) ? { of, all: all as ts.Expression[] } : undefined;
  }
  /** Whether what a function returns was not looked at yet as these options: once is all, however many calls and ways there are. */
  private isNew(of: FnNode, shape: OptionShape, to: string): boolean {
    const all = this.looked.get(of) ?? [];
    if (all.some((y) => y.shape === shape && y.to === to)) return false;
    this.looked.set(of, [...all, { shape, to }]);
    return true;
  }
  private readonly looked = new Map<FnNode, ReadonlyArray<{ shape: OptionShape; to: string }>>();
  /** `limits.borrow`, of a `const` that is an object written out and only read: what it holds. */
  private memberOf(x: ts.Expression): ts.Expression | undefined {
    if (!ts.isPropertyAccessExpression(x)) return undefined;
    const on = skipOuter(x.expression);
    const o = ts.isIdentifier(on) ? this.a.constInit(on) : this.memberOf(on);
    const literal = o && skipOuter(o);
    if (!literal || !ts.isObjectLiteralExpression(literal) || (ts.isIdentifier(on) && !this.isLeftAlone(this.a.declOf(on)!))) return undefined;
    const p = literal.properties.every((y) => keyOf(y.name) !== undefined) ? lastOf(literal, x.name.text) : undefined;
    return p && ts.isPropertyAssignment(p) ? p.initializer : undefined;
  }
  /** Whether a `const` of options is only read: `limits.borrow = …`, `Object.assign(limits, …)` or a function that is given it may change them. */
  private isLeftAlone(d: ts.Node): boolean {
    const known = this.alone.get(d);
    if (known !== undefined) return known;
    const is = this.isOnlyRead(d);
    this.alone.set(d, is);
    return is;
  }
  private readonly alone = new Map<ts.Node, boolean>();
  private isOnlyRead(d: ts.Node): boolean {
    return this.a.references.of(d).every((r) => {
      let at = outerOf(r);
      for (let p = at.parent; (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === at; p = at.parent) at = outerOf(p);
      const p = at.parent;
      if (writeOf(at as ts.Expression) !== undefined || ts.isDeleteExpression(p)) return false;
      if (at !== outerOf(r) && isPlain(this.a.checker.getTypeAtLocation(at))) return !(ts.isCallExpression(p) && p.expression === at);
      if (ts.isNewExpression(p)) return !!this.a.components.classOf(p.expression);
      if (ts.isCallExpression(p)) return p.expression.kind === ts.SyntaxKind.SuperKeyword || !!this.a.components.called(p);
      return ts.isSpreadAssignment(p) || ts.isSpreadElement(p) || ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isVariableDeclaration(p) || ts.isConditionalExpression(p) || ts.isTypeNode(p) || ts.isTypeQueryNode(p) || ts.isExportSpecifier(p) || ts.isExportAssignment(p);
    });
  }
  /** What is not written there: by its type, whose names are known; of one that says nothing, nothing is. */
  private typed(x: ts.Expression, shape: OptionShape, to: To): void {
    const { checker } = this.a;
    const gone = NOT_THERE[to.of.from];
    const values = VALUES[to.of.from] ?? {};
    const visit = (t: ts.Type, of: OptionShape, depth: number): string | undefined | false => {
      if (of === 1 || depth > 6) return undefined;
      if (t.isUnion()) return t.types.map((y) => visit(y, of, depth)).find((y) => y !== undefined);
      if (t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never)) return undefined;
      if (Array.isArray(of)) return (t.isLiteral() && of.includes(t.value as string)) || (t.flags & ts.TypeFlags.BooleanLiteral && of.includes(checker.typeToString(t) === "true")) ? undefined : false;
      if (t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike)) return undefined; // (`enabled && options`)
      const bound = t.flags & ts.TypeFlags.Instantiable ? checker.getBaseConstraintOfType(t) : t;
      if (!bound || bound.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)) return false;
      const names = of as Readonly<Record<string, OptionShape>>;
      if (names["*"]) {
        const each = checker.getIndexTypeOfType(bound, checker.isArrayLikeType(bound) ? ts.IndexKind.Number : ts.IndexKind.String);
        const all = each ? [each] : bound.getProperties().map((p) => checker.getTypeOfSymbolAtLocation(p, x));
        return all.map((y) => visit(y, names["*"]!, depth + 1)).find((y) => y !== undefined);
      }
      if (checker.getIndexTypeOfType(bound, ts.IndexKind.String)) return false;
      for (const p of checker.getPropertiesOfType(bound)) {
        if (!Object.hasOwn(names, p.name)) {
          // (One that neither has is read by nobody; a function of a component refuses it. The `id` in Convex's type of
          // `paginationOpts` is for its own client, and no page that is asked for in Ember has one.)
          if ((to.isStrict && !(p.name === "id" && Object.hasOwn(names, "numItems"))) || gone?.has(p.name)) return p.name;
          continue;
        }
        const own = checker.getTypeOfSymbolAtLocation(p, x);
        if (Object.hasOwn(values, p.name) && !values[p.name]!.isLoose && !isGood(checker, own, values[p.name]!)) return false;
        const hit = Object.hasOwn(values, p.name) ? undefined : visit(own, names[p.name]!, depth + 1);
        if (hit !== undefined) return hit;
      }
      return undefined;
    };
    const hit = visit(checker.getTypeAtLocation(x), shape, 0);
    if (hit === false) this.unread(x, to);
    else if (hit !== undefined) this.missing(x, hit, to);
  }

  private value(e: ts.Expression, rule: Rule, to: To, key: string): void {
    const all = this.valuesOf(e);
    const bad = all?.find((v) => v !== undefined && v !== null && !rule.is(v));
    const isLetBe = (): boolean => !!rule.isLoose || isGood(this.a.checker, this.a.checker.getTypeAtLocation(e), rule) || (!!rule.isAnyNumber && isNumber(this.a.checker.getTypeAtLocation(skipOuter(e)), rule));
    if (all ? bad !== undefined : !isLetBe()) this.refused(e, key, rule, to, all ? undefined : "is not read here, and ");
  }
  /** The values that an expression may have, by the literals that make it; undefined: they are not all seen. */
  private valuesOf(e: ts.Expression, depth = 0): Value[] | undefined {
    const x = skipOuter(e);
    if (depth > 16) return undefined;
    const of = (y: ts.Expression) => this.valuesOf(y, depth + 1);
    if (ts.isStringLiteralLike(x)) return [x.text];
    if (ts.isNumericLiteral(x)) return [Number(x.text)];
    if (x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword) return [x.kind === ts.SyntaxKind.TrueKeyword];
    if (x.kind === ts.SyntaxKind.NullKeyword) return [null];
    if (ts.isIdentifier(x) && x.text === "undefined") return [undefined];
    if (ts.isConditionalExpression(x)) {
      const [a, b] = [of(x.whenTrue), of(x.whenFalse)];
      return a && b && [...a, ...b];
    }
    if (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.MinusToken) return of(x.operand)?.map((v) => -(v as number));
    if (ts.isBinaryExpression(x)) {
      const op = OPS[x.operatorToken.kind];
      const [a, b] = op ? [of(x.left), of(x.right)] : [];
      return a && b && [...a, ...b].every((v) => typeof v === "number") ? [...new Set(a.flatMap((l) => b.map((r) => op!(l as number, r as number))))] : undefined;
    }
    const member = this.memberOf(x);
    if (member) return of(member);
    const name = this.a.components.imported(x)?.name;
    if (name !== undefined && Object.hasOwn(NUMBERS, name)) return [NUMBERS[name]!];
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    return init && of(init);
  }

  private missing(at: ts.Node, key: string, to: To): void {
    this.say(at, `the option \`${key}\` of \`${to.name}\` (${to.of.from}): ${to.of.module} does not take it. ${readme(to.of)}`);
  }
  private refused(at: ts.Node, key: string, rule: Rule, to: To, how = ""): void {
    this.say(at, `\`${key ? `${key}: ` : ""}${norm(at, 40)}\` of \`${to.name}\` (${to.of.from}): ${how}${to.of.module} takes ${rule.takes}. ${readme(to.of)}`);
  }
  private unread(at: ts.Node, { of, name, isAll }: Pick<To, "of" | "name" | "isAll">): void {
    if (isAll) return;
    this.say(at, `\`${norm(at, 60)}\`, among the options of \`${name}\` (${of.from}), is not read here, and ${of.module} does not take all that Convex's does: check what it has. ${readme(of)}`);
  }
  /** (Two pools may be given one constant.) */
  private say(at: ts.Node, message: string): void {
    const id = `${at.getSourceFile().fileName}:${at.pos}:${message}`;
    if (this.said.has(id)) return;
    this.said.add(id);
    this.a.find(at, "manual", "convex-component", message);
  }
}
export const readme = (of: EntryModule): string => `What is not there, and what differs: "Coming from Convex" in the README of ${of.entry.to}`;

/** Whether one of its options, at any depth, is one of which only some values are taken. */
const hasRule = (shape: OptionShape, rules: Readonly<Record<string, Rule>>): boolean => shape !== 1 && !Array.isArray(shape) && Object.entries(shape).some(([k, x]) => (Object.hasOwn(rules, k) && !rules[k]!.isLoose) || hasRule(x as OptionShape, rules));

const OPS: Readonly<Partial<Record<ts.SyntaxKind, (a: number, b: number) => number>>> = {
  [ts.SyntaxKind.AsteriskToken]: (a, b) => a * b,
  [ts.SyntaxKind.PlusToken]: (a, b) => a + b,
  [ts.SyntaxKind.MinusToken]: (a, b) => a - b,
  [ts.SyntaxKind.SlashToken]: (a, b) => a / b,
};
const oneOf = (all: readonly Value[]): Rule => ({ takes: all.length === 1 ? `only \`${JSON.stringify(all[0])}\`` : `one of ${all.map((v) => `\`${JSON.stringify(v)}\``).join(", ")}`, is: (v) => all.includes(v) });
/** Whether every value of a type is one that the rule takes: a union of literals. */
function isGood(checker: ts.TypeChecker, t: ts.Type, rule: Rule): boolean {
  if (t.isUnion()) return t.types.every((x) => isGood(checker, x, rule));
  if (t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Never)) return true;
  if (t.flags & ts.TypeFlags.BooleanLiteral) return rule.is(checker.typeToString(t) === "true");
  return t.isLiteral() && typeof t.value !== "object" && rule.is(t.value);
}
/** A number of which no more is known (never `any`), or one of a union that the rule takes; or none (`capacity?: number`), which the entry takes as Convex does. */
const isNumber = (t: ts.Type, rule: Rule): boolean => (t.isUnion() ? t.types.every((x) => isNumber(x, rule)) : t.isNumberLiteral() ? rule.is(t.value) : !!(t.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.Undefined)));
/** A number, a text: what is read of it changes nothing. */
const isPlain = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(isPlain) : !!(t.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
const isLiteral = (e: ts.Expression): boolean => {
  const x = skipOuter(e);
  return ts.isObjectLiteralExpression(x) || ts.isArrayLiteralExpression(x) || ts.isConditionalExpression(x) || ts.isIdentifier(x);
};
/** `super(...)`: the class that is extended. */
function baseOf(n: ts.CallExpression): ts.Expression | undefined {
  let c: ts.Node = n;
  while (c.parent && !ts.isClassLike(c)) c = c.parent;
  return ts.isClassLike(c) ? c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression : undefined;
}
