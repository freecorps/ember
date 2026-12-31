// What outlives a call (#238): a variable of a module, a static field, `globalThis.x`, what a function called as the module
// loads leaves to the functions it makes. One isolate serves several shards, so what one tenant's call leaves there may
// answer another's. Such a value is left alone only when every use of it is one of those known here to change nothing: to
// read a member, to call a method that only looks, to go over it, to give it to a function of the app that does no more than
// that with it. Any other use, known or not, is enough to refuse. Nothing here asks whether a write happens.
//
// A copy (`[...kept]`, `kept.filter(…)`, `{ kept }`) is the call's own, and what is in it is not: `own` is the name it has
// there, "*" for any, and "" for the value itself; two of them, "*/of", in a list of objects (`kept.map((x) => ({ of: x }))`).
//
// A constant that nothing is seen to write to, made of plain objects, lists, texts, numbers and functions of the app, is not
// refused for a use that cannot be followed: its objects and lists are frozen as its module has loaded (`deepFreeze` of
// @freecorps/ember-server), so a write that was not seen throws (`caught`: where a `try` has what it throws, which has an item of its own).
import ts from "typescript";
import { inType, isAsync, isFnNode, keyOf, LOGICAL, LOGICAL_ASSIGN, norm, paramsOf, skipOuter, writeOf, type Analysis, type FnNode } from "./analyze.ts";
import { isNull, outer, SAME } from "./held.ts";
import { ANSWERS, ANSWERS_ANEW, ASKED, isKeeper, keepsNothing, SENT } from "./keeps-nothing.ts";
import { namedInPackage } from "./named-in-package.ts";
import { isTest } from "./references.ts";

/** One that is refused: `at`, where it is declared; `use`, the first use that is not known to be safe; `refs`, all that name it; `whole`, where its module or its class is taken whole. */
export interface State {
  at: ts.Node;
  name: string;
  use: ts.Node;
  refs: readonly ts.Expression[];
  whole?: readonly ts.Node[];
  /** Nothing is seen to write to it, and all of it can be frozen: what `deepFreeze` is given as its module has loaded. */
  freeze?: string;
  /** With `freeze`: the first call that may write to it and is where what it throws is caught. */
  caught?: ts.Node | undefined;
  /** What a function that makes it writes into what a package answered: a write that a copy of the answer would take. */
  copy?: ts.Node | undefined;
  /** With `use`: it is a package's, known to keep what it is given, and is given there something of a call. */
  given?: boolean | undefined;
  /** It is a package's, and nothing says that it keeps what a call gives it at `use`: to look at, and no reason to leave the functions as they are. */
  may?: boolean | undefined;
  /** What it keeps is a Promise that this starts in a call (`startsPromise`); and how to keep what it gives, where that may be kept. */
  promise?: ts.Node | undefined;
  awaited?: string | undefined;
}
/** `by`: the function that got the value by a parameter, or as its `this`: what it gives back is said, for its call to follow. `load`: one that runs as the module loads. */
interface Home {
  by?: FnNode | undefined;
  load?: FnNode | undefined;
  /** The package that made it: what it is given of a call is looked at (keeps-nothing.ts). */
  made?: string | undefined;
  /** With `made`: it is a function. */
  isFn?: boolean | undefined;
  /** A package may have made it, and nothing says what it is: this is asked only where it is called itself. */
  may?: string | undefined;
  /** What a package made is in it that is known to keep what it is given (`isKeeper`); "captured": in a function of the app, which was given that. */
  keeps?: "itself" | "captured" | undefined;
  /** What it answers may be one object for all: a schema has it (`.catch([])`), or the app put it there as the module loaded (`cache.set("a", [])`). */
  isShared?: boolean | undefined;
  /** It is what a package answered, which may be one for all: what is done to that is `Query.may`. */
  isAnswer?: boolean | undefined;
}
/** The names that a test has found to be something: by a member of them that it read, or since it is true. */
type Found = Map<ts.Declaration, "read" | "true">;
interface Query {
  seen: Map<ts.Node, Set<string>>;
  back: Set<string>;
  use?: ts.Node | undefined;
  /** The first use that is known to change it; and those that do as a module loads. */
  write?: ts.Node | undefined;
  loads: Set<ts.Node>;
  /** The first call that is not known, and the first of these that is where a `try` or a `.catch()` has what it throws. */
  call?: ts.Node | undefined;
  /** The first call that gives what a package made, and is known to keep it, something of the call (`State.given`): nothing that is frozen would stop it. */
  gave?: ts.Node | undefined;
  /** The same where nothing says that the package keeps it; and what a package answered, where the function gives that back. */
  may?: ts.Node | undefined;
  answers: Set<string>;
  caught?: ts.Node | undefined;
  /** The calls of a function that is in the value, by its name there ("*": it is not known): safe when each that may be there is. */
  own: Map<string, { at: ts.Node; caught: boolean }>;
  /** As its module loads it gets another name, by which something may be put in it. */
  named: boolean;
}
type Summary = Omit<Query, "seen">;
/** What is known so far of a function's answer, the round it was looked at last, and how much of it there was when it was first read in that round. */
interface Asked {
  sum: Summary;
  round: number;
  read: string | undefined;
}
const sizeOf = (s: Summary): string => [s.use, s.write, s.call, s.gave, s.may, s.caught, s.named].map((x) => (x ? 1 : 0)).join("") + [s.back.size, s.answers.size, s.loads.size, s.own.size, [...s.own.values()].filter((x) => x.caught).length].join();
/** Whether each parameter of a function is given only what is the app's own data. */
type Given = ReadonlyMap<ts.Node, boolean>;
type Declared = ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement;

const set = (names: string): ReadonlySet<string> => new Set(names.split(" "));
/** Methods of the language that change nothing and give nothing of what they are called on but a text, a number or a list of these. */
const LOOKS = set("codePointAt encode entries every exec findIndex findLastIndex forEach format formatToParts getDate getDay getFullYear getHours getMilliseconds getMinutes getMonth getSeconds getTime getTimezoneOffset getUTCDate getUTCDay getUTCFullYear getUTCHours getUTCMinutes getUTCMonth getUTCSeconds has hasOwnProperty includes indexOf isPrototypeOf join keys lastIndexOf match matchAll normalize padEnd padStart propertyIsEnumerable repeat replace replaceAll resolvedOptions search some split test toFixed toISOString toJSON toLocaleDateString toLocaleString toLocaleTimeString toString trim valueOf");
/** Those that give one of what is in it, a list of these, or what the callback gives. */
const ONE = set("at find findLast get");
const LIST = set("concat entries filter flat keys slice toReversed toSorted toSpliced values with");
/** Methods of a text or a list that give the same for the same. */
const STEADY = set("at charAt concat endsWith includes indexOf join padEnd padStart repeat replaceAll slice split startsWith substring toLowerCase toUpperCase trim trimEnd trimStart");
/** What a function that gives the same for the same may name of the language, but `Math.random`. */
const SAME_AGAIN = /^((JSON|Object|Math|Array|Number|String|Reflect)(\.\w+)?|Boolean|BigInt|Set|Map|parseInt|parseFloat|isNaN|isFinite|NaN|Infinity|encodeURIComponent|decodeURIComponent|\w*Error)$/;
/** Those that give a text or a number, of a text or a list. */
const TEXTS = set("charAt endsWith includes indexOf join padEnd padStart repeat replaceAll startsWith substring toLowerCase toUpperCase trim trimEnd trimStart");
const BY_CALLBACK = set("map flatMap reduce reduceRight then catch finally");
/** Those that put what they are given in it; those that give it back; and the others that a list or a map of the call's own may have. */
const CALLS = set("catch every filter finally find findIndex findLast findLastIndex flatMap forEach map reduce reduceRight some sort then toSorted");
const PUTS = set("add push set unshift");
const SELF = set("add copyWithin fill reverse set sort");
const TAKES = set("clear delete pop shift splice");
/** Functions of the language that only read; that give what they are given; that give a list or a map of what is in it. */
const READS = /^(Object\.(keys|is|hasOwn|isFrozen|getOwnPropertyNames|getPrototypeOf)|JSON\.stringify|structuredClone|Array\.isArray|String|Number|Boolean|BigInt|Symbol|parseInt|parseFloat|isNaN|isFinite|fetch|encodeURIComponent|decodeURIComponent|(Math|Number|String|console|Intl)\.\w+|Date|RegExp|WebAssembly\.\w+|URL|URLSearchParams|Headers|Request|Response|Blob|FormData|\w*Error|TextEncoder|TextDecoder)$/;
const GIVES = /^(Object\.(freeze|seal|preventExtensions)|Promise\.resolve)$/;
const HOLDS = set("Object.values Object.entries Object.fromEntries Array.from Array.of Promise.all Promise.race Promise.any Promise.allSettled Map Set Array");
/** What Convex's packages are given is read, or kept in the database. */
const CONVEX = /^(convex|convex-helpers|@convex-dev\/[^/]+)(\/|$)|\/_generated\//;
const OWN_CONVEX = /\/node_modules\/(convex|convex-helpers|@convex-dev)\//;
/** The names of the methods of a package's object that say that it keeps something. */
const KEEPS = set("add append clear delete enqueue push put remove set unshift update");
/** Those of one that only says something. */
const SAYS = set("debug error fatal info log trace warn");
/** Functions of the language that change what they are given first. */
const CHANGES = /^(Object\.(assign|definePropert(y|ies)|setPrototypeOf)|Reflect\.(set|deleteProperty|defineProperty|setPrototypeOf))$/;
/** Functions of the language that make a new object of what they are given, or give it back. */
const MAKES = /^(Object\.(freeze|seal|keys|values|entries|fromEntries)|Array(\.(from|of))?|JSON\.parse|structuredClone)$/;
/** What a key of the platform may be made with, beside what `SAME_AGAIN` has: nothing that is drawn, nor what is of who asks. */
const KEYING = /^(crypto\.subtle\.(deriveBits|deriveKey|digest|importKey)|TextEncoder|Uint8Array(\.from)?|atob)$/;
const OF_FUNCTION = set("apply arguments bind call caller displayName length name prototype toString");
/** `Object.prototype.hasOwnProperty.call(TABLE, name)`. */
const ASKS = set("hasOwnProperty propertyIsEnumerable toString");
const VALUE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Never;

/** What the `ctx` of Convex has. */
const OF_DB = set("delete get insert normalizeId patch query replace system");
const OWN_CTX = set("auth db innerDb meta runAction runMutation runQuery scheduler storage vectorSearch");

export class ModuleState {
  private readonly a: Analysis;
  private readonly params = new Map<ts.Node, Map<string, Summary>>();
  /** Those that are being found, and the round they are asked in: 0 when none is (`summary`). */
  private readonly asked = new Map<ts.Node, Map<string, Asked>>();
  private round = 0;
  private readonly onlyAtLoad = new Map<FnNode, boolean>();
  private readonly called = new Map<FnNode, boolean>();
  /** The regular expressions of the module that remember where they were: `/x/g`. */
  private readonly sticky: ts.Node[] = [];
  /** The functions that are members of classes and of objects, by their name. */
  private readonly byName = new Map<string, FnNode[]>();
  /** Whether an object of the app has an accessor. */
  private hasGetter = false;
  /** Whether the app may put another in the place of `structuredClone`, `JSON.parse` or `JSON.stringify` (`replaces`). */
  private hasReplaced = false;
  /** What `isSteadyFn` found last that writes into what a package answered, and what it found in each function. */
  private intoPackages: ts.Node | undefined;
  private readonly intoPackagesOf = new Map<FnNode, ts.Node | undefined>();
  constructor(a: Analysis) {
    this.a = a;
  }

  // ------------------------------------------------------------------------------------------------- what there is

  *find(sources: readonly ts.SourceFile[]): Generator<State> {
    const all: Array<{ d: ts.NamedDeclaration; f: FnNode | undefined }> = [];
    const others: Array<{ at: ts.Node; name: string; refs: ts.Expression[]; home?: Home; write?: ts.Node | undefined; isField?: boolean }> = [];
    const globals = new Map<string, ts.Expression[]>();
    const members: Array<Member | ts.CallExpression> = [];
    const add = (n: ts.BindingName, d: ts.NamedDeclaration, f: FnNode | undefined): void => {
      if (ts.isIdentifier(n)) all.push({ d, f });
      else for (const el of n.elements) if (ts.isBindingElement(el)) add(el.name, el, f);
    };
    for (const sf of sources) {
      if (isTest(this.a.program, sf) || /(^|\/)test\.setup\.[cm]?[jt]sx?$/.test(sf.fileName)) continue; // (Convex deploys neither)
      const visit = (n: ts.Node): void => {
        if (ts.isTypeNode(n)) return;
        if (!this.hasReplaced && ts.isIdentifier(n)) this.hasReplaced = this.replaces(n);
        if ((ts.isVariableDeclaration(n) && !ts.isCatchClause(n.parent)) || (ts.isParameter(n) && isFnNode(n.parent))) {
          const f = ts.isParameter(n) ? (n.parent as FnNode) : fnOf(n);
          if (!f || this.isCalledAtLoad(f)) add(n.name, n, f);
        } else if (ts.isPropertyDeclaration(n) && isStatic(n) && !fnOf(n.parent)) all.push({ d: n, f: undefined });
        else if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name && n.parent && !fnOf(n)) all.push({ d: n, f: undefined });
        else if (ts.isExportAssignment(n) && !ts.isIdentifier(skipOuter(n.expression)) && !(this.isPackages(n.expression) && this.isConvex(n.expression))) others.push({ at: n, name: "default", refs: this.lifted(this.a.references.of(n)), home: { made: this.madeIn(n.expression), isFn: this.isFunction(n.expression), ...this.within([n.expression]) } });
        else if ((ts.isMethodDeclaration(n) || ts.isGetAccessor(n) || ts.isPropertyDeclaration(n) || ts.isPropertyAssignment(n)) && n.name) {
          const f = ts.isPropertyDeclaration(n) || ts.isPropertyAssignment(n) ? n.initializer && skipOuter(n.initializer) : n;
          const key = keyOf(n.name);
          this.hasGetter ||= ts.isGetAccessor(n) && ts.isObjectLiteralExpression(n.parent);
          if (f && ts.isFunctionLike(f) && key !== undefined) this.byName.set(key, [...(this.byName.get(key) ?? []), f as FnNode]);
        } else if (ts.isRegularExpressionLiteral(n) && /[gy][a-z]*$/.test(n.text) && !fnOf(n)) this.sticky.push(n);
        else if (ts.isIdentifier(n) && (n.text === "globalThis" || n.text === "self" || n.text === "global") && !(this.a.declOf(n) && this.a.inProject(this.a.declOf(n)!))) this.global(n, globals);
        if (isMember(n) || (ts.isCallExpression(n) && n.arguments.length > 0 && CHANGES.test(n.expression.getText()) && this.isGlobal(n.expression))) members.push(n);
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    for (const n of members) this.field(n);
    for (const { d, f } of all) {
      this.a.at = d;
      const s = this.ofDeclared(d, f);
      if (s) yield s;
      this.fields.delete(d);
    }
    for (const [at, { refs, writes }] of this.fields) others.push({ at, name: norm((at as ts.NamedDeclaration).name ?? at, 40), refs, write: writes[0], isField: true });
    for (const [name, refs] of globals) if (refs.length) others.push({ at: refs[0]!, name: `globalThis.${name}`, refs });
    for (const { at, name, refs, home, write, isField } of others) {
      this.a.at = at;
      const of: Home = home ?? this.within(this.putAtLoad(refs, {}));
      const q = this.firstOf(refs, of, at, isField);
      const s = this.ofPackages(q, of, !!of.isFn && ts.isExportAssignment(at) && this.isPackages(at.expression)) ?? { use: q.write ?? q.use ?? write };
      if (s.use) yield { at, name, refs, ...s, use: s.use };
    }
  }
  /** What is written to a field of a function, a class or an enum, by any name of it, and the calls that write one: by where that is declared. */
  private readonly fields = new Map<ts.Node, { refs: Member[]; writes: ts.Node[] }>();
  /**
   * `c.cache` of `const c = get as any`, `(Kind as any).cache`, `Object.assign(get, { last: row })`: a field that no type has, of what
   * outlives a call. (A static field is one of its class, `prototype` is not followed.)
   */
  private field(n: Member | ts.CallExpression): void {
    const isCall = ts.isCallExpression(n);
    const isWrite = isCall || isTarget(n);
    const d = isCall || !ts.isPropertyAccessExpression(n) ? undefined : this.a.declOf(n.name);
    if (inType(n) || (!isCall && OF_FUNCTION.has(nameOf(n) ?? "")) || (d && (ts.isClassElement(d) || ts.isEnumMember(d))) || (isWrite && this.isAtLoad(n, {})) || this.isForTests(n)) return;
    const { all, open } = this.carriers(isCall ? n.arguments[0]! : n.expression);
    for (const at of [...all, ...(isWrite && open ? [open] : [])]) {
      const of = this.fields.get(at) ?? { refs: [], writes: [] };
      this.fields.set(at, of);
      if (isCall) of.writes.push(n);
      else of.refs.push(n);
    }
  }
  /** The functions, the classes and the enums of the app that `e` may give, and that no call makes; `open`: it may give another, which is not seen. (`met`: how deep each was asked. Asked again as deep, or deeper, it says nothing new.) */
  private carriers(e: ts.Expression, depth = 0, met = new Map<ts.Node, number>()): { all: ts.Node[]; open?: ts.Expression | undefined } {
    const x = skipOuter(e);
    const none = { all: [] };
    if (depth > 12 || (met.get(x) ?? Infinity) <= depth) return none;
    met.set(x, depth);
    const t = this.a.checker.getTypeAtLocation(x);
    const isFn = this.parts(t).some((y) => y.getCallSignatures().length + y.getConstructSignatures().length > 0);
    const isOpen = !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown));
    const some = (xs: readonly (ts.Expression | null | undefined)[]): { all: ts.Node[]; open?: ts.Expression | undefined } => {
      const of = xs.flatMap((y) => (y ? [this.carriers(y, depth + 1, met)] : []));
      return { all: [...new Set(of.flatMap((y) => y.all))], open: of.find((y) => y.open)?.open };
    };
    const ofCall = (d: ts.Node): boolean => ((f) => !!f && !this.isCalledAtLoad(f))(fnOf(d));
    const own = (d: ts.Node): { all: ts.Node[] } => (ofCall(d) ? none : { all: [d] });
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : ts.isPropertyAccessExpression(x) ? this.a.declOf(x.name) : undefined;
    if (d && this.a.inProject(d) && (ts.isEnumDeclaration(d) || (ts.isModuleDeclaration(d) && ts.isIdentifier(d.name)))) return own(d);
    if (!isFn && !isOpen) return none;
    if (isFnNode(x) || ts.isClassExpression(x)) {
      const v = outer(x as ts.Expression).parent;
      return own(ts.isVariableDeclaration(v) ? v : x);
    }
    if (ts.isConditionalExpression(x)) return some([x.whenTrue, x.whenFalse]);
    if (ts.isBinaryExpression(x)) return some([x.left, x.right]);
    if (ts.isAwaitExpression(x)) return some([x.expression]);
    if (ts.isCallExpression(x)) {
      const f = this.a.writtenFn(x.expression);
      return f ? some(this.a.returnsOf(f)) : isFn ? { all: [], open: x } : none;
    }
    /** What is in the list that `y` gives, where it is written out. */
    const itemsOf = (y: ts.Expression): readonly ts.Expression[] => {
      const of = ts.isIdentifier(skipOuter(y)) ? this.a.constInit(skipOuter(y) as ts.Identifier) : undefined;
      const list = skipOuter(of ?? y);
      return ts.isArrayLiteralExpression(list) ? list.elements.map((z) => (ts.isSpreadElement(z) ? z.expression : z)) : [];
    };
    /** What the function of the parameter `z` is given for it, by its calls or by a method of a list that calls it. */
    const givenFor = (z: ts.ParameterDeclaration): readonly (ts.Expression | undefined)[] | undefined => {
      if (z.dotDotDotToken || !isFnNode(z.parent)) return undefined;
      const i = paramsOf(z.parent).indexOf(z);
      const up = outer(z.parent as ts.Expression).parent;
      const callee = ts.isCallExpression(up) && up.arguments[0] === outer(z.parent as ts.Expression) ? skipOuter(up.expression) : undefined;
      if (callee && isMember(callee) && CALLS.has(nameOf(callee) ?? "")) return i === ((nameOf(callee) ?? "").startsWith("reduce") ? 1 : 0) ? itemsOf(callee.expression) : [];
      const calls = this.callsOf(z.parent);
      return calls && !calls.some((c) => c.arguments.slice(0, i + 1).some(ts.isSpreadElement)) ? [z.initializer, ...calls.map((c) => c.arguments[i])] : undefined;
    };
    if (isOpen && ts.isPropertyAccessExpression(x) && !d) return some(this.partsOf(x.expression, x.name.text) ?? []);
    if (d && isOpen && ts.isBindingElement(d) && !d.dotDotDotToken && ts.isObjectBindingPattern(d.parent)) {
      const of = d.parent.parent;
      const key = keyOf(d.propertyName ?? d.name);
      const all = ts.isParameter(of) ? givenFor(of) : ts.isVariableDeclaration(of) ? [of.initializer] : undefined;
      if (all && key !== undefined) return some([d.initializer, ...all.flatMap((y) => (y ? (this.partsOf(y, key) ?? []) : []))]);
    }
    if (d && this.a.inProject(d)) {
      if (ts.isVariableDeclaration(d) && ts.isForOfStatement(d.parent.parent) && isOpen) return some(itemsOf(d.parent.parent.expression));
      if (ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d) || ts.isMethodDeclaration(d)) return own(d);
      if (ts.isVariableDeclaration(d) && ts.isIdentifier(d.name)) {
        const put = this.a.references.of(d).flatMap((r) => ((w) => (w && w !== "other" ? [w] : []))(writeOf(r)));
        return d.initializer || put.length ? some([d.initializer, ...put]) : isFn ? { all: [], open: x } : none;
      }
      if (ts.isPropertyAssignment(d)) return some([d.initializer]);
      const all = ts.isParameter(d) && ts.isIdentifier(d.name) ? givenFor(d) : undefined;
      if (all && !(isFn && !all.length)) return some(all);
    }
    // (A name of a package: no type says what it is where it is not installed.)
    return isFn || namedInPackage(this.a, x) ? { all: [], open: x } : none;
  }
  /** `globalThis.cache`, `(globalThis as any)["cache"]`, `const g = globalThis as any; g.cache`, `const { cache } = globalThis as any`. */
  private global(n: ts.Identifier, to: Map<string, ts.Expression[]>): void {
    const v = outer(n).parent;
    const refs = ts.isVariableDeclaration(v) && ts.isIdentifier(v.name) ? this.a.refsOf(v) : [n];
    if (ts.isVariableDeclaration(v) && ts.isObjectBindingPattern(v.name))
      for (const el of v.name.elements) {
        const name = el.dotDotDotToken ? undefined : keyOf(el.propertyName ?? el.name);
        const s = name === undefined ? undefined : this.a.checker.getTypeAtLocation(n).getProperty(name);
        if (s?.declarations?.length && s.declarations.every((d) => !this.a.inProject(d))) continue; // (`crypto`)
        const all = (of: ts.BindingName): ts.Identifier[] => (ts.isIdentifier(of) ? this.a.refsOf(of.parent as Declared) : of.elements.flatMap((x) => (ts.isBindingElement(x) ? all(x.name) : [])));
        to.set(name ?? "[…]", [...(to.get(name ?? "[…]") ?? []), ...all(el.name)]);
      }
    for (const r of refs) {
      const p = outer(r).parent;
      const name = isMember(p) ? nameOf(p) : undefined;
      const s = isMember(p) && this.a.symbolOf(ts.isPropertyAccessExpression(p) ? p.name : p.argumentExpression);
      if (!isMember(p) || (s && s.declarations?.every((d) => !this.a.inProject(d)))) continue; // (`globalThis.crypto`)
      to.set(name ?? "[…]", [...(to.get(name ?? "[…]") ?? []), p]);
    }
  }
  /**
   * Whether `n` may put another function in the place of one that copies: `JSON.parse = …`, `globalThis.structuredClone = …`. Where it
   * is not one of the ways to read them (`JSON.parse(…)`, `globalThis.cache`), it may: `const g = globalThis`, `Object.assign(JSON, …)`.
   */
  private replaces(n: ts.Identifier): boolean {
    if (!/^(JSON|structuredClone|globalThis|self|global|window)$/.test(n.text)) return false;
    const d = this.a.declOf(n);
    const p = n.parent;
    // (The app's own of that name, and a member of another object: `x.global`, `const { window: w } = options`.)
    if ((d && this.a.inProject(d)) || (ts.isBindingElement(p) && p.propertyName === n)) return false;
    if (ts.isPropertyAccessExpression(p) && p.name === n && !/(^|\.)(globalThis|self|global|window)$/.test(skipOuter(p.expression).getText())) return false;
    const x = outer(ts.isPropertyAccessExpression(p) && p.name === n ? p : n);
    if (n.text === "structuredClone") return isTarget(x);
    const m = x.parent;
    if (ts.isTypeOfExpression(m)) return false;
    return !isMember(m) || m.expression !== x || nameOf(m) === undefined || isTarget(m);
  }
  private ofDeclared(d: ts.NamedDeclaration, f: FnNode | undefined): State | undefined {
    if (ts.isFunctionDeclaration(d) && !d.body) return undefined;
    const named = this.refsTo(d);
    const all = this.stateOf(d, f, named, false);
    // (What tests alone do is left out only where it is in the way: a table that they read is frozen as any other.)
    const refs = all && !all.freeze ? named.filter((r) => !this.isForTests(r)) : named;
    return refs.length === named.length ? all : this.stateOf(d, f, refs, true);
  }
  /** `isLess`: `refs` are not all: those that tests alone reach may write to it. */
  private stateOf(d: ts.NamedDeclaration, f: FnNode | undefined, refs: readonly ts.Expression[], isLess: boolean): State | undefined {
    const name = d.name!.getText();
    const home: Home = { load: f };
    // (A local variable: it outlives the call that made it only in a function that is made there.)
    if (f && refs.every((r) => this.homeOf(r) === this.homeOf(d))) return undefined;
    let v: ts.Node = d;
    while (ts.isBindingElement(v)) v = v.parent.parent;
    const from = (ts.isVariableDeclaration(v) || ts.isPropertyDeclaration(v)) && v.initializer ? skipOuter(v.initializer) : undefined;
    const init = v === d ? from : undefined;
    const whole = ts.isPropertyDeclaration(d) ? this.takenWhole(d.parent) : this.a.references.exposedAt(d);
    const at = (use: ts.Node | undefined, more?: Partial<State>): State | undefined => use && { at: d, name, use, refs, whole, ...more };
    if (init && (this.isRegistered(init) || this.isReference(init))) return undefined;
    if (init && isConstant(d) && ts.isRegularExpressionLiteral(init) && /g[a-z]*$/.test(init.text) && !/y[a-z]*$/.test(init.text) && !whole.length && !this.a.references.exposed(d) && refs.every((r) => isResetAt(r, refs))) return undefined;
    if (ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d) || (init && isFnNode(init))) {
      // (`get.cache ??= {}`: a field that a function is given.)
      const of = refs.map((r) => outer(r).parent).filter((p): p is Member => isMember(p) && !OF_FUNCTION.has(nameOf(p) ?? "") && !(ts.isPropertyAccessExpression(p) && ts.isClassElement(this.a.declOf(p.name) ?? p)));
      const more = this.fields.get(d);
      const use = (of.length || more?.refs.length ? this.firstOf([...new Set([...of, ...(more?.refs ?? [])])], home, d, true).use : undefined) ?? more?.writes[0];
      if (use) return at(use);
      if (!init) return undefined;
    }
    if (init && !whole.length && !this.a.references.exposed(d) && this.isMark(d, init, refs)) return undefined;
    this.intoPackages = undefined;
    if (this.isMemo(d, init, refs)) return undefined;
    const copy = this.intoPackages;
    const key = this.keyOfEnv(d, init, refs);
    if (key) return key === "value" ? undefined : at(outer(refs.find((r) => isTarget(r))!).parent, { promise: key, awaited: `${ts.isPropertyAssignment(key.parent) ? `${key.parent.name.getText()}: ` : ""}await ${norm(key, 40)}` });
    const written = refs.filter((r) => isTarget(r) && !this.isAtLoad(r, home));
    const once = written.length ? this.madeOnce(d, refs) : undefined;
    if (written.length && !once) return at(outer(written[0]!).parent, { copy });
    const promise = once && this.startsPromise(this.filledIn(fnOf(refs[0]!)!, refs)!);
    if (promise) return at(outer(written[0]!).parent, { promise });
    home.made = from && this.madeBy(from);
    // (No use of one could be refused before what a package made was asked what it is given: a function without members.)
    const isNew = this.isPlain(d.name as ts.Expression, "");
    if ((from && home.made !== undefined && this.isConvex(from)) || (ts.getCombinedModifierFlags(v as ts.Declaration) & ts.ModifierFlags.Ambient && !this.isOf(refs[0] ?? (d.name as ts.Expression), "language"))) return at(refs.map((r) => this.keptBy(r, home) ?? this.writtenIn(r, home)).find((x) => x));
    // (`const ALL = { title: once(f) }`, `ALL.push(once(f))`: one that is read out of it, `const { title } = ALL`.)
    const all = [...(from ? [from] : []), ...refs.flatMap((r) => ((w) => (w && w !== "other" ? [w] : []))(writeOf(r)))];
    const { may, ...in_ } = this.within([...all, ...this.putAtLoad(refs, home)]);
    Object.assign(home, in_);
    // (`flag ? once(f) : f`, `const memo = (f) => memoize(f)`: a function that may be a package's.)
    if (this.mayBeCalled(d.name as ts.Expression)) {
      const by = home.made ?? all.map((e) => this.madeIn(e)).find((m) => m !== undefined);
      if (this.isFunction(d.name as ts.Expression)) [home.made, home.isFn] = [by, true];
      else home.may = by; // (no type says that it is a function: asked where it is called)
      if (home.keeps && by === undefined) home.may = "?"; // (`make(once)`, that calls what it is given)
    }
    if (home.made === undefined) home.may ??= may;
    if (this.isIdle(d.name as ts.Expression, "", home) || (from && this.isVar(from))) return undefined;
    const q = this.firstOf(once ?? refs, home, d);
    const of = this.ofPackages(q, home, isNew);
    if (of) return at(of.use, of);
    const use = q.write ?? q.use ?? (whole.length ? whole[0]!.parent : undefined);
    // (Frozen, it would throw where the tests change it.)
    if (!use || q.write || f || once || isLess || !isConstant(d) || ![...q.loads].every((n) => this.isBeforeEnd(n, d.getSourceFile()) && this.isPutData(n))) return at(use);
    // (What is in a map can be frozen, and the map cannot: nothing else may have it.)
    const isMap = init && ts.isNewExpression(init) && /^(Map|Set)$/.test(init.expression.getText()) && this.isGlobal(init.expression);
    const freeze = isMap ? !whole.length && !this.a.references.exposed(d) && refs.every((r) => this.isReadThere(r, q.loads)) && (init.arguments ?? []).every((y) => this.isData(y)) && `${name}: [...${name}]` : this.isDataOf(d as Declared) && name;
    if (!freeze) return at(use);
    return refs.some((r) => this.isFrozenAt(r)) ? undefined : at(use, { freeze, caught: q.caught });
  }
  /**
   * Whether `n` is in a function that nothing deployed calls: `export function setClockForTests(f) { clock = f; }`, named by tests
   * alone. (One that is a Convex function is made by a call, `mutation(…)`, and is no such declaration.)
   */
  private isForTests(n: ts.Node): boolean {
    let f = fnOf(n);
    for (let up = f && fnOf(f); up; up = fnOf(up)) f = up;
    const v = f && !ts.isFunctionDeclaration(f) ? outer(f as ts.Expression).parent : f;
    const d = v && (ts.isFunctionDeclaration(v) || (ts.isVariableDeclaration(v) && ts.isIdentifier(v.name) && isConstant(v))) ? v : undefined;
    if (!d) return false;
    const flags = ts.getCombinedModifierFlags(d);
    return !!(flags & ts.ModifierFlags.Export) && !(flags & ts.ModifierFlags.Default) && (!ts.isFunctionDeclaration(d) || ts.isSourceFile(d.parent)) && this.a.references.isForTests(d);
  }
  /** Where a class is used other than to make one, to extend it, or to name a member: its static fields go with it. */
  private takenWhole(c: ts.ClassLikeDeclaration, seen = new Set<ts.Node>()): ts.Node[] {
    if (seen.has(c)) return [];
    seen.add(c);
    const isNamed = (x: ts.Node): boolean => ts.isPropertyAccessExpression(x.parent) && x.parent.expression === x;
    const out: ts.Node[] = [];
    const visit = (n: ts.Node): void => {
      if (n.kind === ts.SyntaxKind.ThisKeyword && !isNamed(outer(n as ts.Expression))) out.push(n);
      if (!ts.isClassLike(n) && !(ts.isFunctionLike(n) && !ts.isArrowFunction(n))) ts.forEachChild(n, visit);
    };
    for (const m of c.members) if (isStatic(m) || ts.isClassStaticBlockDeclaration(m)) ts.forEachChild(m, visit);
    for (const r of this.refsTo(c as unknown as ts.NamedDeclaration)) {
      const x = outer(r);
      const p = x.parent;
      if (ts.isExpressionWithTypeArguments(p)) out.push(...this.takenWhole(p.parent.parent as ts.ClassLikeDeclaration, seen));
      else if (!isNamed(x) && !(ts.isNewExpression(p) && p.expression === x) && !(ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword)) out.push(x);
    }
    return out;
  }
  /**
   * `let warned = false`, which decides nothing but whether `console.warn` is called: `if (many && !warned) { warned = true;
   * console.warn("…"); }`, `if (warned) return;` before the same at the end of a function that gives nothing. It holds a
   * constant whoever wrote it, and what it leaves out is a line of the log: no answer, no row and no failure depends on it.
   */
  private isMark(d: ts.NamedDeclaration, init: ts.Expression, refs: readonly ts.Expression[]): boolean {
    const isConstantValue = (e: ts.Expression): boolean => [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(skipOuter(e).kind) || ts.isNumericLiteral(skipOuter(e)) || ts.isStringLiteral(skipOuter(e));
    const isSet = (r: ts.Expression): boolean => {
      const p = outer(r).parent;
      return ts.isBinaryExpression(p) && p.left === outer(r) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && isConstantValue(p.right) && ts.isExpressionStatement(p.parent);
    };
    // (A test, or an argument of `console`, that cannot fail or leave anything: literals, names, and a member of a name that
    // the test has just found, as `isPlain` says, or a text with variables of the environment: `${env.NAME ?? "none"} is ignored`;
    // in a test, what asks one of these whether it is there or the same.)
    const isIdle = (e: ts.Expression, at: ts.Node, found: Found): boolean =>
      this.a.held.isPlain(e, at, (x) => (ts.isTemplateExpression(x) ? x.templateSpans.every((y) => (this.isVar(y.expression) && !mentions(y, ts.isElementAccessExpression)) || this.a.held.isText(y.expression, at)) : ts.isPropertyAccessExpression(x) && !this.a.references.isGetter(x) && this.isFound(x.expression, found)));
    const isAsked = (e: ts.Expression, at: ts.Node, found: Found): boolean => {
      const x = skipOuter(e);
      const to = (y: ts.Expression): boolean => isAsked(y, at, found);
      if (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.ExclamationToken) return to(x.operand);
      if (ts.isBinaryExpression(x) && (LOGICAL.has(x.operatorToken.kind) || SAME.has(x.operatorToken.kind))) return to(x.left) && to(x.right);
      return isIdle(x, at, found);
    };
    const isQuiet = (s: ts.Statement, at: ts.Node, found: Found = new Map()): boolean => {
      if (ts.isBlock(s)) return s.statements.every((x) => isQuiet(x, at, found));
      if (!ts.isExpressionStatement(s)) return false;
      const e = skipOuter(s.expression);
      if (ts.isBinaryExpression(e)) return refs.some((r) => outer(r) === e.left && isSet(r));
      return ts.isCallExpression(e) && /^console\.(debug|error|info|log|warn)$/.test(e.expression.getText()) && this.isGlobal(e.expression) && e.arguments.every((x) => isIdle(x, at, found));
    };
    /**
     * The names, never given another value, that are something once `e` was asked: whatever it answered, since a member of it was read (`d!.name.length > 1`),
     * or, with `isTrue`, since it is true (`d && !told`, `d !== null` of what `ctx.db` gave).
     */
    const finds = (e: ts.Expression, to: Found, isTrue: boolean): void => {
      const x = skipOuter(e);
      const find = (y: ts.Expression, how: "read" | "true"): unknown => ((d) => d && !this.a.reassigned(d) && to.get(d) !== "read" && to.set(d, how))(this.declared(y));
      if (isTrue) find(x, "true");
      if (ts.isPropertyAccessExpression(x) && !x.questionDotToken) find(x.expression, "read"), finds(x.expression, to, false);
      else if (ts.isPrefixUnaryExpression(x)) {
        const y = skipOuter(x.operand);
        const isTwice = [x, y].every((z) => ts.isPrefixUnaryExpression(z) && z.operator === ts.SyntaxKind.ExclamationToken);
        finds(isTwice ? (y as ts.PrefixUnaryExpression).operand : y, to, isTrue && isTwice); // (`!!d && !told`)
      }
      else if (ts.isBinaryExpression(x)) {
        const op = x.operatorToken.kind;
        const isAnd = op === ts.SyntaxKind.AmpersandAmpersandToken;
        const other = isNull(x.left) ? x.right : isNull(x.right) ? x.left : undefined;
        if (isTrue && other && (op === ts.SyntaxKind.ExclamationEqualsToken || (op === ts.SyntaxKind.ExclamationEqualsEqualsToken && this.isOfDb(other)))) find(other, "true");
        finds(x.left, to, isTrue && isAnd);
        if (!LOGICAL.has(op) || (isTrue && isAnd)) finds(x.right, to, isTrue && isAnd);
      }
    };
    const isTold = (r: ts.Expression): boolean => {
      let x: ts.Expression = outer(r);
      const found: Found = new Map();
      for (let p = x.parent; ; x = outer(p as ts.Expression), p = x.parent) {
        const op = ts.isBinaryExpression(p) ? p.operatorToken.kind : undefined;
        const isAnd = op === ts.SyntaxKind.AmpersandAmpersandToken;
        // (`!(d && !told)`, `(d && !told) || on`: it no longer says that `d` is something.)
        if (!ts.isIfStatement(p) && !isAnd) for (const [y, how] of found) if (how === "true") found.delete(y);
        if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) continue;
        if (ts.isBinaryExpression(p) && SAME.has(p.operatorToken.kind) && isConstantValue(p.left === x ? p.right : p.left)) continue; // (`told === false`)
        // (What comes after it in the test runs or not by what it says.)
        if (ts.isBinaryExpression(p) && (isAnd || op === ts.SyntaxKind.BarBarToken) && (p.right === x || isAsked(p.right, p, found))) {
          const other = p.right === x ? p.left : p.right;
          // (`d!.name.length > 1 && !told`: that is read whoever asks.)
          if ((p.right === x || isAnd) && !mentions(other, (n) => ts.isCallExpression(n) || ts.isNewExpression(n) || (ts.isExpression(n) && writeOf(n) !== undefined))) finds(other, found, isAnd);
          continue;
        }
        break;
      }
      const s = x.parent;
      if (!ts.isIfStatement(s) || s.expression !== x || s.elseStatement) return false;
      if (isQuiet(s.thenStatement, s, found)) return true;
      const f = fnOf(s);
      const only = ts.isBlock(s.thenStatement) && s.thenStatement.statements.length === 1 ? s.thenStatement.statements[0]! : s.thenStatement;
      if (!ts.isReturnStatement(only) || only.expression || !f?.body || s.parent !== f.body || (f as ts.FunctionDeclaration).asteriskToken) return false;
      const all = (f.body as ts.Block).statements;
      return all.slice(all.indexOf(s) + 1).every((y) => isQuiet(y, s));
    };
    let v: ts.Node = d;
    while (!ts.isSourceFile(v) && !ts.isVariableStatement(v)) v = v.parent;
    return ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && ts.isVariableStatement(v) && ts.isSourceFile(v.parent) && isConstantValue(init) && refs.every((r) => isSet(r) || (!isTarget(r) && isTold(r)));
  }
  /** What a name was declared as; undefined for anything else. */
  private declared(e: ts.Expression): ts.Declaration | undefined {
    const x = skipOuter(e);
    return ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
  }
  /** `process.env.SITE_URL!`, `env.SITE_URL ?? "…"` with the `env` that is generated: a text, also in an app without Node's types. */
  private isVar(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return this.isVar(x.left) && (ts.isStringLiteralLike(skipOuter(x.right)) || this.isVar(x.right));
    if (!isMember(x)) return false;
    const of = skipOuter(x.expression);
    const from = ts.isIdentifier(of) ? this.a.importOf(of) : undefined;
    return of.getText() === "process.env" || (from?.name === "env" && /(^|\/)_generated\/server(\.js)?$/.test(from.module));
  }
  private isFound(e: ts.Expression, found: Found): boolean {
    const d = this.declared(e);
    return !!d && found.has(d);
  }
  /** `const d = await ctx.db.get(id)`, `.first()`, `.unique()`, with no type said: a row, or \`null\`. */
  private isOfDb(e: ts.Expression): boolean {
    const d = this.declared(e);
    const init = d && ts.isVariableDeclaration(d) && !d.type && ts.isIdentifier(d.name) && !this.a.reassigned(d) && d.initializer;
    const x = init && ts.isAwaitExpression(init) ? init.expression : undefined;
    return !!x && ts.isCallExpression(x) && (this.a.isSyncCtxCall(x) || this.a.isQueryTerminal(x)) && /\.(get|first|unique)$/.test(x.expression.getText());
  }
  /** `isField`: `refs` are what `d`, a function or an enum, was given: what is in `d` by its declaration says nothing of them. */
  private firstOf(refs: readonly ts.Expression[], home: Home, d: ts.Node, isField = false): Query {
    const q = newQuery();
    const open = this.a.references.exposed(d);
    for (const r of refs) {
      if (!isTarget(r)) this.go(r, "", home, q);
      else if (isMember(r)) this.wrote(q, outer(r).parent, this.isAtLoad(r, home));
    }
    for (const [key, { at, caught }] of q.own) {
      this.isOfList = false;
      if ((!isField && this.isTableOf(d, key, q)) || (!this.isOfList && this.isGivenOne(at, isChange(key)))) continue;
      if (ts.isVariableDeclaration(d) && isChange(key) && this.isOf(d.name as ts.Expression, "language") && this.parts(this.a.checker.getTypeAtLocation(d.name)).some((t) => t.getProperty(key))) this.wrote(q, at, false);
      this.refuse(q, at);
      if (caught) q.caught ??= at;
    }
    this.refuse(q, open);
    return q;
  }
  /**
   * `function client() { if (!one) one = new Client(); return one; }`, `() => (one ??= new Client())`: the calls of a function
   * that takes nothing, makes the value the first time, and gives it each time; no other names the variable. No call is told
   * whether it was the first, and nothing of a call can be in what is made.
   */
  private madeOnce(d: ts.NamedDeclaration, refs: readonly ts.Expression[]): ts.Expression[] | undefined {
    const f = fnOf(refs[0]!);
    if (!f?.body || (fnOf(f) && !isStatic(f)) || this.isPlain(d.name as ts.Expression, "")) return undefined;
    return this.filledIn(f, refs) && this.callsOf(f);
  }
  /** What `f` makes the first time, of one that takes nothing, gives it each time, and is all that names the variable. */
  private filledIn(f: FnNode, refs: readonly ts.Expression[]): ts.Expression | undefined {
    if (!f.body || f.parameters.length || isAsync(f) || (f as ts.FunctionDeclaration).asteriskToken || refs.some((r) => fnOf(r) !== f)) return undefined;
    const isIt = (e: ts.Node | undefined): boolean => !!e && ts.isExpression(e) && refs.includes(skipOuter(e));
    const isFill = (e: ts.Node, ops: readonly ts.SyntaxKind[]): boolean => ts.isBinaryExpression(e) && ops.includes(e.operatorToken.kind) && isIt(e.left) && !mentions(e.right, (n) => n.kind === ts.SyntaxKind.ThisKeyword || isIt(n));
    const valueOf = (e: ts.Expression): ts.Expression => (skipOuter(e) as ts.BinaryExpression).right;
    const OR = [ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken];
    if (!ts.isBlock(f.body)) return isFill(skipOuter(f.body), OR) ? valueOf(f.body) : undefined;
    const [first, second, more] = f.body.statements;
    if (!first || more) return undefined;
    if (ts.isReturnStatement(first)) return !second && first.expression && isFill(skipOuter(first.expression), OR) ? valueOf(first.expression) : undefined;
    if (!second || !ts.isReturnStatement(second) || !isIt(second.expression)) return undefined;
    if (ts.isExpressionStatement(first)) return isFill(first.expression, OR) ? valueOf(first.expression) : undefined;
    if (!ts.isIfStatement(first) || first.elseStatement) return undefined;
    const test = skipOuter(first.expression);
    const s = ts.isBlock(first.thenStatement) && first.thenStatement.statements.length === 1 ? first.thenStatement.statements[0]! : first.thenStatement;
    const isTest = ts.isPrefixUnaryExpression(test) && test.operator === ts.SyntaxKind.ExclamationToken && isIt(test.operand);
    return isTest && ts.isExpressionStatement(s) && isFill(s.expression, [ts.SyntaxKind.EqualsToken]) ? valueOf(s.expression) : undefined;
  }
  /**
   * `let size: number | undefined; … size: () => (size ??= JSON.stringify({ name: spec.name }).length)`: a text or a number that is
   * the same whoever asks first, made of what no call changes.
   */
  private isMemo(d: ts.NamedDeclaration, init: ts.Expression | undefined, refs: readonly ts.Expression[]): boolean {
    const f = refs[0] && fnOf(refs[0]);
    if (!f || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !this.isPlain(d.name, "") || this.a.references.exposed(d)) return false;
    const made = this.filledIn(f, refs);
    const by = fnOf(d);
    // (One that a call makes too is of what that call has.)
    if (!made || !this.isOneValue(made) || (by && !this.callsOf(by)?.every((c) => this.isAtLoad(c, {})))) return false;
    return (!init || this.isSteady(init, d)) && this.isSteady(made, d);
  }
  /** `crypto.subtle.importKey`, `TextEncoder`: the platform's. */
  private isKeying(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const isSubtle = ts.isPropertyAccessExpression(x) && skipOuter(x.expression).getText() === "crypto.subtle" && this.isGlobal(x.expression);
    return KEYING.test(x.getText()) && (isSubtle || this.isGlobal(x));
  }
  /**
   * `if (kept?.secret !== secret) kept = { secret, key: await derive() };`, and then `kept.key`: a key of the platform that is made of a variable
   * of the environment alone, and kept with that. Who asks finds the one of the environment as it is, whoever asked first; and nothing
   * can be written to a `CryptoKey`. "value" where it is waited for before it is kept (`key: await derive()`), or the Promise that is kept
   * (`startsPromise`).
   */
  private keyOfEnv(d: ts.NamedDeclaration, init: ts.Expression | undefined, refs: readonly ts.Expression[]): "value" | ts.Expression | false {
    if (!ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || fnOf(d) || this.a.references.exposed(d) || (init && init.kind !== ts.SyntaxKind.NullKeyword && init.getText() !== "undefined")) return false;
    const [write, ...more] = refs.filter((x) => isTarget(x));
    const set = write && outer(write).parent;
    if (!set || more.length || !ts.isBinaryExpression(set) || set.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isExpressionStatement(set.parent)) return false;
    const made = skipOuter(set.right);
    const test = ts.isBlock(set.parent.parent) ? set.parent.parent.parent : set.parent.parent;
    const f = fnOf(set);
    if (!f || !ts.isIfStatement(test) || test.elseStatement || !ts.isObjectLiteralExpression(made) || fnOf(test) !== f) return false;
    const isIt = (e: ts.Expression): boolean => refs.includes(skipOuter(e));
    /** The member of what is kept that `e` reads. */
    const read = (e: ts.Expression): string | undefined => ((x) => (ts.isPropertyAccessExpression(x) && isIt(x.expression) ? x.name.text : undefined))(skipOuter(e));
    const isNone = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      return (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.ExclamationToken && isIt(x.operand)) || (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && isIt(x.left) && x.right.kind === ts.SyntaxKind.NullKeyword);
    };
    let asked = skipOuter(test.expression);
    if (ts.isBinaryExpression(asked) && asked.operatorToken.kind === ts.SyntaxKind.BarBarToken && isNone(asked.left)) asked = skipOuter(asked.right);
    if (!ts.isBinaryExpression(asked) || asked.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return false;
    const name = read(asked.left);
    const of = this.declared(asked.right);
    if (name === undefined || !of || !ts.isVariableDeclaration(of) || !ts.isIdentifier(of.name) || !(of.parent.flags & ts.NodeFlags.Const) || !of.initializer || fnOf(of) !== f || !this.isVar(of.initializer)) return false;
    const keys = new Set<string>();
    let promise: ts.Expression | undefined;
    for (const p of made.properties) {
      const key = p.name && keyOf(p.name);
      const value = ts.isShorthandPropertyAssignment(p) ? p.name : ts.isPropertyAssignment(p) ? p.initializer : undefined;
      if (key === undefined || key === "__proto__" || !value || keys.has(key)) return false;
      keys.add(key);
      // (`{ secret }`: the name there is that of the member too.)
      const d = ts.isShorthandPropertyAssignment(p) ? this.a.checker.getShorthandAssignmentValueSymbol(p)?.valueDeclaration : this.declared(value);
      if (key === name ? d !== of : !this.givesKey(value) || !this.isSteadyIn(value, set, of)) return false;
      if (key !== name && !ts.isAwaitExpression(skipOuter(value))) promise ??= value;
    }
    const isAll = keys.has(name) && refs.every((x) => x === write || (fnOf(x) === f && ((x.pos >= test.expression.pos && x.end <= test.expression.end) || (x.pos >= test.end && isMember(outer(x).parent) && read(outer(x).parent as Member) !== undefined && !isTarget(outer(x).parent as Member)))));
    return isAll && (promise ?? "value");
  }
  /**
   * The first call that may give a Promise as `e` is made, there or in the functions of the app that it calls. On Workers a Promise goes on
   * only with the request that started it. Where that one answers before a `fetch` is done, or its context is aborted between two steps
   * of WebCrypto, the Promise never settles, and nothing says so: each later request of the isolate that asks for it waits for good. The
   * value does not have that (test/kept-promise.test.ts).
   */
  private startsPromise(e: ts.Node, seen = new Set<ts.Node>()): ts.Node | undefined {
    const visit = (n: ts.Node): ts.Node | undefined => {
      if (ts.isTypeNode(n)) return undefined;
      // (A function that is made there runs then only where the language calls it, `all.map((x) => load(x))`, or it is called on the spot.)
      if (n !== e && (isFnNode(n) || ts.isClassLike(n))) {
        const c = outer(n as ts.Expression).parent;
        const isRun = ts.isCallExpression(c) && (skipOuter(c.expression) === n || this.isGlobal(c.expression) || (ts.isPropertyAccessExpression(c.expression) && this.isOf(c.expression.expression, "language")));
        if (!isRun) return undefined;
      }
      if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n)) {
        const callee = ts.isTaggedTemplateExpression(n) ? n.tag : n.expression;
        const of = ts.isNewExpression(n) ? undefined : this.a.functionOf(callee);
        const t = this.a.checker.getTypeAtLocation(n);
        // (Of a package that is not installed no type says what it gives, nor of a parameter: `f()`, with `f: () => T`. `new` gives no
        // Promise but `new Promise`.)
        const isUnknown = !of && !ts.isNewExpression(n) && !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable)) && !this.isGlobal(callee);
        if (isUnknown || this.a.hasPromise(t)) return n;
        for (const x of of ? [of] : ts.isNewExpression(n) ? this.madeWith(callee) : []) {
          if (seen.has(x)) continue;
          seen.add(x);
          if (this.startsPromise(x, seen)) return n;
        }
      }
      return ts.forEachChild(n, visit);
    };
    return visit(e);
  }
  /** What runs as an object of a class of the app is made: the constructors and the fields of it, and of those that it extends. */
  private madeWith(callee: ts.Expression, seen: readonly ts.Node[] = []): ts.Node[] {
    let d: ts.Node | undefined = this.a.declOf(callee);
    if (d && ts.isVariableDeclaration(d) && d.initializer) d = skipOuter(d.initializer);
    if (!d || !ts.isClassLike(d) || seen.includes(d) || !this.a.inProject(d as ts.Declaration)) return [];
    const base = d.heritageClauses?.find((c) => c.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
    const own = d.members.flatMap((m): ts.Node[] => (ts.isConstructorDeclaration(m) && m.body ? [m] : ts.isPropertyDeclaration(m) && !isStatic(m) && m.initializer ? [m.initializer] : []));
    return [...own, ...(base ? this.madeWith(base, [...seen, d]) : [])];
  }
  /** Whether `e` is what `crypto.subtle.importKey(…)` or `deriveKey(…)` gives, by itself or by a function of the app. */
  private givesKey(e: ts.Expression, seen: readonly ts.Node[] = []): boolean {
    let x = skipOuter(e);
    if (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
    if (ts.isIdentifier(x)) {
      const d = this.a.declOf(x);
      return !!d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && !!d.initializer && !!fnOf(d) && !this.a.references.isWritten(d) && !seen.includes(d) && this.givesKey(d.initializer, [...seen, d]);
    }
    if (!ts.isCallExpression(x)) return false;
    if (this.isKeying(x.expression)) return /\.(importKey|deriveKey)$/.test(skipOuter(x.expression).getText());
    const f = ts.isIdentifier(skipOuter(x.expression)) ? this.a.functionOf(x.expression) : undefined;
    if (!f?.body || seen.includes(f) || (f as ts.FunctionDeclaration).asteriskToken) return false;
    const all = ts.isBlock(f.body) ? this.a.returnsOf(f) : [f.body];
    return all.length > 0 && all.every((y) => !!y && this.givesKey(y, [...seen, f]));
  }
  /** Whether `e` makes a text, a number, `true` or `false`, by how it is written: `{ … } as unknown as number` has that type too. */
  private isOneValue(e: ts.Expression, seen: readonly ts.Node[] = []): boolean {
    const x = skipOuter(e);
    if (ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) || ts.isTemplateExpression(x) || ts.isPrefixUnaryExpression(x) || ts.isTypeOfExpression(x)) return true;
    if (x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword) return true;
    if (ts.isConditionalExpression(x)) return this.isOneValue(x.whenTrue, seen) && this.isOneValue(x.whenFalse, seen);
    if (ts.isBinaryExpression(x)) return x.operatorToken.kind !== ts.SyntaxKind.CommaToken && (!LOGICAL.has(x.operatorToken.kind) || (this.isOneValue(x.left, seen) && this.isOneValue(x.right, seen)));
    if (ts.isPropertyAccessExpression(x)) return (x.name.text === "length" || x.name.text === "size") && this.isOf(x.expression, "language");
    if (!ts.isCallExpression(x)) return false;
    const callee = skipOuter(x.expression);
    if (this.isGlobal(callee)) return /^(JSON\.stringify|String|Number|Boolean|Math\.\w+)$/.test(callee.getText());
    /** Of all that `f` gives, by a `return` or as its body. */
    const isAllOf = (f: FnNode | undefined): boolean => {
      if (!f?.body || seen.includes(f) || isAsync(f) || (f as ts.FunctionDeclaration).asteriskToken) return false;
      const all = ts.isBlock(f.body) ? this.a.returnsOf(f) : [f.body];
      return all.length > 0 && all.every((y) => !!y && this.isOneValue(y, [...seen, f]));
    };
    if (ts.isIdentifier(callee)) return isAllOf(this.a.functionOf(callee));
    // (`rows.reduce((sum, row) => sum + row.size(), 0)`)
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "reduce" && x.arguments.length === 2 && this.isOf(callee.expression, "language")) {
      const by = skipOuter(x.arguments[0]!);
      return isFnNode(by) && isAllOf(by) && this.isOneValue(x.arguments[1]!, seen);
    }
    // (`slice` of a list is a list.)
    return ts.isPropertyAccessExpression(callee) && this.isOf(callee.expression, "language") && (TEXTS.has(callee.name.text) || (STEADY.has(callee.name.text) && this.isOneValue(callee.expression, seen)));
  }
  /**
   * Whether a call of `f`, a function of the app that is given what is steady, gives the same each time, and does nothing else: it
   * writes only to what it makes, and names nothing around it that may be another later.
   */
  private isSteadyFn(f: FnNode, by: ts.Node, only?: ts.Declaration): boolean {
    // (`const len = () => name.length` is the same for what is kept beside it, by the same call, and not for what the module keeps.)
    const at = fnOf(by) ?? by.getSourceFile();
    const key = [at, f, ...(only ? [only] : [])].map((n) => `${n.getSourceFile().fileName}:${n.pos}-${n.end}`).join("|");
    const hit = this.steadyFns.get(key);
    if (hit === false) this.intoPackages ??= this.intoPackagesOf.get(f);
    if (hit !== undefined) return hit;
    if (!f.body || (isAsync(f) && !only) || (f as ts.FunctionDeclaration).asteriskToken || ["toJSON", "toString", "valueOf"].some((k) => this.byName.has(k))) return false;
    this.steadyFns.set(key, true); // (one that calls itself)
    const is = this.isSteadyIn(f, by, only) || (!only && this.isFilling(f, by));
    // (What was asked meanwhile may have gone by this one.)
    if (!is) for (const g of [...this.steadyFns.keys()].slice([...this.steadyFns.keys()].indexOf(key))) this.steadyFns.delete(g);
    this.steadyFns.set(key, is);
    if (!is) this.intoPackagesOf.set(f, this.intoPackages);
    return is;
  }
  /**
   * The same of `f`, a function, or an expression of one. `only`: it makes a key of the platform (`KEYING`), which is waited for, of this
   * one variable around it, and of nothing else that a call has, nor by a package.
   */
  private isSteadyIn(f: ts.Node, by: ts.Node, only: ts.Declaration | undefined): boolean {
    const isNameOnly = (n: ts.Identifier): boolean => ((ts.isPropertyAssignment(n.parent) || ts.isMethodDeclaration(n.parent)) && n.parent.name === n) || (ts.isBindingElement(n.parent) && n.parent.propertyName === n) || ts.isBreakOrContinueStatement(n.parent) || ts.isLabeledStatement(n.parent);
    const isIn = (d: ts.Node): boolean => d.getSourceFile() === f.getSourceFile() && d.pos >= f.pos && d.end <= f.end;
    const isMine = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
      return !!d && isIn(d) && ts.isVariableDeclaration(d) && !!d.initializer && this.isFresh(d.initializer) && !this.a.references.isWritten(d);
    };
    const isOk = (n: ts.Node): boolean => {
      if (ts.isTypeNode(n)) return true;
      if (n.kind === ts.SyntaxKind.ThisKeyword || n.kind === ts.SyntaxKind.SuperKeyword || ts.isClassLike(n) || (ts.isAwaitExpression(n) && !only) || ts.isYieldExpression(n) || ts.isTaggedTemplateExpression(n) || (ts.isForOfStatement(n) && !!n.awaitModifier)) return false;
      if (ts.isExpression(n) && isTarget(n)) {
        const x = skipOuter(n);
        const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
        // (`out.kind = "text"`, `delete out[key]`: the name of a member is none of a variable.)
        if (!isMember(x)) return !!d && isIn(d);
        const way = isMine(x.expression) ? undefined : wayOf(this.a, x);
        const of = way && isIn(way.d) && way.d.parent.flags & ts.NodeFlags.Const ? way.d.initializer : undefined;
        if (way && (!of || !this.isCopy(of) || !this.isAllOwn(way.d, way.names))) {
          if (of && this.isPackages(of) && this.isAllOwn(way.d, way.names)) this.intoPackages ??= n.parent;
          return false;
        }
        return (!!way || isMine(x.expression)) && (ts.isElementAccessExpression(x) ? isOk(x.argumentExpression) : x.name.text !== "__proto__");
      }
      if (ts.isRegularExpressionLiteral(n)) return true; // (made anew each time)
      if (only && ts.isExpression(n) && this.isKeying(n)) return true;
      if (ts.isPropertyAccessExpression(n)) return this.isGlobal(n) ? SAME_AGAIN.test(n.getText()) && n.getText() !== "Math.random" : !this.a.references.isGetter(n) && isOk(n.expression);
      if (ts.isElementAccessExpression(n) && this.a.references.isGetter(n)) return false;
      if (ts.isNewExpression(n)) return ((only && this.isKeying(n.expression)) || (this.isGlobal(n.expression) && /^(Set|Map|Array|\w*Error)$/.test(n.expression.getText()))) && (n.arguments ?? []).every(isOk);
      if (ts.isCallExpression(n)) return isCall(n) && isAll(n);
      if (ts.isIdentifier(n)) return isNameOnly(n) || isName(n);
      return isAll(n);
    };
    const isAll = (n: ts.Node): boolean => !ts.forEachChild(n, (x) => !isOk(x));
    const isCall = (n: ts.CallExpression): boolean => {
      const callee = skipOuter(n.expression);
      if (isFnNode(callee) || (only && this.isKeying(callee))) return true;
      // (`const { lends } = spec; lends()`, a parameter: any function.)
      if (ts.isIdentifier(callee)) return !!this.a.functionOf(callee) || (this.isGlobal(callee) && (callee.text !== "structuredClone" || (n.arguments.length === 1 && !this.hasReplaced))) || (!only && !!this.a.importOf(callee) && !this.isApps(callee));
      if (!ts.isPropertyAccessExpression(callee)) return false;
      if (this.isGlobal(callee)) return callee.getText() === "Object.assign" ? !!n.arguments[0] && (this.isFresh(n.arguments[0]) || isMine(n.arguments[0])) : !/^(Object\.(define\w+|setPrototypeOf|freeze|seal|preventExtensions)|Reflect\.(?!ownKeys|has|get)\w+)$/.test(callee.getText());
      const m = callee.name.text;
      if (only && m === "charCodeAt" && this.isText(this.a.checker.getTypeAtLocation(callee.expression))) return true;
      if (this.isOf(callee.expression, "language") && !(only && m === "encode")) return ((PUTS.has(m) || SELF.has(m) || TAKES.has(m)) && isMine(callee.expression)) || ((LOOKS.has(m) || ONE.has(m) || LIST.has(m) || (BY_CALLBACK.has(m) && !["then", "catch", "finally"].includes(m)) || STEADY.has(m)) && !OF_FUNCTION.has(m) || m === "toString");
      if (only) return callee.name.text === "encode" && ts.isNewExpression(skipOuter(callee.expression)) && this.isKeying((skipOuter(callee.expression) as ts.NewExpression).expression);
      if (this.isPackages(callee) || this.isOf(callee.expression, "package")) return true;
      // (`RULES.reduce((sum, r) => sum + r.size(), 0)`: each that may be there. What it names is there as long as it is.)
      const all = this.a.callers.records.calledAt(callee) ?? this.a.callers.records.calledInReduce(callee);
      return !!all && all.every((g) => this.isSteadyFn(g, g));
    };
    const isName = (n: ts.Identifier): boolean => {
      if (n.text === "undefined") return true;
      if (n.text === "arguments") return false;
      const d = this.a.declOf(n);
      if (d && isIn(d)) return true;
      if (only && d && fnOf(d) && !this.a.functionOf(n)) return d === only;
      if (only && this.isSteadyMade(n)) return false;
      return this.isGlobal(n) ? SAME_AGAIN.test(n.text) || n.text === "structuredClone" : this.isSteadyOther(n, d, by, only);
    };
    return isFnNode(f) ? isAll(f) : isOk(f);
  }
  /** `() => (size ??= …)`, where the text or the number that it keeps is the same whoever asks first (`isMemo`), and is there as long as `by`. */
  private isFilling(f: FnNode, by: ts.Node): boolean {
    let d: ts.Declaration | undefined;
    const visit = (n: ts.Node): void => {
      if (!d && ts.isIdentifier(n) && isTarget(n)) d = this.a.declOf(n);
      if (!d) ts.forEachChild(n, visit);
    };
    if (f.body) visit(f.body);
    const home = d && fnOf(d);
    if (home && !(by.getSourceFile() === home.getSourceFile() && by.pos >= home.pos && by.end <= home.end)) return false;
    return !!d && ts.isVariableDeclaration(d) && this.isMemo(d, d.initializer && skipOuter(d.initializer), this.refsTo(d));
  }
  /**
   * `structuredClone(x)`, `JSON.parse(JSON.stringify(x))`, by the language's own functions: what they answer, and all that is in it, was
   * made there. Not `{ ...x }`, whose members are those of `x`.
   */
  private isCopy(e: ts.Expression): boolean {
    const of = (y: ts.Expression | undefined, name: string): ts.Expression | undefined => {
      const x = y && skipOuter(y);
      if (!x || !ts.isCallExpression(x) || x.questionDotToken || x.arguments.length !== 1 || ts.isSpreadElement(x.arguments[0]!)) return undefined;
      return this.isGlobal(x.expression) && skipOuter(x.expression).getText() === name ? x.arguments[0] : undefined;
    };
    return !this.hasReplaced && !!(of(e, "structuredClone") ?? of(of(e, "JSON.parse"), "JSON.stringify"));
  }
  /**
   * Whether what `names` lead to in the copy `d` is still its own: `full.parts = brief; full.parts.x = 1` writes to `brief`. No name on
   * the way may be one that something is put under, anywhere in the copy, unless it is written out there: `{ kind: "object", about }`
   * puts a value from outside under `about` alone. (By the name and not by the place: in a `structuredClone`, two places may be one.)
   */
  private isAllOwn(d: ts.VariableDeclaration, names: readonly string[]): boolean {
    const put = new Set<string | undefined>(); // (`undefined`: any name)
    const puts = (key: string | undefined, e: ts.Expression | undefined): void => {
      const x = e && skipOuter(e);
      const name = key === "__proto__" ? undefined : key; // (what it has is found under any name)
      if (!x) return void put.add(name);
      if (ts.isStringLiteralLike(x) || ts.isNumericLiteral(x) || ts.isTemplateExpression(x) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(x.kind)) return;
      if (ts.isArrayLiteralExpression(x)) return x.elements.forEach((y) => puts(undefined, ts.isSpreadElement(y) ? undefined : y));
      if (!ts.isObjectLiteralExpression(x)) return void put.add(name);
      for (const y of x.properties) puts(y.name && keyOf(y.name), ts.isPropertyAssignment(y) ? y.initializer : undefined);
    };
    for (const r of this.refsTo(d)) {
      let x = outer(r);
      while (isMember(x.parent) && x.parent.expression === x) x = outer(x.parent);
      const p = x.parent;
      if (x === outer(r) || !isTarget(x) || ts.isDeleteExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) continue;
      const isSet = ts.isBinaryExpression(p) && p.left === x;
      if (isSet && p.operatorToken.kind !== ts.SyntaxKind.EqualsToken && !LOGICAL_ASSIGN.has(p.operatorToken.kind)) continue; // (`+=`: a text or a number)
      puts(nameOf(skipOuter(x) as Member), isSet ? p.right : undefined);
    }
    return !names.length || (!put.has(undefined) && !names.some((name) => put.has(name)));
  }
  /** By where what is kept is, and the function. */
  private readonly steadyFns = new Map<string, boolean>();
  /** A name of what is there before the call: a function that is steady, what a package exports or made, or plain data. */
  private isSteadyOther(n: ts.Identifier, d: ts.Declaration | undefined, by: ts.Node, only?: ts.Declaration): boolean {
    const f = this.a.functionOf(n);
    if (f && this.a.inProject(f)) return !!d && !this.a.references.isWritten(d as ts.NamedDeclaration) && this.isSteadyFn(f, by, only);
    return this.isSteadyMade(n) || this.isSteadyName(n, by) || (!!d && (this.isSteadyList(d) || this.isRegistry(d)));
  }
  /**
   * `const RULES = [defineRule({ … }), defineRule({ … })];` of a module, a list that nothing is seen to change, nor what is in it. (What
   * a member of one gives when it is called is asked there.)
   */
  private isRegistry(d: ts.Declaration): boolean {
    if (!ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !isConstant(d) || !d.initializer || !ts.isArrayLiteralExpression(skipOuter(d.initializer)) || this.a.references.exposed(d)) return false;
    const seen = this.steady.get(d);
    if (seen !== undefined) return seen;
    this.steady.set(d, false);
    const is = !this.ofDeclared(d, undefined);
    this.steady.set(d, is);
    return is;
  }
  /**
   * `const COPIED = new Set(["a", "b"]);` of a module, or a `Map`: of texts that are steady, and all that the app does with it is to ask
   * (`COPIED.has(kind)`, `.get`, `.size`) and to go over it (`for (const x of COPIED)`, `[...COPIED]`).
   */
  private isSteadyList(d: ts.Declaration): boolean {
    if (!ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || fnOf(d) || !isConstant(d) || !d.initializer || this.a.references.exposed(d)) return false;
    const made = skipOuter(d.initializer);
    if (!ts.isNewExpression(made) || !this.isGlobal(made.expression) || !/^(Set|Map)$/.test(made.expression.getText())) return false;
    const { checker } = this.a;
    const [of, ...more] = made.arguments ?? [];
    if (more.length || (of && !this.isSteady(of, d)) || !checker.getTypeArguments(checker.getTypeAtLocation(made) as ts.TypeReference).every((t) => this.isText(t))) return false;
    return this.refsTo(d).every((r) => {
      const x = outer(r);
      const p = x.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === x) return p.name.text === "size" ? !isTarget(p) : /^(has|get)$/.test(p.name.text) && isCalled(p);
      return ts.isSpreadElement(p) || (ts.isForOfStatement(p) && p.expression === x);
    });
  }
  /**
   * What a package exports, or gave as the module loaded, in a name that has nothing else: `const fields = strictObject(spec.fields);`.
   * (That it answers the same later is for the package: docs/migrate-from-convex.md says so.)
   */
  private isSteadyMade(x: ts.Identifier): boolean {
    const d = this.a.declOf(x);
    if (!d || !this.a.inProject(d) || ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d)) return !!this.a.importOf(x) && !this.isApps(x);
    const made = ts.isVariableDeclaration(d) && d.parent.flags & ts.NodeFlags.Const && ts.isIdentifier(d.name) ? d.initializer : undefined;
    return !!made && !this.a.references.isWritten(d as ts.NamedDeclaration) && this.isPackages(made) && !this.isConvex(made);
  }
  /** Whether `e` is the same at any time, and to make it does nothing else. What is not listed is not. `by`: what it is kept in, by every call. */
  private isSteady(e: ts.Expression, by: ts.Node): boolean {
    const x = skipOuter(e);
    const of = (y: ts.Expression): boolean => this.isSteady(y, by);
    const isKey = (n: ts.PropertyName): boolean => !ts.isComputedPropertyName(n) && keyOf(n) !== "__proto__" && keyOf(n) !== "toJSON";
    if (ts.isLiteralExpression(x)) return !ts.isRegularExpressionLiteral(x);
    if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(x.kind) || x.getText() === "undefined") return true;
    if (ts.isTemplateExpression(x)) return x.templateSpans.every((y) => of(y.expression) && this.isText(this.a.checker.getTypeAtLocation(y.expression)));
    if (ts.isConditionalExpression(x)) return of(x.condition) && of(x.whenTrue) && of(x.whenFalse);
    if (ts.isPrefixUnaryExpression(x)) return x.operator !== ts.SyntaxKind.PlusPlusToken && x.operator !== ts.SyntaxKind.MinusMinusToken && of(x.operand);
    if (ts.isBinaryExpression(x)) return x.operatorToken.kind > ts.SyntaxKind.LastAssignment || x.operatorToken.kind < ts.SyntaxKind.FirstAssignment ? of(x.left) && of(x.right) : false;
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => of(ts.isSpreadElement(y) ? y.expression : y));
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((y) => (ts.isPropertyAssignment(y) ? isKey(y.name) && of(y.initializer) : ts.isShorthandPropertyAssignment(y) ? isKey(y.name) && of(y.name) : ts.isSpreadAssignment(y) && of(y.expression)));
    if (ts.isIdentifier(x)) return this.isSteadyName(x, by);
    if (isMember(x)) {
      const name = skipOuter(x.expression);
      const isText = this.isText(this.a.checker.getTypeAtLocation(x));
      if (ts.isPropertyAccessExpression(x) && x.name.text === "length" && isText && this.isOf(name, "language")) return of(name);
      if (!ts.isPropertyAccessExpression(x) || !ts.isIdentifier(name) || this.a.references.isGetter(x)) return false;
      return this.isSteadyName(name, by, isText || (!this.byName.has("toJSON") && !this.hasGetter && this.isDataPart(x)));
    }
    if (!ts.isCallExpression(x) || x.arguments.some(ts.isSpreadElement) || !x.arguments.every((y) => (ts.isIdentifier(skipOuter(y)) && this.isSteadyMade(skipOuter(y) as ts.Identifier)) || (!this.isCallable(y) && of(y)))) return false;
    const callee = skipOuter(x.expression);
    if (ts.isIdentifier(callee) && !this.isGlobal(callee)) return this.isSteadyOther(callee, this.a.declOf(callee), by);
    if (this.isGlobal(callee)) return /^(JSON\.stringify|String|Number|Boolean|Math\.(abs|ceil|floor|max|min|round|sqrt|trunc)|Object\.(keys|values|entries))$/.test(callee.getText());
    return ts.isPropertyAccessExpression(callee) && STEADY.has(callee.name.text) && this.isOf(callee.expression, "language") && of(callee.expression);
  }
  /**
   * The same of what a name has, one that is there for as long as what is kept (`by`) is, and has what it was given: a text, or plain
   * data. `isOfText`: a text of it is asked, or a part that is data, and it may be any object that the app writes.
   */
  private isSteadyName(x: ts.Identifier, by: ts.Node, isOfText?: boolean): boolean {
    const d = this.a.declOf(x);
    if (!d || !this.a.inProject(d) || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) || this.a.references.isWritten(d)) return false;
    const f = fnOf(d);
    if (f && !(by.getSourceFile() === f.getSourceFile() && by.pos >= f.pos && by.end <= f.end)) return false; // (of the call that asks first)
    // (`const at = cache.size`, in the function around it: what it was then.)
    if (this.isText(this.a.checker.getTypeAtLocation(x)) && (ts.isParameter(d) || (ts.isVariableDeclaration(d) && d.initializer))) return true;
    if (!(isOfText && this.isLiteral(x)) && (this.byName.has("toJSON") || this.hasGetter || !(this.isDataOf(d) || (ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && !!d.initializer && !!f && this.isDataPart(d.initializer) && this.isSteady(d.initializer, by))))) return false;
    const seen = this.steady.get(d);
    if (seen !== undefined) return seen;
    this.steady.set(d, false);
    const is = !this.ofDeclared(d as ts.NamedDeclaration, f);
    this.steady.set(d, is);
    return is;
  }
  private readonly steady = new Map<ts.Node, boolean>();
  /** Whether `e` is plain data, also `spec.brief ?? {}` of a `spec` that has other things: by what each call gives it. */
  private isDataPart(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return this.isDataPart(x.left) && this.isDataPart(x.right);
    const all = ts.isPropertyAccessExpression(x) ? this.partsOf(x.expression, x.name.text) : undefined;
    return all ? all.every((y) => this.isData(y)) : this.isData(x);
  }
  /** What may be under `key` in what `e` gives, an object that a literal of the app makes, by each call where it is a parameter. */
  private partsOf(e: ts.Expression, key: string, depth = 0, known = new Map<ts.Node, { depth: number; parts: readonly ts.Expression[] }>()): readonly ts.Expression[] | undefined {
    const x = skipOuter(e);
    if (depth > 12) return undefined;
    if (ts.isObjectLiteralExpression(x)) {
      let out: readonly ts.Expression[] | undefined = [];
      for (const p of x.properties) {
        if (ts.isSpreadAssignment(p)) {
          const more: readonly ts.Expression[] | undefined = this.partsOf(p.expression, key, depth + 1, known);
          out = out && more && [...out, ...more];
        } else if (keyOf(p.name) === undefined) return undefined;
        else if (keyOf(p.name) === key) out = ts.isPropertyAssignment(p) ? [p.initializer] : ts.isShorthandPropertyAssignment(p) ? [p.name] : undefined;
      }
      return out;
    }
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (!d || !this.a.inProject(d) || this.a.references.isWritten(d)) return undefined;
    if (ts.isVariableDeclaration(d)) return d.initializer && ts.isIdentifier(d.name) ? this.partsOf(d.initializer, key, depth + 1, known) : undefined;
    const i = ts.isParameter(d) && isFnNode(d.parent) && !d.dotDotDotToken && !d.initializer ? paramsOf(d.parent).indexOf(d) : -1;
    const calls = i < 0 ? undefined : this.callsOf(d.parent as FnNode);
    if (!calls?.length) return undefined;
    // (One that is not known is enough, and what was found from further down holds here: functions that hand it round have many ways through them.)
    const hit = known.get(d);
    if (hit && hit.depth >= depth) return hit.parts;
    const all = new Set<ts.Expression>();
    for (const c of calls) {
      const parts = c.arguments[i] && !c.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? this.partsOf(c.arguments[i], key, depth + 1, known) : undefined;
      if (!parts) return undefined;
      for (const y of parts) all.add(y);
    }
    known.set(d, { depth, parts: [...all] });
    return [...all];
  }
  /** Whether what `e` gives is an object that a literal of the app makes, by each call where it is a parameter, without an accessor. */
  private isLiteral(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    if (ts.isObjectLiteralExpression(x)) return !x.properties.some(ts.isAccessor);
    if (ts.isConditionalExpression(x)) return this.isLiteral(x.whenTrue, depth) && this.isLiteral(x.whenFalse, depth);
    const d = ts.isIdentifier(x) && depth < 12 ? this.a.declOf(x) : undefined;
    if (!d || !this.a.inProject(d) || this.a.references.isWritten(d)) return false;
    if (ts.isVariableDeclaration(d)) return !!d.initializer && ts.isIdentifier(d.name) && this.isLiteral(d.initializer, depth + 1);
    const i = ts.isParameter(d) && isFnNode(d.parent) && !d.dotDotDotToken && !d.initializer ? paramsOf(d.parent).indexOf(d) : -1;
    const calls = i < 0 ? undefined : this.callsOf(d.parent as FnNode);
    return !!calls?.length && calls.every((c) => !!c.arguments[i] && !c.arguments.slice(0, i + 1).some(ts.isSpreadElement) && this.isLiteral(c.arguments[i], depth + 1));
  }

  // ------------------------------------------------------------------------------------------- the uses that are safe

  /** Whether nothing that is done with what `e` gives may change it; else `q.use` is the first that is not known. */
  private go(e: ts.Expression, own: string, h: Home, q: Query): void {
    const x = outer(e);
    if (q.write) return;
    const seen = q.seen.get(x) ?? new Set();
    const way = own + (h.isAnswer ? "?" : ""); // (what a package may give to all, and then the value itself)
    if (seen.has(way)) return;
    q.seen.set(x, seen.add(way));
    if (this.isIdle(x, own, h)) return;
    const p = x.parent;
    const refuse = (n: ts.Node = p): void => this.refuse(q, n);
    if (isMember(p) && p.expression === x) return this.member(x, p, own, h, q);
    if (ts.isAwaitExpression(p)) return this.go(p, own, h, q);
    if (ts.isConditionalExpression(p)) return p.condition === x ? undefined : this.go(p, own, h, q);
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (p.right === x && isAssign(op)) this.put(p.left, own, h, q);
      return LOGICAL.has(op) || LOGICAL_ASSIGN.has(op) || (p.right === x && (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.CommaToken)) ? this.go(p, own, h, q) : undefined;
    }
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) return this.returned(x, own, h, q);
    if (ts.isForOfStatement(p) && p.expression === x) {
      if (!own && !this.isList(x)) return refuse(x); // (a generator goes on from where it was)
      if (ts.isVariableDeclarationList(p.initializer)) for (const d of p.initializer.declarations) this.names(d.name, step(own)!, h, q);
      else this.put(p.initializer, step(own)!, h, q);
      return;
    }
    if (ts.isExpressionStatement(p) || ts.isIfStatement(p) || ts.isIterationStatement(p, false) || ts.isSwitchStatement(p) || ts.isCaseClause(p) || ts.isExportAssignment(p)) return;
    if (ts.isJsxExpression(p) || ts.isJsxSpreadAttribute(p)) return; // (an element is made of it, which only reads)
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === x) return own || (h.made ?? h.may) === undefined ? undefined : this.calls(p, "", { ...h, made: h.made ?? h.may }, q);
    if (ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isVoidExpression(p) || ts.isTemplateSpan(p) || ts.isComputedPropertyName(p) || isMember(p)) return;
    if ((ts.isVariableDeclaration(p) || ts.isBindingElement(p) || ts.isParameter(p)) && p.initializer === x) return ts.isVariableDeclaration(p) && !fnOf(p) ? void (q.named = true) : this.names(p.name, own, h, q);
    if (ts.isPropertyDeclaration(p)) return isStatic(p) ? undefined : refuse(); // (of an instance, which may be taken apart anywhere)
    const isHeld = ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isArrayLiteralExpression(p) || ts.isSpreadAssignment(p) || (ts.isSpreadElement(p) && ts.isArrayLiteralExpression(p.parent));
    if (isHeld) {
      if (!this.homeOf(x)) return void (q.named = true); // (made as the module loads: what it is put in is looked at by itself)
      if (ts.isArrayLiteralExpression(p)) return this.go(p, inside("*", own), h, q);
      if (ts.isSpreadElement(p)) return this.go(p.parent as ts.Expression, own || "*", h, q);
      if (ts.isSpreadAssignment(p)) return this.spread(x, own, p.parent.properties).forEach((k) => this.go(p.parent, k, h, q));
      if (hasThis(p.parent)) return refuse(p.parent);
      return this.go(p.parent, inside(keyOf(p.name) ?? "*", own), h, q);
    }
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(x)) return this.argument(x, p, own, h, q);
    refuse(ts.isSpreadElement(p) ? p.parent : p);
  }
  private refuse(q: Query, n: ts.Node | undefined, isCall = !!n && (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n))): void {
    if (!n) return;
    q.use ??= n;
    if (!isCall) return;
    q.call ??= n;
    if (this.isCaught(n)) q.caught ??= n;
  }
  /** Whether what `n` throws is caught in its function: by a `try` around it, a `.catch()`, the second of `then`. (One further up is not seen.) */
  private isCaught(n: ts.Node): boolean {
    for (let x = n; x.parent; x = x.parent) {
      const p = x.parent;
      if (ts.isTryStatement(p) && p.tryBlock === x && p.catchClause) return true;
      if (isMember(p) && p.expression === x && ts.isCallExpression(outer(p).parent) && (nameOf(p) === "catch" || (nameOf(p) === "then" && (outer(p).parent as ts.CallExpression).arguments.length > 1))) return true;
      if (ts.isCallExpression(p) && p.expression !== x && p.expression.getText() === "Promise.allSettled") return true;
    }
    return false;
  }
  /** It is changed at `n`. */
  private wrote(q: Query, n: ts.Node, isLoad: boolean): void {
    if (isLoad) q.loads.add(n);
    else [q.use, q.write] = [q.use ?? n, q.write ?? n];
  }
  private member(x: ts.Expression, p: Member, own: string, h: Home, q: Query): void {
    const key = nameOf(p);
    const next = step(own, key);
    const y = outer(p);
    const call = y.parent;
    // (Another field of the call's own object: a method there may find it by `this`.)
    if (next === undefined) return ts.isCallExpression(call) && call.expression === y && !this.isOf(x, "language") && !this.isWithoutThis(x, p) ? this.refuse(q, call) : undefined;
    // (`(by[k] ??= []).push(x)`: what was there, too.)
    if (isTarget(y)) return !own ? this.wrote(q, call, this.isAtLoad(p, h)) : ts.isBinaryExpression(call) && LOGICAL_ASSIGN.has(call.operatorToken.kind) ? this.go(call, next, h, q) : undefined;
    if (ts.isCallExpression(call) && call.expression === y) return this.method(x, p, call, own, h, q);
    const d = ts.isPropertyAccessExpression(p) ? this.a.declOf(p.name) : undefined;
    if (d && ts.isGetAccessor(d) && this.a.inProject(d)) for (const f of this.withOverrides(d as unknown as FnNode)) this.follow(this.self(f, this.isAtLoad(p, h)), p, h, q);
    this.go(p, next, h, q);
  }
  private method(x: ts.Expression, p: Member, call: ts.CallExpression, own: string, h: Home, q: Query): void {
    const m = nameOf(p) ?? "";
    const isLoad = this.isAtLoad(call, h);
    const to = (own: string): void => this.go(call, own, h, q);
    if (this.isStateless(x, m, call)) return;
    // (`make(once(f)).of(row)`: the function of the app that is called has that one.)
    if (h.keeps === "captured" && !isLoad && !this.isOf(x, "language") && !call.arguments.every((y) => this.isOfModule(y))) return this.gives(q, call);
    // (`Tags.parse(row).tags.sort()`, where the package has no types.)
    if (!isLoad && isChange(m) && (h.isAnswer || h.isShared || h.keeps) && this.isAny(x)) return this.refuse(q, call);
    if (this.isOf(x, "package") || (h.made !== undefined && !own && !this.isOf(x, "language") && !this.a.declaredFn(p))) return this.calls(call, nameOf(p), { ...h, made: this.packageOf(x) ?? h.made ?? "?" }, q, this.keptBy(x, h, q), h.made !== undefined);
    // (`checks[0](ctx)`: one of a list, whose `this` is the list.)
    const isItem = ts.isElementAccessExpression(p) && !!(this.a.checker.getTypeAtLocation(p.argumentExpression).flags & ts.TypeFlags.NumberLike);
    if (isItem || !this.isOf(x, "language")) {
      const is = ts.isPropertyAccessExpression(p) && !this.isReplaced(x, p) ? this.a.declaredFn(p) : undefined;
      if (is && !OF_FUNCTION.has(m)) return this.withOverrides(is.f, is.more).forEach((g) => this.follow(this.self(g, isLoad), call, h, q));
      if (!isLoad && !own && this.isAny(x)) this.givesPart(call, p, h, q);
      if (isLoad || this.isWithoutThis(x, p) || q.own.has(m || "*")) return;
      return own ? this.refuse(q, call) : void q.own.set(m || "*", { at: call, caught: this.isCaught(call) });
    }
    if (m === "test" || m === "exec") return this.isRegExp(x) && this.isSticky(x) && !isLoad ? this.refuse(q, call) : undefined;
    const isKnown = LOOKS.has(m) || ONE.has(m) || LIST.has(m) || BY_CALLBACK.has(m);
    if (isChange(m) && !own) this.wrote(q, call, isLoad);
    if (!isKnown && !((own || isLoad) && isChange(m))) return this.refuse(q, call);
    for (const [i, y] of call.arguments.entries()) {
      const isCallback = !this.isPlain(y, "") || isFnNode(skipOuter(y)) || !!this.a.writtenFn(y);
      const f = isCallback ? this.a.writtenFn(y) : undefined;
      if (f)
        for (const [j, z] of paramsOf(f).entries()) {
          // (`reduce((all, x) => …, {})`: the first is what it starts with, and what the callback gives.)
          if (m.startsWith("reduce") && j === 0 && call.arguments.length > 1) continue;
          const of = m === "then" ? own : z.dotDotDotToken ? own || "*" : step(own)!;
          if (isFnNode(skipOuter(y))) this.names(z.name, of, h, q);
          else this.follow(this.param(z, of, isLoad, h), call, h, q);
        }
      else if (i === 0 && CALLS.has(m) && !this.isPlain(x, own || "*") && this.isCallable(y) && !/^(Boolean|String|Number)$/.test(y.getText())) return this.refuse(q, call);
    }
    if (ONE.has(m) || m === "pop" || m === "shift" || (m.startsWith("reduce") && call.arguments.length === 1)) to(step(own)!);
    else if (SELF.has(m)) to(own);
    else if (m === "flat") flat(own).forEach(to);
    else if (LIST.has(m) || m === "splice") to(own || "*");
  }
  /** `to.get(id).push(row)`, `to.forEach((all) => all.push(row))`, of a `to` with no type: it may be a list or a map, and what changes a part of it is found. */
  private givesPart(call: ts.CallExpression, p: Member, h: Home, q: Query): void {
    const m = nameOf(p) ?? "";
    if (!(ONE.has(m) || LIST.has(m) || CALLS.has(m)) || this.a.callers.records.mayBe(p)?.length) return;
    const s: Query = { ...newQuery(), seen: q.seen };
    if (ONE.has(m) || LIST.has(m)) this.go(call, ONE.has(m) ? "" : "*", h, s);
    const f = call.arguments[0] && CALLS.has(m) ? this.a.writtenFn(call.arguments[0]) : undefined;
    const z = f && paramsOf(f)[m.startsWith("reduce") ? 1 : 0];
    if (z && isFnNode(skipOuter(call.arguments[0]!))) this.names(z.name, "", h, s);
    if (s.write) this.wrote(q, s.write, false);
    for (const [key, x] of s.own) if (isChange(key) && !q.own.has(key)) q.own.set(key, x);
    for (const own of s.back) q.back.add(own);
  }
  private argument(x: ts.Expression, p: ts.CallExpression | ts.NewExpression, own: string, h: Home, q: Query): void {
    const a = this.a;
    const callee = skipOuter(p.expression);
    const isLoad = this.isAtLoad(p, h);
    const i = p.arguments!.indexOf(x);
    const to = (own: string): void => this.go(p, own, h, q);
    const isGivenToo = p.arguments!.some((y) => y !== x && (isFnNode(skipOuter(y)) || a.checker.getTypeAtLocation(y).getCallSignatures().length > 0));
    if (ts.isCallExpression(p) && this.isOfConvexCtx(p, callee)) return;
    if (ts.isPropertyAccessExpression(callee) && OF_FUNCTION.has(callee.name.text)) {
      const of = skipOuter(callee.expression);
      const d = ts.isPropertyAccessExpression(of) ? a.symbolOf(of.name)?.declarations : undefined;
      if (i === 0 && callee.name.text === "call" && ts.isPropertyAccessExpression(of) && ASKS.has(of.name.text) && d?.some((y) => this.isLibrary(y))) return;
      return this.refuse(q, p);
    }
    const isAsyncMap = this.isAsyncMap(callee);
    // (`rows.map(first)`, `Array.from(rows, first)`: the language calls it with something of the call.)
    const isCallback = !own && !isLoad && this.isCalledBack(callee, i, isAsyncMap);
    if (isCallback && this.isGiven(x, p, h, q)) return;
    if (ts.isPropertyAccessExpression(callee) && this.isOf(callee.expression, "language") && !this.isGlobal(callee.expression)) {
      const m = callee.name.text;
      if (PUTS.has(m)) {
        this.put(callee.expression, inside("*", own), h, q, true);
        return to(inside("*", own));
      }
      if (m === "concat" || m === "with" || m === "toSpliced") return to("*");
      if (LOOKS.has(m) || ONE.has(m)) return this.isRegExp(x) && /y[a-z]*$/.test(this.flags(x) ?? "") ? this.refuse(q, p) : undefined;
    }
    if (isAsyncMap || this.isGlobal(callee)) {
      const name = isAsyncMap ? "Array.from" : callee.getText().replace(/^globalThis\./, "");
      if (CHANGES.test(name) && i === 0 && !own) this.wrote(q, p, isLoad);
      // (`JSON.stringify(x, (key, value) => …)`: the function is given what is in it.)
      if (READS.test(name)) return p.arguments!.some((y) => y !== x && this.isCallable(y)) ? this.refuse(q, p) : undefined;
      if (/^\w+Array$/.test(name) && this.isList(x)) return;
      if (GIVES.test(name)) return to(own);
      if (name === "Object.assign") return i === 0 ? (own || isLoad ? to(own) : this.refuse(q, p)) : this.spread(x, own, []).forEach((y) => (this.isFresh(p.arguments![0]!) || this.put(p.arguments![0]!, y, h, q, true), to(y)));
      if (HOLDS.has(name)) {
        const f = i === 0 && name === "Array.from" && p.arguments![1] ? a.writtenFn(p.arguments![1]) : undefined;
        if (isAsyncMap && !f) return this.refuse(q, p);
        const [z] = f ? paramsOf(f) : [];
        return f ? z && (isFnNode(skipOuter(p.arguments![1]!)) ? this.names(z.name, step(own)!, h, q) : this.follow(this.param(z, step(own)!, isLoad, h), p, h, q)) : name === "Map" || name === "Object.fromEntries" ? flat(own).forEach(to) : /^Object\./.test(name) ? to(inside("*", step(own)!)) : to(/^Array(\.of)?$/.test(name) ? inside("*", own) : own || "*");
      }
      return isLoad && !/^Reflect\./.test(name) ? undefined : this.refuse(q, p);
    }
    const is = ts.isNewExpression(p) || callee.kind === ts.SyntaxKind.SuperKeyword ? undefined : a.declaredFn(callee);
    const f = ts.isNewExpression(p) || callee.kind === ts.SyntaxKind.SuperKeyword ? this.constructorOf(callee) : is?.f;
    if (f === null) return; // (a class that takes nothing)
    // (`ops.go(kept)`, after `ops.go = …`.)
    if (f && isMember(callee) && !ts.isClassLike(f.parent) && this.isReplaced(callee.expression, callee)) return this.refuse(q, p);
    // (`apply(first, row)`: what calls it is not seen.)
    if (!f && !isLoad && !this.isConvex(callee) && (h.isFn || (!own && this.isFunction(x))) && this.isGiven(x, p, h, q)) return;
    // (`asJson(schema)`: it is given nothing of the call, so what it may leave there is the same whoever calls. What it answers may be shared.)
    if (!f && !isLoad && !own && ts.isCallExpression(p) && p.arguments.length === 1 && !!a.importOf(callee) && !this.isApps(callee) && !this.isConvex(callee) && this.isMadeByPackage(x)) return to("");
    // (`v.parse(Title, row)`: what a package's function does with it is what a method of it would.)
    if (!f && !isLoad && !own && h.made !== undefined && !this.isConvex(callee)) {
      const isOfCall = !p.arguments!.every((y) => y === x || this.isOfModule(y));
      if (h.keeps && isOfCall) return this.gives(q, p);
      if (isOfCall && this.isAny(x) && !keepsNothing(h.made, "")) q.may ??= p; // (it may be a function, which is called there)
      if (h.isShared) return to("");
    }
    if (!f) return (isLoad && !this.isApps(callee)) || (this.isConvex(callee) && !isGivenToo) || h.made !== undefined || this.isPackagesAt(x, own) ? undefined : this.refuse(q, p);
    if (p.arguments!.slice(0, i).some(ts.isSpreadElement)) return this.refuse(q, p);
    for (const g of this.withOverrides(f, is?.more)) {
      const z = paramsOf(g)[i] ?? paramsOf(g).at(-1);
      if (mentions(g, (n) => ts.isIdentifier(n) && n.text === "arguments")) return this.refuse(q, p);
      if (!z || (paramsOf(g)[i] !== z && !z.dotDotDotToken)) continue;
      if (ts.isConstructorDeclaration(g) && ts.getModifiers(z)?.length) return this.refuse(q, p); // (a field of the instance)
      this.follow(this.param(z, z.dotDotDotToken ? inside("*", own) : own, isLoad, h), p, h, q);
    }
  }
  /** Whether the language calls what it is given there (the argument `i` of `callee`) with something else that it is given. */
  private isCalledBack(callee: ts.Expression, i: number, isAsyncMap: boolean): boolean {
    if (isAsyncMap) return i === 1;
    const name = callee.getText().replace(/^globalThis\./, "");
    if (this.isGlobal(callee)) return i === (/^(Array\.from(Async)?|JSON\.(parse|stringify)|(Object|Map)\.groupBy)$/.test(name) ? 1 : /^(Reflect\.apply|Promise(\.try)?|queueMicrotask|set(Immediate|Interval|Timeout))$/.test(name) ? 0 : -1);
    const m = isMember(callee) && !this.isOf(callee.expression, "package") ? (nameOf(callee) ?? "") : "";
    return i === 0 ? CALLS.has(m) : i === 1 && /^(then|replace|replaceAll|getOrInsertComputed)$/.test(m);
  }
  /** `p` calls `x`, a function that a package may have made, or gives it to what may: with something of the call. Whether that is all there is to say. */
  private isGiven(x: ts.Expression, p: ts.Expression, h: Home, q: Query): boolean {
    const made = h.made ?? h.may;
    if (made === undefined || (!h.keeps && keepsNothing(made, ""))) return false;
    if (h.keeps) return this.gives(q, p), true;
    q.may ??= p;
    return !!h.isFn || h.made !== undefined;
  }
  /** A method of a class, and those of its name that what has the type of the class may have: of a class that extends it, or that looks like it. `more`: also of an object that is written, where another may go by its type. */
  private withOverrides(f: FnNode, more = false): FnNode[] {
    const c = this.a.checker;
    const of = (g: ts.Node): ts.Node => (ts.isPropertyDeclaration(g.parent) || ts.isPropertyAssignment(g.parent) ? g.parent : g);
    const m = of(f);
    if (ts.isConstructorDeclaration(m) || (!ts.isClassLike(m.parent) && !more)) return [f];
    const typeOf = (n: ts.Node): ts.Type | undefined => {
      if (!ts.isClassLike(n.parent)) return c.getTypeAtLocation(n.parent);
      const s = this.a.checker.getSymbolAtLocation(n.parent.name ?? n.parent) ?? (n.parent as unknown as { symbol?: ts.Symbol }).symbol;
      return s && (isStatic(n) ? c.getTypeOfSymbolAtLocation(s, n) : c.getDeclaredTypeOfSymbol(s));
    };
    const { name } = m as ts.ClassElement;
    const key = name && keyOf(name);
    const mine = typeOf(m);
    const others = (key === undefined ? [] : (this.byName.get(key) ?? [])).filter((g) => {
      if (g === f) return false;
      const t = typeOf(of(g));
      return !t || !mine || c.isTypeAssignableTo(t, mine);
    });
    return [f, ...others];
  }
  /** What a function does with what it is given, and then what the call that gave it does with what comes back. */
  private follow(s: Summary, call: ts.Expression, h: Home, q: Query): void {
    this.refuse(q, s.use);
    q.write ??= s.write;
    q.call ??= s.call;
    q.gave ??= s.gave;
    q.may ??= s.may;
    q.named ||= s.named;
    q.caught ??= s.caught ?? (s.call && this.isCaught(call) ? s.call : undefined);
    for (const [key, { at, caught }] of s.own) if (!q.own.has(key)) q.own.set(key, { at, caught: caught || this.isCaught(call) });
    for (const n of s.loads) q.loads.add(n);
    for (const own of s.back) this.go(call, own, h, q);
    for (const own of s.answers) this.answer(call, own, h, q);
  }
  private returned(x: ts.Expression, own: string, h: Home, q: Query): void {
    const a = this.a;
    const f = fnOf(x)!;
    if (f === h.by) return void (h.isAnswer ? q.answers : q.back).add(own);
    if (f === h.load) return;
    const role = a.candidates.get(f)?.role;
    if (role === "handler" || role === "trigger" || a.actionHandlers.has(f)) return;
    if (ts.isGetAccessor(f)) return this.refsTo(f as unknown as ts.NamedDeclaration).forEach((r) => this.go(r, own, h, q));
    if ((f as ts.FunctionDeclaration).asteriskToken) return this.refuse(q, x, false);
    const call = outer(f as ts.Expression).parent;
    if (ts.isCallExpression(call) && call.arguments.includes(outer(f as ts.Expression))) {
      const callee = skipOuter(call.expression);
      const m = ts.isPropertyAccessExpression(callee) && this.isOf(callee.expression, "language") ? callee.name.text : "";
      if (m === "flatMap") return flat(inside("*", own)).forEach((y) => this.go(call, y, h, q));
      if (m === "map" || callee.getText() === "Array.from" || this.isAsyncMap(callee)) return this.go(call, inside("*", own), h, q);
      if (BY_CALLBACK.has(m)) return this.go(call, own, h, q);
      return LOOKS.has(m) || ONE.has(m) || LIST.has(m) || SELF.has(m) ? undefined : this.refuse(q, x, false);
    }
    const calls = this.callsOf(f);
    // (No write: that would be where it is given, and what a `try` here has is not that.)
    if (!calls) this.refuse(q, x, false);
    else for (const c of calls) this.go(c, own, h, q);
  }
  /** It is put in `to`: a variable, or what a variable of the call holds. (One of the module is looked at by itself, and refuses.) */
  private put(to: ts.Expression, own: string, h: Home, q: Query, isIn = isMember(skipOuter(to))): void {
    let x = skipOuter(to);
    let at = own;
    let depth = isMember(x) && x === skipOuter(to) && isTarget(x) ? -1 : 0;
    for (; isMember(x); x = skipOuter(x.expression)) [at, depth] = [inside(nameOf(x) ?? "*", at), depth + 1];
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (d && !fnOf(d) && ts.isVariableDeclaration(d)) return void (q.named = true);
    // (What it is put in has no other name only when it was made for this one, as each `ctx` is for one call.)
    if (isIn && !d && this.isFresh(x, depth)) return; // (nor has it a name after)
    if (isIn && d && ts.isParameter(d) && depth === 0 && this.isOwnCtx(d)) return this.names(d.name, at, h, q);
    if (isIn && !(d && depth <= 0 && ts.isVariableDeclaration(d) && d.initializer && this.isFresh(d.initializer, depth) && !this.a.references.isWritten(d))) {
      const all = this.holdersOf(to, own);
      return all ? all.forEach(([v, way]) => this.names(v.name, way, h, q)) : this.refuse(q, to.parent);
    }
    if (d && (ts.isVariableDeclaration(d) || (ts.isParameter(d) && (d.parent as FnNode) !== h.by && ts.isCallExpression(outer(d.parent as unknown as ts.Expression).parent)))) this.names(d.name, at, h, q);
    else this.refuse(q, to.parent);
  }
  /**
   * The variables of the function that have the list, the map or the object `to` gives, and the way in each to what is put in it:
   * `(by.get(k) ?? by.set(k, []).get(k)!).push(x)`. Undefined when it may have another name: only what is made there is put in them.
   */
  private holdersOf(to: ts.Expression, own: string): Array<[ts.VariableDeclaration, string]> | undefined {
    const out: Array<[ts.VariableDeclaration, string]> = [];
    const seen = new Set<string>();
    // `depth`: how far in what `e` gives the list is; `way`: from there to what is put in it.
    const look = (e: ts.Expression, depth: number, way: string): boolean => {
      const x = skipOuter(e);
      if (this.isFresh(x, depth) || x.kind === ts.SyntaxKind.NullKeyword || x.getText() === "undefined") return true;
      if (ts.isConditionalExpression(x)) return look(x.whenTrue, depth, way) && look(x.whenFalse, depth, way);
      if (ts.isBinaryExpression(x)) return isEither(x) && look(x.left, depth, way) && look(x.right, depth, way);
      if (isMember(x)) return look(x.expression, depth + 1, inside(nameOf(x) ?? "*", way));
      if (ts.isCallExpression(x)) {
        const callee = skipOuter(x.expression);
        const m = isMember(callee) && this.isOf(callee.expression, "language") ? nameOf(callee)! : "";
        if (!isMember(callee) || !(ONE.has(m) || m === "set")) return false;
        return m === "set" ? look(callee.expression, depth, way) : look(callee.expression, depth + 1, inside("*", way));
      }
      const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
      if (!d || !ts.isVariableDeclaration(d) || !fnOf(d) || !ts.isIdentifier(d.name) || !ts.isVariableStatement(d.parent.parent) || depth > 1) return false;
      if (seen.has(`${d.pos} ${depth} ${way}`)) return true;
      seen.add(`${d.pos} ${depth} ${way}`);
      out.push([d, way]);
      if (d.initializer && !look(d.initializer, depth, way)) return false;
      return this.a.refsOf(d).every((r) => {
        const y = outer(r).parent;
        if (isTarget(r)) return ts.isBinaryExpression(y) && y.left === outer(r) && isEither(y) && look(y.right, depth, way);
        // (What is put in it is one more that the list may be: only what has no other name, or is in one of these.)
        if (!depth) return true;
        if (!isMember(y) || y.expression !== outer(r)) return !this.mayWrite(r);
        const z = outer(y).parent;
        if (isTarget(y)) return ts.isBinaryExpression(z) && z.left === outer(y) && isEither(z) && look(z.right, depth - 1, step(way)!);
        return !isCalled(y) || !PUTS.has(nameOf(y) ?? "") || (z as ts.CallExpression).arguments.every((v, i) => (nameOf(y) === "set" && i === 0) || look(v, depth - 1, step(way)!));
      });
    };
    const isPut = isMember(skipOuter(to)) && isTarget(skipOuter(to));
    const at = isPut ? (skipOuter(to) as Member) : undefined;
    return look(at ? at.expression : to, 0, at ? inside(nameOf(at) ?? "*", own) : own) ? out : undefined;
  }
  /** Whether what is done with what `e` gives is not known to leave it as it is. */
  private mayWrite(e: ts.Expression): boolean {
    const q = newQuery();
    this.go(e, "", {}, q);
    return !!q.use || q.named || q.loads.size > 0 || q.own.size > 0;
  }
  /** A list, a map or an object that is made there and has no `this`, nor has what is in it, for `depth` steps, another name. */
  private isFresh(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    if (ts.isNewExpression(x)) return this.isGlobal(x.expression) && !x.arguments?.length;
    if (ts.isCallExpression(x)) return depth <= 0 && this.a.isWrapDB(x); // (`triggers.wrapDB(ctx)` is a copy of `ctx`)
    const isIt = (y: ts.Expression): boolean => depth <= 0 || this.isPlain(y, "") || this.isFresh(y, depth - 1);
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => isIt(y));
    return ts.isObjectLiteralExpression(x) && !hasThis(x) && x.properties.every((y) => (ts.isSpreadAssignment(y) ? depth <= 0 : ts.isPropertyAssignment(y) ? isIt(y.initializer) : ts.isShorthandPropertyAssignment(y) && isIt(y.name)));
  }
  /** The `ctx` of a query, a mutation, a trigger or an action, which is made for that one call. */
  private isOwnCtx(d: ts.ParameterDeclaration): boolean {
    const f = d.parent as FnNode;
    const role = this.a.candidates.get(f)?.role;
    return isFnNode(d.parent) && paramsOf(f)[0] === d && ts.isIdentifier(d.name) && (role === "handler" || role === "trigger" || this.a.actionHandlers.has(f));
  }
  private names(n: ts.BindingName, own: string, h: Home, q: Query): void {
    if (!ts.isIdentifier(n)) {
      for (const el of n.elements) {
        if (!ts.isBindingElement(el)) continue;
        const next = step(own, ts.isArrayBindingPattern(n) ? undefined : keyOf(el.propertyName ?? el.name));
        if (el.dotDotDotToken) this.names(el.name, own || "*", h, q);
        else if (next !== undefined) this.names(el.name, next, h, q);
      }
      return;
    }
    if (this.isIdle(n, own, h)) return;
    for (const r of this.a.refsOf(n.parent as Declared)) {
      const p = outer(r).parent;
      if (!isTarget(r)) this.go(r, own, h, q);
      else if (ts.isBinaryExpression(p) && LOGICAL_ASSIGN.has(p.operatorToken.kind)) this.go(p, own, h, q);
    }
  }
  /** Where `{ ...x }` has what is in `x`: each name whose value may be changed, unless the literal gives another after it. */
  private spread(x: ts.Expression, own: string, by: readonly ts.ObjectLiteralElementLike[]): string[] {
    const c = this.a.checker;
    const after = new Set(by.flatMap((p) => (p.pos > x.pos && p.name ? (keyOf(p.name) ?? []) : [])));
    if (own) return after.has(own.split("/")[0]!) ? [] : [own];
    const t = c.getNonNullableType(c.getTypeAtLocation(x));
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) || c.getIndexInfosOfType(t).length) return ["*"];
    return c.getPropertiesOfType(t).flatMap((s) => (after.has(s.name) || this.isValue(c.getTypeOfSymbolAtLocation(s, x)) ? [] : [s.name]));
  }

  // ------------------------------------------------------------------------------- what a function does with it, once

  private param(z: ts.ParameterDeclaration, own: string, isLoad: boolean, { by: _, load: __, ...h }: Home): Summary {
    const f = z.parent as FnNode;
    return this.summary(z, `${own}${isLoad ? "~" : ""}${Object.entries(h).map(([k, y]) => (y === undefined || y === false ? "" : `$${k}=${y}`)).sort().join("")}`, (q) => this.names(z.name, own, { ...h, by: f, load: isLoad ? f : undefined }, q));
  }
  /** The same of its `this`. */
  private self(f: FnNode, isLoad: boolean): Summary {
    return this.summary(f, isLoad ? "~" : "", (q) => {
      const visit = (n: ts.Node): void => {
        if (n !== f && (ts.isClassLike(n) || (ts.isFunctionLike(n) && !ts.isArrowFunction(n)))) return;
        if (n.kind === ts.SyntaxKind.SuperKeyword) this.refuse(q, n.parent);
        if (n.kind === ts.SyntaxKind.ThisKeyword) this.go(n as ts.Expression, "", { by: f, load: isLoad ? f : undefined }, q);
        ts.forEachChild(n, visit);
      };
      visit(f); // (that of an arrow is the instance's it was made in)
    });
  }
  /**
   * A function that calls itself, by a closure or by another function too, does with what it is given what the rest of it
   * does, whatever the depth: such a call has the answer so far, which begins with nothing, and all are asked again until
   * none has grown since it was read (a way back is one more place to look at). Each answer that is kept is whole.
   */
  private summary(of: ts.Node, key: string, look: (q: Query) => void): Summary {
    const known = this.params.get(of)?.get(key);
    if (known) return known;
    const isFirst = this.round === 0;
    if (isFirst) this.round = 1;
    const open = this.asked.get(of) ?? new Map<string, Asked>();
    this.asked.set(of, open);
    const it: Asked = open.get(key) ?? { sum: { back: new Set(), answers: new Set(), loads: new Set(), own: new Map(), named: false }, round: 0, read: undefined };
    open.set(key, it);
    const ask = (): Summary => {
      if (it.round < this.round) {
        it.round = this.round;
        it.read = undefined;
        const q = newQuery();
        look(q);
        const { seen: _, ...sum } = q; // (`seen` holds every node that was met)
        it.sum = sum;
      }
      it.read ??= sizeOf(it.sum); // (the first is the least of the round)
      return it.sum;
    };
    if (!isFirst) return ask();
    try {
      const all = (): Asked[] => [...this.asked.values()].flatMap((m) => [...m.values()]);
      for (;;) {
        ask();
        if (all().every((x) => x.round < this.round || x.read === sizeOf(x.sum))) break;
        if (++this.round > 50) return { ...it.sum, use: it.sum.use ?? of }; // (not known to end: refused)
      }
      for (const [n, m] of this.asked) for (const [k, x] of m) if (x.round === this.round) this.params.set(n, (this.params.get(n) ?? new Map<string, Summary>()).set(k, x.sum));
    } finally {
      this.asked.clear();
      this.round = 0;
    }
    return it.sum;
  }

  // ------------------------------------------------------------------------------------------ what can be frozen

  /** `lend = internalMutation({ … })`: what registers a function of Convex. */
  private isRegistered(e: ts.Expression): boolean {
    return ts.isCallExpression(e) && (!!this.a.builderKind(e.expression) || this.a.importOf(e.expression)?.name === "httpAction");
  }
  /** `internal.books.lend`: the name of one. */
  private isReference(e: ts.Expression): boolean {
    return isMember(skipOuter(e)) && this.isOfApi(e);
  }
  /** `internal`, `internal.books`, `refs.lend` of `const refs = internal.books` or of `const { books: refs } = internal`. */
  private isOfApi(e: ts.Expression, depth = 0): boolean {
    let x = skipOuter(e);
    while (isMember(x)) x = skipOuter(x.expression);
    if (/(^|\/)_generated\/api(\.js)?$/.test(this.a.importOf(x)?.module ?? "")) return true;
    let d: ts.Node | undefined = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (d && ts.isBindingElement(d) && (d.initializer || d.dotDotDotToken)) return false;
    while (d && ts.isBindingElement(d)) d = d.parent.parent;
    return !!d && ts.isVariableDeclaration(d) && !!(d.parent.flags & ts.NodeFlags.Const) && !!d.initializer && depth < 8 && this.isOfApi(d.initializer, depth + 1);
  }
  /** Whether `n` runs before the end of `sf` does, where what it declares is frozen: at its top, or in a function that only the top of it calls. */
  private isBeforeEnd(n: ts.Node, sf: ts.SourceFile, seen = new Set<ts.Node>()): boolean {
    const f = this.homeOf(n);
    if (!f) return n.getSourceFile() === sf;
    if (seen.has(f)) return true;
    const calls = this.callsOf(f);
    return !!calls?.length && calls.every((c) => this.isBeforeEnd(c, sf, seen.add(f)));
  }
  /** `deepFreeze({ PLANS, BY_KEY: [...BY_KEY] })` at the end of its module: an earlier run wrote it. */
  private isFrozenAt(r: ts.Expression): boolean {
    const held = ts.isSpreadElement(r.parent) && ts.isPropertyAssignment(r.parent.parent.parent) ? r.parent.parent.parent : r.parent;
    const o = ts.isShorthandPropertyAssignment(held) || ts.isPropertyAssignment(held) ? held.parent : undefined;
    return !!o && ts.isCallExpression(o.parent) && ts.isExpressionStatement(o.parent.parent) && ts.isSourceFile(o.parent.parent.parent) && this.a.importOf(o.parent.expression)?.name === "deepFreeze";
  }
  /** Whether a call of `f` leaves its `this` alone. */
  private leavesThis(f: FnNode): boolean {
    if (hasOwnName(f) || mentions(f, (n) => ts.isIdentifier(n) && n.text === "arguments")) return false;
    if (!hasThis(f)) return true;
    const s = this.self(f, false);
    return !s.use && !s.write && !s.back.size && !s.loads.size && !s.own.size;
  }
  /**
   * `spec.lends?.(input)`, of `(spec: { lends?: … }) => …`: whether each function that a call of the app gives there is known, and leaves
   * its `this` alone. (One that has the object by another name is asked by that name.)
   */
  private isGivenOne(call: ts.Node, isOfLists: boolean): boolean {
    const callee = ts.isCallExpression(call) ? skipOuter(call.expression) : undefined;
    const fns = callee && isMember(callee) ? this.a.callers.records.mayBe(callee) : undefined;
    // (`to.all.push(row)`, of a `to` with no type, where no call gives a function of that name: it is a list's.)
    return !!fns && (fns.length > 0 || !isOfLists) && fns.every((f) => this.leavesThis(f));
  }
  /**
   * Whether each function that may be under `key` in what `d` holds (under any, "*") leaves its `this` alone: `RULES[kind].check(ctx)`.
   * All that is in it is written where it is declared, or put there as its own module loads.
   */
  private isTableOf(d: ts.Node, key: string, q: Query): boolean {
    if (!isConstant(d) || !ts.isVariableDeclaration(d) || !d.initializer) return false;
    const init = skipOuter(d.initializer);
    this.isLoose = true;
    const loads = [...q.loads];
    const isKnown = loads.every((n) => !this.homeOf(n) && this.isPutData(n)) && (ts.isNewExpression(init) && this.isGlobal(init.expression) && /^(Map|Set)$/.test(init.expression.getText()) ? (init.arguments ?? []).every((y) => this.isData(y)) : this.isDataOf(d));
    this.isLoose = false;
    // (One that is put there by a function, or by another name, may be anything.)
    if (!isKnown || q.named || loads.some((n) => fnOf(n))) return false;
    const seen = new Set<ts.Node>();
    const isOne = (f: FnNode): boolean => this.leavesThis(f);
    // (A function by its type: what is `any` may hold one under any name.)
    const isOther = (name: string | undefined, e?: ts.Expression): boolean => key !== "*" && name !== undefined && name !== key && (!e || (this.isCallable(e) && !(this.a.checker.getTypeAtLocation(e).flags & ts.TypeFlags.Any)));
    const isFn = (e: ts.Expression): boolean => !this.isText(this.a.checker.getTypeAtLocation(e)) && this.isCallable(e);
    // Every function that is met is one that may be under `key`, unless it is written under another name.
    const look = (n: ts.Node): boolean => {
      if (seen.has(n) || ts.isTypeNode(n)) return true;
      seen.add(n);
      if ((ts.isArrayLiteralExpression(n) || ts.isNewExpression(n)) && !this.isLeftBy(n, key)) return !(this.isOfList = true);
      if (isFnNode(n)) {
        if (!isOne(n)) return false;
        const at = outer(n as ts.Expression).parent;
        if (ts.isPropertyAssignment(at) || ts.isArrayLiteralExpression(at) || ts.isObjectLiteralExpression(at)) return true;
      } else if (ts.isAccessor(n)) return isOther(keyOf(n.name));
      else if (ts.isMethodDeclaration(n)) return isOther(keyOf(n.name)) || isOne(n as unknown as FnNode);
      else if (ts.isPropertyAssignment(n)) return isOther(keyOf(n.name), n.initializer) || look(n.initializer);
      else if (ts.isShorthandPropertyAssignment(n)) return isOther(n.name.text, n.name) || look(n.name);
      else if (ts.isBinaryExpression(n) && isMember(skipOuter(n.left)) && isTarget(n.left)) return isOther(nameOf(skipOuter(n.left) as Member), n.right) || look(n.right);
      else if (ts.isExpression(n)) {
        // (What a package made, under a type of the app: its own method may keep something.)
        if (this.isOf(n, "package") && (key === "*" || this.a.checker.getTypeAtLocation(n).getProperty(key))) return false;
        const p = outer(n).parent;
        if (isFn(n) && !this.isGlobal(n) && !(ts.isCallExpression(p) && p.expression === outer(n))) {
          const f = this.a.writtenFn(n);
          if (!f || !isOne(f)) return false;
        }
      }
      // (What another name has: a constant, or a function that makes a part of it.)
      const to = ts.isIdentifier(n) ? this.a.declOf(n) : undefined;
      if (to && this.a.inProject(to) && (ts.isVariableDeclaration(to) || ts.isFunctionDeclaration(to)) && !look(to)) return false;
      return !ts.forEachChild(n, (y) => !look(y) || undefined);
    };
    return look(d.initializer) && loads.every((n) => (ts.isCallExpression(n) ? n.arguments.every(look) : look(n)));
  }
  /** What `isTableOf` found last: `key` is a method of a list or a map there, whatever functions the app may have by that name. */
  private isOfList = false;
  /** Whether `key`, where it is a method of the list, the map or the set `n`, leaves that as it is, and gives nothing of it that can be changed. */
  private isLeftBy(n: ts.ArrayLiteralExpression | ts.NewExpression, key: string): boolean {
    const c = this.a.checker;
    const t = c.getContextualType(n) ?? c.getTypeAtLocation(n);
    if (key === "*" || (!this.parts(t).some((x) => x.getProperty(key)) && !(t.flags & ts.TypeFlags.Any))) return true;
    if (isChange(key)) return false;
    return TEXTS.has(key) || (LOOKS.has(key) && !CALLS.has(key) && key !== "entries") || this.parts(t).every((x) => c.getTypeArguments(x as ts.TypeReference).every((y) => this.isValue(y)));
  }
  /** Whether what a package made counts as known: its methods are looked at as such. */
  private isLoose = false;
  private readonly data = new Map<ts.Node, boolean>();
  private readonly looseData = new Map<ts.Node, boolean>();
  /** The same of what a name holds. `given`: of the parameters of the functions around. */
  private isDataOf(d: ts.Node, given: Given = new Map(), depth = 0): boolean {
    let v = d;
    while (ts.isBindingElement(v)) v = v.parent.parent;
    if (ts.isParameter(v)) return given.get(v) ?? this.isGivenData(v, depth);
    // (One with fields of its own is no function only.)
    if (ts.isFunctionDeclaration(v)) return this.isValue(this.a.checker.getTypeAtLocation(v));
    if (!ts.isVariableDeclaration(v) || !ts.isVariableDeclarationList(v.parent)) return false;
    const loop = v.parent.parent;
    if (ts.isForOfStatement(loop)) return this.isData(loop.expression, given, depth);
    // (What is put in one of a function, or in one that is changed anywhere, is not looked at.)
    if (!(v.parent.flags & ts.NodeFlags.Const) || !v.initializer || (v !== d && fnOf(v))) return false;
    if (fnOf(v)) return this.isData(v.initializer, given, depth) && this.a.refsOf(v).every((r) => !isTarget(r) && !(isMember(outer(r).parent) && (isTarget(outer(r).parent as Member) || isCalled(outer(r).parent as Member))));
    const data = this.isLoose ? this.looseData : this.data;
    const hit = data.get(v);
    if (hit !== undefined) return hit && (depth === 0 || !this.isChanged(v));
    data.set(v, true); // (one that has itself in it)
    const is = this.isData(v.initializer, given, depth);
    data.set(v, is);
    return is && (depth === 0 || !this.isChanged(v));
  }
  /** The same of a parameter, by every call of its function. */
  private isGivenData(z: ts.ParameterDeclaration, depth: number): boolean {
    const i = isFnNode(z.parent) && !z.dotDotDotToken && depth < 12 ? paramsOf(z.parent).indexOf(z) : -1;
    const calls = i < 0 ? undefined : this.callsOf(z.parent as FnNode);
    return !!calls?.length && calls.every((c) => !!c.arguments[i] && !c.arguments.slice(0, i + 1).some(ts.isSpreadElement) && this.isData(c.arguments[i], new Map(), depth + 1));
  }
  /** Whether what is put in a constant at `n`, as its module loads, can be frozen with it: `PLANS.team = { … }`, `LIST.push(…)`. */
  private isPutData(n: ts.Node): boolean {
    if (ts.isBinaryExpression(n)) return n.operatorToken.kind === ts.SyntaxKind.EqualsToken && this.isData(n.right);
    return ts.isDeleteExpression(n) || (ts.isCallExpression(n) && n.arguments.slice(CHANGES.test(n.expression.getText()) ? 1 : 0).every((y) => !ts.isSpreadElement(y) && this.isData(y)));
  }
  /** Whether a constant that is in another one, and would be frozen with it, is changed anywhere. */
  private isChanged(v: ts.VariableDeclaration): boolean {
    // (Asked again while it is asked: `box.a = box;`, or two that have each other. It is changed as its module loads.)
    if (!ts.isIdentifier(v.name) || this.changing.has(v)) return true;
    this.changing.add(v);
    const q = this.firstOf(this.refsTo(v), {}, v);
    this.changing.delete(v);
    return !!q.write || q.loads.size > 0;
  }
  private readonly changing = new Set<ts.Node>();
  /** Whether `e` gives only plain objects and lists of texts, numbers, functions of the app, regular expressions that remember nothing, and these. (An instance of a class, a map, a date, or what a package made, is never frozen.) */
  private isData(e: ts.Expression, given: Given = new Map(), depth = 0): boolean {
    const a = this.a;
    const x = skipOuter(e);
    const of = (y: ts.Expression): boolean => this.isData(y, given, depth) && !this.isIterator(y);
    if (depth > 12) return false;
    if (this.isText(a.checker.getTypeAtLocation(x)) || (isFnNode(x) && !hasOwnName(x)) || this.isVar(x) || this.isReference(x)) return true;
    if (this.isLoose && this.isOf(x, "package")) return true;
    if (ts.isRegularExpressionLiteral(x)) return !/[gy][a-z]*$/.test(x.text);
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => (ts.isSpreadElement(y) ? this.isData(y.expression, given, depth) : ts.isOmittedExpression(y) || of(y)));
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((y) => (ts.isPropertyAssignment(y) ? keyOf(y.name) !== "__proto__" && of(y.initializer) : ts.isShorthandPropertyAssignment(y) ? of(y.name) : ts.isSpreadAssignment(y) ? of(y.expression) : true));
    if (ts.isConditionalExpression(x)) return of(x.whenTrue) && of(x.whenFalse);
    if (ts.isBinaryExpression(x)) return LOGICAL.has(x.operatorToken.kind) && of(x.left) && of(x.right);
    if (ts.isIdentifier(x) || (ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression) && this.isNamespace(x.expression))) {
      const d = a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
      return !!d && a.inProject(d) && this.isDataOf(d, given, depth + 1);
    }
    if (isMember(x)) return this.isData(x.expression, given, depth);
    if (!ts.isCallExpression(x)) return false;
    const all = x.arguments;
    const callee = skipOuter(x.expression);
    if (this.isValidator(callee)) return true;
    const each = (f: FnNode): boolean => this.givesData(f, new Map(paramsOf(f).map((z) => [z, true])), given, depth);
    if (this.isGlobal(callee)) {
      const name = callee.getText().replace(/^globalThis\./, "");
      const f = name === "Array.from" && all[1] ? a.writtenFn(all[1]) : undefined;
      if (f) return this.isData(all[0]!, given, depth) && each(f);
      return MAKES.test(name) && all.every((y) => this.isData(ts.isSpreadElement(y) ? y.expression : y, given, depth));
    }
    if (ts.isPropertyAccessExpression(callee) && this.isOf(callee.expression, "language")) {
      const m = callee.name.text;
      if (!(ONE.has(m) || LIST.has(m) || /^(map|flatMap|reduce|reduceRight|sort|split|match|matchAll|exec)$/.test(m)) || !this.isData(callee.expression, given, depth)) return false;
      return all.every((y) => {
        const f = this.isCallable(y) ? a.writtenFn(y) : undefined;
        return f ? !/map|reduce/i.test(m) || each(f) : of(y);
      });
    }
    const f = a.writtenFn(callee);
    if (!f || all.some(ts.isSpreadElement)) return false;
    return this.givesData(f, new Map(paramsOf(f).map((z, i) => [z, z.dotDotDotToken ? all.slice(i).every(of) : all[i] ? of(all[i]) : !z.initializer || of(z.initializer)])), given, depth);
  }
  private givesData(f: FnNode, own: Given, given: Given, depth: number): boolean {
    if (isAsync(f) || (f as ts.FunctionDeclaration).asteriskToken) return false;
    const all = this.a.returnsOf(f);
    return all.length > 0 && all.every((r) => !r || (this.isData(r, new Map([...given, ...own]), depth + 1) && !this.isIterator(r)));
  }
  /** Whether a map is only read there: `BY_KEY.get(id)`, `for (const x of BY_KEY)`, `[...BY_KEY]`. */
  private isReadThere(r: ts.Expression, loads: ReadonlySet<ts.Node>, depth = 0): boolean {
    const x = outer(r);
    const p = x.parent;
    if (isMember(p) && p.expression === x && loads.has(outer(p).parent)) return true; // (filled as its module loads)
    // (Given to a function of the app that only reads it.)
    if (ts.isCallExpression(p) && p.arguments.includes(x) && depth < 4) {
      const f = this.a.writtenFn(p.expression);
      const z = f && !p.arguments.some(ts.isSpreadElement) && this.withOverrides(f).length === 1 ? paramsOf(f)[p.arguments.indexOf(x)] : undefined;
      const isOwn = !!z && !z.dotDotDotToken && ts.isIdentifier(z.name) && !(isMember(skipOuter(p.expression)) && this.isReplaced((skipOuter(p.expression) as Member).expression, skipOuter(p.expression) as Member));
      return isOwn && !mentions(f!, (n) => ts.isIdentifier(n) && n.text === "arguments") && this.a.refsOf(z!).every((y) => !isTarget(y) && this.isReadThere(y, loads, depth + 1));
    }
    if (isMember(p)) return p.expression === x && (nameOf(p) === "size" || (isCalled(p) && ["get", "has", "keys", "values", "entries", "forEach"].includes(nameOf(p) ?? "")));
    return (ts.isForOfStatement(p) && p.expression === x) || (ts.isSpreadElement(p) && ts.isArrayLiteralExpression(p.parent));
  }
  private isIterator(e: ts.Expression): boolean {
    return this.parts(this.a.checker.getTypeAtLocation(e)).some((t) => /Iterator|Generator/.test(t.getSymbol()?.name ?? ""));
  }
  private isNamespace(x: ts.Identifier): boolean {
    return !!this.a.symbolOf(x)?.declarations?.some(ts.isNamespaceImport);
  }
  /** `v.optional(…)`: Ember's validators are frozen as they are made. */
  private isValidator(callee: ts.Expression): boolean {
    let x = callee;
    while (ts.isPropertyAccessExpression(x) || ts.isCallExpression(x)) x = skipOuter(x.expression);
    const from = this.a.importOf(x);
    return x !== callee && from?.name === "v" && /^convex\/(values|server)$/.test(from.module);
  }
  /** Whether what is at `own` in `x` is a package's: `{ model }`. */
  private isPackagesAt(x: ts.Expression, own: string): boolean {
    if (!own) return this.isOf(x, "package");
    const c = this.a.checker;
    let all = this.parts(c.getTypeAtLocation(x));
    for (const key of own.split("/"))
      all = all.flatMap((t) => {
        const s = key === "*" ? undefined : t.getProperty(key);
        const of = key === "*" ? c.getIndexTypeOfType(t, ts.IndexKind.Number) : s && c.getTypeOfSymbolAtLocation(s, x);
        return of ? this.parts(of) : [];
      });
    return all.length > 0 && all.every((t) => this.isTypeOf(t, "package"));
  }

  // ------------------------------------------------------------------------------------------- when, where, of what

  /** The function `n` runs in: past the callbacks that a method of the language calls while it runs. */
  private homeOf(n: ts.Node): FnNode | undefined {
    let f = fnOf(n);
    for (; f; f = fnOf(f)) {
      const x = outer(f as ts.Expression);
      const callee = ts.isCallExpression(x.parent) && x.parent.arguments.includes(x) ? skipOuter(x.parent.expression) : undefined;
      if (!callee || isAsync(f) || !ts.isPropertyAccessExpression(callee) || !(LOOKS.has(callee.name.text) || ONE.has(callee.name.text) || LIST.has(callee.name.text) || /^(map|flatMap|reduce|reduceRight|sort)$/.test(callee.name.text)) || !this.isOf(callee.expression, "language")) return f;
    }
    return undefined;
  }
  /** Whether `n` runs only as the module loads. */
  private isAtLoad(n: ts.Node, h: Home): boolean {
    const f = this.homeOf(n);
    if (!f || f === h.load) return true;
    const hit = this.onlyAtLoad.get(f);
    if (hit !== undefined) return hit;
    this.onlyAtLoad.set(f, false);
    const calls = this.a.runsInCall(f) ? undefined : this.callsOf(f);
    // (`TABLES.forEach(watch);`: that is the one use of it.)
    const is = this.a.triggerRegistrations.some((r) => r.loop?.make === f) || (!!calls?.length && calls.every((c) => this.isAtLoad(c, {})));
    this.onlyAtLoad.set(f, is);
    return is;
  }
  /** Whether `f` may run as the module loads, and leave there the functions that it makes. */
  private isCalledAtLoad(f: FnNode): boolean {
    const hit = this.called.get(f);
    if (hit !== undefined) return hit;
    this.called.set(f, false);
    if (this.a.runsInCall(f)) return false;
    const isAt = (n: ts.Node): boolean => {
      const g = this.homeOf(n);
      return !g || this.isCalledAtLoad(g);
    };
    const x = outer(f as ts.Expression);
    const uses = ts.isCallExpression(x.parent) && x.parent.expression === x ? [x] : this.lifted(this.a.references.of(ts.isVariableDeclaration(x.parent) || ts.isPropertyAssignment(x.parent) || ts.isPropertyDeclaration(x.parent) ? x.parent : f));
    const is = ts.isConstructorDeclaration(f as ts.Node) ? this.lifted(this.a.references.of((f as ts.Node).parent)).some((r) => ts.isNewExpression(outer(r).parent) && isAt(r)) : uses.some((r) => ts.isCallExpression(outer(r).parent) && isAt(r));
    this.called.set(f, is);
    return is;
  }
  /** Every call of `f`; undefined when something else is done with it, or it is not known who has it. */
  private callsOf(f: FnNode): ts.CallExpression[] | undefined {
    const known = this.a.callsOf(f);
    if (known) return known;
    const x = outer(f as ts.Expression).parent;
    const d = ts.isVariableDeclaration(x) || ts.isPropertyDeclaration(x) ? x : ts.isFunctionDeclaration(f) || ts.isMethodDeclaration(f) ? f : undefined;
    if (!d || this.a.references.exposed(d) || (ts.isMethodDeclaration(d) && !ts.isClassLike(d.parent))) return undefined;
    const refs = this.refsTo(d);
    const calls = refs.map((r) => outer(r).parent).filter((p): p is ts.CallExpression => ts.isCallExpression(p));
    return calls.length === refs.length && refs.every((r, i) => calls[i]!.expression === outer(r)) ? calls : undefined;
  }
  /** Every expression that names `d`: `kept`, `ns.kept`, `this.#kept`. */
  private refsTo(d: ts.NamedDeclaration): ts.Expression[] {
    if (!d.name || !ts.isPrivateIdentifier(d.name)) return this.lifted(this.a.references.of(d));
    const out: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isPrivateIdentifier(n) && n !== d.name && n.text === (d.name as ts.PrivateIdentifier).text && ts.isPropertyAccessExpression(n.parent)) out.push(n.parent);
      ts.forEachChild(n, visit);
    };
    visit(d.parent);
    return out;
  }
  /** (Not `internal.jobs.run`: it is a function's name, and gives nothing of what `run` is.) */
  private lifted(refs: readonly ts.Identifier[]): ts.Expression[] {
    return refs
      .filter((r) => !inType(r) && !ts.isExportAssignment(outer(r).parent))
      .map((r) => (ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r))
      .filter((r) => !this.isReference(r) && !(ts.isBindingElement(r.parent) && this.isOfApi(r)));
  }
  /** The constructor of a class of the app; null when it has none, nor one that it extends; undefined: not known. */
  private constructorOf(callee: ts.Expression): FnNode | null | undefined {
    let d = this.a.declOf(callee.kind === ts.SyntaxKind.SuperKeyword ? (baseOf(callee) ?? callee) : callee);
    if (d && ts.isVariableDeclaration(d) && d.initializer) d = skipOuter(d.initializer) as unknown as ts.Declaration;
    if (!d || !ts.isClassLike(d) || !this.a.inProject(d)) return undefined;
    const f = d.members.find((m) => ts.isConstructorDeclaration(m) && !!m.body);
    return f ? (f as unknown as FnNode) : d.heritageClauses?.some((c) => c.token === ts.SyntaxKind.ExtendsKeyword) ? undefined : null;
  }
  /** Whether no function that `x[key]` may be has a `this`: a record of functions. */
  private isWithoutThis(x: ts.Expression, p: Member): boolean {
    const all = this.parts(this.a.checker.getTypeAtLocation(p)).flatMap((t) => t.getCallSignatures().map((s) => s.declaration));
    const has = (d: ts.Node | undefined): boolean => !d || !this.a.inProject(d as ts.Declaration) || !isFnNode(d) || !d.body || hasThis(d);
    if (all.length && !all.some(has) && !this.isReplaced(x, p)) return true;
    // (Its type says nothing of them: what the literal it was declared with has, and what is put in it by its name.)
    const name = skipOuter(x);
    const init = ts.isIdentifier(name) ? this.a.constInit(name) : undefined;
    const from = init && this.givenBack(skipOuter(init));
    const put = from && this.putIn(this.a.declOf(name) as Declared, nameOf(p));
    if (!put) return false;
    const isSafe = (e: ts.Expression): boolean => {
      const f = this.a.writtenFn(e);
      return !!f && !hasThis(f);
    };
    const own = ts.isArrayLiteralExpression(from) ? from.elements.map((y) => isSafe(y)) : ts.isObjectLiteralExpression(from) && !hasThis(from) ? from.properties.map((y) => ts.isMethodDeclaration(y) || (ts.isPropertyAssignment(y) ? isSafe(y.initializer) : ts.isShorthandPropertyAssignment(y) && isSafe(y.name))) : [false];
    return own.length + put.length > 0 && [...own, ...put.map(isSafe)].every((is) => is);
  }
  /** Whether another may be put where `x[key]` was written: `all.go = f`, `all.push(f)`. */
  private isReplaced(x: ts.Expression, p: Member): boolean {
    const key = nameOf(p);
    const d = ts.isPropertyAccessExpression(p) ? this.a.declOf(p.name) : undefined;
    if (d && this.a.inProject(d) && this.refsTo(d as ts.NamedDeclaration).some(isTarget)) return true;
    const name = skipOuter(x);
    const of = ts.isIdentifier(name) ? this.a.declOf(name) : undefined;
    if (!of || !ts.isVariableDeclaration(of)) return false;
    if (this.replacing.has(of)) return false;
    this.replacing.add(of);
    // (Or by what it is given to: `Object.assign(all, { go })`, `install(all, "go", f)`.)
    const is = this.refsTo(of).some((r) => {
      const m = outer(r).parent;
      if (!isMember(m) || m.expression !== outer(r)) return this.mayWrite(r);
      const to = nameOf(m);
      return isTarget(m) ? to === undefined || key === undefined || to === key : isCalled(m) && to !== undefined && (PUTS.has(to) || SELF.has(to) || to === "splice");
    });
    this.replacing.delete(of);
    return is;
  }
  private readonly replacing = new Set<ts.Node>();
  /** What is put under `key` (under each, when it is not known) in the list or the object `d`: `all.go = f`, `all.push(f)`; undefined when it may be in another way. */
  private putIn(d: Declared, key: string | undefined): ts.Expression[] | undefined {
    const out: ts.Expression[] = [];
    for (const r of this.refsTo(d as ts.NamedDeclaration)) {
      const m = outer(r).parent;
      if (!isMember(m) || m.expression !== outer(r)) return undefined;
      const y = outer(m).parent;
      const name = nameOf(m);
      if (isTarget(m)) {
        if (name !== undefined && key !== undefined && name !== key) continue;
        if (!ts.isBinaryExpression(y) || y.left !== outer(m) || y.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return undefined;
        out.push(y.right);
      } else if (ts.isCallExpression(y) && y.expression === outer(m) && (name === "push" || name === "unshift")) out.push(...y.arguments);
      else if (name !== undefined && (PUTS.has(name) || SELF.has(name) || TAKES.has(name))) return undefined;
    }
    return out;
  }
  /** `x` of `same(x)`, where the app has `const same = (x) => x`. */
  private givenBack(e: ts.Expression): ts.Expression {
    const f = ts.isCallExpression(e) && e.arguments.length === 1 ? this.a.writtenFn(e.expression) : undefined;
    const [z, more] = f ? paramsOf(f) : [];
    const back = f && ts.isArrowFunction(f) && !isAsync(f) && !ts.isBlock(f.body) ? skipOuter(f.body) : undefined;
    const isSame = !!back && ts.isIdentifier(back) && !!z && !more && ts.isIdentifier(z.name) && !z.initializer && !z.dotDotDotToken && back.text === z.name.text;
    return isSame ? skipOuter((e as ts.CallExpression).arguments[0]!) : e;
  }

  private parts(t: ts.Type): readonly ts.Type[] {
    const u = this.a.checker.getApparentType(t);
    return u.isUnion() ? u.types.filter((x) => !(x.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))) : [u];
  }
  private isText(t: ts.Type): boolean {
    return (t.isUnion() ? t.types : [t]).every((x) => !!(x.flags & VALUE) || (x.isIntersection() && x.types.some((y) => y.flags & VALUE)));
  }
  /** A text, a number, a function: nothing can be written to it. (What a function has besides is looked at where it is declared.) */
  private isValue(t: ts.Type): boolean {
    return (t.isUnion() ? t.types : [t]).every((x) => this.isText(x) || (x.getCallSignatures().length > 0 && !this.a.checker.getPropertiesOfType(x).length));
  }
  private isPlain(e: ts.Expression, own: string): boolean {
    const c = this.a.checker;
    const t = c.getTypeAtLocation(e);
    if (this.isValue(t)) return true;
    if (!own || own.includes("/")) return false;
    return this.parts(t).every((x) => {
      const s = own === "*" ? undefined : x.getProperty(own);
      const of = own === "*" ? (c.isArrayLikeType(x) ? c.getIndexTypeOfType(x, ts.IndexKind.Number) : undefined) : s && c.getTypeOfSymbolAtLocation(s, e);
      return this.isValue(x) || (!!of && this.isValue(of));
    });
  }
  /** The same, for one that is followed: a function that a package made is asked what it is called with. */
  private isIdle(e: ts.Expression, own: string, h: Home): boolean {
    const made = (h.isFn ? h.made : undefined) ?? h.may;
    return made !== undefined && (h.keeps || !keepsNothing(made, "")) ? !own && this.isText(this.a.checker.getTypeAtLocation(e)) : this.isPlain(e, own);
  }
  private isFunction(e: ts.Expression): boolean {
    return this.parts(this.a.checker.getTypeAtLocation(e)).some((t) => t.getCallSignatures().length > 0);
  }
  private isAny(e: ts.Expression): boolean {
    return !!(this.a.checker.getTypeAtLocation(e).flags & ts.TypeFlags.Any);
  }
  /** One that is `any`, or a function in one of the parts of its type (`((s: string) => string) | undefined`). */
  private mayBeCalled(e: ts.Expression): boolean {
    return this.isAny(e) || this.isFunction(e);
  }
  private isCallable(e: ts.Expression): boolean {
    const t = this.a.checker.getTypeAtLocation(e);
    return !!(t.flags & ts.TypeFlags.Any) || t.getCallSignatures().length > 0;
  }
  private isList(e: ts.Expression): boolean {
    return this.parts(this.a.checker.getTypeAtLocation(e)).every((t) => this.a.checker.isArrayLikeType(t) || /^(Readonly)?(Map|Set)$/.test(t.getSymbol()?.name ?? ""));
  }
  /** A `TextEncoder`, a format of `Intl`, a `TextDecoder` that is not told to go on (`{ stream: true }`): no call leaves anything for the next. */
  private isStateless(x: ts.Expression, method: string, call: ts.CallExpression): boolean {
    const id = skipOuter(x);
    const init = ts.isIdentifier(id) ? this.a.constInit(id) : undefined;
    const made = init && ts.isNewExpression(skipOuter(init)) && this.isGlobal((skipOuter(init) as ts.NewExpression).expression) ? (skipOuter(init) as ts.NewExpression).expression.getText().replace(/^globalThis\./, "") : undefined;
    // (Its type may be said of what extends it, or of anything.)
    const isA = (name: RegExp): boolean => made !== undefined && name.test(made);
    if (isA(/^Intl\.\w+$/) || (isA(/^TextEncoder$/) && /^encode(Into)?$/.test(method))) return true;
    if (!isA(/^TextDecoder$/) || method !== "decode" || call.arguments.some(ts.isSpreadElement)) return false;
    const how = call.arguments[1] && skipOuter(call.arguments[1]);
    return !how || (ts.isObjectLiteralExpression(how) && how.properties.every((p) => ts.isPropertyAssignment(p) && keyOf(p.name) === "stream" && p.initializer.kind === ts.SyntaxKind.FalseKeyword));
  }
  private isRegExp(e: ts.Expression): boolean {
    return this.parts(this.a.checker.getTypeAtLocation(e)).some((t) => t.getSymbol()?.name === "RegExp");
  }
  /** The flags of a regular expression that is written where it is declared. */
  private flags(e: ts.Expression): string | undefined {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : x;
    const of = init && skipOuter(init);
    return of && ts.isRegularExpressionLiteral(of) ? /[a-z]*$/.exec(of.text)![0] : undefined;
  }
  private isSticky(e: ts.Expression): boolean {
    return /[gy]/.test(this.flags(e) ?? (this.sticky.length ? "g" : ""));
  }
  private isLibrary(d: ts.Node): boolean {
    const sf = d.getSourceFile();
    return this.a.program.isSourceFileDefaultLibrary(sf) || /\/node_modules\/(@types\/node|undici-types|bun-types|typescript)\//.test(sf.fileName);
  }
  /** Whether the methods of `e` are those of the language, or of a package, by its type. */
  private isOf(e: ts.Expression, what: "language" | "package"): boolean {
    const all = this.parts(this.a.checker.getTypeAtLocation(e));
    return all.length > 0 && all.every((t) => this.isTypeOf(t, what));
  }
  private isTypeOf(t: ts.Type, what: "language" | "package"): boolean {
    if (this.a.checker.isTupleType(t)) return what === "language";
    const of = t.getSymbol()?.name === "__type" ? undefined : t.getSymbol()?.declarations; // (`Record<…>` is written there, and is the app's)
    // (`declare global { interface Array<T> … }` of a package: it is the language's still.)
    return !!of?.length && (what === "language" ? of.some((d) => this.isLibrary(d)) : of.every((d) => !this.isLibrary(d) && !this.a.inProject(d) && d.getSourceFile().isDeclarationFile));
  }
  /** A name of the language: `Object.keys`, `structuredClone`, `Map`. */
  private isGlobal(e: ts.Expression): boolean {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x)) x = skipOuter(x.expression);
    if (!ts.isIdentifier(x) || !/^(?:globalThis\.)?[A-Z\w]+(\.\w+)?$/.test(skipOuter(e).getText())) return false;
    const of = this.a.symbolOf(x)?.declarations;
    return x.text === "globalThis" || !!of?.some((d) => this.isLibrary(d) && !ts.isPropertySignature(d));
  }
  /** `asyncMap(rows, f)` of convex-helpers, which becomes `Array.from(rows, f)`. */
  private isAsyncMap(callee: ts.Expression): boolean {
    const from = this.a.importOf(callee);
    return from?.name === "asyncMap" && /^convex-helpers(\/|$)/.test(from.module);
  }
  private isConvex(callee: ts.Expression): boolean {
    let x = skipOuter(callee);
    for (;;) {
      const from = this.a.importOf(x)?.module;
      if (from !== undefined) return CONVEX.test(from);
      if (this.a.components.imported(x)) return true; // (the default of its package too)
      if (ts.isPropertyAccessExpression(x) || ts.isCallExpression(x) || ts.isNewExpression(x)) x = skipOuter(x.expression);
      else break;
    }
    const d = this.a.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(skipOuter(callee)) ? (skipOuter(callee) as ts.PropertyAccessExpression).name : skipOuter(callee))?.declarations?.[0];
    return !!d && OWN_CONVEX.test(d.getSourceFile().fileName);
  }
  /** What a package made, by a function or a class of it, or what that made: `new Stripe(key)`, `z.object({ … }).strict()`, `authed({ … })`. */
  private isPackages(e: ts.Expression): boolean {
    return this.madeBy(e) !== undefined;
  }
  /** The module of that package ("?": not known); undefined when it is none. */
  private madeBy(e: ts.Expression): string | undefined {
    const seen = new Set<ts.Node>();
    for (let x = skipOuter(e); ; ) {
      if (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
      const from = ts.isCallExpression(x) || ts.isNewExpression(x) || ts.isPropertyAccessExpression(x) ? (this.a.importOf(x.expression) ?? (this.a.components.imported(x.expression) ? { module: "?" } : undefined)) : undefined;
      if (from) return this.isApps((x as ts.CallExpression).expression) ? undefined : from.module;
      const init: ts.Expression | undefined = ts.isIdentifier(x) ? this.a.constInit(x) : ts.isCallExpression(x) || ts.isPropertyAccessExpression(x) ? x.expression : undefined;
      if (!init || seen.has(init)) return undefined;
      seen.add(init);
      x = skipOuter(init);
    }
  }
  /** The same where it is one of what `e` may give: `flag ? once(f) : f`, `memo(f)` of `const memo = (f) => memoize(f)`. (Convex's own keep nothing.) */
  private madeIn(e: ts.Expression, seen: readonly ts.Node[] = []): string | undefined {
    const x = skipOuter(e);
    if (seen.includes(x) || seen.length > 12) return undefined;
    const by = ts.isCallExpression(x) || ts.isNewExpression(x) ? (this.madeBy(x) ?? namedInPackage(this.a, x.expression)?.module) : undefined;
    if (by !== undefined) return CONVEX.test(by) || this.isConvex(x) ? undefined : by;
    const all = (xs: readonly (ts.Expression | null | undefined)[]): string | undefined => xs.map((y) => (y ? this.madeIn(y, [...seen, x]) : undefined)).find((m) => m !== undefined);
    if (ts.isConditionalExpression(x)) return all([x.whenTrue, x.whenFalse]);
    if (ts.isBinaryExpression(x)) return isEither(x) || x.operatorToken.kind === ts.SyntaxKind.CommaToken ? all([x.left, x.right]) : undefined;
    if (ts.isIdentifier(x)) return all([this.a.constInit(x)]);
    const f = ts.isCallExpression(x) ? this.a.writtenFn(x.expression) : undefined;
    // (What it is given may come back, in what a package made of it or as it is.)
    return f ? all([...this.a.returnsOf(f), ...(x as ts.CallExpression).arguments]) : undefined;
  }
  /** The statements that put something there as the module loads: `ALL.push(once(f));`, `globalThis.title = once(f);`. */
  private putAtLoad(refs: readonly ts.Expression[], home: Home): ts.Node[] {
    return refs.flatMap((r) => (this.isAtLoad(r, home) ? [statementOf(r)] : []));
  }
  /**
   * What packages made that is in what `all` give, however deep: in an object, a list, an instance of a class of the app, what a
   * function of it returns. `may`: the package that made a function there; the others as in `Home`.
   */
  private within(all: readonly ts.Node[]): Pick<Home, "may" | "keeps" | "isShared"> {
    const out: Pick<Home, "may" | "keeps" | "isShared"> = {};
    const seen = new Set<ts.Node>();
    let isCaptured = false;
    const visit = (n: ts.Node): void => {
      if (seen.has(n) || seen.size > 2_000 || ts.isTypeNode(n)) return;
      seen.add(n);
      if (ts.isFunctionLike(n) && !ts.isConstructorDeclaration(n)) return; // (what a function makes is made by each call of it)
      const isCall = ts.isCallExpression(n);
      if (isCaptured && ts.isIdentifier(n) && ((of) => of && isKeeper(of))(namedInPackage(this.a, n, isKeeper))) out.keeps ??= "captured";
      if (isCall || ts.isNewExpression(n)) {
        const of = namedInPackage(this.a, n.expression, isKeeper);
        const by = of?.module ?? this.madeBy(n);
        if (of && isKeeper(of)) out.keeps = isCaptured && out.keeps !== "itself" ? "captured" : "itself";
        if (isCall && by !== undefined && this.mayBeCalled(n) && !keepsNothing(by, "")) out.may ??= by;
        if (isCall && of && ANSWERS.has(of.name) && this.answersOne(n, of.name)) out.isShared = true;
        // (`cache.set("a", [])`: what `get` gives is that.)
        if (isCall && isMember(n.expression) && KEEPS.has(nameOf(n.expression) ?? "") && n.arguments.some((y) => !this.isPlain(y, ""))) out.isShared = true;
      }
      const f = isCall ? this.a.writtenFn(n.expression) : undefined;
      const c = ts.isNewExpression(n) ? this.a.declOf(skipOuter(n.expression)) : undefined;
      const ofApp = c && ts.isClassLike(c) && this.a.inProject(c) ? c : undefined;
      const init = ts.isIdentifier(n) ? this.a.constInit(n) : undefined;
      const more: readonly (ts.Node | null | undefined)[] = f ? this.a.returnsOf(f) : ofApp ? ofApp.members.filter((m) => !isStatic(m)) : [init];
      for (const y of more) if (y) visit(y);
      const was = isCaptured;
      isCaptured ||= !!f || !!ofApp;
      ts.forEachChild(n, visit);
      isCaptured = was;
    };
    for (const n of all) visit(n);
    return out;
  }
  /**
   * `.catch([])`, `v.fallback(schema, {})`: whether what a schema answers may be the one object that is written there. Not a text,
   * nor what a function makes for each; nor an empty list or object that goes through a schema of one: `z.array(…).default([])`.
   */
  private answersOne(n: ts.CallExpression, name: string): boolean {
    const isMethod = isMember(n.expression) && namedInPackage(this.a, n.expression.expression)?.name !== "" && this.isSchema(n.expression.expression);
    const e = n.arguments[isMethod ? 0 : 1];
    if (!e) return false;
    const x = skipOuter(e);
    const isMade = (y: ts.Expression | null | undefined): boolean => !!y && (((z) => ts.isObjectLiteralExpression(z) || ts.isArrayLiteralExpression(z) || ts.isNewExpression(z))(skipOuter(y)) || this.isText(this.a.checker.getTypeAtLocation(y)));
    if (isFnNode(x)) return !(ts.isArrowFunction(x) && !ts.isBlock(x.body) ? [x.body] : this.a.returnsOf(x)).every(isMade);
    if (this.isText(this.a.checker.getTypeAtLocation(x))) return false;
    if (!ANSWERS_ANEW.has(name) || !((ts.isArrayLiteralExpression(x) && !x.elements.length) || (ts.isObjectLiteralExpression(x) && !x.properties.length))) return true;
    // (`z.array(…).min(1)`, `v.array(…)`: by the first name of it.)
    let s = skipOuter(isMethod ? (n.expression as Member).expression : n.arguments[0]!);
    while (ts.isCallExpression(s) && isMember(skipOuter(s.expression)) && this.isSchema((skipOuter(s.expression) as Member).expression)) s = skipOuter((skipOuter(s.expression) as Member).expression);
    const kind = ts.isCallExpression(s) ? namedInPackage(this.a, s.expression)?.name : undefined;
    return kind !== (ts.isArrayLiteralExpression(x) ? "array" : "object") && !(kind === "record" && !ts.isArrayLiteralExpression(x));
  }
  /** `z.string()`, `Title` of `const Title = z.object(…)`: not `z`. */
  private isSchema(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (ts.isIdentifier(x)) return ((init) => !!init && this.isSchema(init))(this.a.constInit(x));
    return ts.isCallExpression(x);
  }
  /** The package that the type of `e` is of, by the file or the `declare module` that has it. */
  private packageOf(e: ts.Expression): string | undefined {
    for (const t of this.parts(this.a.checker.getTypeAtLocation(e)))
      for (const d of t.getSymbol()?.declarations ?? []) {
        if (this.isLibrary(d) || this.a.inProject(d)) continue;
        const module = ts.findAncestor(d, (n) => ts.isModuleDeclaration(n) && ts.isStringLiteral(n.name)) as ts.ModuleDeclaration | undefined;
        const name = module ? module.name.text : /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(d.getSourceFile().fileName)?.[1];
        // (`@types/turndown`, `@types/babel__core`)
        if (name && !name.startsWith(".")) return name.replace(/^@types\/(?:([^_]+)__)?/, (_, scope: string | undefined) => (scope ? `@${scope}/` : ""));
      }
    return undefined;
  }
  /**
   * The same through the app: `spec.schema`, where each call of `defineTool({ schema: strictObject({ … }) })` writes out what it gives,
   * and `strict(fields)`, a function that gives back what the package made. By what is written, never by its type.
   */
  private isMadeByPackage(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    if (depth > 8) return false;
    if (this.isPackages(x)) return !this.isConvex(x);
    const of = (y: ts.Expression): boolean => this.isMadeByPackage(y, depth + 1);
    if (ts.isCallExpression(x)) {
      const f = ts.isIdentifier(skipOuter(x.expression)) ? this.a.functionOf(x.expression) : undefined;
      if (!f?.body || isAsync(f) || (f as ts.FunctionDeclaration).asteriskToken) return false;
      const all = ts.isBlock(f.body) ? this.a.returnsOf(f) : [f.body];
      return all.length > 0 && all.every((y) => !!y && of(y));
    }
    /** What each call gives for the parameter `z`; none, when it may be something else. */
    const given = (z: ts.ParameterDeclaration): readonly ts.Expression[] => {
      const i = z.dotDotDotToken || z.initializer || !isFnNode(z.parent) ? -1 : paramsOf(z.parent).indexOf(z);
      const all = i < 0 ? [] : (this.callsOf(z.parent as FnNode) ?? []).map((c) => (c.arguments.slice(0, i + 1).some(ts.isSpreadElement) ? undefined : c.arguments[i]));
      return all.every((y) => !!y) ? (all as ts.Expression[]) : [];
    };
    /** Whether each has it under `key`, in an object that is written there. */
    const isUnder = (all: readonly ts.Expression[], key: string | undefined): boolean =>
      key !== undefined && all.length > 0 && all.every((y) => {
        const made = skipOuter(y);
        if (!ts.isObjectLiteralExpression(made) || hasThis(made) || !made.properties.every((q) => !ts.isSpreadAssignment(q) && !ts.isAccessor(q) && keyOf(q.name) !== undefined)) return false;
        const [one, ...more] = made.properties.filter((q) => keyOf(q.name!) === key);
        return !!one && !more.length && (ts.isPropertyAssignment(one) ? of(one.initializer) : ts.isShorthandPropertyAssignment(one) && of(one.name));
      });
    /** The parameter `y` names, of which only members are read. */
    const readOnly = (y: ts.Expression): readonly ts.Expression[] => {
      const z = ts.isIdentifier(skipOuter(y)) ? this.a.declOf(skipOuter(y)) : undefined;
      if (!z || !ts.isParameter(z) || !ts.isIdentifier(z.name) || this.a.references.isWritten(z)) return [];
      const isRead = (r: ts.Expression): boolean => {
        const p = outer(r).parent;
        return (ts.isPropertyAccessExpression(p) && p.expression === outer(r) && !isTarget(p)) || ts.isSpreadAssignment(p) || (ts.isVariableDeclaration(p) && p.initializer === outer(r) && ts.isObjectBindingPattern(p.name));
      };
      return this.refsTo(z).every(isRead) ? given(z) : [];
    };
    if (ts.isPropertyAccessExpression(x)) return isUnder(readOnly(x.expression), x.name.text);
    const d = ts.isIdentifier(x) ? (ts.isShorthandPropertyAssignment(x.parent) ? this.a.checker.getShorthandAssignmentValueSymbol(x.parent)?.valueDeclaration : this.a.declOf(x)) : undefined;
    if (!d || !this.a.inProject(d) || this.a.references.isWritten(d)) return false;
    if (ts.isParameter(d)) return ts.isIdentifier(d.name) && ((all) => all.length > 0 && all.every(of))(given(d));
    if (ts.isVariableDeclaration(d)) return !!(d.parent.flags & ts.NodeFlags.Const) && ts.isIdentifier(d.name) && !!d.initializer && of(d.initializer);
    if (!ts.isBindingElement(d) || d.dotDotDotToken || d.initializer || !ts.isIdentifier(d.name) || !ts.isObjectBindingPattern(d.parent)) return false;
    const from = d.parent.parent;
    const key = keyOf(d.propertyName ?? d.name);
    if (ts.isParameter(from)) return isUnder(given(from), key);
    return ts.isVariableDeclaration(from) && !!(from.parent.flags & ts.NodeFlags.Const) && !!from.initializer && isUnder(readOnly(from.initializer), key);
  }
  private isApps(e: ts.Expression): boolean {
    const d = this.a.declOf(ts.isPropertyAccessExpression(skipOuter(e)) ? (skipOuter(e) as ts.PropertyAccessExpression).name : skipOuter(e));
    return !!d && this.a.inProject(d) && !ts.isImportSpecifier(d) && !ts.isImportClause(d) && !ts.isNamespaceImport(d) && !/\/_generated\//.test(d.getSourceFile().fileName);
  }
  /**
   * `cache.set(id, doc)` of an object of a package: by its name it keeps something, or nothing is done with what it gives. (One
   * that is given `ctx` keeps it in the database, and one that is waited for, in a part of it, `api.users.update(…)`, elsewhere:
   * not one that an object of the app holds, `await caches.plans.set(…)`.)
   */
  private keptBy(r: ts.Expression, h: Home, q?: Query): ts.Node | undefined {
    const p = outer(r).parent;
    const call = isMember(p) ? outer(p).parent : undefined;
    if (!isMember(p) || p.expression !== outer(r) || !call || !ts.isCallExpression(call) || call.expression !== outer(p) || this.isAtLoad(call, h)) return undefined;
    const name = nameOf(p) ?? "";
    const isLater = ts.isAwaitExpression(call.parent) || ts.isVoidExpression(call.parent) || this.isThenable(call);
    // (`p.users`, of the package's own object by any name: not `mine.cache`, that holds one.)
    const of = skipOuter(r);
    const from = isMember(of) && h.made !== undefined ? q?.seen.get(outer(of.expression)) : undefined;
    const isPart = !!from && [...from].every((own) => !own);
    const isKept = KEEPS.has(name) ? !isLater || ts.isIdentifier(skipOuter(r)) || !(isPart || this.isPackages(r)) : !isLater && !SAYS.has(name) && ts.isExpressionStatement(outer(call).parent);
    return !isKept || call.arguments.some((y) => this.isCtx(y)) ? undefined : call;
  }
  /** It is refused, since `call` gives what a package made, and is known to keep it, something of the call. */
  private gives(q: Query, call: ts.Node): void {
    q.gave ??= call;
    this.refuse(q, call);
  }
  /**
   * A call of what a package made (`name`: the method; "": it is called itself), or of a part of it. By its name it keeps something
   * (`kept`), or it is given something of the call, and is none that is known to keep nothing of it (keeps-nothing.ts). One that is
   * given what the module has alone does the same whoever calls; what it gives back may be one for all, and is looked at as such.
   */
  private calls(call: ts.CallExpression | ts.NewExpression, name: string | undefined, h: Home, q: Query, kept?: ts.Node, isOfPackage = true): void {
    if (kept) return this.refuse(q, kept);
    if (this.isAtLoad(call, h)) return;
    const isKnown = keepsNothing(h.made!, name);
    if (isKnown && !h.keeps) return h.isShared ? this.go(call, "", h, q) : undefined;
    const of = skipOuter(call.expression);
    const isLater = this.isLater(call);
    const all = call.arguments ?? [];
    if (name && /^send/.test(name) && this.isGivenBack(call)) return;
    // (`cache.get(id, () => load(id))`: what it is given besides may stay there.)
    const isAsked = !isKnown && !!name && ASKED.has(name) && all.every((y, i) => (i ? this.isOfModule(y) : !this.isFunction(y)));
    if (!isAsked && !all.every((y) => this.isOfModule(y))) {
      if (name && (SAYS.has(name) || all.some((y) => this.isCtx(y)))) return;
      // (`await api.users.update(id)`: a part of a client, and so of what is elsewhere.)
      let on = name !== "" && isMember(of) ? skipOuter(of.expression) : undefined;
      for (let m = on; m && ts.isCallExpression(m) && isMember((m = skipOuter(m.expression))); m = on) on = skipOuter(m.expression); // (`api.users.of(id).update(…)`)
      const isPart = !!on && isMember(on) && (this.isPackages(on) || this.isOf(on.expression, "package") || (isOfPackage && !!q.seen.get(outer(on.expression))?.has("")));
      if (isLater && (isPart || (!!name && SENT.has(name)))) return;
      if (h.keeps) return this.gives(q, call);
      return void (q.may ??= call);
    }
    // (`await model.with([1]).ask(id)`: what is waited for is the last of them.)
    if (isLater && !(isMember(outer(call).parent) && !this.isThenable(call))) return;
    if (h.keeps || (isAsked && h.isShared)) this.go(call, "", h, q);
    else this.answer(call, "", h, q);
  }
  /** `const all = index.list(); all.push(row);`: what is done to what a package answered, which may be one object for all. */
  private answer(call: ts.Expression, own: string, h: Home, q: Query): void {
    const s: Query = { ...newQuery(), seen: q.seen };
    this.go(call, own, { ...h, isAnswer: true }, s);
    q.may ??= s.write ?? s.use ?? s.may ?? [...s.own.values()][0]?.at;
    for (const own of [...s.back, ...s.answers]) q.answers.add(own);
  }
  /** What is said of what a package made for what it is given, and answers, alone; `isNew`: no other use of it is one that is known to change it. */
  private ofPackages(q: Query, h: Home, isNew: boolean): Pick<State, "given" | "may"> & { use: ts.Node } | undefined {
    if (q.write) return undefined;
    if (q.gave) return { use: q.gave, given: true };
    const use = isNew && !h.keeps && !h.isShared ? (q.use ?? q.may) : q.use ? undefined : q.may;
    return use && { use, may: true };
  }
  /** `() => mailer.send(to)`, `return mailer.send(to)`: whoever asked waits for it, where no type says that it is there at once. */
  private isGivenBack(call: ts.Expression): boolean {
    const x = outer(call);
    return (ts.isReturnStatement(x.parent) || (ts.isArrowFunction(x.parent) && x.parent.body === x)) && !!(this.a.checker.getTypeAtLocation(call).flags & ts.TypeFlags.Any);
  }
  private isLater(call: ts.Expression): boolean {
    let x = outer(call);
    while (isMember(x.parent) || (ts.isCallExpression(x.parent) && x.parent.expression === x)) x = outer(x.parent as ts.Expression); // (`db.select().from(books)`)
    return ts.isAwaitExpression(x.parent) || ts.isVoidExpression(x.parent) || this.isThenable(call);
  }
  private isThenable(e: ts.Expression): boolean {
    return !!this.a.checker.getPropertyOfType(this.a.checker.getTypeAtLocation(e), "then");
  }
  /** Whether `e` is the same for every call: what is written there, or is the module's own, and nothing that the function was given or read. */
  private isOfModule(e: ts.Node, depth = 0): boolean {
    const x = ts.isExpression(e) ? skipOuter(e) : e;
    if (depth > 12) return false;
    const all = (...xs: ts.Node[]): boolean => xs.every((y) => this.isOfModule(y, depth + 1));
    if (ts.isLiteralExpression(x) || ts.isOmittedExpression(x) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(x.kind) || x.getText() === "undefined") return true;
    if (ts.isTemplateExpression(x)) return all(...x.templateSpans.map((y) => y.expression));
    if (ts.isPrefixUnaryExpression(x)) return !isTarget(x.operand) && all(x.operand);
    if (ts.isBinaryExpression(x)) return !isAssign(x.operatorToken.kind) && all(x.left, x.right);
    if (ts.isConditionalExpression(x)) return all(x.condition, x.whenTrue, x.whenFalse);
    if (ts.isSpreadElement(x)) return all(x.expression);
    if (ts.isArrayLiteralExpression(x)) return all(...x.elements);
    if (ts.isObjectLiteralExpression(x)) return x.properties.every((y) => (ts.isPropertyAssignment(y) ? (!ts.isComputedPropertyName(y.name) || all(y.name.expression)) && all(y.initializer) : ts.isShorthandPropertyAssignment(y) ? all(y.name) : ts.isSpreadAssignment(y) && all(y.expression)));
    if (isMember(x)) return this.isVar(x) || (!this.a.references.isGetter(x) && all(x.expression) && (ts.isPropertyAccessExpression(x) || all(x.argumentExpression)));
    if (ts.isIdentifier(x)) {
      const d = ts.isShorthandPropertyAssignment(x.parent) ? this.a.checker.getShorthandAssignmentValueSymbol(x.parent)?.valueDeclaration : this.a.declOf(x);
      if (!d || !this.a.inProject(d)) return !!this.a.importOf(x) || !!this.a.symbolOf(x)?.declarations?.some((y) => ts.isImportSpecifier(y) || ts.isImportClause(y) || ts.isNamespaceImport(y));
      if (ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d) || ts.isEnumDeclaration(d) || ts.isModuleDeclaration(d)) return !fnOf(d);
      return isConstant(d) || (ts.isVariableDeclaration(d) && !!d.initializer && ts.isIdentifier(d.name) && !!(ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) && all(d.initializer));
    }
    return false;
  }
  /**
   * `ctx.db.insert("logs", kept)`: what Convex's `ctx` has makes a copy of what it is given. A function that a builder puts there
   * (`ctx.mark(kept)`) is one of the app, and what it does with it is looked at as such.
   */
  private isOfConvexCtx(call: ts.CallExpression, callee: ts.Expression): boolean {
    const path = this.a.ctxPath(callee) ?? this.a.chain(call);
    if (!path) return false;
    const isDb = /^(db|innerDb)$/.test(path[1] ?? "");
    return !!path[1] && OWN_CTX.has(path[1]) && (!isDb || OF_DB.has(path[2] ?? "")) && !this.a.declaredFn(callee);
  }
  /** `client.defaults.token = …` */
  private writtenIn(r: ts.Expression, h: Home): ts.Node | undefined {
    let p = outer(r).parent;
    for (; isMember(p); p = outer(p).parent) if (isTarget(p)) return this.isAtLoad(p, h) ? undefined : outer(p).parent;
    return undefined;
  }
  /** The ctx of a query or a mutation, or an action's. */
  private isCtx(e: ts.Expression): boolean {
    if (this.a.ctxPath(e)?.length === 1) return true;
    const d = this.a.declOf(skipOuter(e));
    return !!d && ts.isParameter(d) && isFnNode(d.parent) && paramsOf(d.parent)[0] === d && (this.a.actionHandlers.has(d.parent) || d.name.getText() === "ctx");
  }
}

/** The function of any kind that `n` runs in; a field's initial value runs with the constructor. */
function fnOf(n: ts.Node): FnNode | undefined {
  let p = n.parent;
  while (p && !ts.isFunctionLike(p) && !(ts.isPropertyDeclaration(p) && !isStatic(p))) p = p.parent;
  return p as FnNode | undefined;
}
/** `const x = …` at the top of a module. */
function isConstant(d: ts.Node): boolean {
  while (ts.isBindingElement(d)) d = d.parent.parent;
  return ts.isVariableDeclaration(d) && !!(d.parent.flags & ts.NodeFlags.Const) && ts.isVariableStatement(d.parent.parent) && ts.isSourceFile(d.parent.parent.parent);
}
const newQuery = (): Query => ({ seen: new Map(), back: new Set(), answers: new Set(), loads: new Set(), own: new Map(), named: false });
type Member = ts.PropertyAccessExpression | ts.ElementAccessExpression;
/** The way to it, from what holds it under `key`. (Of a list in itself, no more than four steps: any after them.) */
const inside = (key: string, own: string): string => [key, ...(own ? own.split("/") : [])].slice(0, 4).join("/");
/** The way that is left after one step, by a name that is known or not; undefined: it leads elsewhere. */
const step = (own: string, key?: string): string | undefined => {
  const [first, ...rest] = own.split("/");
  return !own || first === "*" || key === undefined || first === key || /^\d+$/.test(key) ? rest.join("/") : undefined;
};
/** The ways to it in a list or a map that is made of the lists in this one: one step less, or as many where it was in none. */
const flat = (own: string): string[] => (own.includes("/") ? [own, step(own)!] : [own || "*"]);
const isChange = (name: string): boolean => PUTS.has(name) || SELF.has(name) || TAKES.has(name);
const isMember = (n: ts.Node): n is Member => ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);
const nameOf = (p: Member): string | undefined => (ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : undefined);
const isAssign = (op: ts.SyntaxKind): boolean => op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment;
/** `CELL.lastIndex = 0;`: a statement of a block. */
const isReset = (r: ts.Expression): boolean => {
  const p = outer(r).parent;
  const set = isMember(p) ? outer(p).parent : p;
  const isZero = ts.isBinaryExpression(set) && set.operatorToken.kind === ts.SyntaxKind.EqualsToken && set.left === outer(p as ts.Expression) && set.right.getText() === "0";
  return isZero && isMember(p) && p.expression === outer(r) && nameOf(p) === "lastIndex" && ts.isExpressionStatement(set.parent) && ts.isBlock(set.parent.parent);
};
/**
 * Whether the use `r` of a `/g` regular expression finds the index where its own function put it: `CELL.lastIndex = 0` is a
 * statement before it, of a block around it, and nothing waits from there on, so that no other call has it in between.
 */
const isResetAt = (r: ts.Expression, refs: readonly ts.Expression[]): boolean => {
  if (isReset(r)) return true;
  const p = outer(r).parent;
  if (!isMember(p) || p.expression !== outer(r) || !(isCalled(p) ? ["exec", "test"].includes(nameOf(p) ?? "") : nameOf(p) === "lastIndex" && !isTarget(p))) return false;
  const waits = (n: ts.Node): boolean => ts.isAwaitExpression(n) || ts.isYieldExpression(n) || (ts.isForOfStatement(n) && !!n.awaitModifier) || (!ts.isFunctionLike(n) && !!ts.forEachChild(n, (y) => waits(y) || undefined));
  return refs.some((z) => {
    if (z === r || !isReset(z) || fnOf(z) !== fnOf(r)) return false;
    let at: ts.Node = outer(z);
    while (!ts.isExpressionStatement(at)) at = at.parent;
    const all = (at.parent as ts.Block).statements;
    const [from, to] = [all.indexOf(at as ts.Statement), all.findIndex((y) => y.pos <= r.pos && r.end <= y.end)];
    return to > from && !all.slice(from, to + 1).some(waits);
  });
};
/** `function me() { me.n = 1; }`: it may keep something in itself, which nothing freezes. */
const hasOwnName = (f: ts.Node): boolean => ts.isFunctionExpression(f) && !!f.name && mentions(f.body, (n) => ts.isIdentifier(n) && n.text === f.name!.text && !(ts.isCallExpression(n.parent) && n.parent.expression === n));
/** What it gives is one of its sides: `a ?? b`, `a ??= b`, `a = b`. */
const isEither = ({ operatorToken: { kind } }: ts.BinaryExpression): boolean => LOGICAL.has(kind) || LOGICAL_ASSIGN.has(kind) || kind === ts.SyntaxKind.EqualsToken;
const isCalled = (p: Member): boolean => ts.isCallExpression(outer(p).parent) && (outer(p).parent as ts.CallExpression).expression === outer(p);
/** `full` and `parts`, of `full.parts[k]`. Not by a name that is computed, nor by one that the language's own objects have. */
function wayOf(a: Analysis, x: Member): { d: ts.VariableDeclaration; names: string[] } | undefined {
  const names: string[] = [];
  let e = skipOuter(x.expression);
  for (; isMember(e); e = skipOuter(e.expression)) {
    const name = nameOf(e);
    if (name === undefined || name in Array.prototype) return undefined;
    names.push(name);
  }
  const d = ts.isIdentifier(e) ? a.declOf(e) : undefined;
  return d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) ? { d, names } : undefined;
}
/** The statement that `n` is in, or the function: `ALL.push(once(f));`. */
const statementOf = (n: ts.Node): ts.Node => {
  while (!ts.isExpressionStatement(n) && !ts.isSourceFile(n.parent) && !ts.isBlock(n.parent)) n = n.parent;
  return n;
};
/** `x = …`, `x++`, `[x] = …`, `delete x`. */
const isTarget = (e: ts.Expression): boolean => writeOf(outer(e)) !== undefined || ts.isDeleteExpression(outer(e).parent);
/** What the class around `n` extends. */
function baseOf(n: ts.Node): ts.Expression | undefined {
  while (n && !ts.isClassLike(n)) n = n.parent;
  const e = (n as ts.ClassLikeDeclaration | undefined)?.heritageClauses?.find((c) => c.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
  return e && skipOuter(e);
}
const isStatic = (n: ts.Node): boolean => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword);
const hasThis = (n: ts.Node): boolean => mentions(n, (y) => y.kind === ts.SyntaxKind.ThisKeyword || y.kind === ts.SyntaxKind.SuperKeyword);
const mentions = (n: ts.Node, is: (n: ts.Node) => boolean): boolean => is(n) || !!ts.forEachChild(n, (x) => mentions(x, is) || undefined);
