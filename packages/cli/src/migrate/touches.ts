// What a call reads and writes of the database, by table (#534): what two calls that take turns in Convex may not share.
// In Convex the calls of `Promise.all([grant(ctx), isAdmin(ctx)])` go on by turns, one step at each `await`; once they are
// synchronous the first ends before the second begins. So `isAdmin` sees what `grant` wrote, and did not before.
//
// Everything that is not known here is `ALL`: a table that nothing names, and a call that is not followed and may come to
// a `ctx` (`mayReach`): it is given what may hold one, or it is a value that the app made, which may keep one. A function
// of a package or of the language that is given strings and rows has none. `changes` is what a call changes that is no
// table and that others may see, unless the call itself made it (`isOwn`): by its roots, which are the variables that hold
// it (`roots`). What a function changes of its parameter is changed, at the call, of the roots of that argument (`given`).
// `sees` is the variables that it reads and that may be changed.
//
// The code is read by what is known to have no effect, not by what has one: a kind of node that is not in `STILL`, and has
// no case of its own in `ownOf`, is `ALL`. So is each form that runs code without a call, where that code is not found by
// the name it has in the app (`Written`): an accessor, a `toJSON`, an iterator, a method that another class or object has too.
import ts from "typescript";
import { type Analysis, type FnNode, forEachDirect, inType, isAsync, isFnNode, isGiven as isThere, keyOf, LOGICAL, outerOf, paramsOf, skipOuter, usesArguments, writeOf } from "./analyze.ts";
import { dbArgs, dbTables } from "./db-call.ts";
import { QUERY_TERMINALS } from "./apis.ts";
import { claimOf } from "./claims.ts";
import { GivenAway } from "./given-away.ts";
import { Knots } from "./knots.ts";
import { MixedIn } from "./mixed-in.ts";
import { ChangedParts } from "./parts.ts";
import { addPoint, isOnePoint, type Point } from "./points.ts";
import type { Cache } from "./caches.ts";
import type { Actor, Other } from "./one-load.ts";
import { allGiven, type Given, Uses } from "./uses.ts";

const ALL = "*";
const USED = "used";
const READS = new Set(["get", "query", "normalizeId"]);
/** Of `ctx.scheduler` and `ctx.storage`. */
const ASKS = new Set(["get", "list", "getUrl", "getMetadata"]);
/** What the language has that changes nothing it is given or called on. (With `getDate`, `toISOString`, `isInteger`: `isPure`.) */
const PURE = new Set(
  "UTC encode decode btoa atob randomUUID digest sign verify importKey exportKey deriveBits deriveKey encrypt decrypt format formatToParts localeCompare normalize trunc sqrt pow log2 log10 subarray with toSpliced encodeURIComponent decodeURIComponent encodeURI decodeURI map filter some every find findIndex findLast findLastIndex includes indexOf lastIndexOf slice concat join flat flatMap reduce reduceRight at keys values entries fromEntries has get isArray from of toString toISOString toFixed getTime now trim trimStart trimEnd split startsWith endsWith toLowerCase toUpperCase padStart padEnd repeat replaceAll replace match test charAt charCodeAt codePointAt substring stringify parse min max floor ceil round abs random toSorted toReversed all resolve String Number Boolean BigInt Date Set Map Error log warn error debug info forEach eq neq gt gte lt lte and or not field search collect first take unique paginate order withIndex withSearchIndex".split(" "),
);

const isPure = (name: string): boolean => PURE.has(name) || (/^(get|to|is)[A-Z]/.test(name) && name !== "getRandomValues");
/**
 * What changes nothing of the object that it is called on, by the interface of the language that declares it: the name alone may be
 * another's. (`load.then(f)` gives another Promise; what `f` changes of the row that it gets is asked where `f` is.)
 */
const LEAVES = new Map(
  Object.entries({
    Promise: "then catch finally",
    Object: "valueOf hasOwnProperty propertyIsEnumerable",
    Set: "union intersection difference symmetricDifference",
    ReadonlySet: "union intersection difference symmetricDifference",
    Collator: "compare resolvedOptions",
    PluralRules: "select resolvedOptions",
    NumberFormat: "formatRange formatRangeToParts resolvedOptions",
    DateTimeFormat: "formatRange formatRangeToParts resolvedOptions",
  }).map(([k, v]) => [k, new Set(v.split(" "))]),
);
/** Of those, the ones that make a new list or object, of the same elements. */
const NEW = new Set("map filter slice concat flat flatMap split keys values entries from of fromEntries toSorted toReversed Array".split(" "));
/** What Convex has on a ctx. */
export const OF_CONVEX = new Map<string, ReadonlySet<string>>(
  Object.entries({ auth: "getUserIdentity", db: "get query insert patch replace delete normalizeId system vectorSearch", innerDb: "get query insert patch replace delete normalizeId system vectorSearch", storage: "getUrl getMetadata get store delete generateUploadUrl", scheduler: "runAfter runAt cancel", runQuery: "", runMutation: "", runAction: "", vectorSearch: "", meta: "getFunctionMetadata" }).map(([k, v]) => [k, new Set(v.split(" "))]),
);
/** What a type has that is a ctx, or a part of one. */
const OF_CTX = ["auth", "db", "runQuery", "runMutation", "runAction"];

/**
 * What holds a value: a variable or a parameter; for `this`, the function that has it; a function of a package, for what
 * it gives; what the app put on its ctx; a `Set` there that is only added to (`ctx.run.ids.add(id);`), which is asked of as
 * anything is, but by `addsOnly`; how much was read and written so far (`USED`); anything.
 */
type Held = ts.Node | "ctx" | "added" | "any" | "used";
type Memo = Cache | ts.VariableDeclaration;
/** The `if`s by which something is done once in a transaction (claims.ts). */
export type Claims = ReadonlySet<ts.Node>;
const NONE: Claims = new Set();
/** Whether `x` is the `run.ids.add(id)` of one. */
const isClaim = (x: ts.CallExpression | ts.NewExpression): boolean => {
  const callee = skipOuter(x.expression);
  return ts.isPropertyAccessExpression(callee) && !!claimOf(callee.expression);
};
export interface Touches {
  reads: Set<string>;
  writes: Set<string>;
  /** What is changed, and how: `add` (to a `Set`) and `=true` come out the same in any order, `push` in another order, "" does not. */
  changes: Map<Held, string>;
  sees: Set<Held>;
  /** It runs code of a package, which may read what it was given before. (Not among `sees`: it reads nothing of the app's by a name.) */
  asks?: boolean;
  /** Whether it changes what code that is not followed was given before, and may have kept (given-away.ts). Only asked beside one that `asks`. */
  changesGiven?: () => boolean;
  /** The caches that it asks and may fill, and that one load alone fills (`memoOf`). */
  memos?: Set<Memo>;
  /** The first place of which it is not known what it does. */
  unknown?: ts.Node | undefined;
  /** The first of those, or place that changes what is not known whose it is: only to name it. */
  lost?: ts.Node | undefined;
}
/** A function, a constructor or an accessor. */
type Runs = FnNode | ts.ConstructorDeclaration | ts.AccessorDeclaration;
/** The functions that are made and given back, each once, with all that is known of how it is given. */
type Makes = ReadonlyMap<Runs, Given>;
const WITH_MADE: Given = { isDeep: true, names: new Set() };
const NONE_MADE: Makes = new Map();
const putMade = (to: Map<Runs, Given>, f: Runs, given: Given): unknown => to.set(f, allGiven([to.get(f), given])!);
type Made = ts.CallExpression | ts.NewExpression;
/** What runs a function by a value: a call, `new Desk(...)`, or ``lines`...` ``. */
type Called = Made | ts.TaggedTemplateExpression;
/** What gives a function its arguments: the call, or the one that it is a callback of; for an accessor, the object, and the value. */
interface Call {
  f: Runs;
  x?: Made | undefined;
  on?: ts.Expression | ts.Declaration;
  value?: ts.Expression | undefined;
}
/** What an item of a list does with a row that another item may have too. */
export interface SharedRow {
  read: ts.Node;
  table: string;
  isWrite: boolean;
  /** The row is the item's own, `write` changes it by what `read` gave, and `given` is the list, which may have one id twice. */
  own?: { write: ts.Node; given: ts.Expression };
}
/** What a write changes of a row: these fields, all of them, or whether there is one. */
type RowChange = ReadonlySet<string> | "all" | "gone";
/** What an item does with its own row, and the calls that it came there by (undefined: not by a call that names it). */
interface OwnTurn { n: ts.CallExpression; op: string; calls: ReadonlyArray<ts.CallExpression | undefined> }
/** What a call may still do after its arguments: `over` is what these waited for. */
export interface Left {
  outline: Outline;
  runs: Below;
  calls: ReadonlySet<ts.Node>;
  over: ReadonlySet<ts.Node>;
}
interface Own extends Touches {
  /** The code it runs that is written elsewhere: bodies of functions, initial values. */
  runs: ts.Node[];
  /** The functions among it. */
  calls: Call[];
  /** Of what it changes a member, and which (undefined: any, or all of it). */
  at?: Array<{ of: ts.Expression; name: string | undefined }>;
}
/** An object of which a read may run code that is not found by its name: the types it goes by, and the member (undefined: any). */
interface Trap {
  types: readonly ts.Type[];
  name: string | undefined;
  /** The object literals that may be that object, when it is of no other (`Object.defineProperty(plain, ...)`; none: a `Proxy`). */
  made: ReadonlySet<ts.Node> | undefined;
  /** `new Proxy(...)`, `Object.create(...)`: an object of its own, and not one that was there and is changed. */
  isNew: boolean;
  /** What a read of a member runs, where that is known, and is nothing but to give what the target has: not all code. */
  by?: Handler;
  /** What the app says that it is, by a type guard, a cast or an `any` (`renames`): none of these is checked. */
  said?: Set<ts.Type>;
}
/** A place where a value gets another type, and nothing checks that it is one. */
interface Said {
  /** The value; without one, what goes by the type `from`. */
  e?: ts.Expression;
  from: ts.Type;
  to: ts.Type;
  /** It is no more than an `any` that goes where a type is asked for: `const row: Row = found`. */
  isPlain?: boolean;
  /** Each of `e` goes there: `rows.push(...found)`. */
  isSpread?: boolean;
}
/** The handler of a `Proxy` that is written with it and does nothing but answer a read (`handlerOf`). */
interface Handler {
  /** Undefined: `{}`. */
  get: FnNode | undefined;
  /** The names for which it gives a function of its own, not one of its target. */
  gives: ReadonlySet<string> | "any";
  /** These, where they are written there: a read of a member runs none of them (`mayGive`). */
  made: ReadonlySet<ts.Node>;
  /** Its `get` runs nothing else: it writes to nothing, and calls nothing of the app's. */
  isQuiet: boolean;
}
/** What an expression may be: an object literal that is written there, or something of a type. */
interface Source {
  t: ts.Type;
  made?: ts.ObjectLiteralExpression;
  /** It is the very object that the database gave (`isRowItself`). */
  isRow?: boolean;
}
/** `re.compile("a", "g")`: with a pattern and flags that are written there, and no `y`. */
const compilesPlain = (n: ts.PropertyAccessExpression): boolean => {
  const p = outerOf(n).parent;
  const [of, flags] = ts.isCallExpression(p) && p.expression === outerOf(n) ? p.arguments : [];
  return !!of && ts.isStringLiteralLike(of) && (!flags || (ts.isStringLiteralLike(flags) && !flags.text.includes("y")));
};
/** What the app writes that may run where no call names it. */
interface Written {
  /** Every member that an object or a class has, or that is given to one later (`hooks.note = ...`), by its name. */
  members: Map<string, ts.Node[]>;
  /** The names that have an accessor. (`ANY_NAME`: one that is worked out.) */
  accessors: Map<string, ts.AccessorDeclaration[]>;
  /** The objects and classes that say how they are gone over. (Undefined: one that is given it later.) */
  iterators: Array<ts.Node | undefined>;
  /** What is given an iterator later goes by: `(nums as any)[Symbol.iterator] = ...`. */
  iterated: ts.Type[];
  /** There is a generator. */
  generates: boolean;
  /** Any read may run code: a prototype of the language is written to, or what has a trap (`trapped`) may be anything. */
  traps: boolean;
  /** Of the `Proxy`s that may be anything, those of which it is known what a read of a member runs. */
  handlers: Handler[];
  /** So may a read of what the database made or of a literal: a prototype of the language is changed, or is where that is not followed. */
  everywhere: boolean;
  /** The first place where the prototype of `Map` may be changed, by any way that leads to it: `Object.assign(Map.prototype, { set })`, `Object.getPrototypeOf(at).set = …`. */
  maps?: ts.Node;
  /** `new Proxy(...)`, `Object.defineProperty(...)`: a read of what may be that object may run code. */
  trapped: Trap[];
  /** What a function gives for a name of a member, `if (k === "insert") return insert;`, by that name: what a `Proxy` has under it. */
  proxied: Map<string, Array<{ e: ts.Expression; by: ts.NewExpression }>>;
  /** `value: f` of `Object.defineProperty(routes, "list", { value: f })`, among the members, and the types that `routes` goes by. */
  defined: Map<ts.Node, readonly ts.Type[]>;
  /** The language's own objects that the app gives a member: `Date.now = ...`. */
  patched: Set<string>;
  /** `Object.assign(o, ...)`, and the object literals that spread another: what they make has members that are written elsewhere. */
  mixed: Array<ts.CallExpression | ts.ObjectLiteralExpression>;
  /** The classes that are made of another. */
  derived: ts.ClassLikeDeclaration[];
  /** What goes by the type of a text or a number, and is an object by a cast (`isObject`): the variables, and what is given for a parameter. */
  texts: Set<ts.Node>;
  /** Whether some regular expression has a `y` with no `g`, or flags that nothing says. */
  sticky: boolean;
  /** Whether one gets another pattern where it is: `re.compile("a", "y")`. */
  compiled: boolean;
  /** `target.addEventListener(event, f)`. */
  listens: ts.CallExpression[];
  /** What an object of a class is cast to. */
  cast: Map<ts.Node, ts.Type[]>;
  /** What is thrown, and what a Promise fails with: `throw x`, `Promise.reject(x)`. */
  thrown: ts.Expression[];
  /** `new Promise(...)`, which may be given the function that fails it. */
  promises: ts.NewExpression[];
}
/** The variables that some code reads, and those that it changes. */
export interface Outline {
  sees: ReadonlySet<ts.Node>;
  changes: ReadonlyMap<ts.Node, string>;
}
/** What some code runs, all of it being over with it. */
interface AtOnce {
  /** The parameters around it that it calls. */
  calls: ReadonlySet<ts.Node>;
  /** The functions that it made and gives back, which may go on when they are called. */
  gives: Given | undefined;
}
/** What is found of the functions in a value. */
interface Code {
  fs: Set<FnNode>;
  ds: Set<ts.Node>;
  isOpen: boolean;
}
/** What some code runs that is written elsewhere. */
export interface Below {
  bodies: readonly ts.Node[];
  /** The calls of which it is not found. */
  open: readonly ts.Node[];
  waits: boolean;
  /** Of the bodies, those that are only run as a parameter around `n`, and these. */
  handed: { bodies: ReadonlySet<ts.Node>; params: ReadonlySet<ts.Node> };
  /** Of the bodies, those of packages that are done once they gave their result (`isDone`). */
  done: ReadonlySet<ts.Node>;
  /** The calls in `n` that run a body. */
  by: ReadonlyMap<ts.Node, readonly Called[]>;
}
interface Runner {
  fs: readonly Runs[];
  by: readonly ts.Expression[];
  /** It is a package's, and may go on after it gave its result. */
  isLate?: boolean;
  /** It is given a function that does something, or that is not found: it may call it at any time. */
  isHanded?: boolean;
  isOpen?: boolean;
  isDone?: boolean;
}
/** What is put in an object, and where it goes. */
/** What an element has that no other one of its list has: a row that the database gave, or the id of one. */
/** (`new`: a row that was made there, or its id.) */
type Its = "row" | "id" | "new";
interface Fills {
  put: ts.Expression[];
  given: Array<{ x: ts.CallExpression; f: FnNode; i: number }>;
  /** (`"kept"`: only for what follows `kept` too.) */
  open: boolean | "kept";
  /** The collections that it is put in: `all` of `all.set(id, box)`. */
  kept: ts.Identifier[];
  /** The calls that are given it where its type has nothing but texts and numbers. */
  flat: Array<{ x: ts.CallExpression | ts.NewExpression; i: number }>;
  /** What is returned of it, by any function. */
  back: ts.Expression[];
  /** Whether a method is called on it that may put what it has in another place of it: `rows.copyWithin(0, 1)`, `rows[name](0, 1)`. */
  isMixed: boolean;
}
/** Where what is read comes from, as far as it is followed. */
interface Origin {
  /** The names that it, or what it is taken out of, goes by. (And a list without one, that a callback goes over.) */
  names: Set<ts.Node>;
  /** Some of it is what a trigger is told of a write. */
  told: boolean;
  /** Some of it is an object written in the app. */
  made: boolean;
  /** Some of it is what `ctx.db` gave. */
  read: boolean;
  /** Some of it is a member or an element that is taken out of what it names. */
  part: boolean;
}
/** `to.onabort = f`, `to.addEventListener("abort", f)`. No `f`: it is not found. */
interface Listener {
  to: ts.Expression;
  f: ts.Expression | FnNode | undefined;
}
/** What puts something in a collection of the language, and what of one only reads it, or takes out of it. */
const ITERATORS = ["@@iterator", "@@asyncIterator"];
/** Methods that run what the app has for an event. */
const FIRES = new Set(["abort", "dispatchEvent"]);
const PUTS = new Set(["set", "add", "push", "unshift"]);
const TAKES = new Set(["get", "has", "delete", "clear", "values", "keys", "entries", "size", "length"]);
const ANY_NAME = "*";
/** What `Object` makes of what is in an object or a list. */
const OF_PARTS = new Set(["entries", "fromEntries", "keys", "values"]);
/** The methods of a list that give each of its elements to a callback, first. */
const EACH = new Set("map filter find some every forEach flatMap".split(" "));
/** What gives some of the elements of a list, or all of them, in some order. */
const KEEPS_EACH = new Set("filter slice sort toSorted reverse toReversed values".split(" "));
/** What puts nothing in a list but what it is given (`Fills.put`), and leaves each element that it has in one place, or in none. */
const LEAVES_EACH = new Set([...EACH, ...KEEPS_EACH, ..."push unshift splice fill pop shift set add delete clear next".split(" ")]);
const isEmpty = (e: ts.Expression): boolean => { const x = skipOuter(e); return ts.isArrayLiteralExpression(x) && !x.elements.length; };
/** What a query of Convex's own has before it is asked: each gives the same rows, or fewer. */
const NARROWS = new Set("withIndex withSearchIndex fullTableScan filter order".split(" "));
/** What calls the function that it is given once all that runs now is done. */
const LATER = new Set(["queueMicrotask", "setTimeout", "setInterval", "setImmediate", "nextTick", "addEventListener"]);
/** The collections of the language: what a member of theirs gives was put there. */
const COLLECTIONS: ReadonlySet<string> = new Set(["Map", "ReadonlyMap", "WeakMap", "Set", "ReadonlySet", "WeakSet", "Array", "ReadonlyArray"]);
const TO_TEXT = ["toString", "valueOf", "@@toPrimitive"];
const TO_JSON = ["toJSON"];
/** Operators that look at no value for what it says of itself. */
const SAME = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.CommaToken, ts.SyntaxKind.InKeyword]);
/** What is a view of the buffer that it is made of. */
const VIEW = /^(DataView|(Big)?(Int|Uint|Float)\d+(Clamped)?Array)$/;
/** Convex's types of what is on a ctx (a database, `ctx.db.table(…)`, the scheduler, the storage, `ctx.auth`), and where they are declared. */
const CAPABILITY = /^((Generic|Base)(Database|Table)(Reader|Writer)(WithTable)?|Scheduler|Storage(Reader|Writer|ActionWriter)|Auth)$/;
const OF_SERVER = /\/node_modules\/convex\/|\/_generated\/server\.d\.ts$/;
/** The packages of which it is known what they do with a ctx: ask it, and keep nothing. */
const KEEPS_NONE = /^(convex|convex-helpers|@convex-dev\/.*|@freecorps\/ember.*)$/;
/** `@acme/limits/server` is of `@acme/limits`. */
const moduleName = (spec: string): string | undefined => (spec.startsWith(".") ? undefined : /^(@[^/]+\/)?[^/]+/.exec(spec)?.[0]);
/** Everything there is, by a name. */
const GLOBAL = new Set(["globalThis", "global", "window", "self"]);
/** What lets a read of an object run code of the app that is not found by its name. */
const TRAPS = new Set(["defineProperty", "defineProperties", "setPrototypeOf", "__defineGetter__", "__defineSetter__", "__proto__"]);
/** What a descriptor has that runs no code. */
const DATA = new Set(["value", "writable", "enumerable", "configurable"]);
/** What a generator has. */
const ITERATOR = /^__@(async)?iterator@/i;
/** What runs code that no argument of it is. */
const RUNS_TEXT = new Set(["eval", "Function", "dispatchEvent", "emit", "abort"]);
/** `Array.prototype`: the name it begins with, and whether it is a prototype. */
const ofLibrary = (e: ts.Expression): [ts.Identifier | undefined, boolean] => {
  let x = skipOuter(e);
  let isProto = false;
  for (; ts.isPropertyAccessExpression(x); x = skipOuter(x.expression)) isProto ||= x.name.text === "prototype";
  return [ts.isIdentifier(x) ? x : undefined, isProto];
};
/** Operators that take a value as it is, whatever is in it. (`in` goes by the names of what is on its right.) */
const AS_IT_IS = new Set<ts.SyntaxKind>([...SAME, ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.InstanceOfKeyword].filter((k) => k !== ts.SyntaxKind.InKeyword));
/** `[first] = tone.ends`, `({ end } = tone)`. */
const isPattern = (e: ts.Expression): boolean => ts.isArrayLiteralExpression(skipOuter(e)) || ts.isObjectLiteralExpression(skipOuter(e));
/** Methods of the language's collections and of a Promise that read nothing of what is in an element. (What a callback reads of one is asked where it is written.) */
const LEAVES_INSIDE = new Set("map filter find findIndex findLast findLastIndex some every forEach reduce reduceRight push pop shift unshift slice splice reverse toReversed at get set has add delete clear keys values entries includes indexOf lastIndexOf fill with next then catch finally".split(" "));
const FILLS_ARGUMENT = new Set(["getRandomValues", "randomFillSync", "encodeInto"]);
/** What the `get` of a `Proxy` may be made of to do nothing but give an answer, and the operators that it may ask with (`isQuiet`). */
const QUIET = new Set([ts.SyntaxKind.Block, ts.SyntaxKind.VariableStatement, ts.SyntaxKind.VariableDeclarationList, ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.IfStatement, ts.SyntaxKind.ReturnStatement, ts.SyntaxKind.ConditionalExpression, ts.SyntaxKind.ParenthesizedExpression, ts.SyntaxKind.AsExpression, ts.SyntaxKind.SatisfiesExpression, ts.SyntaxKind.NonNullExpression, ts.SyntaxKind.TypeOfExpression, ts.SyntaxKind.Identifier, ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral, ts.SyntaxKind.NumericLiteral, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword]);
const COMPARES = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);
/** Functions of the language that go over what they are given, make a text or a number of it, or read all of it. */
const GOES_OVER = new Set("from fromEntries all allSettled any race concat flat apply union intersection difference symmetricDifference isSubsetOf isSupersetOf isDisjointFrom groupBy".split(" "));
const READS_TEXT = new Set("join toString toLocaleString toSorted sort String Number BigInt Date parseInt parseFloat concat includes padStart padEnd replace replaceAll split localeCompare startsWith endsWith indexOf log warn error info debug max min floor ceil round abs hypot pow sign trunc format".split(" "));
/** Functions of the language that make a text or a number of what they are given. */
const TURNS = new Set(["String", "Number", "BigInt", "parseInt", "parseFloat"]);
/** What a scheduler of Convex does. */
const STARTS = new Set(["runAfter", "runAt", "cancel"]);
/** By which a Promise, a generator or a signal is given what it fails with. */
const FAILS = new Set(["reject", "throw", "abort"]);
const READS_ALL = new Set("stringify assign entries values structuredClone fromEntries log warn error info debug".split(" "));
/** Of these, what looks at the members of the members too. */
const DEEP = new Set(["stringify", "structuredClone"]);
/** They end a timer: what they are given has nothing that is read later. */
const CLEARS = new Set(["clearTimeout", "clearInterval", "clearImmediate"]);
/** These ask an object what it has, and read no member of it: a `Proxy` with a `get` alone is not asked. */
const LOOKS = new Set(["keys", "hasOwn", "isArray"]);
/** These too, and one of these may run what a `Proxy` answers by: `Reflect.has(o, key)`, `Object.getOwnPropertyDescriptor(o, key)`. */
const ASKS_OF = new Set("keys hasOwn has ownKeys getOwnPropertyNames getOwnPropertySymbols getOwnPropertyDescriptor getOwnPropertyDescriptors isFrozen isSealed isExtensible getPrototypeOf isPrototypeOf".split(" "));
/** How a list or a map is gone over that the language makes at once, and nothing else is run for. */
const LAZY = /^(Async)?(Iterable|Iterator|IteratorObject|IterableIterator|Generator|IterableIteratorObject)$/;
/** What runs nothing of its own: all that it does is in its parts, which are read too. */
const STILL = new Set(
  (
    "Block EmptyStatement VariableStatement VariableDeclarationList VariableDeclaration ExpressionStatement IfStatement DoStatement WhileStatement ForStatement ContinueStatement BreakStatement ReturnStatement SwitchStatement CaseBlock CaseClause DefaultClause LabeledStatement ThrowStatement TryStatement CatchClause " +
    "FunctionDeclaration FunctionExpression ArrowFunction MethodDeclaration Constructor GetAccessor SetAccessor Parameter ClassDeclaration ClassExpression PropertyDeclaration ClassStaticBlockDeclaration SemicolonClassElement HeritageClause InterfaceDeclaration TypeAliasDeclaration EnumDeclaration EnumMember " +
    "Identifier PrivateIdentifier ThisKeyword SuperKeyword NullKeyword TrueKeyword FalseKeyword StringLiteral NumericLiteral BigIntLiteral RegularExpressionLiteral NoSubstitutionTemplateLiteral TemplateHead TemplateMiddle TemplateTail OmittedExpression MetaProperty " +
    "ParenthesizedExpression AsExpression SatisfiesExpression NonNullExpression TypeAssertionExpression ConditionalExpression TypeOfExpression VoidExpression AwaitExpression ArrayLiteralExpression ObjectLiteralExpression PropertyAssignment ShorthandPropertyAssignment ComputedPropertyName " +
    "ObjectBindingPattern ArrayBindingPattern PropertyAccessExpression ElementAccessExpression CallExpression NewExpression"
  )
    .split(" ")
    .map((k) => ts.SyntaxKind[k as keyof typeof ts.SyntaxKind]),
);
/** The methods of a list that run what they are given before they give anything. */
const AT_ONCE = new Set(["map", "forEach", "flatMap", "filter", "find", "findIndex", "some", "every", "reduce", "sort", "toSorted"]);
const isShared = (x: ReadonlySet<string>, y: ReadonlySet<string>): boolean => (x.size > 0 && y.has(ALL)) || (y.size > 0 && x.has(ALL)) || [...x].some((t) => y.has(t));
const change = (to: Map<Held, string>, what: Held, how: string): unknown => {
  const was = to.get(what) ?? how;
  return to.set(what, was === how ? how : isBinding(was) && isBinding(how) ? BINDING : "");
};
/** How a name is given another value (`cut = true`, `n += 1`: with how that is written), and not the object that it has a change. */
const BINDING = "= ";
/** How what is done once is marked as done (claims.ts), of what holds the mark: who marks it has asked first, so the order tells. */
const CLAIM = "claim";
const isBinding = (how: string): boolean => how.startsWith(BINDING);
const isChanged = (x: Touches, y: Touches): boolean =>
  ((x.changes.has("any") || x.changes.has("added")) && y.sees.size + y.changes.size > 0) || (x.changes.size > 0 && y.sees.has("any")) || [...x.changes].some(([d, how]) => y.sees.has(d) || (y.changes.has(d) && (!how || how === BINDING || how === CLAIM || how === "push" || y.changes.get(d) !== how)));
/** Whether one reads what the other writes or changes, or both change it in a way that depends on the order. */
export const clash = (x: Touches, y: Touches): boolean => isShared(x.reads, y.writes) || isShared(x.writes, y.reads) || isChanged(x, y) || isChanged(y, x) || isCounting(x, y) || isCounting(y, x) || isTold(x, y) || isTold(y, x);
/** Whether a package that `y` asks may have what `x` changes. */
const isTold = (x: Touches, y: Touches): boolean => !!y.asks && !!x.changesGiven?.();
/** Whether `x` asks how much was read and written so far (`ctx.meta.getTransactionMetrics()`), and `y` does more of it. */
export const isCounting = (x: Pick<Touches, "sees">, y: Pick<Touches, "reads" | "writes">): boolean => x.sees.has(USED) && y.reads.size + y.writes.size > 0;

export class Database {
  private readonly a: Analysis;
  private readonly own = new Map<ts.Node, Own>();
  private readonly known = new Map<ts.Node, Touches>();
  private readonly asking = new Set<ts.Node>();
  private readonly followsGiven: boolean;
  private readonly away: GivenAway;
  /** `followsGiven`: also what a parameter runs, by all the calls of its function (`handedOver`). races.ts has that by each call, for itself. */
  constructor(a: Analysis, followsGiven = false) {
    this.a = a;
    this.followsGiven = followsGiven;
    this.types = { get checker() { return a.checker; }, isValue, isOpen, isOfLibrary: (t) => a.checker.isTupleType(t) || this.isOfLibrary(t) };
    this.changedParts = new ChangedParts(a, (n, p) => [...this.outline(n).changes.keys()].some((d) => ownerOf(d) === p), (e) => this.targets(e), (e) => isValue(a.checker.getTypeAtLocation(e)));
    this.away = new GivenAway(a, {
      isValue,
      isLibrary: (d) => this.isLibrary(d),
      isSeen: (d) => this.isSeen(d),
      targets: (e) => this.targets(e),
      callbacks: (e) => this.callbacks(e),
      valuesIn: (d) => this.valuesIn(d),
      staysIn: (n, f) => this.staysIn(n, f, new Set()),
    });
    this.uses = new Uses(a, { targetsOf: (x) => (a.promiseStatic(x) ? undefined : this.targets(x.expression)), codeOf: (e) => this.codeAt(e) });
  }

  /** What `n` does as it runs, with the functions it calls, and the triggers of what it writes. */
  of(n: ts.Node): Touches {
    const hit = this.known.get(n);
    if (hit) return hit;
    const all: Touches = { reads: new Set(), writes: new Set(), changes: new Map(), sees: new Set(), changesGiven: () => this.changesGiven(n) };
    const seen = new Set<ts.Node>([n]);
    for (const x of seen) {
      const own = this.ownOf(x);
      for (const t of own.reads) all.reads.add(t);
      for (const t of own.writes) all.writes.add(t);
      for (const [d, how] of own.changes) change(all.changes, d, how);
      for (const d of own.sees) all.sees.add(d);
      if (own.asks) all.asks = true;
      all.unknown ??= own.unknown;
      all.lost ??= own.unknown ?? own.lost;
      for (const m of own.memos ?? []) (all.memos ??= new Set()).add(m);
      for (const y of own.runs) seen.add(y); // (a `Set` goes on to what is added)
    }
    const left = this.leftBy(n, seen);
    if (left.size) {
      const isLost = (d: Held): boolean => typeof d !== "string" && (left.has(d) || (ts.isParameter(ownerOf(d)) && left.has(ownerOf(d).parent)));
      for (const [d, how] of [...all.changes]) if (isLost(d)) {
        this.toMaker(n, d as ts.Node, how, all.changes);
        if (all.changes.has("any")) all.unknown ??= d as ts.Node;
      }
      if ([...all.sees].some((d) => isLost(d) && !this.isOneText(d))) all.sees.add("any");
    }
    this.given(n, all, seen);
    if (all.memos) this.ran.set(n, seen);
    this.known.set(n, all);
    return all;
  }
  /** A parameter that is a text or a number, and is given no other value: nothing changes it. */
  private isOneText(d: Held): boolean {
    return typeof d !== "string" && ts.isParameter(d) && ts.isIdentifier(d.name) && !this.a.reassigned(d) && this.parts(this.a.checker.getTypeAtLocation(d)).every(isValue);
  }
  /** `const sort = makeFunctionReference<"mutation">("shelves:sort");`: the name of a function of the app, which Convex makes. */
  private isJobName(d: ts.Declaration): boolean {
    const init = ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) ? this.a.constInit(d.name) : undefined;
    const by = init && skipOuter(init);
    const of = by && ts.isCallExpression(by) ? this.a.importOf(by.expression) : undefined;
    return of?.name === "makeFunctionReference" && of.module === "convex/server";
  }
  /** What each runs that asks a cache. */
  private readonly ran = new Map<ts.Node, ReadonlySet<ts.Node>>();
  /** Why `x` and `y`, that go on by turns, get something from one cache that goes by who asks first (one-load.ts). `y` undefined: `x` is the function that is run for each of a list. */
  otherLoad(x: ts.Node, y?: ts.Node): Other | undefined {
    const parts = (n: ts.Node): ts.Node[] => (y || !isFnNode(n) ? [n] : [n.body!, ...n.parameters]);
    const memos = (n: ts.Node): Memo[] => parts(n).flatMap((e) => [...(this.of(e).memos ?? [])]);
    const both = memos(x).filter((m) => !y || memos(y).includes(m));
    if (!both.length) return undefined;
    const actor = (n: ts.Node): Actor => ({ at: n, runs: new Set(parts(n).flatMap((e) => [e, ...(this.ran.get(e) ?? [])])) });
    const mine = actor(x);
    const other = y ? actor(y) : mine;
    for (const m of new Set(both)) {
      const why = this.a.held.notOneLoad(m, mine, other);
      if (why) return why;
    }
    return undefined;
  }
  /** The same of all that `n` runs, with those of `list`, that it leaves running: of each cache that one of those asks. */
  firstLoad(list: readonly ts.Node[], n: ts.Node): Other | undefined {
    const parts = list.map((x) => (isFnNode(x) ? x.body! : x));
    // (One that an element makes for itself is nobody else's. One that is made before the list is asked by what comes after it too.)
    const memos = new Set(parts.flatMap((x) => [...(this.of(x).memos ?? [])].filter((m) => !this.a.held.isOnlyIn(x, m))));
    if (!memos.size) return undefined;
    this.of(n);
    const all: Actor = { at: n, isWhole: true, runs: new Set([n, ...parts].flatMap((x) => [x, ...(this.ran.get(x) ?? [])])) };
    for (const m of memos) {
      const why = this.a.held.notOneLoad(m, all, all);
      if (why) return why;
    }
    return undefined;
  }
  /**
   * The variables that `n` reads and those that it changes, as `of` has them, without those that only a run of a function below has.
   * Made of what each function that `n` calls says of itself, once for each: for who asks it of many calls (races.ts), where `of`
   * would go through all that is below each of them.
   */
  outline(n: ts.Node): Outline {
    const hit = this.outlines.get(n);
    if (hit) return hit;
    const { depth } = this;
    this.above.set(n, this.depth++);
    let low = depth;
    const own = this.ownOf(n);
    const sees = new Set<ts.Node>();
    const changes = new Map<Held, string>(own.changes);
    for (const d of own.sees) if (typeof d !== "string") sees.add(d);
    const { bodies, by } = this.runsOf(n);
    for (const b of bodies) {
      const at = this.above.get(b);
      if (at !== undefined) {
        low = Math.min(low, at); // (it is among what it calls)
        continue;
      }
      const below = this.outline(b);
      low = Math.min(low, this.low);
      const f = b.parent;
      // (Its own variables are gone with the run: a function that it made, and is called from outside of it, says itself which it has.)
      for (const d of below.sees) if (!this.isOf(d, f)) sees.add(d);
      for (const [d, how] of below.changes) {
        if ((ts.isParameter(d) ? d.parent : d) !== f) {
          if (!this.isOf(d, f)) change(changes, d, how);
          continue;
        }
        const calls = own.calls.filter((c) => c.f === f);
        // (A call that `ownOf` gave up, `[shelf].map(OPS[k]!)`, though what it may run is found, and one of which it is not known what it gives for it, `super.up()`: any of what it has.)
        const all = new Set((by.get(b) ?? []).filter((x) => !calls.some((c) => c.x === x)));
        for (const c of calls)
          for (const e of this.argsOf(c, d))
            if (!e) c.x && all.add(c.x);
            else if (ts.isExpression(e)) for (const x of this.partsOf(e, d)) this.changed(x, how, changes, n, true);
            else change(changes, e, "");
        for (const x of all) for (const e of givenAt(x)) if (!this.a.checker.getTypeAtLocation(e).getCallSignatures().length) this.changed(e, "", changes, n, true);
      }
    }
    this.above.delete(n);
    this.depth = depth;
    this.low = low < depth ? low : Infinity;
    const all = new Map<ts.Node, string>();
    const isWhole = low < depth || this.leftBy(n, new Set([n])).size > 0;
    if (isWhole) for (const d of this.of(n).sees) if (typeof d !== "string") sees.add(d);
    for (const [d, how] of isWhole ? [...changes, ...this.of(n).changes] : changes) if (typeof d !== "string") all.set(d, how);
    const out: Outline = { sees, changes: all };
    this.outlines.set(n, out);
    return out;
  }
  private readonly outlines = new Map<ts.Node, Outline>();
  /**
   * What the call `n` may do once it was made, for who asks what goes on after it: what its arguments waited for was over before
   * (`factsOf(await desks.load(id))`), and only what that gave is still there. `isOver`: whether an `await` leaves nothing behind it.
   */
  leftOf(n: ts.Expression, isOver: (x: ts.AwaitExpression) => boolean): Left {
    const hit = this.lefts.get(n);
    if (hit) return hit;
    const over = new Set<ts.Node>();
    const visit = (x: ts.Node): unknown => (ts.isAwaitExpression(x) ? isOver(x) && over.add(x) : isRuns(x) || ts.isClassLike(x) || ts.forEachChild(x, (y) => void visit(y)));
    visit(n);
    const all = (): Left => ({ outline: this.outline(n), runs: this.runsOf(n), calls: this.calledIn(n), over });
    let out: Left;
    if (!over.size) out = all();
    else {
      // (`n` is asked as it is too: what is known of it is put back.)
      const known: ReadonlyArray<Map<ts.Node, unknown>> = [this.own, this.known, this.ran, this.outlines, this.running, this.callees];
      const was = known.map((m) => m.get(n));
      for (const m of known) m.delete(n);
      this.leftAt = { n, over };
      out = all();
      this.leftAt = undefined;
      known.forEach((m, i) => (was[i] === undefined ? m.delete(n) : m.set(n, was[i])));
      out = { ...out, outline: { ...out.outline, sees: new Set([...out.outline.sees, ...[...over].flatMap((x) => [...this.comesFrom(x as ts.Expression)])]) } };
    }
    this.lefts.set(n, out);
    return out;
  }
  private readonly lefts = new Map<ts.Node, Left>();
  private leftAt: { n: ts.Node; over: ReadonlySet<ts.Node> } | undefined;
  /** Whether `x`, in `n`, is over by the time that is asked about. */
  private isOver(x: ts.Node, n: ts.Node): boolean {
    return this.leftAt?.n === n && this.leftAt.over.has(x);
  }
  /**
   * The variables that the value of `e`, or what is in it, may come from: of `await load(id)`, what `load` gives back, and not
   * what it reads to make that. Of a value with a function in it, also all that is read there, as who has it may call it.
   */
  comesFrom(e: ts.Expression): ReadonlySet<ts.Node> {
    const hit = this.origins.get(e);
    if (hit) return hit;
    const found = new Set<Held>();
    const g = this.callback(e);
    const own = this.paramOf(e);
    if (own) found.add(own);
    else if (g?.body && g !== skipOuter(e)) for (const d of this.outline(g.body).sees) void (this.isOf(d, g) || found.add(d)); // (`begin(lentOf, title)`)
    else if (!this.mayRun(e)) this.roots(ts.isSpreadElement(e) ? e.expression : e, e, found);
    else found.add("any");
    const out = found.has("any") ? new Set([...this.outline(e).sees, ...this.changedBy(e).sees]) : new Set([...found].filter((d) => typeof d !== "string"));
    this.origins.set(e, out);
    return out;
  }
  private readonly origins = new Map<ts.Node, ReadonlySet<ts.Node>>();
  /**
   * What the function that `e` is, or the functions in it, read and change when they are called; the parameters around it that they
   * call; and whether one of them is not found.
   */
  changedBy(e: ts.Expression): { sees: ReadonlySet<ts.Node>; changes: ReadonlySet<ts.Node>; calls: ReadonlySet<ts.Node>; fs: readonly FnNode[]; isOpen: boolean } {
    const { fs, ds, isOpen } = this.functionsIn(e);
    const of = (what: (n: ts.Node) => Iterable<ts.Node>) => [...fs].flatMap((f) => (f.body ? [...what(f.body)].filter((d) => !this.isOf(d, f)) : []));
    return { sees: new Set(of((n) => this.outline(n).sees)), changes: new Set(of((n) => this.outline(n).changes.keys())), calls: new Set([...ds, ...of((n) => this.calledIn(n))]), fs: [...fs], isOpen };
  }
  /** The functions that `e` is, or that are in it, the parameters that they come by (`ds`), and whether there may be another. */
  private functionsIn(e: ts.Expression, out: Code = { fs: new Set(), ds: new Set(), isOpen: false }, depth = 0): Code {
    const x = skipOuter(e);
    const to = (y: ts.Expression): Code => this.functionsIn(y, out, depth + 1);
    const lost = (): Code => ((out.isOpen = true), out);
    if ((!isFnNode(x) && !this.mayRun(x)) || this.isTurning(x)) return out;
    const fs = this.runBy(x);
    if (fs) return fs.forEach((f) => out.fs.add(f)), out;
    if (depth > 8) return lost();
    const d = this.givenFor(x);
    if (d) return out.ds.add(d), out;
    if (ts.isConditionalExpression(x)) return to(x.whenTrue), to(x.whenFalse);
    if (ts.isBinaryExpression(x)) return to(x.left), to(x.right);
    if (ts.isAwaitExpression(x)) return to(x.expression);
    if (ts.isArrayLiteralExpression(x)) return x.elements.forEach((y) => to(ts.isSpreadElement(y) ? y.expression : y)), out;
    if (ts.isObjectLiteralExpression(x)) {
      for (const p of x.properties)
        if (ts.isPropertyAssignment(p)) to(p.initializer);
        else if (ts.isShorthandPropertyAssignment(p)) to(p.name);
        else if (ts.isSpreadAssignment(p)) to(p.expression);
        else if (ts.isMethodDeclaration(p)) out.fs.add(p);
        else out.isOpen = true; // (an accessor)
      return out;
    }
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    return init ? to(init) : this.addMembers(x, out) ? out : lost();
  }
  /** The functions of the app that the value `given` may be: none, of what the language gives. Undefined: there may be another. */
  private codeAt(given: ts.Expression): readonly ts.Node[] | undefined {
    const e = skipOuter(given);
    if (!this.mayBeCode(e)) return [];
    // (`o.make()`: another may be put there for `make`, which gives another function.)
    const isCall = (x: ts.Expression): boolean => {
      const y = skipOuter(x);
      return ts.isCallExpression(y) || (ts.isConditionalExpression(y) ? isCall(y.whenTrue) || isCall(y.whenFalse) : ts.isBinaryExpression(y) && (isCall(y.left) || isCall(y.right)));
    };
    if (isCall(e)) return undefined;
    const { fs, ds, isOpen: isLost } = this.functionsIn(e);
    if (!isLost && !ds.size) return [...fs];
    // (`Date.now`. Not `Array.prototype.forEach`, which has a `this`.)
    const on = ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) ? e : undefined;
    return on && this.isLibrary(this.a.declOf(on.name)) && this.isLibrary(this.a.declOf(on.expression)) ? [] : undefined;
  }
  /** `{}`, that is written so. */
  private isBare(t: ts.Type): boolean {
    return !!t.symbol?.declarations?.some(ts.isObjectLiteralExpression);
  }
  /** `filter(Boolean)`; `map(String)` and `map(Number)`, where what is turned is of no type with a method of its own. They run nothing of the app. */
  private isTurning(x: ts.Expression): boolean {
    if (!ts.isIdentifier(x) || !["Boolean", "String", "Number"].includes(x.text) || !this.isLibrary(this.a.declOf(x))) return false;
    const t = x.text === "Boolean" ? undefined : this.givenBy(x);
    return x.text === "Boolean" || (!!t && isValue(t));
  }
  /** What the function `e`, an argument, is given first where it is called, by its type. */
  private givenBy(e: ts.Expression): ts.Type | undefined {
    const first = this.a.checker.getContextualType(e)?.getCallSignatures()[0]?.parameters[0];
    return first && this.a.checker.getTypeOfSymbolAtLocation(first, e);
  }
  /**
   * Whether the app has functions under names that no code writes: `Object.fromEntries(names.map((name) => [name, () => …]))`. `t`, of
   * a package: in what may be one, by the type that such an object has where it is made.
   */
  private isKeyed(t?: ts.Type): boolean {
    if (!this.keyed) {
      const { checker } = this.a;
      const keyed: Array<ts.Type | undefined> = (this.keyed = []);
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "fromEntries" && checker.getIndexInfosOfType(checker.getTypeAtLocation(n)).some((i) => i.type.getCallSignatures().length > 0)) {
          // (`... as Desk`, `const desk: Desk = ...`. Put in another object, it is of that.)
          let at: ts.Expression = n;
          for (; at.parent.kind === ts.SyntaxKind.ParenthesizedExpression || ts.isAsExpression(at.parent) || ts.isSatisfiesExpression(at.parent) || ts.isNonNullExpression(at.parent); at = at.parent as ts.Expression) keyed.push(checker.getTypeAtLocation(at));
          keyed.push(checker.getTypeAtLocation(at), ts.isSpreadAssignment(at.parent) ? undefined : (checker.getContextualType(at) ?? checker.getTypeAtLocation(at)));
        }
        ts.forEachChild(n, visit);
      };
      this.a.eachFile(visit);
    }
    if (!t) return this.keyed.length > 0;
    const isAny = (x: ts.Type): boolean => !!(x.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable));
    const of = this.parts(t);
    return this.keyed.some((k) => !k || this.parts(k).some((x) => isAny(x) || of.some((y) => isAny(y) || this.a.checker.isTypeAssignableTo(x, y))));
  }
  private keyed: Array<ts.Type | undefined> | undefined;
  /** The functions in `e`, by its type, where they are Convex's or a package's: `this.ctx`, of `{ runQuery: QueryCtx["runQuery"] }`. */
  private addMembers(e: ts.Expression, out: Code): boolean {
    const { checker } = this.a;
    const t = checker.getTypeAtLocation(e);
    if (isOpen(t) || t.isUnion() || t.getCallSignatures().length) return false;
    return !this.isKeyed() && t.getProperties().every((p) => {
      const of = checker.getTypeOfSymbolAtLocation(p, e);
      if (this.codeIn(of) === false) return true;
      const by = (of.getCallSignatures()[0]?.declaration ?? of.symbol?.declarations?.[0]) as ts.Node | undefined;
      const isTheirs = by ? !this.a.inProject(by) && !this.isLibrary(by) : p.declarations?.every((d) => ts.isPropertySignature(d) && !!d.type && this.isConvexs(d.type));
      const all = isTheirs ? this.writtenAs(p.name, t, false, undefined, (y) => !!this.a.ctxPath(y)) : undefined;
      for (const f of all ?? []) out.fs.add(f);
      return !!all;
    });
  }
  /** `QueryCtx["runQuery"]`, `ActionCtx`: by its name, as the types of `convex/*` need not be there. */
  private isConvexs(t: ts.TypeNode): boolean {
    if (ts.isIndexedAccessTypeNode(t)) return this.isConvexs(t.objectType);
    return ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && /^convex\/|(^|\/)_generated\//.test(this.a.importOf(t.typeName)?.module ?? "");
  }
  /** The parameter that `e` names, of a function or an object with one: what runs is what a call of the function around it gives. */
  private paramOf(e: ts.Expression): ts.Declaration | undefined {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    return d && ts.isParameter(ownerOf(d)) && this.a.checker.getTypeAtLocation(x).getCallSignatures().length > 0 && !this.a.ctxPath(x) ? d : undefined;
  }
  /** The parameter that what is called at `e` comes by, where it is not found there: `read` of `cached(read)`. */
  paramCalled(e: ts.Expression): ts.Declaration | undefined {
    return this.runBy(e) ? undefined : this.givenFor(e);
  }
  /** The functions that `e` is, of a value that is one by its type. */
  functionsOf(e: ts.Expression): readonly FnNode[] | undefined {
    const x = skipOuter(e);
    return isFnNode(x) ? [x] : !ts.isSpreadElement(x) && this.a.checker.getTypeAtLocation(x).getCallSignatures().length ? this.runBy(x) : undefined;
  }
  /** The functions that a call of `e` runs. Undefined: not all of them are found. */
  runBy(e: ts.Expression): readonly FnNode[] | undefined {
    const x = skipOuter(e);
    return isFnNode(x) ? [x] : (this.targets(x) ?? this.callbacks(x) ?? (this.a.mayBeOwn(x) ? this.a.callers.records.calledAt(x) : undefined) ?? this.behindProxy(x));
  }
  /** `g.put`, of a `Proxy` of the app: the `put` that is written, each other that may be there, and what the `Proxy` gives for it. */
  private behindProxy(x: ts.Expression): readonly FnNode[] | undefined {
    const f = ts.isPropertyAccessExpression(x) ? this.a.behindProxy(x) : undefined;
    if (!f?.body) return undefined;
    // (`if (k === "put") return desk.put;`, where `desk` may be that `Proxy`: it gives no other than these.)
    this.behindIt.add(x);
    const more = this.writtenAs((x as ts.PropertyAccessExpression).name.text, this.a.checker.getTypeAtLocation((x as ts.PropertyAccessExpression).expression), false, f);
    this.behindIt.delete(x);
    return more && [f, ...more];
  }
  private readonly behindIt = new Set<ts.Expression>();
  /**
   * What `n` runs that is written elsewhere: the bodies that are found, and the calls of which they are not (`open`), which may do
   * anything, after a wait too. Not of what a parameter around it is given: that is `calledIn`. `waits`: one of a package may go on after it.
   */
  runsOf(n: ts.Node): Below {
    const hit = this.running.get(n);
    if (hit) return hit;
    // (Asked while `n` is read, it has not all of it yet: `ownOf`.)
    if (this.reading.has(n)) return { bodies: [], open: [n], waits: true, handed: { bodies: new Set(), params: new Set() }, done: new Set(), by: new Map() };
    const bodies = new Set<ts.Node>(this.ownOf(n).runs);
    const handed = { bodies: new Set<ts.Node>(), params: new Set<ts.Node>() };
    const named = new Set<ts.Node>();
    const done = new Set<ts.Node>();
    const open = new Set<ts.Node>();
    const calls = new Map<ts.Node, Called[]>();
    let waits = false;
    const visit = (x: ts.Node): void => {
      if (ts.isTypeNode(x) || this.isOver(x, n)) return;
      if (isCalled(x)) {
        const { fs, by: lost, isLate, isOpen, isDone } = this.runner(x);
        const callee = ts.isTaggedTemplateExpression(x) ? x.tag : x.expression;
        if (isDone) for (const f of this.targets(skipOuter(callee)) ?? []) if (f.body) done.add(f.body);
        const by = fs.length ? this.givenFor(callee) : undefined;
        if (by) handed.params.add(by);
        for (const f of fs) {
          if (!f.body) continue;
          bodies.add(f.body);
          push(calls, f.body, x);
          (by ? handed.bodies : named).add(f.body);
          // (`each({ f: mark })`: what it calls of what it is given.)
          for (const d of this.calledIn(f.body))
            if (!this.isOf(d, f)) continue;
            else if (ts.isTaggedTemplateExpression(x)) open.add(x);
            else
              for (const e of this.argsOf({ f, x }, ownerOf(d))) {
                const code = e && ts.isExpression(e) ? this.functionsIn(e) : undefined;
                for (const g of code?.fs ?? []) if (g.body) bodies.add(g.body);
                if (code?.isOpen) open.add(x);
              }
        }
        if (isOpen || lost.some((e) => !this.givenFor(e))) open.add(x);
        waits ||= !!isLate;
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
    for (const b of named) handed.bodies.delete(b), done.delete(b);
    const out: Below = { bodies: [...bodies], open: [...open], waits, handed, done, by: calls };
    this.running.set(n, out);
    return out;
  }
  private readonly running = new Map<ts.Node, Below>();
  /** Whether a call of a package's function goes on after it, or is done then (`isDone`). Undefined: it is not one, or that is asked of its type. */
  isLate(x: Called): boolean | undefined {
    const { isLate, isDone } = this.runner(x);
    return isLate || (isDone ? false : undefined);
  }
  /** Whether a package's function may go on though what it gave was waited for: it has a function to call, or that has a Promise in it, or does not say. */
  goesOnAfter(x: ts.CallExpression): boolean {
    const { isLate, isHanded } = this.runner(x);
    const { checker } = this.a;
    return !!isHanded || (!!isLate && this.goesOnIn(checker.getAwaitedType(checker.getTypeAtLocation(x)) ?? checker.getAnyType(), true));
  }
  /**
   * Whether all that `n` runs is over once it gave its value. It is, where each function that it calls is found, is not `async`, gives
   * no Promise by its type, and calls only such ones. A function that is written there counts as run, but for one of which each use
   * is known (`Uses`), `{ insert }`: that counts where it is called. `over`: what of `n` was waited for before.
   */
  isOverWithIt(n: ts.Node, over?: ReadonlySet<ts.Node>): boolean {
    return this.calledAtOnce(n, over)?.calls.size === 0;
  }
  /** The parameters around `n` that it calls, all else that it runs being over with it. Undefined: something may go on. */
  private calledAtOnce(n: ts.Node, over?: ReadonlySet<ts.Node>): AtOnce | undefined {
    if (!over?.size && this.atOnce.has(n)) return this.atOnce.get(n);
    if (!over?.size) this.atOnce.set(n, undefined); // (one that is asked again on the way is not known to be)
    const out = new Set<ts.Node>();
    const back: Given[] = [];
    /** What `f` does when it is run. Undefined: something may go on. */
    const parts = (f: Runs): AtOnce[] | undefined => {
      if (!f.body || isAsync(f as FnNode) || (f as FnNode).asteriskToken) return undefined;
      const all = [f.body, ...f.parameters].map((b) => this.calledAtOnce(b));
      return all.every((y) => !!y) ? all : undefined;
    };
    /** `f` is run. `given`: what the call has for a parameter that `f` calls; none, when it is not known. `by`: the call that has what `f` gives. */
    const runs = (f: Runs, given?: (d: ts.Node) => boolean, by?: Called): boolean => {
      const all = parts(f);
      if (!all?.every(({ calls }) => [...calls].every((d) => (this.isOf(d, f) ? !!given?.(d) : !!out.add(d))))) return false;
      const made = allGiven(all.map((y) => y.gives));
      return !made || (!!by && isFollowed(by, made));
    };
    // (`Promise.all([hash(id), lineOf(shelf)])`)
    const list = outerOf(n).parent;
    const item = list && ts.isArrayLiteralExpression(list) && ts.isCallExpression(list.parent) && this.a.promiseStatic(list.parent) ? outerOf(n) : undefined;
    /** `x` is a function that is written there, or a call that gives some that it made: whether each use of it is known. */
    const isFollowed = (x: Runs | Called, given?: Given): boolean => {
      const of = this.uses.of(x, given, item);
      if (of?.gives) back.push(of.gives);
      return !!of;
    };
    /** The function `f` is written there: it does nothing that goes on, or runs where it is called, or counts as run. */
    const isMade = (f: Runs): boolean => !!parts(f)?.every((y) => !y.calls.size && !y.gives) || isFollowed(f) || runs(f);
    const isCode = (e: ts.Expression): boolean => this.a.checker.getTypeAtLocation(e).getCallSignatures().length > 0;
    /** All that `e`, which something may call, has in it. */
    const gives = (e: ts.Expression): boolean => {
      const { fs, ds, isOpen: isLost } = this.functionsIn(ts.isSpreadElement(e) ? e.expression : e);
      for (const d of ds) out.add(d);
      return !isLost && [...fs].every((f) => runs(f));
    };
    const called = (x: Called): boolean => {
      const callee = skipOuter(ts.isTaggedTemplateExpression(x) ? x.tag : x.expression);
      if (this.isBind(callee)) return true;
      const { checker } = this.a;
      const isLanguage = this.isLibrary(checker.getResolvedSignature(x)?.declaration);
      const t = checker.getTypeAtLocation(x);
      if (LATER.has(memberName(callee) ?? (ts.isIdentifier(callee) ? callee.text : "")) || (!(isLanguage && t.flags & ts.TypeFlags.Any) && this.isThenable(x, this.isOfCollection(x)))) return false;
      const { fs, by, isOpen: isLost, isLate, isHanded } = this.runner(x);
      if (isLost || isLate || isHanded) return false;
      for (const e of by) {
        const d = this.givenFor(e);
        if (!d) return false;
        out.add(d);
      }
      const own = isFnNode(callee) ? [callee] : fs;
      const args = ts.isTaggedTemplateExpression(x) ? undefined : (x.arguments ?? []);
      const isOwn = (ts.isNewExpression(x) && fs.length > 0) || isFnNode(callee) || !!this.targets(callee) || !!this.callbacks(callee);
      if (!own.every((f) => runs(f, !args || !isOwn ? undefined : (d) => this.argsOf({ f, x: x as Made }, ownerOf(d) as ts.Declaration).every((e) => !!e && ts.isExpression(e) && gives(e)), x))) return false;
      // (`ids.map((id) => ...)`: the language runs what it is given, and what a `Proxy` is given wherever that is read.)
      return isOwn || !args || args.every((e, i) => !(isCode(e) || (i === 1 && ts.isNewExpression(x) && this.isProxy(callee))) || gives(e));
    };
    const visit = (x: ts.Node): boolean => {
      if (ts.isTypeNode(x) || over?.has(x)) return true;
      if (isRuns(x)) return isMade(x);
      if (ts.isAwaitExpression(x) || ts.isYieldExpression(x) || ts.isClassLike(x) || (ts.isForOfStatement(x) && x.awaitModifier) || (ts.isVariableDeclarationList(x) && x.flags & ts.NodeFlags.Using)) return false;
      if ((ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) || ts.isBindingElement(x)) && this.isAccessor(x)) return false;
      if (isCalled(x) && !called(x)) return false;
      if (!this.unnamedAt(x).every((b) => (isRuns(b.parent) ? runs(b.parent, () => true) : !!this.calledAtOnce(b)))) return false;
      return !ts.forEachChild(x, (y) => !visit(y) || undefined);
    };
    const is = visit(n) ? { calls: out, gives: allGiven(back) } : undefined;
    if (!over?.size) this.atOnce.set(n, is);
    return is;
  }
  private readonly atOnce = new Map<ts.Node, AtOnce | undefined>();
  private readonly uses: Uses;
  /** What `x` runs itself, not what is in it, where no call names it: a getter that a spread reads, a `toString`, what a loop goes over, a field of a class. */
  private unnamedAt(x: ts.Node): readonly ts.Node[] {
    let of = this.unnamed.get(x);
    if (!of) {
      const own: Own = { reads: new Set(), writes: new Set(), changes: new Map(), sees: new Set(), runs: [], calls: [] };
      this.read(x, own, true);
      this.unnamed.set(x, (of = withoutNamed(own)));
    }
    return of;
  }
  private readonly unnamed = new Map<ts.Node, readonly ts.Node[]>();
  /**
   * What `n` may run that no call there is seen to run: the same of all that is in it, and the functions that are made there, where not
   * each use of them is known. `over`: what of `n` was waited for before.
   */
  looseIn(n: ts.Node, over: ReadonlySet<ts.Node> = new Set()): readonly ts.Node[] {
    const hit = over.size ? undefined : this.loose.get(n);
    if (hit) return hit;
    const { bodies, by } = this.runsOf(n);
    const all = new Set<ts.Node>(bodies);
    /**
     * Whether something there calls `f`, other than `f` itself: `const go = async () => { ...; await go(); }; tell(go);` calls none.
     * (`desk.put(row)` in a `put` of its own may be that of the desk below: such a call is one of `f` only where no other is found.)
     */
    const isRun = (f: FnNode): boolean => all.has(f.body!) && !by.get(f.body!)?.every((x) => isIn_(x, f) && (!isMember(skipOuter(ts.isTaggedTemplateExpression(x) ? x.tag : x.expression)) || this.runner(x).fs.length === 1));
    const out = new Set<ts.Node>();
    // (`ids.map(async (id) => ...)`: whether what an async one gives is waited for is asked of the call.)
    const add = (f: Runs): unknown => f.body && !(isFnNode(f) && isAsync(f) && isRun(f)) && out.add(f.body);
    // (`{ get: () => () => mark(shelf) }`: who runs the one that is not known has what it gives, too.)
    const addMade = (f: Runs): void => f.body && this.madeIn(f.body).forEach((_, g) => void (g.body && !out.has(g.body) && (add(g), addMade(g))));
    const visit = (x: ts.Node): void => {
      if (ts.isTypeNode(x) || over.has(x)) return;
      if (isRuns(x)) {
        if (isCallee(x) || !this.uses.of(x)) return add(x), addMade(x);
        // (`on(() => () => mark(shelf))`: `on` calls it, and may give what that gives to another.)
        return void (x.body && this.madeIn(x.body).size && !this.uses.of(x, WITH_MADE) && addMade(x));
      }
      if (ts.isPropertyDeclaration(x) && x.initializer) out.add(x.initializer);
      if (ts.isClassStaticBlockDeclaration(x)) out.add(x.body);
      for (const b of this.unnamedAt(x)) out.add(b);
      const made = ts.isCallExpression(x) ? this.madeByCall(x) : NONE_MADE;
      if (made.size && !this.uses.of(x, allGiven([...made.values()]))) for (const f of made.keys()) add(f);
      ts.forEachChild(x, visit);
    };
    visit(n);
    if (!over.size) this.loose.set(n, [...out]);
    return [...out];
  }
  private readonly loose = new Map<ts.Node, readonly ts.Node[]>();
  /** The functions that the call `x` makes and gives, by itself or in an object. */
  private madeByCall(x: ts.CallExpression): Makes {
    // (`ids.map((id) => () => load(id))`)
    const given = this.targets(x.expression) ? [] : x.arguments.map((e): ts.Node => skipOuter(e)).filter(isFnNode);
    const out = new Map<Runs, Given>();
    for (const f of [...this.runner(x).fs, ...given]) if (f.body) this.madeIn(f.body).forEach((by, g) => putMade(out, g, by));
    return out;
  }
  private madeIn(body: ts.Node): Makes {
    const hit = this.madeThere.get(body);
    if (hit) return hit;
    const out = new Map<Runs, Given>();
    this.madeThere.set(body, out);
    const visit = (x: ts.Node): void => {
      const of = isRuns(x) ? this.uses.of(x)?.gives : undefined;
      if (isRuns(x)) return void (of && putMade(out, x, of));
      const made = ts.isCallExpression(x) ? this.madeByCall(x) : NONE_MADE;
      const given = made.size ? this.uses.of(x, allGiven([...made.values()]))?.gives : undefined;
      if (given) for (const f of made.keys()) putMade(out, f, given);
      ts.forEachChild(x, visit);
    };
    visit(body);
    return out;
  }
  private readonly madeThere = new Map<ts.Node, Makes>();
  /** `value.bind(box)`, of an `any`: it only makes a function. Where the app has a `bind` too, of what is asked to be one. */
  private isBind(callee: ts.Expression): boolean {
    if (memberName(callee) !== "bind") return false;
    const on = skipOuter((callee as ts.PropertyAccessExpression).expression);
    return !!(this.a.checker.getTypeAtLocation(on).flags & ts.TypeFlags.Any) && (!this.written.members.has("bind") || (ts.isIdentifier(on) && isAskedToBeCode(on)));
  }
  /** What `new Proxy(db, { get })` is given: any read of what it makes runs it. */
  trapsOf(x: ts.Node): Iterable<FnNode> {
    return ts.isNewExpression(x) && this.isProxy(x.expression) && x.arguments?.[1] ? this.functionsIn(x.arguments[1]).fs : [];
  }
  /** Whether it is a call of the language that is given no function, and gives no Promise: `kept.set(id, row)`, whatever `kept` has. */
  isOfLanguage(x: ts.Expression): boolean {
    if (!ts.isCallExpression(x) && !ts.isNewExpression(x)) return false;
    const { checker } = this.a;
    const t = checker.getTypeAtLocation(x);
    return this.isLibrary(checker.getResolvedSignature(x)?.declaration) && !partsOf(t).some((y) => isOpen(y) || !!checker.getPropertyOfType(checker.getApparentType(y), "then")) && !x.arguments?.some((e) => ts.isSpreadElement(e) || checker.getTypeAtLocation(e).getCallSignatures().length > 0);
  }
  /** Whether some code of the app may give the member `name`, a `t`, of an `of` another value: `desk.rows = rows`, `desk[key] = rows`, or `get rows() { ... }`. */
  isSetSomewhere(name: string, of: ts.Type, t: ts.Type): boolean {
    const { members, defined } = this.written;
    const { checker } = this.a;
    // (`out[id] = hash`, of a text, sets no list.)
    const isSet = (m: ts.Node): boolean => (ts.isGetAccessor(m) && this.mayBe(m.parent, of)) || defined.get(m)?.some((y) => this.isAlike(y, of)) || (isWrittenTo(m) && this.isAlike(checker.getTypeAtLocation(m.expression), of) && this.isAlike(checker.getTypeAtLocation(m), t));
    return [name, ANY_NAME].some((k) => members.get(k)?.some(isSet));
  }
  /** By its type: a text, a number, a function. Nobody changes it. */
  isPlainValue(n: ts.Node): boolean {
    return this.isFixed(this.a.checker.getTypeAtLocation(n));
  }
  /** `rows.get(id)`, `new Map()`: a call of a collection of the language, that is given no function. It starts nothing: what is in it was made elsewhere. */
  private isOfCollection(x: Called): boolean {
    const { checker } = this.a;
    const d = checker.getResolvedSignature(x)?.declaration;
    const of = d && this.isLibrary(d) && ts.isInterfaceDeclaration(d.parent) ? d.parent.name.text.replace(/Constructor$/, "") : "";
    return COLLECTIONS.has(of) && !ts.isTaggedTemplateExpression(x) && !x.arguments?.some((e) => ts.isSpreadElement(e) || checker.getTypeAtLocation(e).getCallSignatures().length > 0);
  }
  /** By its type: a Promise, a list that has some, or anything. `isGeneric`: not for a type that a caller gives, where none gives a Promise. */
  isThenable(e: ts.Expression, isGeneric = false): boolean {
    const t = this.a.checker.getTypeAtLocation(e);
    // (`new Map()`: nothing is in it yet, whatever its type says. One of a type that a caller gives a Promise for is made to have some.)
    if (this.isEmpty(e)) return this.a.checker.getTypeArguments(t as ts.TypeReference).some((y) => partsOf(y).some((x) => !!(x.flags & ts.TypeFlags.Instantiable) && this.mayWait(x, true)));
    return this.mayWait(t, isGeneric);
  }
  /** `new Map()`, of the language and given nothing. */
  private isEmpty(e: ts.Expression): boolean {
    return ts.isNewExpression(e) && !e.arguments?.length && ts.isIdentifier(e.expression) && /^(Weak)?(Map|Set)$/.test(e.expression.text) && this.isLibrary(this.a.declOf(e.expression));
  }
  private mayWait(t: ts.Type, isGeneric: boolean, depth = 0): boolean {
    const { checker } = this.a;
    const isPromise = (x: ts.Type): boolean => !!checker.getPropertyOfType(checker.getApparentType(x), "then");
    return partsOf(t).some((x) => {
      if (isGeneric && x.flags & ts.TypeFlags.Instantiable ? partsOf(checker.getBaseConstraintOfType(x) ?? x).some(isPromise) || this.isGivenPromise(x) : isOpen(x)) return true;
      return isPromise(x) || (depth < 3 && !!((x as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) && checker.getTypeArguments(x as ts.TypeReference).some((y) => y !== x && this.mayWait(y, isGeneric, depth + 1)));
    });
  }
  /** Whether a call of the function that `t`, a type parameter, is of may give a Promise for it: `shelfOf((id) => mark(id))`. (Of a class, its `new` says so by its type.) */
  private isGivenPromise(t: ts.Type): boolean {
    const d = t.symbol?.declarations?.[0];
    const f = d && ts.isTypeParameterDeclaration(d) ? d.parent : undefined;
    if (!f || !isFnNode(f)) return !f || !ts.isClassLike(f);
    let is = this.givenPromise.get(d!);
    if (is !== undefined) return is;
    this.givenPromise.set(d!, false); // (one that calls itself with it)
    const at = f.typeParameters!.indexOf(d as ts.TypeParameterDeclaration);
    is = !this.a.callsOf(f)?.every((x) => {
      const signature = this.a.checker.getResolvedSignature(x);
      const given = signature && this.a.checker.getTypeArgumentsForResolvedSignature(signature)?.[at];
      return !!given && !this.mayWait(given, true);
    });
    this.givenPromise.set(d!, is);
    return is;
  }
  private readonly givenPromise = new Map<ts.Node, boolean>();
  /** The names that a key may be, by its type: `f` of `flags[f]`, of a `"loans" | "fines"`. Undefined: it may be any. */
  private keysOf(k: ts.Expression): readonly string[] | undefined {
    if (ts.isStringLiteralLike(k)) return [k.text];
    const all = partsOf(this.a.checker.getTypeAtLocation(k));
    return all.length && all.every((t) => t.isStringLiteral() || t.isNumberLiteral()) ? all.map((t) => String((t as ts.LiteralType).value)) : undefined;
  }
  /** Whether a read of `x` runs code of the app. */
  isAccessor(x: ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.BindingElement): boolean {
    const { accessors } = this.written;
    if (!accessors.size || (ts.isPropertyAccessExpression(x) && !accessors.has(x.name.text) && !accessors.has(ANY_NAME))) return false;
    // (Of `const { at = later() } = desk`, the member, not what is there for one that has none.)
    if (ts.isBindingElement(x)) return this.runsOf(x).bodies.some((b) => ts.isAccessor(b.parent));
    // (Of `shelfOf(id).code`, not what the call runs: that is asked of the call.)
    return this.ownOf(x).calls.some((c) => ts.isAccessor(c.f) && c.on === x.expression);
  }
  /** Whether what `d` holds may be another later: one that is set again, or an object. */
  mayChange(d: ts.Node): boolean {
    if (!(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d))) return true;
    return this.a.reassigned(d) || !this.isFixed(this.a.checker.getTypeAtLocation(d));
  }
  /** The functions that a call runs, and what it calls, or has the language or a package call, that is not found (`by`). */
  private runner(x: Called): Runner {
    const hit = this.runners.get(x);
    if (hit) return hit;
    const out = ts.isCallExpression(x) ? this.runnerOf(x) : ts.isNewExpression(x) ? this.makerOf(x) : this.tagOf(x);
    this.runners.set(x, out);
    return out;
  }
  private readonly runners = new Map<Called, Runner>();
  private runnerOf(x: ts.CallExpression): Runner {
    const { a } = this;
    const callee = skipOuter(x.expression);
    const own = isFnNode(callee) ? [] : this.runBy(callee);
    if (this.isDone(x, own)) return { fs: [], by: [], isDone: true };
    if (own) return { fs: own, by: [] };
    if (a.ctxPath(callee) || a.isQueryTerminal(x) || a.components.touches(x) || this.isQuery(x) || this.isRange(callee)) return this.putOver(callee);
    const d = a.checker.getResolvedSignature(x)?.declaration;
    const on = ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
    const name = on && (callee as ts.PropertyAccessExpression).name.text;
    if (this.isBind(callee)) return { fs: [], by: [] };
    const isLanguage = !!on && this.isLibrary(d);
    // (`rows[Symbol.iterator]()` of a list.)
    if (ts.isElementAccessExpression(callee) && !x.arguments.length && this.isLibrary(d)) return { fs: [], by: [] };
    // (`f.call(box)`: what it is given goes by other places. `Object.prototype.hasOwnProperty.call(box, name)` is one of the language.)
    if (isLanguage && (name === "call" || name === "apply") && !this.isLibrary(a.declOf(skipOuter(on)))) return this.runnerBy(x, on, name);
    if (isLanguage && FIRES.has(name!)) return this.handlersOf(on!, name!);
    // (`desk.mark(shelf)`, of a `Desk` that is not followed: one of those that the app writes. Where it writes none, it is a package's.)
    const isGlobal = isLanguage || this.isLibrary(a.declOf(callee));
    const maker = isGlobal ? this.ofDerived(callee) : this.givenToMake(callee);
    const made = maker ?? (on && this.membersAt(callee as ts.PropertyAccessExpression, d));
    if (!made) return { fs: [], by: [x.expression] };
    // (`ids.map(f)`, `each(ids, f)` of a package.)
    const given = [...x.arguments.filter((e) => !isFnNode(skipOuter(e)) && a.checker.getTypeAtLocation(e).getCallSignatures().length > 0)];
    const all = given.map((e) => ({ e, fs: this.runBy(e) }));
    // (`later(shelf, { done: () => { ... } })`, `queue.push(shelf)` of a queue that was made with one: those that do something may do it later.)
    const inside = new Set<FnNode>();
    const isApps = !maker && made.length > 0 && !!d && a.inProject(d); // (their bodies say it)
    if (!isLanguage && !isApps) for (const e of x.arguments) this.givenCode(e, inside);
    const acts = [...new Set([...(maker ?? []), ...inside])].filter((f) => this.acts(f));
    const by = all.flatMap(({ e, fs }) => (fs || this.isLibrary(a.declOf(skipOuter(e))) ? [] : [e]));
    const isHanded = !isLanguage && (acts.length > 0 || by.length > 0);
    const isLate = isHanded || (!isLanguage && this.goesOnIn(a.checker.getTypeAtLocation(x), true));
    return { fs: [...new Set([...made, ...all.flatMap((y) => y.fs ?? []), ...acts])], by, isLate, isHanded };
  }
  /**
   * `label.call(null, 1)`, `label.apply(null, [1])`: it runs `label`, which is known where that has no `this`, and has to do with no object by
   * the call: it is given values that are none, gives one, and throws none. (What an object goes by there is not followed: each parameter has
   * the argument after its own. Nor is a default, `(n: number, s = shelf) => …`, or whose object `label.call(null, 1).at = "b"` changes.)
   */
  private runnerBy(x: ts.CallExpression, on: ts.Expression, how: "call" | "apply"): Runner {
    const [self, ...rest] = x.arguments;
    const list = how === "apply" && rest[0] ? skipOuter(rest[0]) : undefined;
    const isPlain = (e: ts.Expression): boolean => isValue(this.a.checker.getTypeAtLocation(e));
    const given = !list ? rest : ts.isArrayLiteralExpression(list) ? list.elements : undefined;
    const fs = given?.every((e) => !ts.isSpreadElement(e) && isPlain(e)) ? this.runBy(on) : undefined;
    const hasThis = (f: FnNode): boolean => !ts.isArrowFunction(f) && !(self && isPlain(self));
    const hasDefault = (f: FnNode): boolean => paramsOf(f).some((p) => p.initializer || defaultsIn(p.name).length > 0);
    const { checker } = this.a;
    // (Its own type: `const go: (n: number) => void = async (n) => …` is called by one that says nothing of the Promise.)
    const givesValue = (f: FnNode): boolean => ((s) => !!s && isValue(s.getReturnType()))(checker.getSignatureFromDeclaration(f));
    /** It ends when its call does, and with what it returns: it calls nothing of the app's, has no `throw`, and goes over nothing: that may be a generator of the app. */
    const goesOver = (n: ts.Node): boolean => ts.isForOfStatement(n) || ts.isSpreadElement(n) || ts.isArrayBindingPattern(n);
    const isOver = (f: FnNode): boolean => {
      let is = true;
      forEachDirect(f, (n) => void (is &&= !ts.isThrowStatement(n) && !goesOver(n) && !((ts.isCallExpression(n) || ts.isNewExpression(n)) && !isInert(this.a, n))));
      return is;
    };
    return fs?.length && fs.every((f) => !hasThis(f) && !hasDefault(f) && givesValue(f) && isOver(f)) ? { fs, by: [] } : { fs: [], by: [], isOpen: true };
  }
  /**
   * `controller.abort()`, `target.dispatchEvent(event)`: what the app has for an event of that object, `signal.onabort = f`,
   * `Object.assign(signal, { onabort: f })`, `signal.addEventListener("abort", f)`. Only of an object that comes from where this one does
   * (`placesOf`): most calls of `abort` are of a timeout around a `fetch`, and what another signal of the app has is nothing to them.
   */
  private handlersOf(on: ts.Expression, name: string): Runner {
    const own = this.placesOf(on);
    const fs = new Set<Runs>();
    let isOpen = false;
    const field = this.madeField(on);
    for (const { to, f } of (name === "abort" ? this.listeners.aborts : this.listeners.all).flatMap((l) => this.byCall(l))) {
      const other = field && this.madeField(to);
      if ((other && other !== field) || ![...this.placesOf(to)].some((d) => own.has(d))) continue;
      const code = f && this.handlerAt(f);
      for (const g of code?.fs ?? []) fs.add(g);
      isOpen ||= !code || code.isOpen;
    }
    // (Nobody waits for what an `async` one gives.)
    const isLate = [...fs].some((f) => isFnNode(f) && isAsync(f));
    return { fs: [...fs], by: [], ...(isOpen ? { isOpen } : {}), ...(isLate ? { isLate } : {}) };
  }
  /** A handler that a function sets on what it is given, `listen(signal, f)`: what each call gives for the two, together. */
  private byCall(l: Listener, depth = 0): readonly Listener[] {
    const paramAt = (e: Listener["f"]): ts.ParameterDeclaration | undefined => {
      const x = e && !isFnNode(e) ? skipOuter(e) : undefined;
      const d = x && ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
      return d && ts.isParameter(d) && !d.initializer ? d : undefined;
    };
    const [to, f] = [paramAt(l.to), paramAt(l.f)];
    const [tos, fs] = to && f && to.parent === f.parent && depth < 4 ? [this.callsOf(to), this.callsOf(f)] : [];
    if (!tos?.length || !fs) return [l];
    return tos.flatMap(({ x }, i) => (x && fs[i]!.x ? this.byCall({ to: x, f: fs[i]!.x }, depth + 1) : []));
  }
  /** `a`, of `this.a.signal`: a field of a class of the app that keeps the object it was made with. Another field has another. */
  private madeField(e: ts.Expression): ts.Declaration | undefined {
    for (let x = skipOuter(e); ts.isPropertyAccessExpression(x); x = skipOuter(x.expression)) {
      const d = this.a.declOf(x.name);
      if (!d || !ts.isPropertyDeclaration(d)) continue;
      const isSet = this.a.references.of(d).some((r) => writeOf(r) !== undefined || (isWrittenTo(r.parent) && writeOf(r.parent) !== undefined));
      return d.initializer && ts.isNewExpression(skipOuter(d.initializer)) && !isSet ? d : undefined;
    }
    return undefined;
  }
  /** What a handler runs. */
  private handlerAt(e: ts.Expression | FnNode): { fs: ReadonlySet<Runs>; isOpen: boolean } {
    if (isFnNode(e)) return { fs: new Set([e]), isOpen: false };
    if (!this.mayBeCode(e) && !ts.isObjectLiteralExpression(skipOuter(e))) return { fs: new Set(), isOpen: false };
    const x = skipOuter(e);
    const made = this.codeOnce(e);
    // (`signal.onabort = g()`, of a `g` that is given: it has what it makes in it.)
    const code = made.isOpen && ts.isCallExpression(x) ? this.codeOnce(x.expression) : made;
    const fs = new Set<Runs>(code.fs);
    let { isOpen } = code;
    for (const d of code.ds) {
      if (this.isSettler(d)) continue;
      const all = this.handedOver(d as ts.Declaration);
      for (const f of all ?? []) fs.add(f);
      isOpen ||= !all;
    }
    return { fs, isOpen };
  }
  private listened: { all: Listener[]; aborts: Listener[] } | undefined;
  /** Every handler that the app sets on an object, and those for `abort`. */
  private get listeners(): { all: Listener[]; aborts: Listener[] } {
    if (this.listened) return this.listened;
    const out = (this.listened = { all: [] as Listener[], aborts: [] as Listener[] });
    const add = (event: string | undefined, to: ts.Expression, f: Listener["f"]): void => {
      out.all.push({ to, f });
      if (event === undefined || event === "abort") out.aborts.push({ to, f });
    };
    for (const [k, ms] of this.written.members)
      if (/^on[a-z]+$/.test(k))
        for (const m of ms) {
          const to = isWrittenTo(m) ? setTo(m) : ts.isPropertyAssignment(m) ? m.initializer : ts.isShorthandPropertyAssignment(m) ? m.name : this.codeOf(m);
          const by = ts.isObjectLiteralExpression(m.parent) ? outerOf(m.parent).parent : undefined;
          const on = isWrittenTo(m) ? m.expression : by && ts.isCallExpression(by) && memberName(by.expression) === "assign" ? by.arguments[0] : undefined;
          if (on && to !== "value") add(k.slice(2), on, to === "other" ? undefined : to);
        }
    for (const x of this.written.listens) {
      const [event, f] = x.arguments;
      const callee = skipOuter(x.expression);
      if (event && f && isWrittenTo(callee)) add(ts.isStringLiteralLike(event) ? event.text : undefined, callee.expression, f);
    }
    return out;
  }
  /**
   * Where an object comes from, by name: `s`, of `const s = stop.signal`, and `stop`; of a parameter, what each call gives for it, also
   * in an object or a list; of a call, what it is given and what it gives back. (Of a member of an object, the object.)
   */
  private placesOf(e: ts.Expression): ReadonlySet<ts.Node> {
    const out = new Set<ts.Node>();
    const next: ts.Expression[] = [e];
    const seen = new Set<ts.Node>(next);
    const go = (y: ts.Expression | undefined): void => void (y && !seen.has(y) && (seen.add(y), next.push(y)));
    for (const y of next) {
      const x = skipOuter(ts.isSpreadElement(y) ? y.expression : y);
      if (isWrittenTo(x)) go(x.expression);
      else if (x.kind === ts.SyntaxKind.ThisKeyword) out.add(((of) => (of.parent && ts.isClassLike(of.parent) ? of.parent : of))(thisOf(x)));
      else if (ts.isConditionalExpression(x)) go(x.whenTrue), go(x.whenFalse);
      else if (ts.isBinaryExpression(x)) go(x.left), go(x.right);
      else if (ts.isArrayLiteralExpression(x)) x.elements.forEach(go);
      else if (ts.isObjectLiteralExpression(x)) for (const p of x.properties) go(ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : ts.isSpreadAssignment(p) ? p.expression : undefined);
      else if (ts.isCallExpression(x)) {
        x.arguments.forEach(go);
        const f = this.functionOf(x.expression);
        if (f) this.a.returnsOf(f).forEach((r) => r && go(r));
        else if (isWrittenTo(skipOuter(x.expression))) go(x.expression);
      } else if (ts.isIdentifier(x)) {
        const d = ts.isShorthandPropertyAssignment(x.parent) ? this.a.checker.getShorthandAssignmentValueSymbol(x.parent)?.valueDeclaration : this.a.declOf(x);
        const of = d && ownerOf(d);
        if (!d || !of || out.has(d)) continue;
        out.add(d);
        const loop = ts.isVariableDeclaration(of) && ts.isForOfStatement(of.parent.parent) ? of.parent.parent.expression : undefined;
        if (ts.isVariableDeclaration(of)) go(loop ?? of.initializer);
        else if (ts.isParameter(of)) {
          for (const { x: given } of this.callsOf(of) ?? []) go(given);
          // (`all.forEach((s) => ...)`: one of `all`.)
          const by = outerOf(of.parent).parent;
          if (ts.isCallExpression(by) && by.expression !== outerOf(of.parent) && isWrittenTo(skipOuter(by.expression))) go(by.expression);
        }
      }
    }
    return out;
  }
  /** `done`, of `new Promise((done) => ...)`: that is no code of the app. */
  private isSettler(d: ts.Node): boolean {
    const by = ts.isParameter(d) ? outerOf(d.parent).parent : undefined;
    return !!by && ts.isNewExpression(by) && this.isLibrary(this.a.declOf(skipOuter(by.expression)));
  }
  /** `loans.get(id)` of a `Map` by its type: the `get` of each class of the app that is made of one, `class Loans extends Map`. */
  private ofDerived(callee: ts.Expression): readonly FnNode[] {
    const on = ts.isPropertyAccessExpression(callee) && !this.isSuper(callee.expression) ? callee.expression : undefined;
    const all = on ? this.written.derived.flatMap((c) => c.members.filter((m) => nameOf(m.name) === (callee as ts.PropertyAccessExpression).name.text).flatMap((m) => this.codeOf(m) ?? [])) : [];
    if (!on || !all.length) return [];
    const init = ts.isIdentifier(skipOuter(on)) ? this.a.constInit(skipOuter(on) as ts.Identifier) : on;
    const made = init && skipOuter(init);
    if (made && (ts.isNewExpression(made) ? this.isLibrary(this.a.declOf(skipOuter(made.expression))) : isObjectMade(made))) return [];
    const t = this.a.checker.getTypeAtLocation(on);
    return all.filter((f) => this.mayBe(ts.isClassLike(f.parent) ? f.parent : ts.findAncestor(f, ts.isClassLike)!, t));
  }
  /**
   * What the app has in the place of a function of Convex, that a call of one may run too: `insert`, of `own.db.insert(...)`, where some
   * `ctx` or `db` of the app has its own: `{ ...ctx, runMutation: f }`, or `if (k === "insert") return f;` in what a `Proxy` does.
   */
  private putOver(callee: ts.Expression): Runner {
    const on = ts.isPropertyAccessExpression(callee) ? callee : undefined;
    const name = on?.name.text ?? this.a.ctxPath(callee)?.at(-1);
    if (name === undefined) return { fs: [], by: [] };
    const t = on && this.a.checker.getTypeAtLocation(on.expression);
    let by = this.overCtx.get(name);
    if (!by) this.overCtx.set(name, (by = new Map()));
    const hit = by.get(t);
    if (hit) return hit;
    const fs = new Set<Runs>();
    let isOpen = false;
    const add = (e: ts.Expression): void => {
      const code = this.a.ctxPath(e) || !this.mayBeCode(e) ? undefined : this.codeOnce(e);
      for (const f of code?.fs ?? []) fs.add(f);
      isOpen ||= !!code && (code.isOpen || code.ds.size > 0);
    };
    for (const e of this.proxiedAs(name, t)) add(e);
    for (const m of this.written.members.get(name) ?? []) {
      const o = m.parent;
      if (isWrittenTo(m) ? t && !this.isAlike(this.a.checker.getTypeAtLocation(m.expression), t) : ts.isClassLike(o) ? !t || !this.mayBe(o, t) : !ts.isObjectLiteralExpression(o) || (t && !this.mayBe(o, t))) continue;
      const f = this.codeOf(m);
      if (f) fs.add(f);
      else if (ts.isClassLike(o)) isOpen ||= this.mayBeCode(m);
      // (One that is a `ctx` or a `db` but for this, or that is said to be one.)
      else if (!ts.isObjectLiteralExpression(o) || !(o.properties.some(ts.isSpreadAssignment) || (t && this.isAlike(this.a.checker.getTypeAtLocation(outerOf(o)), t)))) continue;
      else if (ts.isPropertyAssignment(m) || ts.isShorthandPropertyAssignment(m)) add(ts.isPropertyAssignment(m) ? m.initializer : m.name);
      else isOpen = true; // (an accessor)
    }
    const out: Runner = { fs: [...fs], by: [], ...(isOpen ? { isOpen } : {}) };
    by.set(t, out);
    return out;
  }
  private readonly overCtx = new Map<string, Map<ts.Type | undefined, Runner>>();
  /** The same of `new Desk(...)`: the constructors of a class of the app, and of those above it, and what one of a package is given. */
  private makerOf(x: ts.NewExpression): Runner {
    const fs: Runs[] = [];
    let c = skipOuter(x.expression);
    for (let i = 0; i < 9; i++) {
      const d = ts.isIdentifier(c) ? this.a.declOf(c) : undefined;
      if (this.isLibrary(d) || (!d && this.isLibrary(this.a.checker.getResolvedSignature(x)?.declaration)) || this.a.importOf(c)?.module === "convex/values") return { fs, by: [] };
      if (!d || !ts.isClassDeclaration(d) || !this.isSeen(d)) return this.isTheirs(c) ? this.givenTheirs(x, x.arguments ?? [], fs) : { fs, by: [], isOpen: true };
      fs.push(...d.members.filter((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body));
      const base = baseOf(d);
      if (!base) return { fs, by: [] };
      // (What a constructor gives to the one above it is asked there: `super(...)`.)
      if (fs.length && this.isTheirs(skipOuter(base))) return { fs, by: [] };
      c = skipOuter(base);
    }
    return { fs, by: [], isOpen: true };
  }
  /** The same of ``lines`...` ``. What a function of the app is given there is not followed: one that goes on may do anything. */
  private tagOf(x: ts.TaggedTemplateExpression): Runner {
    const tag = skipOuter(x.tag);
    const fs = isFnNode(tag) ? [tag] : this.runBy(tag);
    if (fs?.length) return fs.every((f) => this.isOverWith(f)) ? { fs, by: [] } : { fs, by: [], isOpen: true };
    if (this.isLibrary(this.a.checker.getResolvedSignature(x)?.declaration)) return { fs: [], by: [] };
    return this.isTheirs(tag) ? this.givenTheirs(x, ts.isTemplateExpression(x.template) ? x.template.templateSpans.map((y) => y.expression) : [], []) : { fs: [], by: [], isOpen: true };
  }
  /** What a package exports, or has in that. */
  private isTheirs(e: ts.Expression): boolean {
    const d = this.a.declOf(ts.isPropertyAccessExpression(e) ? e.name : e);
    return this.isImported(e) && !(d && this.isSeen(d));
  }
  /** A package's: it runs what it is given, and goes on where that does something, or by the type of what it gives. */
  private givenTheirs(x: Called, given: readonly ts.Expression[], own: readonly Runs[]): Runner {
    const inside = new Set<FnNode>();
    for (const e of given) this.givenCode(e, inside);
    const acts = [...inside].filter((f) => this.acts(f));
    const by = given.filter((e) => !isFnNode(skipOuter(e)) && this.a.checker.getTypeAtLocation(e).getCallSignatures().length > 0 && !this.runBy(e));
    return { fs: [...own, ...acts], by, isHanded: acts.length > 0 || by.length > 0, isLate: acts.length > 0 || by.length > 0 || this.goesOnIn(this.a.checker.getTypeAtLocation(x), true) };
  }
  /**
   * Whether `x` calls a function of a package, that runs `own` where its code is seen, and that is done with what it is given once it
   * gave its result: it is given no function, no Promise and no ctx, was made with none, the type of the result says what it is,
   * which is no Promise, and its code, where that is seen, starts nothing that goes on. (One that goes on in secret, and changes what it was given, is not looked for: docs/migrate-from-convex.md.)
   */
  private isDone(x: ts.CallExpression, own: readonly FnNode[] | undefined): boolean {
    const { a } = this;
    const callee = skipOuter(x.expression);
    const d = a.checker.getResolvedSignature(x)?.declaration;
    const isTheirs = (n: ts.Node | undefined): boolean => !!n && !a.inProject(n) && !this.isLibrary(n);
    if (own ? !own.length || !own.every((f) => isTheirs(f) && !f.asteriskToken) : !isTheirs(d)) return false;
    if (this.goesOnIn(a.checker.getTypeAtLocation(x), true) || a.ctxPath(callee) || this.isQuery(x) || x.arguments.some((e) => this.hasCode(e))) return false;
    if (own) return own.every((f) => this.isOverWith(f));
    const made = this.givenToMake(callee);
    if (made || !ts.isPropertyAccessExpression(callee)) return made?.length === 0;
    const on = a.checker.getTypeAtLocation(callee.expression);
    return !this.isKeyed(on) && this.writtenAs(callee.name.text, on, false)?.length === 0 && !this.castAs(callee.name.text).length;
  }
  /**
   * Whether nothing goes on once `f` gave its result, by its code and by that of what it calls. Of a call in it that is not found
   * (`PADS.get(kind)!(name)`), the type of what it gives says so.
   */
  private isOverWith(f: FnNode): boolean {
    const hit = this.overWith.get(f);
    if (hit !== undefined) return hit;
    this.overWith.set(f, false); // (one that is asked again on the way is not known to be)
    const seen = new Set<ts.Node>(f.body ? [f.body] : []);
    const goesOn = (n: ts.Node): boolean => {
      if (ts.isTypeNode(n)) return false;
      if (ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && !!n.awaitModifier)) return true;
      if (isCalled(n)) {
        const callee = skipOuter(ts.isTaggedTemplateExpression(n) ? n.tag : n.expression);
        const name = memberName(callee) ?? (ts.isIdentifier(callee) ? callee.text : "");
        const isLanguage = this.isLibrary(this.a.checker.getResolvedSignature(n)?.declaration);
        if (LATER.has(name) || this.goesOnIn(this.a.checker.getTypeAtLocation(n), !isLanguage && !this.runBy(callee))) return true;
        if (!ts.isCallExpression(n) && !isLanguage) for (const g of this.runner(n).fs) if (g.body) seen.add(g.body);
      }
      return !!ts.forEachChild(n, goesOn);
    };
    let is = true;
    for (const b of seen) {
      // (The same.)
      if (this.reading.has(b)) return this.overWith.delete(f), false;
      if (!(is = !goesOn(b))) break;
      for (const y of this.ownOf(b).runs) seen.add(y);
    }
    this.overWith.set(f, is);
    return is;
  }
  private readonly overWith = new Map<FnNode, boolean>();
  /** Whether a type has a Promise, or something that is run step by step; `isResult`: or does not say what it is. */
  private goesOnIn(t: ts.Type, isResult = false, depth = 0): boolean {
    // (The types of a package name each other, each of them many times.)
    const known = (this.goingOn[(isResult ? 4 : 0) + depth] ??= new Map<ts.Type, boolean>());
    const hit = known.get(t);
    if (hit !== undefined) return hit;
    const is = this.hasOneThatGoesOn(t, isResult, depth);
    known.set(t, is);
    return is;
  }
  private readonly goingOn: Array<Map<ts.Type, boolean>> = [];
  private hasOneThatGoesOn(t: ts.Type, isResult: boolean, depth: number): boolean {
    const { checker } = this.a;
    return partsOf(t).some((x) => {
      if (isOpen(x) || x.flags & ts.TypeFlags.Instantiable) return isResult;
      if (isValue(x)) return false;
      if (["then", "next"].some((k) => checker.getPropertyOfType(checker.getApparentType(x), k))) return true;
      if (depth > 2) return false;
      // (`any[]` says no more than `any`.)
      const isList = checker.isArrayType(x) || checker.isTupleType(x);
      const items = (x as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference && this.isOfLibrary(x) ? checker.getTypeArguments(x as ts.TypeReference).filter((y) => y !== x) : [];
      return items.some((y) => this.goesOnIn(y, isResult && isList, depth + 1)) || (!this.isOfLibrary(x) && x.getProperties().some((p) => this.goesOnIn(checker.getTypeOfSymbol(p), false, depth + 1)));
    });
  }
  /** Whether what a call is given may have a function, a Promise or a ctx in it: by its type, by what makes it, and by what is given for a parameter. */
  private hasCode(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (depth > 6 || this.a.ctxPath(x) || this.mayRun(x) || this.goesOnIn(this.a.checker.getTypeAtLocation(x))) return true;
    return this.givenAs(x).some((y) => !y || this.hasCode(y, depth + 1));
  }
  /** The functions of the app that are found in what a call is given, there too. */
  private givenCode(e: ts.Expression, out: Set<FnNode>, depth = 0): void {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (this.a.ctxPath(x)) return;
    for (const f of this.functionsIn(x).fs) out.add(f);
    if (depth < 6) for (const y of this.givenAs(x)) if (y) this.givenCode(y, out, depth + 1);
  }
  /** What the calls of a function give for its parameter `e`, where the type of that says nothing: `x` of `const sized = (x: unknown) => sizeOf(x)`. */
  private givenAs(e: ts.Expression): ReadonlyArray<ts.Expression | undefined> {
    let root = e;
    while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = skipOuter(root.expression);
    const d = ts.isIdentifier(root) ? this.a.declOf(root) : undefined;
    if (!d || !ts.isParameter(d) || !isFnNode(d.parent) || this.codeIn(this.a.checker.getTypeAtLocation(e)) !== "unknown") return [];
    const i = paramsOf(d.parent).indexOf(d);
    return (this.a.refsTo(d.parent) ?? []).flatMap((r) => {
      const at = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      const given = ts.isCallExpression(at.parent) && at.parent.expression === at ? at.parent.arguments : undefined;
      return !given ? [] : given.slice(0, i + 1).some(ts.isSpreadElement) ? [undefined] : given[i] ? [given[i]] : [];
    });
  }
  /**
   * Whether a function does something: `(row) => row.n` only gives what it reads. By what it changes that is not its own, with what
   * it calls (`() => names.push("b")`), and by how it is written, for what it may do elsewhere: `() => { send(shelf.at); }`.
   */
  private acts(f: FnNode): boolean {
    const hit = this.acting.get(f);
    if (hit !== undefined) return hit;
    this.acting.set(f, true); // (one that is asked again on the way may)
    const is = this.isWrittenToAct(f) || (!!f.body && [...this.of(f.body).changes.keys()].some((d) => typeof d === "string" || !this.isOf(d, f)));
    this.acting.set(f, is);
    return is;
  }
  private readonly acting = new Map<FnNode, boolean>();
  private isWrittenToAct(f: FnNode): boolean {
    const does = (n: ts.Node): boolean => {
      if (ts.isExpressionStatement(n) || ts.isVoidExpression(n) || ts.isDeleteExpression(n)) return true;
      if (ts.isBinaryExpression(n) && writeOf(skipOuter(n.left)) !== undefined) return true;
      if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) return true;
      if (n === f.body && ts.isCallExpression(n) && (this.goesOnIn(this.a.checker.getTypeAtLocation(n)) || !!(this.a.checker.getTypeAtLocation(n).flags & ts.TypeFlags.Void))) return true;
      return !!ts.forEachChild(n, does);
    };
    return !!f.body && does(f.body);
  }
  /**
   * What a package was given to make `e`, which it exports or gave: of `const ask = createClient({ load })`, `load`. Undefined: `e` is not
   * known to be a package's.
   */
  private givenToMake(e: ts.Expression, depth = 0): readonly FnNode[] | undefined {
    const x = skipOuter(e);
    if (depth > 8) return undefined;
    if (this.isSuper(x)) {
      let c: ts.Node = x;
      while (!ts.isClassLike(c) && !ts.isSourceFile(c)) c = c.parent;
      const of = ts.isClassLike(c) ? c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0] : undefined;
      return of && this.givenToMake(of.expression, depth + 1);
    }
    if (ts.isPropertyAccessExpression(x)) return this.a.mayBeOwn(x) ? undefined : this.givenToMake(x.expression, depth + 1);
    if (ts.isIdentifier(x)) {
      const init = this.a.constInit(x);
      if (init) return this.givenToMake(init, depth + 1);
      const d = this.a.declOf(x);
      return this.isImported(x) && !(d && this.a.inProject(d)) ? [] : undefined;
    }
    if (ts.isAwaitExpression(x)) return this.givenToMake(x.expression, depth + 1);
    if (!ts.isCallExpression(x) && !ts.isNewExpression(x)) return undefined;
    const by = this.givenToMake(x.expression, depth + 1);
    return by && [...by, ...(x.arguments ?? []).flatMap((y) => [...this.functionsIn(ts.isSpreadElement(y) ? y.expression : y).fs])];
  }
  /**
   * What `o.name(...)` may run, by the functions that the app writes under that name in what may be one. None: a package has it, or the
   * language. Undefined: one of them is not found, or it may be there under a name that is worked out.
   */
  private membersAt(x: ts.PropertyAccessExpression, by: ts.Node | undefined): readonly FnNode[] | undefined {
    const t = this.a.checker.getTypeAtLocation(x.expression);
    const d = this.a.declOf(x.name);
    const isAny = !!(t.flags & ts.TypeFlags.Any);
    if (!(d ? ts.isTypeElement(d) || ts.isClassElement(d) || ts.isObjectLiteralElement(d) : isAny)) return undefined;
    // (What each call gives is asked first, but for what is Convex's or a package's: `{ runQuery: QueryCtx["runQuery"] }`.)
    if (this.givenFor(x) && (!by || this.a.inProject(by))) return undefined;
    if (this.isKeyed(by && !this.a.inProject(by) ? t : undefined)) return undefined;
    const own = this.writtenAs(x.name.text, t, false, undefined, (e) => !!this.a.ctxPath(e));
    const isTheirs = !!d && !this.a.inProject(d) && !this.isLibrary(d) && !QUERY_TERMINALS.has(x.name.text);
    const all = own && isTheirs ? [...new Set([...own, ...this.castAs(x.name.text)])] : own;
    // (An `any` that has none of the app may be its own by a way that is not seen: only what Convex or a package says is theirs, or goes by a name of Convex's query.)
    return all?.length || QUERY_TERMINALS.has(x.name.text) || (d && !this.a.inProject(d)) || (by && !this.a.inProject(by)) ? all : undefined;
  }
  /**
   * What the app writes as the member `name` of anything. One of them may stand where a package's type is said, whatever its own type:
   * `mine as unknown as Type`, `cards.book = mine` of an `any`, `Object.assign(cards, { book: mine })`.
   */
  private castAs(name: string): FnNode[] {
    return (this.written.members.get(name) ?? []).flatMap((m) => this.codeOf(m) ?? []);
  }
  /** `f`, `ns.f`, `tools.list.f`: of what a package exports. */
  private isImported(e: ts.Expression): boolean {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x)) x = skipOuter(x.expression);
    const own = ts.isIdentifier(x) ? this.a.symbolOf(x)?.declarations?.[0] : undefined;
    return !!own && (ts.isImportSpecifier(own) || ts.isImportClause(own) || ts.isNamespaceImport(own));
  }
  /** The parameter that `e`, which is called, is of: `count`, `given.count`, `go` of `const { go } = given;`. */
  private givenFor(e: ts.Expression, depth = 0): ts.Declaration | undefined {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) x = skipOuter(x.expression);
    const d = ts.isIdentifier(x) && !this.a.ctxPath(x) ? this.a.declOf(x) : undefined;
    const of = d && ownerOf(d);
    if (!of || ts.isParameter(of)) return d;
    return depth < 8 && ts.isVariableDeclaration(of) && of.initializer && !this.a.reassigned(of) ? this.givenFor(of.initializer, depth + 1) : undefined;
  }
  /**
   * The parameters, of a function that `n` is in, that `n` calls, or a function that it calls, where what they run is not known
   * there: `count()`, `given.count()`. (races.ts asks what each call gives for them.)
   */
  calledIn(n: ts.Node): ReadonlySet<ts.Node> {
    const hit = this.callees.get(n);
    if (hit) return hit;
    // (In a circle of functions, each of them has what the others call: all of them again, until none has more.)
    const found = new Map<ts.Node, Set<ts.Node>>();
    for (let more = true; more; ) {
      const round = { found, seen: new Set<ts.Node>(), open: new Set<ts.Node>(), isCircle: false, grew: false };
      this.calledFrom(n, round);
      more = round.isCircle && round.grew;
    }
    for (const [x, calls] of found) this.callees.set(x, calls);
    return found.get(n)!;
  }
  private calledFrom(n: ts.Node, round: { found: Map<ts.Node, Set<ts.Node>>; seen: Set<ts.Node>; open: Set<ts.Node>; isCircle: boolean; grew: boolean }): ReadonlySet<ts.Node> {
    const whole = this.callees.get(n);
    if (whole) return whole;
    const out = round.found.get(n) ?? new Set<ts.Node>();
    round.found.set(n, out);
    if (round.open.has(n)) round.isCircle = true;
    if (round.seen.has(n)) return out;
    round.seen.add(n);
    round.open.add(n);
    const { size } = out;
    const add = (e: ts.Expression): void => {
      const d = this.givenFor(e);
      const x = skipOuter(e);
      for (const y of d ? [d] : ts.isObjectLiteralExpression(x) || ts.isArrayLiteralExpression(x) ? this.functionsIn(x).ds : []) if (!this.isIn(y, n)) out.add(y);
    };
    const visit = (x: ts.Node): void => {
      if (ts.isTypeNode(x) || this.isOver(x, n)) return;
      if (isCalled(x)) {
        const { fs, by } = this.runner(x);
        by.forEach(add);
        if (!ts.isTaggedTemplateExpression(x)) for (const f of fs) if (f.body) for (const d of this.calledFrom(f.body, round)) {
            if (this.isOf(d, f)) for (const e of this.argsOf({ f, x }, ownerOf(d))) e && ts.isExpression(e) && add(e);
            else if (!this.isIn(d, n)) out.add(d); // (of a function around `f`: `read`, of `shelfOf((id) => load(id)).get(id)`)
          }
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
    round.open.delete(n);
    if (out.size > size) round.grew = true;
    return out;
  }
  private readonly callees = new Map<ts.Node, Set<ts.Node>>();
  /** Whether there may be code in what `e` gives: a function, an accessor. By its type, or where that says nothing, by what makes it. */
  private mayRun(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    if (depth > 8 || isFnNode(x)) return true;
    const has = this.codeIn(this.a.checker.getTypeAtLocation(x));
    if (has !== "unknown") return has;
    const to = (y: ts.Expression): boolean => this.mayRun(y, depth + 1);
    if (ts.isAwaitExpression(x) || ts.isSpreadElement(x)) return to(x.expression);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) || to(x.whenFalse);
    if (ts.isBinaryExpression(x)) return to(x.left) || to(x.right);
    if (ts.isArrayLiteralExpression(x)) return x.elements.some(to);
    if (ts.isObjectLiteralExpression(x)) return x.properties.some((p) => (ts.isPropertyAssignment(p) ? to(p.initializer) : ts.isSpreadAssignment(p) ? to(p.expression) : !ts.isShorthandPropertyAssignment(p) || to(p.name)));
    // (What a name has is asked where that gets it: it is among those that the value comes from.)
    if (ts.isIdentifier(x)) {
      const init = this.a.constInit(x);
      const d = init ? undefined : this.a.declOf(x);
      return init ? to(init) : !!d && ts.isVariableDeclaration(d);
    }
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return to(x.expression);
    if (!ts.isCallExpression(x)) return true;
    if (this.a.isSyncCtxCall(x) || this.a.isQueryTerminal(x) || this.isQuery(x)) return false;
    const fs = this.targets(x.expression);
    if (fs) return fs.some((f) => !!f.asteriskToken || this.a.returnsOf(f).some((r) => !!r && to(r)));
    if (!this.isLibrary(this.a.checker.getResolvedSignature(x)?.declaration)) return true;
    const callee = skipOuter(x.expression);
    return (ts.isPropertyAccessExpression(callee) && to(callee.expression)) || x.arguments.some((y) => {
      const f = this.callback(y);
      return f ? this.a.returnsOf(f).some((r) => !!r && to(r)) : to(y);
    });
  }
  /** The same of a type: whether it says so, says that there is none, or says nothing (`any`, `Record<string, unknown>`). */
  private codeIn(t: ts.Type, seen = new Set<ts.Type>()): boolean | "unknown" {
    const { checker } = this.a;
    if (isValue(t) || t.getProperty("_creationTime") || seen.has(t)) return false;
    if (isOpen(t) || t.flags & (ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) return "unknown";
    seen.add(t);
    const all = (ts: readonly ts.Type[]): boolean | "unknown" => {
      const is = ts.map((x) => this.codeIn(x, seen));
      return is.includes(true) || (is.includes("unknown") && "unknown");
    };
    if (t.isUnionOrIntersection()) return all(t.types);
    if (t.getCallSignatures().length || t.getConstructSignatures().length || seen.size > 200) return true;
    if (checker.isArrayType(t) || checker.isTupleType(t) || this.isOfLibrary(t)) return all((t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(t as ts.TypeReference).filter((x) => x !== t) : []);
    const members = t.getProperties();
    if (members.some((p) => p.declarations?.some((d) => ts.isAccessor(d) || ts.isMethodDeclaration(d)))) return true;
    return all([...members.map((p) => checker.getTypeOfSymbol(p)), ...checker.getIndexInfosOfType(t).map((i) => i.type)]);
  }
  /** What is being outlined, by how far down it is, and the least of these that the last one came to again. */
  private readonly above = new Map<ts.Node, number>();
  private depth = 0;
  private low = Infinity;
  /** What of `e`, that a call gives for the parameter `d`, the function may change (parts.ts). */
  partsOf(e: ts.Expression, d: ts.Node): ts.Expression[] {
    return ts.isParameter(d) && ts.isObjectLiteralExpression(skipOuter(e)) ? this.changedParts.given(e, this.changedParts.of(d)) : [e];
  }
  private readonly changedParts: ChangedParts;
  /** Whether `d` is a variable of `f`: each run of it has its own. */
  isOf(d: ts.Node, f: ts.Node): boolean {
    return this.isIn(d, f) && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d));
  }
  /** Whether `d` is a variable of `f` that no function in it names: it is gone with the run. */
  isLeftIn(d: ts.Node, f: ts.Node): boolean {
    if (!this.isIn(d, f) || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d)) || !ts.isIdentifier(d.name)) return false;
    let is = this.alone.get(d);
    if (is === undefined) this.alone.set(d, (is = this.fnAround(d) === f && this.a.refsOf(d).every((r) => this.fnAround(r) === f)));
    return is;
  }
  private readonly alone = new Map<ts.Node, boolean>();
  /**
   * The functions that one of `seen` was made in, and is called from outside of: `hit` of `const { hit } = makeHits(LOG)`,
   * `h.hit`, `all.get(id).hit`. What such a function names of the parameters of the one that made it (`at`), or of its
   * `this`, was given by a call that is not known here: a call of the maker in `seen` may be another.
   */
  private leftBy(n: ts.Node, seen: ReadonlySet<ts.Node>): ReadonlySet<ts.Node> {
    const out = new Set<ts.Node>();
    for (const in_ of seen)
      for (const { f } of this.ownOf(in_).calls) {
        for (let by = f.parent; !ts.isSourceFile(by) && !this.isIn(n, by) && !this.isIn(in_, by); by = by.parent) if (ts.isFunctionLike(by) && !out.has(by) && !this.isHandedTo(f, in_)) out.add(by);
      }
    return out;
  }
  /**
   * What is changed of `d`, a parameter of a function that `n` is not in, is changed of what the calls of that function give
   * it (`const load = userLoader(ctx, reads)`), when all of them are seen, and give it what is at module level or of a
   * function that `n` is in. Else it may be anything. `d` stays too: the other functions made with this one have it.
   */
  private toMaker(n: ts.Node, d: ts.Node, how: string, changes: Map<Held, string>): void {
    const to = new Map<Held, string>();
    const done = new Set<ts.Node>();
    const up = (x: ts.Node, as: string): boolean => {
      const v = ownerOf(x);
      const f = ts.isParameter(v) ? v.parent : undefined;
      const calls = f && x === v && !done.has(x) && isFnNode(f) ? this.a.callsOf(f) : null;
      done.add(x);
      return !!f && !!calls?.length && calls.every((y) => {
        const given = this.targets(y.expression)?.includes(f as FnNode) ? this.argsOf({ f: f as FnNode, x: y }, v as ts.ParameterDeclaration) : [];
        return given.length > 0 && given.every((e) => {
          const of = new Map<Held, string>();
          if (e && ts.isExpression(e)) this.changed(e, as, of, e, true);
          return of.size > 0 && [...of].every(([z, by]) => {
            if (typeof z === "string") return false;
            const g = this.fnAround(z);
            if (g && !this.isIn(n, g)) return up(z, by);
            change(to, z, by);
            return true;
          });
        });
      });
    };
    const isKnown = up(d, how);
    changes.delete(d as Held);
    if (!isKnown) changes.set("any", "");
    for (const [z, by] of to) change(changes, z, by);
    change(changes, d as Held, how);
  }
  /** The function that has the parameter, the variable or the `this`. */
  private fnAround(d: ts.Node): ts.Node | undefined {
    let f = isRuns(d) ? d : d.parent;
    while (!ts.isSourceFile(f) && !ts.isFunctionLike(f) && !ts.isClassLike(f)) f = f.parent;
    return ts.isSourceFile(f) ? undefined : f;
  }
  /** `each(rows, (row) => at.push(row))`: written in the call of the function that `body` is of, which calls it while the call runs. */
  private isHandedTo(f: ts.Node, body: ts.Node): boolean {
    const x = outerOf(f as ts.Expression);
    return ts.isCallExpression(x.parent) && x.parent.expression !== x && !!this.targets(x.parent.expression)?.some((g) => g.body === body);
  }
  /** What is changed of a parameter of a function in `seen` is changed of what its calls there give it. */
  private given(n: ts.Node, all: Touches, seen: ReadonlySet<ts.Node>): void {
    const { changes } = all;
    const next = [...changes];
    const done = new Map<Held, string>();
    const callsOf = new Map<ts.Node, Array<{ in_: ts.Node; c: Call }>>();
    if (next.length) for (const in_ of seen) for (const c of this.ownOf(in_).calls) callsOf.get(c.f)?.push({ in_, c }) ?? callsOf.set(c.f, [{ in_, c }]);
    for (const [d, how] of next) {
      const f = typeof d === "string" ? undefined : ts.isParameter(d) ? d.parent : d;
      const body = f && isRuns(f) ? f.body : undefined;
      if (!f || !body || body === n || !seen.has(body)) continue;
      if (!this.isIn(n, f)) changes.delete(d);
      if (done.get(d) === how || done.get(d) === "") continue; // (told already, of what another call of `f` gives)
      done.set(d, how);
      const to = new Map<Held, string>();
      const calls = callsOf.get(f) ?? [];
      if (!calls.length) to.set("any", "");
      for (const { in_, c } of calls)
        for (const e of this.argsOf(c, d)) {
          if (!e) to.set("any", "");
          else if (ts.isExpression(e)) this.changed(e, how, to, in_, true);
          else change(to, e, "");
        }
      if (to.has("any")) all.unknown ??= typeof d === "string" ? undefined : d;
      for (const [y, as] of to) {
        change(changes, y, as);
        next.push([y, as]);
      }
    }
  }
  /** What the call gives `f` for its parameter `d`, or for its `this` (undefined: not known). */
  private argsOf({ f, x, on: of, value }: Call, d: Held): Array<ts.Expression | ts.Declaration | undefined> {
    if (of) return d === (f as ts.Node) ? [of] : [value];
    if (!x) return [];
    const callee = skipOuter(x.expression);
    const args = [...(x.arguments ?? [])];
    const on = ts.isPropertyAccessExpression(callee) ? [callee.expression] : [];
    if (d === (f as ts.Node)) return ts.isNewExpression(x) ? [] : callee.kind === ts.SyntaxKind.SuperKeyword || on[0]?.kind === ts.SyntaxKind.SuperKeyword ? [undefined] : on;
    if (callee !== f && !ts.isNewExpression(x) && !this.targets(callee)?.includes(f as FnNode)) {
      // (A callback: what the array, or the function of a package, has.)
      if (this.functionOf(callee)) return [undefined];
      const given = [...on, ...args.filter((e) => !isFnNode(skipOuter(e)) && !this.callbacks(e)?.includes(f as FnNode))];
      // (Of one of the app, which has it for a parameter of its own: any of these, or what is not seen.)
      return this.a.mayBeOwn(callee) ? [undefined, ...given] : given;
    }
    const i = paramsOf(f).indexOf(d as ts.ParameterDeclaration);
    const spread = args.findIndex((e) => ts.isSpreadElement(e));
    const p = paramsOf(f)[i];
    if (!p) return [undefined];
    const all = spread >= 0 && spread <= i ? args.slice(spread) : p.dotDotDotToken ? args.slice(i) : args.slice(i, i + 1);
    return [...all, ...(p.initializer ? [p.initializer] : []), ...defaultsIn(p.name)];
  }
  /**
   * Whether `x` may change one of the objects that `n` reads, by any name: in two functions that call each other one object goes by
   * a parameter of each. Each is followed to what the calls give for it, up to where it was made. Where that is not seen, or where
   * the app has put it on a ctx, what counts is which member is read and changed, and of what type (points.ts). A name that is given
   * another value changes no object: that is seen only by who reads the same name, which `clash` asks.
   */
  meet(n: ts.Node, x: ts.Node): boolean {
    const seen = this.outside(n).sees;
    const changed = [...this.outside(x).changes].flatMap(([d, how]) => (isBinding(how) ? [] : [d]));
    if (!seen.size || !changed.length) return false;
    if (seen.has("any") || changed.some((d) => typeof d === "string")) return true;
    const [of, to] = [this.makers(seen), this.makers(changed)];
    if ([...to].some((d) => typeof d !== "string" && of.has(d))) return true;
    if (![of, to].some((z) => z.has("any") || z.has("ctx"))) return false;
    const [reads, changes] = [this.readsAt(n), this.changesAt(x)];
    return !reads || !changes || changes.some((c) => reads.some((r) => isOnePoint(r, c, this.types)));
  }
  private readonly types: Parameters<typeof isOnePoint>[2];
  /** All the code that `n` runs. */
  private allRunBy(n: ts.Node): ReadonlySet<ts.Node> {
    const all = new Set<ts.Node>([n]);
    for (const x of all) for (const y of this.ownOf(x).runs) all.add(y);
    return all;
  }
  /** Of what `n` changes a member, and which; undefined: not all is said. */
  private changesAt(n: ts.Node): readonly Point[] | undefined {
    const hit = this.changing.get(n);
    if (hit !== undefined) return hit ?? undefined;
    const to = new Map<string, Point>();
    const isSaid = [...this.allRunBy(n)].every((b) => (this.ownOf(b).at ?? []).every(({ of, name }) => {
      const x = skipOuter(of);
      const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
      return this.isOwn(of, b) || (!!d && this.isAlone(d)) || addPoint(to, this.a.checker.getApparentType(this.a.checker.getTypeAtLocation(of)), name === ANY_NAME ? undefined : name, this.types);
    }));
    this.changing.set(n, isSaid ? [...to.values()] : null);
    return isSaid ? [...to.values()] : undefined;
  }
  private readonly changing = new Map<ts.Node, readonly Point[] | null>();
  /** Of what `n` reads a member, and which; undefined: not all is said. */
  private readsAt(n: ts.Node): readonly Point[] | undefined {
    const hit = this.reads.get(n);
    if (hit !== undefined) return hit ?? undefined;
    const to = new Map<string, Point>();
    const isSaid = [...this.allRunBy(n)].every((b) => !this.ownOf(b).unknown && this.addReads(b, to));
    this.reads.set(n, isSaid ? [...to.values()] : null);
    return isSaid ? [...to.values()] : undefined;
  }
  private readonly reads = new Map<ts.Node, readonly Point[] | null>();
  private addReads(b: ts.Node, to: Map<string, Point>): boolean {
    const { a } = this;
    const { checker } = a;
    const add = (e: ts.Expression | undefined, name: string | undefined, t = checker.getTypeAtLocation(e!)): boolean => {
      const path = e && a.ctxPath(e);
      if (path && (path.length < 2 || OF_CONVEX.has(path[1]!))) return name !== undefined;
      return isValue(t) || (!!e && this.isOwn(e, b, true)) || addPoint(to, checker.getApparentType(t), name === ANY_NAME ? undefined : name, this.types);
    };
    /** Made a text or a number: a list has each of its own made one too, `${[[1], [2]]}`. */
    const whole = (e: ts.Expression): boolean => add(e, undefined) && !this.hasObjects(e);
    /** Given to what is not seen: it may read all that is in it. Of the language's own, what a list or a `Set` does with it is known. */
    const given = (x: Made): boolean => {
      const callee = skipOuter(x.expression);
      if (this.targets(x.expression)?.every((f) => a.inProject(f)) || this.memoOf(x)) return true;
      const of = ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
      const isTheirs = this.isLibrary(checker.getResolvedSignature(x)?.declaration);
      if (of && isTheirs && this.looksInside(x, of)) return false;
      const isKept = isTheirs && ((!!of && !ts.isNewExpression(x) && this.isOfLibrary(checker.getApparentType(checker.getTypeAtLocation(of))) && !(ts.isIdentifier(of) && this.isLibrary(a.declOf(of)))) || (ts.isCallExpression(x) && !!a.promiseStatic(x)));
      return (x.arguments ?? []).every((e) => {
        const y = ts.isSpreadElement(e) ? e.expression : e;
        const t = checker.getTypeAtLocation(y);
        return isFnNode(skipOuter(y)) || isValue(t) || (isTheirs && t.getCallSignatures().length > 0) || this.isOwn(y, b, true) || (isKept && partsOf(t).every((p) => isValue(p) || !isOpen(p)) && partsOf(t).every((p) => !this.isOfLibrary(p) || add(y, undefined, p)));
      });
    };
    const visit = (x: ts.Node): boolean => {
      if (ts.isTypeNode(x) || ts.isInterfaceDeclaration(x) || ts.isTypeAliasDeclaration(x)) return true;
      const isSaid =
        ts.isPropertyAccessExpression(x) ? add(x.expression, x.name.text)
        : ts.isElementAccessExpression(x) ? add(x.expression, this.isByNumber(x) ? undefined : memberOf(x)) && whole(x.argumentExpression)
        : ts.isBindingElement(x) ? add(this.patternOf(x), ts.isArrayBindingPattern(x.parent) || x.dotDotDotToken ? undefined : nameOf(x.propertyName ?? (x.name as ts.Identifier)), checker.getTypeAtLocation(x.parent))
        : ts.isSpreadElement(x) || ts.isSpreadAssignment(x) || ts.isForOfStatement(x) || ts.isForInStatement(x) ? add(x.expression, undefined)
        : ts.isBinaryExpression(x) ? (AS_IT_IS.has(x.operatorToken.kind) ? !isPattern(x.left) : (x.operatorToken.kind === ts.SyntaxKind.InKeyword ? add(x.right, undefined) : whole(x.left) && whole(x.right)))
        // (Made a text or a number, it is read whole: `${tone.ends}`, `+tone.ends`, `{ [tone.ends]: 1 }`.)
        : ts.isTemplateSpan(x) || ts.isComputedPropertyName(x) ? whole(x.expression)
        : ts.isYieldExpression(x) && !!x.asteriskToken ? add(x.expression!, undefined)
        : ts.isPrefixUnaryExpression(x) ? x.operator === ts.SyntaxKind.ExclamationToken || whole(x.operand)
        : ts.isAwaitExpression(x) ? !this.written.members.has("then") || add(x.expression, "then")
        : ts.isAsExpression(x) || ts.isTypeAssertionExpression(x) ? !this.isHidden(x)
        : ts.isCallExpression(x) || ts.isNewExpression(x) ? given(x)
        : !ts.isTaggedTemplateExpression(x);
      return isSaid && !ts.forEachChild(x, (y) => !visit(y));
    };
    return visit(b);
  }
  /** Whether a cast says of an object that it is a text or a number: `tone.ends as unknown as string`, of which nothing after it says what it reads. */
  private isHidden(x: ts.AsExpression | ts.TypeAssertion): boolean {
    const { checker } = this.a;
    const [t, u] = [checker.getTypeAtLocation(x), checker.getTypeAtLocation(skipOuter(x))];
    if (isValue(u) || isOpen(u)) return false;
    // (`said(tone.ends as any)`, of a `said(t: string)`: what is asked for there is no object.)
    const to = isOpen(t) ? checker.getContextualType(outerOf(x) as ts.Expression) : undefined;
    return isOpen(t) ? !to || isOpen(to) || partsOf(to).some(isValue) : isValue(t) && !checker.isTypeAssignableTo(t, u);
  }
  /** Whether the call `on.name(…)` of the language reads what is in the elements of `on`, which are objects: `[tone.ends].join()`, `lists.flat()`, `lists.map(String)`. */
  private looksInside(x: Made, on: ts.Expression): boolean {
    if (!this.hasObjects(on)) return false;
    const name = memberName(skipOuter(x.expression)) ?? "";
    const args = x.arguments ?? [];
    return !(LEAVES_INSIDE.has(name) || (["sort", "toSorted"].includes(name) && args.length > 0)) || args.some((e) => ((y) => ts.isIdentifier(y) && y.text !== "Boolean" && y.text !== "undefined" && this.isLibrary(this.a.declOf(y)))(skipOuter(e)));
  }
  /** Whether the elements of `on` may be objects. */
  private hasObjects(on: ts.Expression): boolean {
    const { checker } = this.a;
    const inside = partsOf(checker.getApparentType(checker.getTypeAtLocation(on))).flatMap((t) => ((t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(t as ts.TypeReference) : []));
    return !inside.every((t) => partsOf(t).every(isValue));
  }
  /** What a pattern takes apart, where that is written: `const { end } = tone`. */
  private patternOf(x: ts.BindingElement): ts.Expression | undefined {
    const v = ownerOf(x);
    return ts.isVariableDeclaration(v) && v.name === x.parent ? v.initializer : undefined;
  }
  /** Each of `all`, and what the calls of its function give for a parameter; "any" for one that is not all seen. */
  private makers(all: Iterable<Held>): ReadonlySet<Held> {
    const to = new Set<Held>(all);
    for (const d of to) {
      const v = typeof d === "string" ? undefined : ownerOf(d);
      if (!v || !(ts.isParameter(v) || isRuns(v) || ts.isClassLike(v))) continue; // (a variable: what it was made of is there too)
      const f = ts.isParameter(v) && isFnNode(v.parent) ? v.parent : undefined;
      if (f && this.a.candidates.get(f)?.role === "handler" && paramsOf(f)[1] === v) continue; // (what a caller sends)
      const by = f && outerOf(f as ts.Expression).parent;
      const calls = f && (this.a.callsOf(f) ?? (by && ts.isCallExpression(by) && by.expression !== outerOf(f as ts.Expression) && this.isLibrary(this.a.checker.getResolvedSignature(by)?.declaration) ? [by] : undefined));
      if (!calls) to.add("any");
      for (const x of calls ?? []) {
        const given = this.argsOf({ f: f!, x }, v as ts.ParameterDeclaration);
        if (!given.length) to.add("any");
        for (const e of given) {
          const of = new Map<Held, string>();
          if (e && ts.isExpression(e)) this.changed(e, "", of, e, true);
          else of.set(e ?? "any", "");
          for (const z of of.keys()) to.add(z);
        }
      }
    }
    return to;
  }
  /** Whether `d` is a list, a map or a set that is made for a `const`, and that nothing but that name has: it is given to nobody, and put in nothing. */
  private isAlone(d: ts.Node): boolean {
    if (!ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !d.initializer || !this.fnAround(d)) return false;
    const made = skipOuter(d.initializer);
    const isNew = (ts.isArrayLiteralExpression(made) && !made.elements.length) || (ts.isNewExpression(made) && ts.isIdentifier(made.expression) && ["Map", "Set"].includes(made.expression.text) && this.isLibrary(this.a.declOf(made.expression)));
    return isNew && !this.a.reassigned(d) && this.a.refsOf(d).every((r) => {
      const x = outerOf(r);
      const p = x.parent;
      if (ts.isReturnStatement(p) || ts.isForOfStatement(p) || ts.isSpreadElement(p)) return true;
      // (`return [out, await look(id)];`: it is over by then.)
      if (ts.isArrayLiteralExpression(p) || ts.isShorthandPropertyAssignment(p) || (ts.isPropertyAssignment(p) && p.initializer === x)) return ts.isReturnStatement(outerOf((ts.isArrayLiteralExpression(p) ? p : p.parent) as ts.Expression).parent);
      if (!isWrittenTo(p) || p.expression !== x) return false;
      const by = outerOf(p).parent;
      // (`out.sort()` gives the list itself, and `out.map((x, i, all) => …)` hands it on.)
      if (ts.isCallExpression(by) && by.expression === outerOf(p))
        return this.isLibrary(this.a.checker.getResolvedSignature(by)?.declaration) && (ts.isExpressionStatement(outerOf(by).parent) || isPure(memberName(p) ?? "") || isValue(this.a.checker.getTypeAtLocation(by))) && by.arguments.every((e) => { const f = skipOuter(e); return isFnNode(f) ? paramsOf(f).length < 3 && !usesArguments(f) : !this.callbacks(e); });
      return writeOf(p) !== undefined || isValue(this.a.checker.getTypeAtLocation(p));
    });
  }
  /** Whether it is known to do nothing but read. */
  isRead(n: ts.Node): boolean {
    const { writes, changes, sees } = this.of(n);
    return !writes.size && !changes.size && !sees.has(USED);
  }
  /**
   * What `n` changes and reads that may be there outside of its run. `of` has no more a variable that a function below changes
   * itself; this leaves out one that a function in it changes too (`const lent = async () => { … cut = true; … }; await lent();`).
   */
  outside(n: ts.Node): Touches {
    const all = this.of(n);
    const is = (d: Held): boolean => typeof d === "string" || !this.isOfRun(d, n);
    return { ...all, changes: new Map([...all.changes].filter(([d]) => is(d))), sees: new Set([...all.sees].filter(is)) };
  }
  /** Whether `n` changes something after code that is not followed was given it: there, or by what it gives a function that it runs. */
  private changesGiven(n: ts.Node): boolean {
    let is = this.toldOf.get(n);
    if (is === undefined) {
      const seen = new Set<ts.Node>([n]);
      for (const x of seen) for (const y of this.ownOf(x).runs) seen.add(y); // (a `Set` goes on to what is added)
      is = [...seen].some((x) => {
        const { at, calls } = this.ownOf(x);
        if (at?.some((y) => this.away.isAt(y.of))) return true;
        return calls.some((c) => !!c.f.body && [...this.of(c.f.body).changes.keys()].some((d) => (d === c.f || (typeof d !== "string" && ts.isParameter(d) && d.parent === c.f)) && this.argsOf(c, d).some((e) => !!e && ts.isExpression(e) && this.away.isAt(e))));
      });
      this.toldOf.set(n, is);
    }
    return is;
  }
  private readonly toldOf = new Map<ts.Node, boolean>();
  /**
   * Whether each run of a function below `n` has a `d` of its own, that ends with it: a variable that holds nothing but what was
   * made there, and every function in it that names `d` is only run there, and waited for (`staysIn`).
   */
  private isOfRun(d: ts.Node, n: ts.Node): boolean {
    const f = this.fnAround(d);
    if (!f || !isFnNode(f) || !f.body || f.asteriskToken || this.isIn(n, f)) return false;
    let is = this.ofRun.get(d);
    if (is === undefined) {
      const { a } = this;
      is =
        ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && ts.isVariableDeclarationList(d.parent) &&
        (isValue(a.checker.getTypeAtLocation(d.name)) || this.isOwn(d.name, f.body, true)) &&
        a.refsOf(d).every((r) => this.staysIn(r, f, new Set()));
      this.ofRun.set(d, is);
    }
    return is;
  }
  private readonly ofRun = new Map<ts.Node, boolean>();
  /**
   * Whether the functions of `f` that `r` is in run only while `f` does: one with a name that is only called (`await lent()`),
   * or one written in `rows.map(…)`, or in the `.then(…)` of what is waited for there. One that may wait is waited for there, alone or in a `Promise.all`.
   */
  private staysIn(r: ts.Node, f: ts.Node, seen: Set<ts.Node>): boolean {
    const g = this.fnAround(r);
    if (g === f || (g && seen.has(g))) return true;
    if (!g || !isFnNode(g) || g.asteriskToken) return false;
    seen.add(g);
    const by = outerOf(g).parent;
    const name = ts.isFunctionDeclaration(g) ? g : ts.isVariableDeclaration(by) && ts.isIdentifier(by.name) ? by : undefined;
    if (name) {
      return !this.a.reassigned(name) && (ts.isFunctionDeclaration(name) ? this.a.references.of(name) : this.a.refsOf(name)).every((x) => {
        const call = outerOf(x).parent;
        return ts.isCallExpression(call) && call.expression === outerOf(x) && (!this.givesLater(g) || this.isWaited(call, false)) && this.staysIn(call, f, seen);
      });
    }
    const callee = ts.isCallExpression(by) && by.arguments[0] === outerOf(g) ? skipOuter(by.expression) : undefined;
    if (!callee || !ts.isPropertyAccessExpression(callee) || !this.isLibrary(this.a.checker.getResolvedSignature(by as ts.CallExpression)?.declaration)) return false;
    // (`await load.then((x) => …)`: it is over when what is waited for is.)
    if (callee.name.text === "then") return this.isWaited(by as ts.CallExpression, false) && this.staysIn(by, f, seen);
    return (this.givesLater(g) ? callee.name.text === "map" && this.isWaited(by as ts.CallExpression, true) : AT_ONCE.has(callee.name.text)) && this.staysIn(by, f, seen);
  }
  private givesLater(g: FnNode): boolean {
    const { checker } = this.a;
    const by = checker.getSignatureFromDeclaration(g);
    const gives = by && checker.getReturnTypeOfSignature(by);
    return isAsync(g) || !gives || isOpen(gives) || (gives.isUnion() ? gives.types : [gives]).some((t) => !isValue(t) && (isOpen(t) || !!checker.getPropertyOfType(checker.getApparentType(t), "then")));
  }
  /** Whether the function around `n` waits for it before it ends: `await n`, `return n`, `await Promise.all([n, …])`. (`isList`: `n` is a list of them.) */
  private isWaited(n: ts.Expression, isList: boolean): boolean {
    const x = outerOf(n);
    const p = x.parent;
    if (ts.isArrayLiteralExpression(p) && !isList) return this.isWaited(p, true);
    if (ts.isCallExpression(p) && isList && p.arguments[0] === x && this.a.promiseStatic(p) === "all") return this.isWaited(p, false);
    return !isList && (ts.isAwaitExpression(p) || ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x));
  }
  /** Whether what it does is gone when `fn` throws: it only changes what `fn` declares. */
  isGoneWith(n: ts.Node, fn: ts.Node): boolean {
    const { writes, changes } = this.of(n);
    return !writes.size && [...changes.keys()].every((d) => typeof d !== "string" && ts.isVariableDeclaration(ownerOf(d)) && this.isIn(d, fn));
  }
  /** Whether it may throw. Any call may, and `new`: which of them do is not asked. Only `ctx.auth` says who calls, or `null`. */
  mayFail(n: ts.Node): boolean {
    if (ts.isThrowStatement(n) || ts.isNewExpression(n)) return true;
    if (ts.isCallExpression(n) && this.a.ctxPath(n.expression)?.[1] !== "auth") return true;
    return !!ts.forEachChild(n, (x) => this.mayFail(x) || undefined);
  }
  /**
   * What the items of a list do to each other, that run `each` by turns: one reads or changes what another changes
   * (`clash`); they only add to one list, or to one `Set`, which has another order then (`adds`); or they change what they
   * are given, which is one object where the list has it twice (`given`).
   */
  among(each: FnNode, on: ts.Expression | undefined): { clash: true } | { clash?: false; adds?: ts.Node; given?: boolean } {
    const all = [each.body!, ...each.parameters.filter((p) => p.initializer || !ts.isIdentifier(p.name))].map((x) => this.of(x));
    const changes = new Map<Held, string>();
    for (const x of all) for (const [d, how] of x.changes) change(changes, d, how);
    const sees = new Set(all.flatMap((x) => [...x.sees]));
    if (all.some((x) => all.some((y) => isCounting(x, y) || isTold(x, y)))) return { clash: true };
    const item = paramsOf(each)[0];
    const given = !!item && changes.delete(item);
    if (given) {
      const of = new Set<Held>();
      if (on) this.roots(on, each.body!, of);
      if (paramsOf(each).length > 2 || [...of].some((d) => sees.has(d) || changes.has(d))) return { clash: true };
    }
    let adds: ts.Node | undefined;
    // (`ctx.run.ids.add(id);`: a `Set` too, which none of them asks for more than whether it is there.)
    if (changes.has("added") && [each.body!, ...each.parameters].every((x) => this.addsOnly(x))) {
      changes.delete("added");
      sees.delete("ctx");
      adds = each;
    }
    for (const [d, how] of changes) {
      if (typeof d === "string" || !how || how === BINDING || how === CLAIM || sees.has("any") || sees.has(d)) return { clash: true };
      if (how === "push" || how === "add") adds ??= d;
    }
    return { ...(adds ? { adds } : {}), given: given && !this.a.checker.getTypeAtLocation(item!).getProperty("_creationTime") };
  }
  /** Whether `each` changes the object that it is given, and the list may have one object twice, by the way it is written: `[row, row].map(count)`. */
  changesTwice(each: FnNode, on: ts.Expression | undefined): boolean {
    const [item] = paramsOf(each);
    return !!on && !!item && [each.body!, item].some((x) => this.of(x).changes.has(item)) && this.hasTwice(on);
  }
  /**
   * Whether a list that is written out has one object twice, or two that are not known to differ. Each is an object of its own that was made,
   * or a row that was read, at a place of its own (`isOwn`). A list that comes from elsewhere is not judged here.
   */
  private hasTwice(on: ts.Expression, seen = new Set<ts.Node>()): boolean {
    const { a } = this;
    const x = skipOuter(on);
    if (seen.has(x)) return false;
    seen.add(x);
    const to = (y: ts.Expression): boolean => this.hasTwice(y, seen);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) || to(x.whenFalse);
    if (ts.isIdentifier(x)) {
      const init = a.constInit(x);
      const p = init ? undefined : paramOf(a, x);
      return init ? to(init) || this.isPutTwice(x, init) : !!p && !!this.callsOf(p)?.some((y) => y.x && to(y.x));
    }
    if (ts.isArrayLiteralExpression(x)) {
      const all = this.elementsIn(x);
      const made = new Set<ts.Node>();
      return all.some((e) => (ts.isSpreadElement(e) ? to(e.expression) || all.length > 1 : all.length > 1 && !this.isAnother(e, made)));
    }
    if (!ts.isCallExpression(x) || !this.isLibrary(a.checker.getResolvedSignature(x)?.declaration)) return false;
    const from = a.arrayFrom(x);
    const callee = skipOuter(x.expression);
    const list = from?.list ?? (ts.isPropertyAccessExpression(callee) ? callee.expression : undefined);
    const name = from ? "map" : memberName(callee);
    const [first] = x.arguments;
    if (!list || !name) return false;
    if (name === "fill") return !!first && !isValue(a.checker.getTypeAtLocation(first));
    // (`rows.concat(rows)`)
    if (name === "concat" && ts.isIdentifier(skipOuter(list)) && x.arguments.some((y) => ts.isIdentifier(skipOuter(y)) && a.declOf(skipOuter(y)) === a.declOf(skipOuter(list)))) return true;
    if (name !== "map") return KEEPS_EACH.has(name) && to(list);
    const f = from ? from.fn && a.callbackOf(from.fn) : first && a.callbackOf(first);
    if (!f?.body) return !!from && !from.fn && to(list);
    return a.returnsOf(f).some((r) => {
      if (!r || isValue(a.checker.getTypeAtLocation(r))) return false;
      let y = skipOuter(r);
      if (paramsOf(f)[0] && paramOf(a, y) === paramsOf(f)[0]) return to(list);
      while (ts.isPropertyAccessExpression(y)) y = skipOuter(y.expression);
      const d = ts.isIdentifier(y) ? a.declOf(y) : undefined; // (`ids.map(() => tally)`)
      return !!d && !this.isIn(d, f);
    });
  }
  /** `const list = [row]; list.push(row);`: whether one object that has a name is put twice in the list that `x` names. */
  private isPutTwice(x: ts.Identifier, init: ts.Expression): boolean {
    const d = this.a.declOf(x);
    const list = skipOuter(init);
    if (!d || !ts.isVariableDeclaration(d) || !ts.isArrayLiteralExpression(list)) return false;
    const puts = this.a.refsOf(d).flatMap((r) => {
      const m = r.parent;
      const call = ts.isPropertyAccessExpression(m) && m.expression === r && /^(push|unshift)$/.test(m.name.text) ? m.parent : undefined;
      return call && ts.isCallExpression(call) && call.expression === m ? [...call.arguments] : [];
    });
    // (Only what is one object for sure: `for (const row of rows) list.push(row)` puts another each time.)
    const of = (e: ts.Expression): ts.Node | undefined => {
      const y = skipOuter(e);
      const v = ts.isIdentifier(y) && !isValue(this.a.checker.getTypeAtLocation(y)) ? this.a.constInit(y) : undefined;
      return v && ts.isIdentifier(skipOuter(v)) ? of(v) : v;
    };
    const all = [...this.elementsIn(list), ...puts].flatMap((e) => of(e) ?? []);
    return puts.length > 0 && new Set(all).size < all.length;
  }
  /** The elements of a list that is written there, and of those that it has with `...`. */
  private elementsIn(x: ts.ArrayLiteralExpression): readonly ts.Expression[] {
    return x.elements.flatMap((e) => {
      const list = ts.isSpreadElement(e) ? skipOuter(e.expression) : undefined;
      return list && ts.isArrayLiteralExpression(list) ? this.elementsIn(list) : [e];
    });
  }
  /** Whether `e` is no object, or one that was made at a place that is not in `made`, which gets it. */
  private isAnother(e: ts.Expression, made: Set<ts.Node>): boolean {
    const from = (y: ts.Expression): ts.Expression[] => {
      const x = skipOuter(y);
      if (ts.isConditionalExpression(x)) return [...from(x.whenTrue), ...from(x.whenFalse)];
      const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
      return isValue(this.a.checker.getTypeAtLocation(x)) ? [] : init ? from(init) : [x];
    };
    const all = from(e);
    const is = all.every((x) => !made.has(x) && !ts.isIdentifier(x) && this.isOwn(x, x));
    for (const x of all) made.add(x);
    return is;
  }
  /** Whether `each` waits once, for a call that is done at once, and does nothing after it: the items do not take turns. */
  isOneTurn(each: FnNode): boolean {
    const body = each.body!;
    const last = ts.isBlock(body) ? body.statements[body.statements.length - 1] : undefined;
    const e = ts.isBlock(body) ? (last && (ts.isExpressionStatement(last) || ts.isReturnStatement(last)) ? last.expression : undefined) : body;
    const x = e && skipOuter(e);
    const call = x && (ts.isAwaitExpression(x) ? x.expression : x);
    let waits = 0;
    const visit = (n: ts.Node): void => {
      if (ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && n.awaitModifier)) waits++;
      ts.forEachChild(n, visit);
    };
    visit(body);
    if (!call || waits !== (ts.isAwaitExpression(x) ? 1 : 0)) return false;
    if (this.isAtOnce(call) || this.a.components.isSame(call, call)) return true;
    // (A write that may have a trigger to run: each waits for the triggers of the one before it, `lockedWrite`.)
    const w = skipOuter(call);
    const segs = ts.isCallExpression(w) ? this.a.ctxPath(w.expression) : undefined;
    if (segs?.[1] !== "db" || segs.length !== 3 || READS.has(segs[2]!)) return false;
    // (Of tables of which only some have one, those that have none wait for nobody, and go in between.)
    if (this.isMixed(w as ts.CallExpression)) return false;
    return !(w as ts.CallExpression).arguments.some((y) => clash(this.of(y), this.of(w)));
  }
  /** Whether the write `w`, of one of `tables`, may be of one that has a trigger and then of one that has none. */
  private isMixed(w: ts.CallExpression, tables = this.tablesOf(w)): boolean {
    // (One table has a trigger or not, for every write.)
    return (tables.length !== 1 || (tables[0] === ALL && !this.isOfOneQuery(dbArgs(this.a.checker, this.a.ctxPath(w.expression)?.[2] ?? "", w.arguments).id))) && !tables.every((t) => this.a.hasTriggers(t)) && tables.some((t) => this.a.triggersOf(t).length > 0);
  }
  /** `r._id` of `rows.map((r) => ...)` over the rows of one query: they are of one table, also where the types do not say which. */
  private isOfOneQuery(id: ts.Expression | undefined): boolean {
    const x = id && skipOuter(id);
    const of = x && ts.isPropertyAccessExpression(x) && x.name.text === "_id" ? skipOuter(x.expression) : undefined;
    const p = of && ts.isIdentifier(of) ? this.a.declOf(of) : undefined;
    if (!p || this.a.reassigned(p)) return false;
    const f = ts.isParameter(p) && isFnNode(p.parent) && p.parent.parameters[0] === p ? outerOf(p.parent as ts.Expression) : undefined;
    const call = f?.parent;
    let list = call && ts.isCallExpression(call) && call.arguments[0] === f && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "map" ? skipOuter(call.expression.expression) : undefined;
    for (let i = 0; list && i < 16; i++) {
      if (ts.isAwaitExpression(list)) list = skipOuter(list.expression);
      else if (ts.isIdentifier(list)) list = ((y) => y && skipOuter(y))(this.a.constInit(list));
      else if (!ts.isCallExpression(list)) return false;
      else if (this.a.isQueryTerminal(list) || (this.a.isSyncCtxCall(list) && QUERY_TERMINALS.has(((y) => (ts.isPropertyAccessExpression(y) ? y.name.text : ""))(list.expression)))) return true;
      else if (ts.isPropertyAccessExpression(list.expression) && /^(filter|slice|sort|toSorted|reverse)$/.test(list.expression.name.text)) list = skipOuter(list.expression.expression);
      else return false;
    }
    return false;
  }
  /**
   * `ids.map((x) => ctx.db.patch(x, doc))` of ids of two tables, of which one has a trigger that reads or writes the other: the write of
   * that other waits for no lock, so in Convex it lands before the trigger of the first runs. The call, in what `each` runs, and that
   * table (`ALL`: one that is not known).
   */
  outOfTurn(each: FnNode): { at: ts.CallExpression; table: string } | undefined {
    const triggers = new Set<unknown>(this.a.triggersOf(ALL).flatMap((f) => (f ? [f, f.body] : [])));
    const seen = new Set<ts.Node>([each.body!]);
    let hit: { at: ts.CallExpression; table: string } | undefined;
    for (const f of seen) {
      const visit = (n: ts.Node): void => {
        if (hit) return;
        const segs = ts.isCallExpression(n) ? this.a.ctxPath(n.expression) : undefined;
        if (segs?.[1] === "db" && segs.length === 3 && !READS.has(segs[2]!)) {
          const tables = this.tablesOf(n as ts.CallExpression);
          const free = this.isMixed(n as ts.CallExpression, tables) ? new Set(tables.filter((t) => !this.a.hasTriggers(t))) : new Set<string>();
          for (const by of free.size ? tables.flatMap((t) => this.a.triggersOf(t)) : []) {
            const does = by?.body && this.of(by.body);
            const table = does ? [...free].find((t) => isShared(new Set([t]), does.reads) || isShared(new Set([t]), does.writes)) : ALL;
            if (table !== undefined) hit ??= { at: n as ts.CallExpression, table };
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(f);
      if (hit) return hit;
      // (What a trigger writes is written while no other write that has one goes on.)
      for (const g of this.ownOf(f).runs) if (!triggers.has(g)) seen.add(g);
    }
    return undefined;
  }
  /** The `Set` that both add to. */
  bothAdd(x: ts.Node, y: ts.Node): ts.Node | undefined {
    const other = this.of(y).changes;
    for (const [d, how] of this.of(x).changes) if (how === "add" && other.get(d) === how && typeof d !== "string") return d;
    return undefined;
  }
  /** A call on a ctx, which Convex does at once, whole. (Not a write that has a trigger to run.) */
  isAtOnce(x: ts.Expression): boolean {
    const n = skipOuter(x);
    if (!ts.isCallExpression(n)) return false;
    const segs = this.a.ctxPath(n.expression);
    const isWrite = segs?.[1] === "db" && segs.length === 3 && !READS.has(segs[2]!);
    return (this.a.isSyncCtxCall(n) && !(isWrite && this.tablesOf(n).some((t) => this.a.triggersOf(t).length))) || this.a.isQueryTerminal(n);
  }
  /** Two writes that wait for each other's triggers, and are given nothing that these change. */
  takeTurns(x: ts.Expression, y: ts.Expression): boolean {
    if (this.a.components.isSame(x, y)) return true;
    const [a, b] = [this.lockedWrite(x), this.lockedWrite(y)];
    return !!a && !!b && !a.some((e) => clash(this.of(e), this.of(y))) && !b.some((e) => clash(this.of(e), this.of(x)));
  }
  /**
   * `ctx.db.insert("docs", doc)`, or a `list.map((x) => ctx.db.delete(x._id))` of them, to a table that has a trigger: the
   * arguments. convex-helpers has one lock for all such writes, which each holds until its triggers are done, and which
   * they take in the order they were made: two of them are done one after the other, in Convex too.
   */
  private lockedWrite(e: ts.Expression): readonly ts.Expression[] | undefined {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (!ts.isCallExpression(x)) return undefined;
    const segs = this.a.ctxPath(x.expression);
    if (segs) return segs[1] === "db" && segs.length === 3 && !READS.has(segs[2]!) && this.tablesOf(x).every((t) => this.a.hasTriggers(t)) ? x.arguments : undefined;
    const callee = skipOuter(x.expression);
    const each = ts.isPropertyAccessExpression(callee) && callee.name.text === "map" && x.arguments.length === 1 ? skipOuter(x.arguments[0]!) : undefined;
    return each && ts.isArrowFunction(each) && !ts.isBlock(each.body) ? this.lockedWrite(ts.isAwaitExpression(each.body) ? each.body.expression : each.body) : undefined;
  }

  /** What `ownOf` and `fills` are at. */
  private readonly reading = new Set<ts.Node>();
  private readonly filling = new Set<ts.Node>();
  private ownOf(n: ts.Node): Own {
    const hit = this.own.get(n);
    if (hit) return hit;
    // (Asked again while it is read, it has not all of it yet: it may do anything.)
    if (this.reading.has(n)) return { reads: new Set([ALL]), writes: new Set([ALL]), changes: new Map([["any", ""]]), sees: new Set(["any"]), runs: [], calls: [], unknown: n };
    const own: Own = { reads: new Set(), writes: new Set(), changes: new Map(), sees: new Set(), runs: [], calls: [] };
    this.reading.add(n);
    const isCut = this.knots.isCut(() => this.read(n, own));
    this.reading.delete(n);
    if (!isCut) this.own.set(n, own);
    return own;
  }
  /** `isAlone`: of `n`, and nothing that is in it. */
  private read(n: ts.Node, own: Own, isAlone = false): void {
    let at: ts.Node = n;
    const all = (): void => {
      own.unknown ??= at;
      own.reads.add(ALL);
      own.writes.add(ALL);
      own.changes.set("any", "");
    };
    const { checker } = this.a;
    void this.written; // (It says what is `quiet`.)
    const by = this.handling.get(n);
    const read = (on: ts.Expression | ts.Declaration, name: string | undefined, t = checker.getTypeAtLocation(on), isWhole = true): void => this.access("get", on, name, t, own, all, undefined, isWhole);
    const visit = (x: ts.Node): void => {
      if (this.isOver(x, n)) return;
      at = x;
      if (ts.isHeritageClause(x) && x.token === ts.SyntaxKind.ExtendsKeyword) return x.types.forEach((y) => visit(y.expression));
      if (ts.isExpressionWithTypeArguments(x)) return visit(x.expression); // (`tools.id<string>`)
      if (ts.isTypeNode(x) || ts.isInterfaceDeclaration(x) || ts.isTypeAliasDeclaration(x) || ts.isTypeParameterDeclaration(x) || (ts.isToken(x) && !STILL.has(x.kind) && x.parent && !ts.isExpression(x))) return; // (`async`, `?.`, `=>`: no code)
      if (this.quiet.has(x) || by?.made.has(x)) return;
      const memo = this.memoOf(x);
      if (memo) {
        if (isAlone) return;
        (own.memos ??= new Set()).add(memo.of);
        return memo.runs.forEach(visit);
      }
      if (ts.isCallExpression(x) || ts.isNewExpression(x)) this.call(x, own, n, all);
      else if (ts.isDeleteExpression(x)) this.write(x.expression, "", own, n, all);
      else if (ts.isPrefixUnaryExpression(x) || ts.isPostfixUnaryExpression(x)) {
        if (x.operator === ts.SyntaxKind.PlusPlusToken || x.operator === ts.SyntaxKind.MinusMinusToken) this.write(x.operand, "", own, n, all);
        else if (x.operator !== ts.SyntaxKind.ExclamationToken) this.turned(x.operand, TO_TEXT, own, all);
      } else if (ts.isBinaryExpression(x)) {
        const op = x.operatorToken.kind;
        if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) this.write(x.left, howOf(x), own, n, all, op === ts.SyntaxKind.EqualsToken ? x.right : undefined);
        else if (op === ts.SyntaxKind.InstanceOfKeyword) {
          this.turned(x.right, ["@@hasInstance"], own, all);
          this.asked(x.left, all);
        } else if (op === ts.SyntaxKind.InKeyword) this.asked(x.right, all);
        else if (!SAME.has(op)) for (const y of [x.left, x.right]) this.turned(y, TO_TEXT, own, all);
      } else if (ts.isTemplateExpression(x)) for (const y of x.templateSpans) this.turned(y.expression, TO_TEXT, own, all);
      else if (ts.isTemplateSpan(x)) void 0;
      else if (ts.isForOfStatement(x) || ts.isForInStatement(x)) {
        if (ts.isForOfStatement(x)) this.over(x.expression, own, all);
        else this.asked(x.expression, all);
        if (!ts.isVariableDeclarationList(x.initializer)) this.write(x.initializer, "", own, n, all);
      } else if (ts.isSpreadElement(x)) this.over(x.expression, own, all);
      else if (ts.isYieldExpression(x)) x.asteriskToken && x.expression && this.over(x.expression, own, all);
      else if (ts.isSpreadAssignment(x)) read(x.expression, undefined);
      else if (ts.isBindingElement(x)) this.taken(x, read, own, all);
      else if (!STILL.has(x.kind) || (ts.isVariableDeclarationList(x) && x.flags & ts.NodeFlags.Using)) all();
      else if (x.kind === ts.SyntaxKind.ThisKeyword || x.kind === ts.SyntaxKind.SuperKeyword) own.sees.add(thisOf(x));
      else if (ts.isAwaitExpression(x)) this.isPromise(x.expression) || this.turned(x.expression, ["then"], own, all);
      else if (ts.isIdentifier(x)) {
        if (this.isOnCtx(x)) own.sees.add("ctx");
        const d = this.isFilled(x) ? undefined : this.sharedOf(x, n);
        if (d && !this.isOfMemos(d)) this.names(d, own.sees);
        if (this.isOfGlobal(x)) own.sees.add((this.ofGlobal ??= x));
        if (this.isOfGlobal(x) || (this.written.patched.has(x.text) && this.isLibrary(this.a.declOf(x)))) own.sees.add("any");
      } else if (ts.isPropertyAccessExpression(x)) {
        if (this.away.readsKept(x)) own.asks = true;
        if (this.isSuper(x.expression)) return read(x.expression, x.name.text);
        if (STARTS.has(x.name.text) && ts.isCallExpression(x.parent) && this.isJobOf(x.parent)) return; // (as of the scheduler of a ctx)
        const g = this.variableOf(x);
        if (g && (this.a.reassigned(g) || !this.isFixed(checker.getTypeAtLocation(x)))) this.names(g, own.sees);
        read(x.expression, x.name.text);
        if (this.isUnknown(x)) all();
      } else if (ts.isElementAccessExpression(x)) {
        if (this.away.readsKept(x)) own.asks = true;
        const k = skipOuter(x.argumentExpression);
        const isIndex = !!(checker.getTypeAtLocation(k).flags & ts.TypeFlags.NumberLike);
        if (isIndex) {
          this.asked(x.expression, all);
          const by = this.handlersAt(x.expression, checker.getTypeAtLocation(x.expression));
          if (by.some((h) => h.gives === "any")) all();
          if (by.length || !this.isKnown(checker.getTypeAtLocation(x.expression))) this.handled(x.expression, own, by);
        } else for (const name of this.keysOf(k) ?? [undefined]) read(x.expression, name);
        const g = this.variableOf(x);
        if (g) this.names(g, own.sees);
      }
      if (!isAlone) ts.forEachChild(x, visit);
    };
    visit(n);
  }

  /**
   * `cache.get(id)`, `cache.set(id, load(ctx, id))`, `pending ??= load(ctx)`: of a cache or a variable that caches.ts and
   * held.ts follow, and that one load alone fills. Whoever asks first starts that load, and all get what it gives, so it does
   * not show who did: what is done there is what the key and the load do.
   */
  private memoOf(x: ts.Node): { of: Memo; runs: ts.Expression[] } | undefined {
    const { caches, held } = this.a;
    const c = caches.usedBy(x);
    if (c) {
      if (!held.isMemo(c)) return undefined;
      if (ts.isCallExpression(x)) return { of: c, runs: [...x.arguments] };
      if (ts.isPropertyAccessExpression(x)) return { of: c, runs: [x.expression] };
      return ts.isBinaryExpression(x) ? { of: c, runs: [(skipOuter(x.left) as ts.PropertyAccessExpression).expression, x.right] } : undefined;
    }
    const to = ts.isBinaryExpression(x) && writeOf(skipOuter(x.left)) !== undefined ? skipOuter(x.left) : x;
    const d = ts.isIdentifier(to) ? this.a.declOf(to) : undefined;
    return d && held.isMemo(d) ? { of: d as ts.VariableDeclaration, runs: ts.isBinaryExpression(x) ? [x.right] : [] } : undefined;
  }

  /**
   * Whether all that `d` holds is such caches, and texts and numbers that stay: `kit` of `loadOf(ctx, kit, id)`. What is asked of the
   * caches is said where it is asked. caches.ts follows the object with them to each name that it goes by, and none of these may have
   * more of it: a type that says of another member, or nothing, a cast to one, a member that is written.
   */
  private isOfMemos(d: ts.Declaration): boolean {
    const hit = this.ofMemos.get(d);
    if (hit !== undefined) return hit;
    this.ofMemos.set(d, false); // (one that is asked for by its own caches)
    const is = this.askOfMemos(d);
    this.ofMemos.set(d, is);
    return is;
  }
  private readonly ofMemos = new Map<ts.Node, boolean>();
  /** The same for the caches in it: each name that holds the same ones asks once. */
  private readonly inOne = new Map<string, boolean>();
  private askOfMemos(d: ts.Declaration): boolean {
    const { caches } = this.a;
    const mine = caches.all.filter((c) => c.holders.has(d as ts.ParameterDeclaration));
    if (!mine.length || this.a.reassigned(d)) return false;
    /** How far the cache is below `d`: the objects that are of interest are no further from it. */
    const most = Math.max(...mine.flatMap((c) => c.holders.get(d as ts.ParameterDeclaration)!.map((p) => p.length)));
    const key = `${mine.map((c) => caches.all.indexOf(c)).join()} ${most}`;
    let is = this.inOne.get(key);
    if (is === undefined) this.inOne.set(key, (is = this.isInOne(mine, most)));
    return is;
  }
  private isInOne(mine: readonly Cache[], most: number): boolean {
    const { checker } = this.a;
    const isOf = (t: ts.Type, paths: ReadonlyArray<readonly string[]>, at: ts.Node, depth = 0): boolean => {
      if (!paths.length) return isValue(t);
      if (paths.some((p) => !p.length)) return !isOpen(checker.getNonNullableType(t));
      return partsOf(checker.getNonNullableType(t)).every((p) => {
        // (`Base & { notes: … }`, of objects that each say what they have.)
        const of = p.isIntersection() ? p.types : [p];
        if (depth > 3 || !of.every((q) => q.flags & ts.TypeFlags.Object && !isOpen(q)) || p.getCallSignatures().length || checker.getIndexInfosOfType(p).length) return false;
        return p.getProperties().every((s) => !this.written.accessors.has(s.name) && isOf(checker.getTypeOfSymbolAtLocation(s, at), paths.flatMap((x) => (x[0] === s.name ? [x.slice(1)] : [])), at, depth + 1));
      });
    };
    /** By which paths each name has one of them. */
    const names = new Map<ts.Node, string[][]>();
    const isNear = (paths: ReadonlyArray<readonly string[]>): boolean => paths.some((p) => p.length > 0 && p.length <= most);
    const { caches, held } = this.a;
    // (Two objects that are given to one function go by one name there, each with more of its own: `{ ...base(), notes }`.)
    const all = new Set(mine);
    for (const c of all) {
      if (c.puts.length > 0 || !held.isMemo(c)) return false;
      for (const [h, ps] of c.holders) {
        names.set(h, [...(names.get(h) ?? []), ...ps.map((p) => p.map(String))]);
        if (isNear(ps)) for (const o of caches.all) if (o.holders.has(h)) all.add(o);
      }
    }
    /** Of `e`, and of `e.kit`: that it goes by no type that has more, and that no member of it is written but by a load. */
    const isKept = (e: ts.Expression, paths: ReadonlyArray<readonly string[]>): boolean => {
      const x = outerOf(e);
      if (!paths.length || paths.some((p) => !p.length)) return true;
      if (isNear(paths) ? !isOf(checker.getTypeAtLocation(x), paths, x) : isOpen(checker.getTypeAtLocation(x))) return false;
      const p = x.parent;
      if (ts.isAwaitExpression(p)) return isKept(p, paths);
      if (!isWrittenTo(p) || p.expression !== x) return true;
      const k = memberOf(p);
      if (writeOf(p) !== undefined) return !isNear(paths) || [...all].some((c) => c.starts.some((s) => ts.isBinaryExpression(s.set) && skipOuter(s.set.left) === p));
      return k !== undefined && isKept(p, paths.flatMap((y) => (y[0] === k ? [y.slice(1)] : [])));
    };
    for (const [h, paths] of names) {
      if (isFnNode(h)) {
        const uses = this.a.usesOf(h);
        if (!uses?.every((u) => ts.isCallExpression(u.parent) && (u.parent.expression !== u || isKept(u.parent, paths)))) return false;
      } else {
        const t = checker.getTypeAtLocation(h);
        if (isNear(paths) ? !isOf(t, paths, h) : isOpen(t) && !paths.some((p) => !p.length)) return false;
        const v = h as ts.VariableDeclaration;
        if (ts.isIdentifier(v.name) && !this.a.refsOf(v).every((r) => isKept(r, paths))) return false;
      }
    }
    return true;
  }

  // ------------------------------------------------------------------------------- what runs where no call names it

  private index: Written | undefined;
  private get written(): Written {
    if (this.index) return this.index;
    const all: Written = { members: new Map(), accessors: new Map(), iterators: [], iterated: [], generates: false, traps: false, handlers: [], everywhere: false, trapped: [], proxied: new Map(), defined: new Map(), patched: new Set(), mixed: [], derived: [], texts: new Set(), sticky: false, compiled: false, listens: [], cast: new Map(), thrown: [], promises: [] };
    this.index = all;
    /** The `Proxy` that `n` is in the handler of. */
    const proxyOf = (n: ts.Node): ts.NewExpression | undefined => {
      const f = ts.findAncestor(n, isFnNode);
      const m = f && (ts.isMethodDeclaration(f) ? f : outerOf(f).parent);
      const by = m?.parent && ts.isObjectLiteralExpression(m.parent) ? outerOf(m.parent).parent : undefined;
      return by && ts.isNewExpression(by) && this.isProxy(by.expression) ? by : undefined;
    };
    const visit = (n: ts.Node): void => {
      const name = ts.isObjectLiteralElement(n) || ts.isClassElement(n) ? nameOf(n.name) : (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && writeOf(n) !== undefined ? (memberOf(n) ?? (ts.isElementAccessExpression(n) ? symbolIn(skipOuter(n.argumentExpression)) : undefined) ?? (this.isByNumber(n) || isCounted(n) ? undefined : ANY_NAME)) : undefined; // (`hooks[k] = f`)
      if (name !== undefined) push(all.members, name, n);
      // (`constructor(readonly go: () => void) {}`: what each `new` gives for it.)
      if (ts.isParameter(n) && ts.isParameterPropertyDeclaration(n, n.parent) && ts.isIdentifier(n.name) && this.mayBeCode(n)) {
        push(all.members, n.name.text, n);
        all.defined.set(n, [this.a.checker.getTypeAtLocation(n.parent.parent)]);
      }
      if (ts.isAccessor(n)) push(all.accessors, name ?? ANY_NAME, n);
      if (ts.isThrowStatement(n)) all.thrown.push(n.expression);
      else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(skipOuter(n.expression)) && FAILS.has((skipOuter(n.expression) as ts.PropertyAccessExpression).name.text)) all.thrown.push(...n.arguments);
      else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Promise") all.promises.push(n);
      const is = ts.isIfStatement(n) ? skipOuter(n.expression) : undefined;
      if (is && ts.isBinaryExpression(is) && is.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && ts.isStringLiteralLike(is.right)) {
        const { text } = is.right;
        const by = proxyOf(n);
        const gives = (y: ts.Node): void => (ts.isReturnStatement(y) ? void (y.expression && push(all.proxied, text, { e: y.expression, by: by! })) : isFnNode(y) ? undefined : void ts.forEachChild(y, gives));
        if (by) gives((n as ts.IfStatement).thenStatement);
      }
      if (name === "@@iterator" || name === "@@asyncIterator") {
        const isIn = ts.isObjectLiteralElement(n) || ts.isClassElement(n);
        all.iterators.push(isIn ? n.parent : undefined);
        if (!isIn) all.iterated.push(this.a.checker.getTypeAtLocation(skipOuter((n as ts.ElementAccessExpression).expression)));
      }
      if (isFnNode(n) && n.asteriskToken) all.generates = true;
      if (ts.isObjectLiteralExpression(n) ? n.properties.some(ts.isSpreadAssignment) : ts.isCallExpression(n) && memberName(n.expression) === "assign") all.mixed.push(n as ts.CallExpression | ts.ObjectLiteralExpression);
      if (ts.isClassLike(n) && baseOf(n)) all.derived.push(n);
      if (ts.isCallExpression(n)) this.puts(n, all);
      if (ts.isCallExpression(n) && memberName(n.expression) === "addEventListener") all.listens.push(n);
      if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) {
        const c = this.a.checker.getTypeAtLocation(skipOuter(n)).symbol?.valueDeclaration;
        if (c && ts.isClassLike(c)) push(all.cast, c, this.a.checker.getTypeAtLocation(n));
        const x = skipOuter(n);
        const d = ts.isIdentifier(x) && !all.texts.has(x) && isValue(this.a.checker.getTypeAtLocation(x)) && this.isNoText(x) ? this.a.declOf(x) : undefined;
        if (d) all.texts.add(d);
        // (`const tally = { n: 0 } as unknown as string`: by where it is made, whatever is done with it.)
        const made = outerOf(x).parent;
        if (outerOf(n) === n && isObjectMade(x) && isValue(this.a.checker.getTypeAtLocation(n))) all.texts.add(ts.isVariableDeclaration(made) && ts.isIdentifier(made.name) ? made : x);
      }
      if (!all.sticky && (this.isSticky(n) || this.isRegExpGiven(n))) all.sticky = true;
      // (`re.compile("a", "y")`: any of them may have another pattern by now.)
      if (ts.isPropertyAccessExpression(n) && n.name.text === "compile" && !compilesPlain(n) && partsOf(this.a.checker.getTypeAtLocation(n.expression)).some((t) => this.isRegExp(t))) all.sticky = all.compiled = true;
      if (ts.isNewExpression(n) && this.isProxy(n.expression)) this.trap(all, this.goesBy(n, n.arguments?.[0]), undefined, new Set(), true, this.handlerOf(n));
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "revocable" && this.isProxy(n.expression.expression)) this.trap(all, this.goesBy(n, n.arguments[0]), undefined, new Set(), true);
      if (ts.isCallExpression(n) && n.arguments[1] && memberName(n.expression) === "create" && ofLibrary(n.expression)[0]?.text === "Object") this.trap(all, this.goesBy(n, undefined), undefined, undefined, true);
      if (this.putsTrap(n, all) || name === "__proto__") all.traps = all.everywhere = true;
      if (this.leadsToMaps(n)) all.maps ??= n;
      // (`Object.defineProperty(Object.prototype, "x", ...)`, `Object.assign(Array.prototype, ...)`: not `Array.prototype.slice.call(xs)`.)
      if (ts.isPropertyAccessExpression(n) && n.name.text === "prototype") {
        const [of] = ofLibrary(n);
        const m = outerOf(n).parent;
        if (of && this.isLibrary(this.a.declOf(of)) && !(isWrittenTo(m) && m.expression === outerOf(n) && writeOf(m) === undefined)) all.everywhere = true;
      }
      if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && writeOf(n) !== undefined) {
        // (`Date.now = ...`, `Array.prototype.last = ...`)
        const [of, isProto] = ofLibrary(n.expression);
        if (of && this.isLibrary(this.a.declOf(of))) isProto ? (all.traps = all.everywhere = true) : all.patched.add(of.text);
      }
      ts.forEachChild(n, visit);
    };
    for (const sf of this.a.program.getSourceFiles()) if (this.isSeen(sf)) visit(sf);
    // (Another `includes` in the place of the one that lists have: it may say anything, and do it.)
    if (all.everywhere || this.isPutOver("includes", all)) {
      for (const t of all.trapped) if (t.by && this.listed.has(t.by)) delete t.by;
      all.handlers.splice(0, Infinity, ...all.handlers.map((h) => (this.listed.has(h) ? { ...h, gives: "any" as const } : h)));
    }
    // (What its function is given for a parameter that is one: `bump(ctx, id, tally)`.)
    for (const d of all.texts)
      if (ts.isParameter(d))
        for (const { x } of this.callsOf(d) ?? []) {
          const y = x && skipOuter(x);
          if (y) all.texts.add((ts.isIdentifier(y) && this.a.declOf(y)) || y);
        }
    if (all.trapped.length) this.rename(all.trapped);
    return all;
  }
  /**
   * What is behind a `Proxy` may be said to be of a type that has nothing of its own: `isRow(it)` of an `(x: unknown): x is Row`,
   * `it as unknown as Row`, `const row: Row = it` of an `any`. A read of a `Row` may then run its trap. Each of these is asked for what is
   * given there (`sources`), so one that is given a row, a text that was parsed, or an object of another type says nothing of a `Proxy`.
   */
  private rename(trapped: readonly Trap[]): void {
    const { checker } = this.a;
    const all = this.renames();
    // (What was found on the way went by the types that were known then.)
    const again = (): void => {
      for (const kept of [this.traps, this.here, this.staying, this.sourced]) kept.clear();
      this.throwsOnly = this.plainChange = undefined;
    };
    // (An object literal gets another type each time that it is asked for, and all of them are of its symbol.)
    const isSaid = (y: Trap, p: ts.Type): boolean => !!y.said && (y.said.has(p) || (!!p.symbol && !!(p.symbol.flags & ts.SymbolFlags.ObjectLiteral) && [...y.said].some((q) => q.symbol === p.symbol)));
    for (let isMore = true; isMore; ) {
      isMore = false;
      again();
      let seen = new Map<ts.Type, Set<ts.Type>>();
      /** (`isBack`: only what was put on an object that was there, which has it by any type: `isNew` is one of its own.) */
      const say = (from: ts.Type, to: ts.Type, x: Source | undefined, depth: number, isBack = false): void => {
        if (depth > 6 || from === to || (depth && seen.get(from)?.has(to))) return;
        if (depth) (seen.get(from) ?? seen.set(from, new Set()).get(from)!).add(to);
        const isAny = isOpen(from);
        for (const p of partsOf(to)) {
          // (One that is a function is called, and a call of what is not found is not known already.)
          if (isValue(p) || this.isAnything(p) || p.getCallSignatures().length) continue;
          for (const y of this.trapsAt(from, undefined, x?.made, x?.isRow)) if (trapped.includes(y) && !(isBack && y.isNew) && !isSaid(y, p) && !y.types.includes(p)) isMore = !!(y.said ??= new Set()).add(p);
          const ofs = partsOf(from).filter((q) => !isValue(q));
          for (const q of checker.getIndexInfosOfType(p)) for (const of of ofs) ((t) => t && say(t, q.type, undefined, depth + 1, isBack))(isAny ? from : checker.getIndexInfosOfType(of).find((i) => i.keyType === q.keyType)?.type);
          if (this.isOfLibrary(p)) {
            const given = (t: ts.Type): readonly ts.Type[] => ((t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(t as ts.TypeReference) : []);
            given(p).forEach((q, i) => ofs.forEach((of) => ((t) => t && say(t, q, undefined, depth + 1, isBack))(isAny ? from : of.symbol === p.symbol ? given(of)[i] : undefined)));
          } else for (const q of p.getProperties()) for (const of of ofs) ((m) => (isAny || m) && say(m ? checker.getTypeOfSymbol(m) : from, checker.getTypeOfSymbol(q), undefined, depth + 1, isBack))(isAny ? undefined : of.getProperty(q.name));
        }
      };
      for (const { e, from, to, isPlain = false, isSpread = false } of all) {
        if (!e) say(from, to, undefined, 0);
        else if (isSpread) for (const t of this.typesHeldBy(e)) say(t, to, undefined, 0);
        else if (!this.isOfConvex(e) && !this.isFromOutside(e) && !this.isHere(e) && !this.isCaught(e))
          for (const x of this.sources(e)) {
            // (An `any` that nobody says a word of: only where it is followed to what it is. Most are what a package or a request gave.)
            if (!isPlain) say(x.t, to, x, 0);
            else if (!isOpen(x.t) && from.flags & ts.TypeFlags.Any) say(x.t, to, x, 0);
            // (`by.at` of `const by: any = { at: proxy }`: any of what was put there.)
            else if (from.flags & ts.TypeFlags.Any) for (const t of this.typesHeldBy(e)) say(t, to, undefined, 0);
          }
      }
      // (`Object.defineProperty(row as unknown as Slot, ...)`: the row has it.)
      if (!trapped.some((y) => !y.isNew)) continue;
      seen = new Map();
      for (const { e, from, to } of all) {
        if (isOpen(to)) continue;
        if (!e) say(to, from, undefined, 0, true);
        else if (!this.isOfConvex(e)) {
          for (const x of this.sources(e)) if (!isOpen(x.t)) say(to, x.t, x, 0, true);
          // (`const slot: Slot = by.row` of `const by: any = { row }`)
          if (from.flags & ts.TypeFlags.Any && !this.isFromOutside(e)) for (const t of this.typesHeldBy(e)) say(to, t, undefined, 0, true);
        }
      }
    }
    again();
  }
  /**
   * The types of all that the app puts in what `e` was taken out of, by any name of it: of a member, of an element, of what a function in it
   * gives. (Any of them, wherever it was put: this is asked of an `any`, in an app that has a `Proxy`.)
   */
  private typesHeldBy(e: ts.Expression): readonly ts.Type[] {
    const { a } = this;
    /** The names that `x` is a part of, or is given by: `by` and `at` of `c ? by.row : at`, `by` of `Object.values(by)`. */
    const namesIn = (x: ts.Expression): readonly ts.Declaration[] => {
      const y = skipOuter(x);
      if (ts.isConditionalExpression(y)) return [y.whenTrue, y.whenFalse].flatMap(namesIn);
      if (ts.isBinaryExpression(y)) return [y.left, y.right].flatMap(namesIn);
      if (ts.isCallExpression(y)) {
        // (Not `JSON.parse(JSON.stringify(row))`: that is a copy.)
        const on = ofLibrary(y.expression)[0];
        return [...namesIn(y.expression), ...(on && /^(Object|Array)$/.test(on.text) && this.isLibrary(a.declOf(on)) ? y.arguments.flatMap(namesIn) : [])];
      }
      if (isWrittenTo(y) || ts.isAwaitExpression(y) || ts.isSpreadElement(y)) return namesIn(y.expression);
      const d = ts.isIdentifier(y) ? a.declOf(y) : undefined;
      return d ? [d] : [];
    };
    const hit = this.heldTypes.get(e);
    if (hit) return hit;
    const out = new Set<ts.Type>();
    const names = new Set<ts.Declaration>(namesIn(e));
    const visit = (n: ts.Node): void => {
      // (An object that is written there is none: what is in it may be.)
      const t = ts.isExpression(n) && !ts.isObjectLiteralExpression(n) && !ts.isArrayLiteralExpression(n) ? a.checker.getTypeAtLocation(n) : undefined;
      if (t && !isOpen(t) && !isValue(t)) out.add(t);
      // (Of a function, what it gives: `{ at: () => proxy }`. What it does is not in there.)
      if (isFnNode(n)) for (const r of a.returnsOf(n)) r && visit(r);
      else ts.forEachChild(n, visit);
    };
    /** What is put there, and what that was taken out of. */
    const add = (x: ts.Expression | undefined): void => {
      if (!x) return;
      visit(x);
      for (const d of namesIn(x)) names.add(d);
    };
    // (It grows as it goes. Of a function, `mk().at`, what it gives.)
    for (const n of names) {
      let d: ts.Node = n;
      while (ts.isBindingElement(d)) d = d.parent.parent;
      const f = ts.isVariableDeclaration(d) && d.initializer ? skipOuter(d.initializer) : d;
      if (isFnNode(f)) for (const r of a.returnsOf(f)) add(r ?? undefined);
      if (!(ts.isVariableDeclaration(d) || ts.isParameter(d))) continue;
      add(d.initializer);
      if (ts.isVariableDeclaration(d) && ts.isForOfStatement(d.parent.parent)) add(d.parent.parent.expression);
      if (ts.isParameter(d)) {
        for (const { x } of this.callsOf(d) ?? []) add(x);
        // (`by.map((r) => r)`)
        const on = outerOf(d.parent as ts.Expression).parent;
        if (ts.isCallExpression(on) && ts.isPropertyAccessExpression(skipOuter(on.expression))) add((skipOuter(on.expression) as ts.PropertyAccessExpression).expression);
      }
      for (const r of (ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name) ? a.refsOf(n) : []) {
        let x = outerOf(r);
        while (isWrittenTo(x.parent) && x.parent.expression === x) x = outerOf(x.parent);
        // (`fill(...by)`: the elements of it.)
        const given = ts.isSpreadElement(x.parent) ? x.parent : x;
        const by = given.parent;
        // (`by.at = proxy`, `const same = by`, `by.push(proxy)`, `Object.assign(by, { at: proxy })`, `put(by, proxy)`)
        if (ts.isBinaryExpression(by) && by.operatorToken.kind === ts.SyntaxKind.EqualsToken) add(by.left === x ? by.right : by.left);
        else if (ts.isVariableDeclaration(by) && by.initializer === x && ts.isIdentifier(by.name)) names.add(by);
        else if (ts.isCallExpression(by) || ts.isNewExpression(by)) {
          // (`fill(by)`, `put(by, proxy)`: what the function puts there, by the parameter that has it.)
          const i = by.arguments?.findIndex((y) => y === given) ?? -1;
          const f = i < 0 ? undefined : this.functionOf(by.expression);
          // (After a spread, `put(...more, by)`, nobody knows which parameter has it: any from there on. `...all` has what comes at its place or later.)
          const spread = by.arguments?.findIndex(ts.isSpreadElement) ?? -1;
          const isAfter = spread >= 0 && spread <= i;
          for (const [k, p] of paramsOf(f).entries()) if (k === i || (isAfter && k >= spread) || (p.dotDotDotToken && k < i)) names.add(p);
          // (Of the language, one that is given it as an argument puts nothing there but by `Object` and `Reflect`. A ctx is given to all that asks the database.)
          const isStill = f || a.ctxPath(r) || (by.expression !== x && this.isLibrary(a.checker.getResolvedSignature(by)?.declaration) && !/^(Object|Reflect)\b/.test(by.expression.getText()));
          for (const y of isStill ? [] : (by.arguments ?? [])) visit(y);
        }
      }
    }
    const all = [...out];
    this.heldTypes.set(e, all);
    return all;
  }
  private readonly heldTypes = new Map<ts.Node, readonly ts.Type[]>();
  /** The ctx, or what Convex has on it: not what the app put there. */
  private isOfConvex(e: ts.Expression): boolean {
    const path = this.a.ctxPath(e);
    return !!path && (path.length === 1 || OF_CONVEX.has(path[1]!));
  }
  /** What comes from outside, as data: `JSON.parse(text)`, `structuredClone(row)`, `await res.json()`, `await ctx.runQuery(...)`, what a handler is given. */
  private isFromOutside(e: ts.Expression): boolean {
    const { a } = this;
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) x = skipOuter(x.expression);
    const isWaited = ts.isAwaitExpression(x);
    if (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
    if (ts.isCallExpression(x)) {
      const f = skipOuter(x.expression);
      if (isWaited && this.isOfConvex(f)) return true;
      return /^(JSON\.parse|structuredClone|.*\.json)$/s.test(f.getText()) && this.isLibrary(a.checker.getResolvedSignature(x)?.declaration);
    }
    const root = ts.isIdentifier(x) ? a.declOf(x) : undefined;
    const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
    if (init) return skipOuter(init) !== x && this.isFromOutside(init);
    let d: ts.Node | undefined = root;
    while (d && ts.isBindingElement(d)) d = d.parent.parent;
    return !!d && ts.isParameter(d) && isFnNode(d.parent) && !a.reassigned(root!) && paramsOf(d.parent)[1] === d && a.candidates.get(d.parent)?.role === "handler";
  }
  /** Every such place: a guard, a cast, an `any` that goes where a type is asked for, and a function that says what it gives by nothing that it is given. */
  private renames(): readonly Said[] {
    const { a } = this;
    const { checker } = a;
    const all: Said[] = [];
    const put = (e: ts.Expression, to: ts.Type): unknown => all.push({ e, from: checker.getTypeAtLocation(skipOuter(e)), to });
    const visit = (n: ts.Node): void => {
      // (`rows.push(...by)`, `[...by]` of an `any`: each of it.)
      if (ts.isSpreadElement(n)) {
        const x = skipOuter(n.expression);
        const [from, to] = [checker.getTypeAtLocation(x), checker.getContextualType(n)];
        // (`...all.values()` of a `Map<string, any>`: by what it gives. `...Object.values(by)` says `Row` where a list of rows is asked for, whatever `by` has.)
        const given = this.isOfLibrary(from) || checker.isArrayType(from) ? checker.getTypeArguments(from as ts.TypeReference) : [];
        const isAsked = ts.isCallExpression(x) && this.isLibrary(checker.getResolvedSignature(x)?.declaration) ? x.arguments.map((y) => checker.getTypeAtLocation(y)) : [];
        const of = [...given, ...isAsked].find((t) => t.flags & ts.TypeFlags.Any) ?? from;
        if (to && !isValue(to) && !isOpen(to) && of.flags & ts.TypeFlags.Any) all.push({ e: n.expression, from: of, to, isSpread: true });
      }
      if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) ts.isConstTypeReference(n.type) || put(n.expression, checker.getTypeFromTypeNode(n.type));
      else if (ts.isCallExpression(n)) {
        const by = checker.getResolvedSignature(n);
        const says = by && !this.isLibrary(by.declaration) ? checker.getTypePredicateOfSignature(by) : undefined;
        const e = says && (says.parameterIndex === undefined ? (isMember(skipOuter(n.expression)) ? (skipOuter(n.expression) as ts.PropertyAccessExpression).expression : undefined) : n.arguments[says.parameterIndex]);
        if (says?.type && e && !ts.isSpreadElement(e)) put(e, says.type);
        const f = this.functionOf(n.expression);
        if (f?.body && !f.asteriskToken && saysMore(f)) for (const r of a.returnsOf(f)) if (r) put(r, checker.getAwaitedType(checker.getTypeAtLocation(n)) ?? checker.getTypeAtLocation(n));
      } else if (isFnNode(n) && n.type && ts.isTypePredicateNode(n.type) && n.type.type) {
        // (`all.filter(isRow)`, and one that goes where its calls are not seen.)
        const of = n.type.parameterName.getText();
        const d = paramsOf(n).find((q) => ts.isIdentifier(q.name) && q.name.text === of);
        const lists: ts.Expression[] = [];
        if (d && (!this.callsOf(d, lists) || lists.length)) all.push({ from: checker.getTypeAtLocation(d), to: checker.getTypeFromTypeNode(n.type.type) });
      }
      ts.forEachChild(n, visit);
    };
    /** `to<T>(x: unknown): T`, and one with overloads: what it gives is of the type that its caller names. */
    const saysMore = (f: FnNode): boolean => {
      const names = (f.typeParameters ?? []).map((q) => q.name.text).filter((name) => !f.parameters.some((q) => q.type && new RegExp(`\\b${name}\\b`).test(q.type.getText())));
      return names.length > 0 || (ts.isFunctionDeclaration(f) || ts.isMethodDeclaration(f) ? (checker.getSymbolAtLocation(f.name ?? f)?.declarations?.length ?? 1) > 1 : false);
    };
    for (const sf of a.program.getSourceFiles()) if (this.isSeen(sf)) visit(sf);
    this.goes((e, to) => {
      const from = to && !isValue(to) ? checker.getTypeAtLocation(skipOuter(e)) : undefined;
      if (to && from && from.flags & ts.TypeFlags.Any) all.push({ e, from, to, isPlain: true });
      // (`const slot: Slot = row as any`)
      else if (to && from && !isOpen(to) && checker.getTypeAtLocation(e).flags & ts.TypeFlags.Any) all.push({ e, from, to });
    });
    return all;
  }
  /** Each value, and the type that is asked for where it goes: an argument, what a name or a member is given, what a function gives, an element. */
  private goes(give: (e: ts.Expression, to: ts.Type | undefined) => void): void {
    const { checker, program } = this.a;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) n.arguments?.forEach((e) => (ts.isSpreadElement(e) ? undefined : give(e, checker.getContextualType(e))));
      else if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isPropertyDeclaration(n) || ts.isPropertyAssignment(n)) && n.initializer) give(n.initializer, checker.getContextualType(n.initializer));
      else if (ts.isShorthandPropertyAssignment(n)) give(n.name, checker.getContextualType(n.name));
      else if (ts.isReturnStatement(n) && n.expression) give(n.expression, checker.getContextualType(n.expression));
      else if (ts.isArrowFunction(n) && !ts.isBlock(n.body)) give(n.body, checker.getContextualType(n.body));
      else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) give(n.right, checker.getTypeAtLocation(n.left));
      else if (ts.isArrayLiteralExpression(n)) n.elements.forEach((e) => (ts.isSpreadElement(e) ? undefined : give(e, checker.getContextualType(e))));
      ts.forEachChild(n, visit);
    };
    for (const sf of program.getSourceFiles()) if (this.isSeen(sf)) visit(sf);
  }
  /** Where a method of every `Map` may get another in its place. */
  changesMaps(): ts.Node | undefined {
    return this.written.maps;
  }
  /** Whether what `n` gives may be the prototype of `Map`, and more is done with it than to read a member of it or to see which one it is. */
  private leadsToMaps(n: ts.Node): boolean {
    const { a } = this;
    const name = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isElementAccessExpression(n) ? memberOf(n) : ts.isBindingElement(n) ? keyOf(n.propertyName ?? n.name) : undefined;
    if (name !== "prototype" && name !== "__proto__" && name !== "getPrototypeOf") return false;
    if (ts.isBindingElement(n)) return true;
    const e = n as ts.PropertyAccessExpression;
    const of = skipOuter(e.expression);
    const call = outerOf(n).parent;
    // (`Object.getPrototypeOf([])`, `rows.__proto__`: of what is no `Map`, by its type.)
    const from = name === "getPrototypeOf" ? (ts.isCallExpression(call) ? call.arguments[0] : undefined) : name === "__proto__" ? of : ts.isPropertyAccessExpression(of) && of.name.text === "constructor" ? of.expression : undefined;
    if (from && partsOf(a.checker.getTypeAtLocation(skipOuter(from))).every((t) => !isOpen(t) && !["Map", "WeakMap", "Object"].includes(t.symbol?.name ?? "") && !t.isIntersection() && this.isOfLibrary(t))) return false;
    if (name === "prototype") {
      // (`Object.setPrototypeOf(this, Missing.prototype)`, `new.target.prototype`: that of a class.)
      const d = ts.isIdentifier(of) ? a.declOf(of) : undefined;
      if (ts.isMetaProperty(of) || (d && ts.isIdentifier(of) && (ts.isClassLike(d) || (this.isLibrary(d) && !["Map", "WeakMap"].includes(of.text))))) return false;
    }
    const isRead = (x: ts.Node, depth: number): boolean => {
      const at = outerOf(x);
      const p = at.parent;
      if (isWrittenTo(p) && p.expression === at) return writeOf(p) === undefined && memberOf(p) !== undefined && memberOf(p) !== "constructor";
      if (ts.isBinaryExpression(p)) return [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(p.operatorToken.kind);
      // (`Object.create(Object.getPrototypeOf(x))`: another object, that has it.)
      if (ts.isCallExpression(p) && p.arguments[0] === at && memberName(skipOuter(p.expression)) === "create") return true;
      return depth < 2 && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && !a.reassigned(p) && a.references.of(p).every((r) => inType(r) || r === p.name || isRead(r, depth + 1));
    };
    if (name !== "getPrototypeOf") return !isRead(n, 0);
    return !(ts.isCallExpression(call) && call.expression === outerOf(n) && isRead(call, 0));
  }
  /** Those that ask a list for the key (`askedOf`). */
  private readonly listed = new Set<Handler>();
  /** Whether the app writes a member of that name to something: `x.includes = f`. (Not that an object or a class of its own has one.) */
  private isPutOver(name: string, { members } = this.written): boolean {
    return !!members.get(name)?.some((m) => !ts.isObjectLiteralElement(m) && !ts.isClassElement(m));
  }
  /** `Proxy`, or a `const` of it. */
  private isProxy(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    return ts.isIdentifier(x) && (x.text === "Proxy" || (!!init && skipOuter(init) !== x && ts.isIdentifier(skipOuter(init)) && this.isProxy(init)));
  }
  /** `list[0]`, `list[i]`. */
  private isByNumber(x: ts.Expression): boolean {
    return ts.isElementAccessExpression(x) && !!(this.a.checker.getTypeAtLocation(x.argumentExpression).flags & ts.TypeFlags.NumberLike);
  }
  private trap(all: Written, types: readonly ts.Type[], name: string | undefined, made: Trap["made"], isNew: boolean, by?: Handler): void {
    // (Of one that goes by a row, a list or a record, which are read as such, all is asked for as before.)
    const isPlain = types.some((t) => this.isKnown(t) || ["_id", "_creationTime"].some((k) => !!t.getProperty(k)) || this.a.checker.getIndexInfosOfType(t).length > 0);
    if (!types.some((t) => this.isAnything(t))) return void all.trapped.push({ types, name, made, isNew, ...(by?.isQuiet && !isPlain ? { by } : {}) });
    if (by) all.handlers.push(by);
    else {
      all.traps = true;
      // (An object that was there, by a type that a row or a list has too: `mark(row, …)` of a `mark(x: any, …)`.)
      if (!isNew && !made) all.everywhere = true;
    }
    // (A list or a row is read as one also where anything may be a `Proxy`: not one that goes by that type itself.)
    const known = types.filter((t) => !this.isAnything(t) && this.isKnown(t));
    if (known.length) all.trapped.push({ types: known, name, made, isNew });
  }
  /**
   * What the `Proxy` that `n` makes does, when nothing but a read of a member runs code there: its handler is written in it, and
   * is `{}` or has a `get` alone, which gives what the target has under that name, a text, a number, or a function of its own.
   * Undefined of any other: one that comes by a name, or has a `set`, a `has`, a spread.
   */
  private handlerOf(n: ts.NewExpression): Handler | undefined {
    const { a } = this;
    const [of, by] = n.arguments ?? [];
    const o = by && skipOuter(by);
    if (!of || n.arguments!.length !== 2 || ts.isSpreadElement(of) || !o || !ts.isObjectLiteralExpression(o) || o.properties.length > 1) return undefined;
    const [m] = o.properties;
    if (!m) return { get: undefined, gives: new Set(), made: new Set(), isQuiet: true };
    const get = ts.isMethodDeclaration(m) ? m : ts.isPropertyAssignment(m) ? skipOuter(m.initializer) : undefined;
    if (nameOf(m.name) !== "get" || !get || !isFnNode(get) || !get.body || isAsync(get) || get.asteriskToken || usesArguments(get)) return undefined;
    const params = paramsOf(get);
    if (get.parameters.some((p) => p.initializer || p.dotDotDotToken || !ts.isIdentifier(p.name) || a.reassigned(p))) return undefined;
    const target = ts.isIdentifier(skipOuter(of)) ? a.declOf(skipOuter(of) as ts.Identifier) : undefined;
    const isParam = (e: ts.Expression | undefined, i: number): boolean => !!e && !!params[i] && paramOf(a, e) === params[i];
    const isTarget = (e: ts.Expression | undefined): boolean => !!e && (isParam(e, 0) || (!!target && ts.isIdentifier(skipOuter(e)) && a.declOf(skipOuter(e) as ts.Identifier) === target && !a.reassigned(target as ts.Declaration)));
    const quiet: ts.Node[] = [];
    const made = new Set<ts.Node>();
    let gives: ReadonlySet<string> | "any" | undefined;
    let isAskingList = false;
    const inList = (e: ts.Expression): ReadonlySet<string> | undefined => {
      const names = this.askedOf(e, get);
      isAskingList ||= !!names;
      return names;
    };
    /** `Reflect.get(target, key)`, `target[key]`, or a `const` of it. */
    const isMember = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
      if (init) return this.fnAround(init) === get && isMember(init);
      if (ts.isElementAccessExpression(x)) return isTarget(x.expression) && isParam(x.argumentExpression, 1) && !!quiet.push(x);
      const callee = ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
      if (!callee || !ts.isPropertyAccessExpression(callee) || callee.name.text !== "get" || !ts.isIdentifier(callee.expression) || callee.expression.text !== "Reflect" || !this.isLibrary(a.declOf(callee.expression))) return false;
      const [on, key, self, ...more] = (x as ts.CallExpression).arguments;
      return isTarget(on) && isParam(key, 1) && (!self || isTarget(self) || isParam(self, 2)) && !more.length && !!quiet.push(x);
    };
    /** A `Proxy` of a member, made there or by a function that does nothing else: `wrap(value)`. */
    const isWrap = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      if (ts.isNewExpression(x)) return this.isProxy(x.expression) && !!x.arguments?.[0] && isMember(x.arguments[0]) && !!quiet.push(x);
      const f = ts.isCallExpression(x) && ts.isIdentifier(skipOuter(x.expression)) ? a.functionOf(x.expression) : undefined;
      return !!f && this.isMaker(f) && (x as ts.CallExpression).arguments.length === 1 && isMember((x as ts.CallExpression).arguments[0]!) && !!quiet.push(x);
    };
    const isOk = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      if (ts.isConditionalExpression(x)) return isOk(x.whenTrue) && isOk(x.whenFalse);
      if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return isOk(x.left) && isOk(x.right);
      if (isMember(x) || isWrap(x)) return true;
      const callee = ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
      if (callee && ts.isPropertyAccessExpression(callee) && callee.name.text === "bind") return isMember(callee.expression) && (x as ts.CallExpression).arguments.length === 1 && isTarget((x as ts.CallExpression).arguments[0]) && !!quiet.push(x);
      const kept = ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ? x.left : x;
      if (ts.isIdentifier(skipOuter(kept)) && this.isKeptIn(skipOuter(kept) as ts.Identifier, n, get, isWrap, quiet)) return true;
      const t = a.checker.getTypeAtLocation(x);
      if (partsOf(t).every(isValue)) return true;
      if (!isFnNode(x) && !(ts.isIdentifier(x) && a.functionOf(x))) return false;
      if (isFnNode(x)) made.add(x);
      gives = joined(gives, keysAt(a, x, inList));
      return true;
    };
    // (What it throws comes out of the read.)
    const isOff = (x: ts.Node): boolean => !made.has(x) && (x.kind === ts.SyntaxKind.ThisKeyword || x.kind === ts.SyntaxKind.SuperKeyword || ts.isThrowStatement(x) || !!ts.forEachChild(x, isOff));
    if (!a.returnsOf(get).every((r) => !r || isOk(r)) || isOff(get.body)) return undefined;
    quiet.forEach((x) => this.quiet.add(x));
    // (`Reflect.get(target, key)`, `target[key]`, `value.bind(target)`, and `inner ??= wrap(value)`, which `isKeptIn` knows: not a `Proxy`
    // of a member that is another each time.)
    const isGiven = (x: ts.Node): boolean => quiet.includes(x) && (ts.isElementAccessExpression(x) || ts.isIdentifier(x) || ts.isBinaryExpression(x) || (ts.isCallExpression(x) && ts.isPropertyAccessExpression(skipOuter(x.expression))));
    const isQuiet = (x: ts.Node): boolean => ts.isTypeNode(x) || made.has(x) || isGiven(x) || (ts.isExpressionStatement(x) && isGiven(skipOuter(x.expression))) || (ts.isExpression(x) && !!inList(x)) || ((ts.isBinaryExpression(x) ? COMPARES.has(x.operatorToken.kind) : QUIET.has(x.kind)) && !ts.forEachChild(x, (y) => (y.kind >= ts.SyntaxKind.FirstPunctuation && y.kind <= ts.SyntaxKind.LastPunctuation ? undefined : !isQuiet(y) || undefined)));
    const out: Handler = { get, gives: gives ?? new Set(), made, isQuiet: isQuiet(get.body) };
    if (isAskingList) this.listed.add(out);
    this.handling.set(get.body, out);
    return out;
  }
  /**
   * The names in the list that `get` asks for its key, `names.includes(key)`: a list of texts written where it is a `const`, or where each
   * call gives it for that parameter, and of which nothing but this is asked. Undefined: another expression, or not all is known.
   */
  private askedOf(e: ts.Expression, get: FnNode): ReadonlySet<string> | undefined {
    const { a } = this;
    const x = skipOuter(e);
    const callee = ts.isCallExpression(x) && x.arguments.length === 1 ? skipOuter(x.expression) : undefined;
    const isAsked = (y: ts.Node): y is ts.PropertyAccessExpression => ts.isPropertyAccessExpression(y) && y.name.text === "includes" && ts.isCallExpression(outerOf(y).parent) && (outerOf(y).parent as ts.CallExpression).expression === outerOf(y);
    if (!callee || !isAsked(callee)) return undefined;
    const key = paramOf(a, (x as ts.CallExpression).arguments[0]!);
    const on = skipOuter(callee.expression);
    const d = ts.isIdentifier(on) ? a.declOf(on) : undefined;
    if (!key || key !== paramsOf(get)[1] || a.reassigned(key) || !d || a.reassigned(d) || a.references.exposed(d) || !a.references.of(d).every((r) => inType(r) || isAsked(outerOf(r).parent))) return undefined;
    const isList = ts.isVariableDeclaration(d) ? ts.isIdentifier(d.name) && !!(d.parent.flags & ts.NodeFlags.Const) : ts.isParameter(d) && ts.isIdentifier(d.name) && !d.dotDotDotToken && !d.initializer;
    const lists = !isList ? undefined : ts.isParameter(d) ? this.callsOf(d)?.map((c) => c.x) : [(d as ts.VariableDeclaration).initializer];
    const names = lists?.flatMap((y) => {
      const list = y && skipOuter(y);
      return list && ts.isArrayLiteralExpression(list) ? list.elements.map((z) => (ts.isStringLiteralLike(z) ? z.text : undefined)) : [undefined];
    });
    return names?.length && !names.includes(undefined) ? new Set(names as string[]) : undefined;
  }
  /** What the `get` of a `Proxy` does to give a member of its target: the read of the `Proxy` stands for it. */
  private readonly quiet = new Set<ts.Node>();
  /** By the body of its `get`. */
  private readonly handling = new Map<ts.Node, Handler>();
  /** `(of) => new Proxy(of, …)`: a function that does nothing else. */
  private isMaker(f: FnNode): boolean {
    const { a } = this;
    const d = a.declName(f)?.parent as ts.Declaration | undefined;
    const [p, ...more] = paramsOf(f);
    if (!d || a.reassigned(d) || !p || more.length || p.initializer || p.dotDotDotToken || isAsync(f) || f.asteriskToken || !f.body) return false;
    const [s, ...others] = ts.isBlock(f.body) ? f.body.statements : [];
    const e = !ts.isBlock(f.body) ? f.body : s && !others.length && ts.isReturnStatement(s) ? s.expression : undefined;
    const x = e && skipOuter(e);
    return !!x && ts.isNewExpression(x) && this.isProxy(x.expression) && !!x.arguments?.[0] && paramOf(a, x.arguments[0]) === p;
  }
  /**
   * `inner ??= wrap(value); return inner;` in the `get` of the `Proxy` that `n` makes: a variable that it alone has, for one name
   * of one target. Whoever reads that member first makes it, and it is the same for all.
   *
   * Where `wrap` makes them all, what it makes of the member has that `get` too, and would keep its own member of that name in the same
   * variable. So nothing else in the `get` calls it, and the target is a database of Convex's, of which `system` has no `system`.
   */
  private isKeptIn(x: ts.Identifier, n: ts.NewExpression, get: FnNode, isWrap: (e: ts.Expression) => boolean, quiet: ts.Node[]): boolean {
    const { a } = this;
    const d = a.declOf(x);
    const in_ = d && this.fnAround(d);
    if (!d || !in_ || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || d.initializer || !ts.isVariableDeclarationList(d.parent) || !ts.isVariableStatement(d.parent.parent) || a.references.exposed(d)) return false;
    /** Whether a run of the function that has the variable comes to `e` once. */
    const isOnce = (e: ts.Node): boolean => {
      for (let y = e.parent; y !== in_; y = y.parent) if (ts.isSourceFile(y) || ts.isFunctionLike(y) || ts.isIterationStatement(y, false)) return false;
      return true;
    };
    if (!isOnce(d)) return false;
    let root: ts.Node | undefined;
    if (!isOnce(n)) {
      const f = this.fnAround(n);
      const calls = f && isFnNode(f) && this.isMaker(f) ? this.callsTo(f) : undefined;
      const isPut = (c: ts.Node): boolean => {
        const p = outerOf(c).parent;
        return this.fnAround(c) === get && ts.isBinaryExpression(p) && p.right === outerOf(c) && p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken && ts.isIdentifier(skipOuter(p.left)) && a.declOf(skipOuter(p.left) as ts.Identifier) === d;
      };
      const by = calls?.filter((c) => !isPut(c));
      if (by?.length !== 1 || !isOnce(by[0]!)) return false;
      if (by.length !== calls!.length) root = by[0]!;
    }
    const keys = new Set<string>();
    const is = a.references.of(d).every((r) => {
      const e = outerOf(r);
      const p = e.parent;
      const at = keysAt(a, r, (e) => this.askedOf(e, get));
      if (at === "any" || at.size !== 1 || this.fnAround(r) !== get) return false;
      at.forEach((k) => keys.add(k));
      if (ts.isReturnStatement(p)) return !!quiet.push(r);
      const up = ts.isBinaryExpression(p) ? outerOf(p).parent : undefined;
      return !!up && (ts.isExpressionStatement(up) || ts.isReturnStatement(up)) && (p as ts.BinaryExpression).left === e && (p as ts.BinaryExpression).operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken && isWrap((p as ts.BinaryExpression).right) && !!quiet.push(p);
    });
    const of = root && ts.isCallExpression(root) ? root.arguments[0] : undefined;
    return is && keys.size === 1 && (!root || (!!of && this.isDatabaseWithout(of, [...keys][0]!)));
  }
  /** Whether `e` is a database of Convex's, by its own type and not by a cast, of which the member `key` has no member of that name. */
  private isDatabaseWithout(e: ts.Expression, key: string): boolean {
    const { checker } = this.a;
    const all = this.parts(checker.getTypeAtLocation(skipOuter(e)));
    return all.length > 0 && all.every((t) => {
      const at = t.getProperty(key);
      return /^GenericDatabase(Reader|Writer)/.test(t.symbol?.name ?? "") && !!t.symbol.declarations?.every((d) => OF_SERVER.test(d.getSourceFile().fileName)) && !!at && this.parts(checker.getTypeOfSymbol(at)).every((p) => !this.isAnything(p) && !p.getProperty(key));
    });
  }
  /** Whether such a `Proxy` may give a function of its own for one of the names (undefined: for any). `by`: of those that go by a type (`handlersAt`). */
  private mayGive(names: readonly (string | undefined)[], by: readonly Handler[] = this.written.handlers): boolean {
    return by.some(({ gives }) => gives === "any" || (gives.size > 0 && names.some((k) => k === undefined || k === ANY_NAME || gives.has(k))));
  }
  /** What a read of a member of `on` runs, where that may be such a `Proxy`. */
  private handled(on: ts.Expression | ts.Declaration, own: Own, by: readonly Handler[] = []): void {
    for (const { get } of [...this.written.handlers, ...by]) if (get) this.enter({ f: get, on }, own);
  }
  /** Those that `on`, of the type `t`, may be a `Proxy` with, by what each of them goes by. */
  private handlersAt(on: ts.Expression | ts.Declaration, t: ts.Type, isWhole = true): readonly Handler[] {
    if (!this.written.trapped.some((x) => x.by)) return [];
    const from = ts.isExpression(on) && isWhole ? this.sources(on) : [{ t } as Source];
    return [...new Set(from.flatMap((x) => this.trapsAt(x.t, undefined, x.made, x.isRow).flatMap((y) => y.by ?? [])))];
  }
  /** What the object that `n` makes, or changes, goes by: its type, that of `o` which it is made of, and those of what is around it. */
  private goesBy(n: ts.Expression, o: ts.Expression | undefined, seen = new Set<ts.Node>()): ts.Type[] {
    const { checker } = this.a;
    // (What `Object.setPrototypeOf(o, p);` gives is `any`, and nobody has it.)
    let out = ts.isExpressionStatement(outerOf(n).parent) ? [] : [checker.getTypeAtLocation(n)];
    let x = n;
    for (let p = x.parent; ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p); p = p.parent) out.push(checker.getTypeAtLocation((x = p)));
    const given = checker.getContextualType(x); // (`const c: Client = new Proxy(...)`, a function that says what it returns)
    // (`any`, of `{ get(x: any, k) { ... } }`, is seen by nobody when it goes to something that has a type.)
    out = out.filter((t, i) => !(t.flags & ts.TypeFlags.Any) || (!given && i === out.length - 1));
    if (given) out.push(...partsOf(given).filter((t) => t.symbol?.name !== "PromiseLike"));
    if (o) out.push(checker.getTypeAtLocation(o));
    const all = out.flatMap((t) => partsOf(this.withThis(t))).filter((t) => !isValue(t));
    const from = o && this.atCalls(n, o, seen);
    return from ? [...all.filter((t) => t !== checker.getTypeAtLocation(o)), ...from] : all;
  }
  /**
   * What `o` goes by when it is a parameter `target: T` of the function that `n` is in: what it is given at each call, and
   * what the call gives. Undefined when it is something else, or when one of the calls is not seen.
   */
  private atCalls(n: ts.Expression, o: ts.Expression, seen: Set<ts.Node>): ts.Type[] | undefined {
    const { a } = this;
    const d = paramOf(a, o);
    const calls = d && !d.initializer && !seen.has(d) && a.checker.getTypeAtLocation(d).flags & ts.TypeFlags.TypeParameter ? this.callsOf(d) : undefined;
    if (!d || !calls) return undefined;
    seen.add(d);
    const out: ts.Type[] = [];
    let nested: ReadonlySet<string> | "any" | undefined;
    let ofMethods = false;
    for (const { call, x } of calls)
      if (ts.isNewExpression(n) && x && this.isMemberOf(call, x, n, d)) {
        nested = joined(nested, keysAt(a, call, () => undefined));
        ofMethods ||= !isNoFunctionAt(a, call, x);
      } else out.push(...this.goesBy(call, x, seen));
    if (!nested) return out;
    // (Whoever has a member of it has it by the type of that member: of `db`, `db.system`, and what is in that. A method is not
    // one, where the trap gives it bound or as it is: `if (typeof value === "function") return value.bind(target);`.)
    const all = new Set(out);
    for (const t of all) {
      if (all.size > 200) return undefined;
      for (const m of [...t.getProperties().filter((q) => nested === "any" || nested!.has(q.name)).map((q) => a.checker.getTypeOfSymbol(q)), ...a.checker.getIndexInfosOfType(t).map((q) => q.type)]) for (const y of partsOf(this.withThis(m))) if (!isValue(y) && (ofMethods || !y.getCallSignatures().length)) all.add(y);
    }
    return [...all];
  }
  /**
   * Every call of the function that has the parameter, and what is given for it there. Undefined when one may not be seen. `lists`: gets
   * those that a method of the language goes over with the function by its name (`xs.map(print)`), which gives it each element first.
   */
  private callsOf(d: ts.ParameterDeclaration, lists?: ts.Expression[]): Array<{ call: ts.CallExpression; x: ts.Expression | undefined }> | undefined {
    const { a } = this;
    if (d.dotDotDotToken || a.reassigned(d) || !isFnNode(d.parent)) return undefined;
    const f = a.declName(d.parent)?.parent as ts.Declaration | undefined;
    if (!f || a.reassigned(f) || a.references.exposed(f)) return undefined;
    const i = paramsOf(d.parent).indexOf(d);
    const out: Array<{ call: ts.CallExpression; x: ts.Expression | undefined }> = [];
    for (const r of a.references.of(f)) {
      const callee = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      const call = callee.parent;
      const list = lists && !i ? this.listOver(callee) : undefined;
      if (list) {
        lists!.push(list);
        continue;
      }
      if (!ts.isCallExpression(call) || call.expression !== callee || call.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return undefined;
      out.push({ call, x: call.arguments[i] });
    }
    return out;
  }
  private readonly sourced = new Map<ts.Expression, readonly Source[]>();
  /**
   * What `e` may be, where its type does not say: `{ note }` of `note ? { note } : {}`, what a `const` was made with, what a
   * parameter `row: object` is given at the calls of its function, what a function of the app gives. By the type of `e` as
   * soon as one of them is not seen. `names`: those that such a literal had on the way.
   */
  private sources(e: ts.Expression, names?: Set<ts.Declaration>): readonly Source[] {
    return names ? this.sourcesOf(e, names, new Set()) : this.sourcesNow(e).all;
  }
  /** `isCut`: it is asked for while what it goes by is being told (`isAsked`). */
  private sourcesNow(e: ts.Expression): { all: readonly Source[]; isCut: boolean } {
    const hit = this.sourced.get(e);
    if (hit) return { all: hit, isCut: false };
    const { out, isCut } = this.told(() => this.sourcesOf(e, new Set(), new Set()));
    if (!isCut) this.sourced.set(e, out);
    return { all: out, isCut };
  }
  /** What is being told now, and since when. */
  private readonly telling = new Map<object, number>();
  /** The first of them that was asked for again. */
  private first = Infinity;
  /** Whether that is being told now: then the answer to whatever asks for it may lack something, and is not kept. */
  private isAsked(x: object): boolean {
    const at = this.telling.get(x);
    if (at !== undefined) this.first = Math.min(this.first, at);
    return at !== undefined;
  }
  /** What `run` gives, and whether it asked for something that was being told before it. */
  private told<T>(run: () => T): { out: T; isCut: boolean } {
    const before = this.first;
    this.first = Infinity;
    const out = run();
    const isCut = this.first < this.telling.size;
    this.first = Math.min(before, this.first);
    return { out, isCut };
  }
  private tellingOf<T>(x: object, run: () => T): T {
    this.telling.set(x, this.telling.size);
    const out = run();
    this.telling.delete(x);
    return out;
  }
  private sourcesOf(e: ts.Expression, names: Set<ts.Declaration>, seen: Set<ts.Node>): readonly Source[] {
    const { a } = this;
    let x = skipOuter(e);
    const t = a.checker.getTypeAtLocation(x);
    if (partsOf(t).every(isValue)) return [];
    if (ts.isObjectLiteralExpression(x)) return [{ t, made: x }];
    const isAny = this.parts(t).some((p) => this.isAnything(p));
    // (Its type may also be one that has any member: a row of a table that is a type parameter.)
    // (Only of what is asked for: what is followed to it by a name may have been changed by that name, `Object.defineProperty(row, …)`.)
    if (!seen.size && this.isOfRow(x)) return [];
    const itself: readonly Source[] = [{ t, isRow: this.isRowItself(x) }];
    const all = (...xs: Array<ts.Expression | null | undefined>): readonly Source[] => {
      const out = xs.flatMap((y) => (y ? this.sourcesOf(y, names, seen) : []));
      return !isAny && out.some((y) => !y.made && this.parts(y.t).some((p) => this.isAnything(p))) ? itself : out;
    };
    if (ts.isConditionalExpression(x)) return all(x.whenTrue, x.whenFalse);
    if (ts.isBinaryExpression(x) && LOGICAL.has(x.operatorToken.kind)) return x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? all(x.right) : all(x.left, x.right);
    const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
    const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
    // (What is asked for already is among what is given there.)
    const once = (n: ts.Node, xs: () => ReadonlyArray<ts.Expression | null | undefined>): readonly Source[] => {
      if (seen.has(n)) return [];
      seen.add(n);
      const out = all(...xs());
      if (n === d && out.some((y) => y.made)) names.add(d);
      return out;
    };
    if (d && init) return once(d, () => [init]);
    // (Any parameter: what it is given may have more than it says, or be known better.)
    const calls = d && ts.isParameter(d) && ts.isIdentifier(d.name) ? this.callsOf(d) : undefined;
    if (d && calls) return once(d, () => [(d as ts.ParameterDeclaration).initializer, ...calls.map((y) => y.x)]);
    if (!isAny) return itself;
    const isWaited = ts.isAwaitExpression(x);
    if (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
    const f = ts.isCallExpression(x) ? this.functionOf(x.expression) : undefined;
    if (!f?.body || !a.declName(f) || f.asteriskToken || isAsync(f) !== isWaited || a.declaredAs((x as ts.CallExpression).expression).length > 1) return itself;
    return once(f, () => a.returnsOf(f));
  }
  private plainChange: boolean | undefined;
  /**
   * Whether `e` is a row, which is data all the way down, whatever type it goes by: what `ctx.db` gave, what a trigger of
   * convex-helpers is told of a write (`change`), or a member of one (`change.newDoc?.a.b`). See `isMade` for how it is followed.
   */
  private isOfRow(e: ts.Expression): boolean {
    const { trapped, traps, handlers } = this.written;
    if (!this.a.callers.triggers.length && !trapped.length && !traps && !handlers.length) return false;
    const from = this.originOf(e);
    return !!from && !from.made && this.isHere(e);
  }
  /**
   * Whether `e` is data that is made where it is seen, and stays so: a row (`isOfRow`), an object or a list written there of
   * texts, numbers and members of a row (`{ shelf: row.shelf }`, `{ ...change.newDoc }`), or what is taken out of a `Map`, a
   * `Set` or a list of nothing else. Nothing that has it, by any name, puts more than data in it (`stays`). All triggers of a
   * write are given the same object, so for that it is asked of all of them (`changesArePlain`).
   */
  private isHere(e: ts.Expression): boolean {
    const hit = this.here.get(e);
    if (hit !== undefined) return hit;
    if (this.isAsked(e)) return false;
    const { out, isCut } = this.told(() =>
      this.tellingOf(e, () => {
        const from = this.written.everywhere ? undefined : this.originOf(e);
        return !!from && (from.told || from.made || from.read) && (!from.told || this.changesArePlain()) && (!from.read || this.rowsArePlain()) && (!(from.made || from.read) || [...from.names].every((d) => this.stays(d)));
      }),
    );
    if (!isCut) this.here.set(e, out);
    return out;
  }
  /**
   * Whether `e` is the very object that the database gave, by whatever name, and not a member or an element that has been taken out
   * of something. Whoever has it may have put anything under its members, but a read of one of them runs code only where the object
   * itself was changed for that (`Object.defineProperty(row, …)`): a `Proxy` is another object.
   */
  private isRowItself(e: ts.Expression): boolean {
    if (!this.written.trapped.length || this.written.everywhere) return false;
    const from = this.originOf(e);
    return !!from && from.read && !from.made && !from.told && !from.part;
  }
  private originOf(e: ts.Expression): Origin | undefined {
    let from = this.rowOrigins.get(e);
    if (from === undefined) {
      from = { names: new Set(), told: false, made: false, read: false, part: false };
      const to = from;
      this.rowOrigins.set(e, (from = this.tellingOf(to, () => this.isMade(e, to)) ? to : null));
    } else if (from) this.isAsked(from);
    return from ?? undefined;
  }
  private readonly rowOrigins = new Map<ts.Expression, Origin | null>();
  private readonly here = new Map<ts.Expression, boolean>();
  /**
   * Whether `e` comes from there, and nowhere else. (Not whether it stays as it is.) It is followed under the names of a
   * `const`, a pattern, `??`, `||` or `? :`, as a member, an element, what `for...of` or a callback of a list has, as a
   * parameter of a function of the app that every call gives one of these, and as what such a function gives.
   */
  private isMade(e: ts.Expression, to: Origin, seen = new Set<ts.Node>()): boolean {
    const { a } = this;
    const part = (y: ts.Expression | undefined): boolean => !!y && (isValue(a.checker.getTypeAtLocation(y)) || this.isMade(y, to, seen));
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) {
      to.part = true;
      x = skipOuter(x.expression);
    }
    if (ts.isAwaitExpression(x) && this.isDbRead(x.expression)) return (to.read = true);
    if (ts.isAwaitExpression(x) || ts.isCallExpression(x)) return (ts.isCallExpression(x) && this.isMadeOfParts(x, to, seen, part)) || this.isGivenMade(x, to, seen, part);
    if (ts.isArrayLiteralExpression(x)) return (to.made = true) && x.elements.every(part);
    if (ts.isBinaryExpression(x)) return [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(x.operatorToken.kind) && part(x.left) && part(x.right);
    if (ts.isConditionalExpression(x)) return part(x.whenTrue) && part(x.whenFalse);
    if (ts.isObjectLiteralExpression(x)) {
      to.made = true;
      return x.properties.every((p) => (ts.isPropertyAssignment(p) ? !ts.isComputedPropertyName(p.name) && nameOf(p.name) !== "__proto__" && part(p.initializer) : ts.isShorthandPropertyAssignment(p) ? part(p.name) : ts.isSpreadAssignment(p) && part(p.expression)));
    }
    let d: ts.Node | undefined = ts.isIdentifier(x) ? a.declOf(x) : undefined;
    if (d && ts.isBindingElement(d)) to.part = true;
    while (d && ts.isBindingElement(d)) d = d.dotDotDotToken || d.initializer || a.reassigned(d) ? undefined : d.parent.parent;
    if (!d || a.reassigned(d as ts.Declaration)) return false;
    // (What is asked for already is among what is given there.)
    if (seen.has(d)) return true;
    seen.add(d);
    to.names.add(d as ts.Declaration);
    if (ts.isVariableDeclaration(d)) {
      if (!(ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const)) return false;
      const by = d.parent.parent;
      if (!ts.isVariableStatement(by)) to.part = true;
      return ts.isVariableStatement(by) ? part(d.initializer) : ts.isForOfStatement(by) && (by.awaitModifier ? this.isDbQuery(by.expression) && (to.read = true) : this.isListMade(by.expression, to, part));
    }
    if (!ts.isParameter(d) || d.initializer || d.dotDotDotToken || !isFnNode(d.parent)) return false;
    const list = this.listOver(d.parent);
    if (list) to.part = true;
    if (list) return paramsOf(d.parent)[0] === d && !usesArguments(d.parent) && !!to.names.add(list) && part(list);
    const isTold = a.callers.triggers.some((c) => c.arguments[1] && a.functionOf(c.arguments[1]) === d!.parent) && paramsOf(d.parent)[1] === d;
    if (isTold) to.told = true;
    else if (usesArguments(d.parent)) return false;
    const lists: ts.Expression[] = [];
    const calls = isTold ? this.callsBesides(d) : this.callsOf(d, lists);
    // (`x.map(print)`: each element of `x`.)
    if (lists.length) to.part = true;
    return !!calls && (isTold || calls.length + lists.length > 0) && calls.every((y) => part(y.x)) && lists.every((y) => !!to.names.add(y) && part(y));
  }
  /**
   * A list or an object that the language makes of what is in another, and that has nothing else: `Object.entries(x)`,
   * `Object.fromEntries(all)`, `x.filter(f)`, and `x.map(f)`, of what `f` gives.
   */
  private isMadeOfParts(x: ts.CallExpression, to: Origin, seen: Set<ts.Node>, part: (y: ts.Expression) => boolean): boolean {
    const m = skipOuter(x.expression);
    if (!ts.isPropertyAccessExpression(m) || x.arguments.some(ts.isSpreadElement) || !this.isLibrary(this.a.checker.getResolvedSignature(x)?.declaration)) return false;
    const on = skipOuter(m.expression);
    const of = ts.isIdentifier(on) && on.text === "Object" && this.isLibrary(this.a.declOf(on)) ? (OF_PARTS.has(m.name.text) && x.arguments.length === 1 ? x.arguments[0] : undefined) : KEEPS_EACH.has(m.name.text) ? m.expression : undefined;
    const f = m.name.text === "map" && x.arguments.length === 1 ? this.callback(x.arguments[0]!) : undefined;
    if (!of && (!f?.body || isAsync(f) || f.asteriskToken)) return false;
    to.made = true;
    if (of) return part(of);
    if (seen.has(f!)) return true;
    seen.add(f!);
    const all = this.a.returnsOf(f!);
    return all.length > 0 && all.every((y) => !!y && part(y));
  }
  /** `load(ctx)`, `await load(ctx)`: a function of the app, each `return` of which is one. */
  private isGivenMade(x: ts.AwaitExpression | ts.CallExpression, to: Origin, seen: Set<ts.Node>, part: (y: ts.Expression) => boolean): boolean {
    const { a } = this;
    const call = ts.isAwaitExpression(x) ? skipOuter(x.expression) : x;
    const fs = ts.isCallExpression(call) && !call.questionDotToken ? this.targets(call.expression) : undefined;
    const f = fs?.length === 1 ? fs[0] : undefined;
    if (!f?.body || !a.declName(f) || f.asteriskToken || (isAsync(f) && call === x)) return false;
    if (seen.has(f)) return true;
    seen.add(f);
    const all = a.returnsOf(f);
    return all.length > 0 && all.every((y) => !!y && ((call !== x && this.isDbRead(y) && (to.read = true)) || part(y)));
  }
  /** `ctx.db.get(id)`, `ctx.db.query("notes")...collect()`: what waits for it has rows that the database made for it. */
  private isDbRead(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const m = ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
    if (!m || !ts.isPropertyAccessExpression(m)) return false;
    return m.name.text === "get" ? this.isDb(m.expression) : QUERY_TERMINALS.has(m.name.text) && this.isDbQuery(m.expression);
  }
  private isDb(e: ts.Expression): boolean {
    const path = this.a.ctxPath(e);
    return path?.[1] === "db" && (path.length === 2 || (path.length === 3 && path[2] === "system"));
  }
  /** A query of `ctx.db` before it is asked, by calls of Convex's own. (`stream(...).map(f)` gives what `f` makes.) */
  private isDbQuery(e: ts.Expression, seen = new Set<ts.Node>()): boolean {
    let x = skipOuter(e);
    for (;;) {
      const m = ts.isCallExpression(x) ? skipOuter(x.expression) : undefined;
      if (!m || !ts.isPropertyAccessExpression(m)) break;
      if (m.name.text === "query" && this.isDb(m.expression)) return true;
      if (!NARROWS.has(m.name.text)) return false;
      x = skipOuter(m.expression);
    }
    if (ts.isConditionalExpression(x)) return this.isDbQuery(x.whenTrue, seen) && this.isDbQuery(x.whenFalse, seen);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (!d || !ts.isVariableDeclaration(d)) return false;
    if (seen.has(d)) return true;
    seen.add(d);
    return !!this.valuesIn(d)?.length && this.valuesIn(d)!.every((v) => this.isDbQuery(v, seen));
  }
  /** The list that a callback goes over, written there or by its name: `rows` of `rows.map((row) => ...)`, of `rows.map(print)`. */
  private listOver(f: ts.Node): ts.Expression | undefined {
    const at = outerOf(f);
    const call = at.parent;
    const m = ts.isCallExpression(call) && call.arguments[0] === at ? skipOuter(call.expression) : undefined;
    return m && ts.isPropertyAccessExpression(m) && EACH.has(m.name.text) && this.isLibrary(this.a.checker.getResolvedSignature(call as ts.CallExpression)?.declaration) ? m.expression : undefined;
  }
  /** The same of all that `for (... of e)` goes over: `[change.oldDoc, change.newDoc]`, `all`, `all.values()`. */
  private isListMade(e: ts.Expression, to: Origin, part: (y: ts.Expression) => boolean): boolean {
    let x = skipOuter(e);
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => !ts.isSpreadElement(y) && part(y));
    const isValues = ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && x.expression.name.text === "values" && !x.arguments.length;
    if (isValues) x = skipOuter(((x as ts.CallExpression).expression as ts.PropertyAccessExpression).expression);
    if (!isValues && this.a.checker.getTypeAtLocation(x).symbol?.name === "Map") return false;
    const list = ts.isIdentifier(x) ? this.collection(x) : undefined;
    if (!list) return !isValues && part(x);
    to.made = true;
    list.names.forEach((d) => to.names.add(d));
    return list.put.every(part);
  }
  /**
   * The `Map`, `Set` or list that `x` names, when it starts with nothing in it and every use of it is seen: what is put in it,
   * under its own name and as a parameter of the functions of the app that are given it.
   */
  private collection(x: ts.Identifier): { names: ReadonlySet<ts.Declaration>; put: readonly ts.Expression[] } | undefined {
    const { a } = this;
    const first = a.declOf(x);
    if (!first) return undefined;
    if (this.collections.has(first)) return this.collections.get(first);
    this.collections.set(first, undefined);
    const names = new Set<ts.Declaration>([first]);
    const put: ts.Expression[] = [];
    for (const d of names) {
      if (a.reassigned(d) || a.references.exposed(d)) return undefined;
      if (ts.isVariableDeclaration(d)) {
        const init = ts.isVariableStatement(d.parent.parent) && ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const && d.initializer ? skipOuter(d.initializer) : undefined;
        const isNew = !!init && (ts.isArrayLiteralExpression(init) ? !init.elements.length : ts.isNewExpression(init) && ts.isIdentifier(init.expression) && ["Map", "Set"].includes(init.expression.text) && !init.arguments?.length && this.isLibrary(a.declOf(init.expression)));
        if (!isNew) return undefined;
      } else {
        if (!ts.isParameter(d) || !ts.isIdentifier(d.name) || d.initializer || !isFnNode(d.parent) || usesArguments(d.parent)) return undefined;
        const calls = this.callsOf(d);
        if (!calls?.length) return undefined;
        for (const { x: y } of calls) {
          const of = y && skipOuter(y);
          const from = of && ts.isIdentifier(of) ? a.declOf(of) : undefined;
          if (!from) return undefined;
          names.add(from);
        }
      }
      for (const r of a.references.of(d)) {
        const e = outerOf(r);
        const p = e.parent;
        if (ts.isForOfStatement(p) && p.expression === e) continue;
        if (ts.isCallExpression(p) && p.expression !== e) {
          const f = this.functionOf(skipOuter(p.expression));
          const to = f && !p.arguments.some(ts.isSpreadElement) ? paramsOf(f)[p.arguments.indexOf(e as ts.Expression)] : undefined;
          if (!to) return undefined;
          names.add(to);
          continue;
        }
        if (!ts.isPropertyAccessExpression(p) || p.expression !== e || writeOf(p) !== undefined) return undefined;
        const call = outerOf(p).parent;
        if (!PUTS.has(p.name.text)) {
          if (!TAKES.has(p.name.text) || ts.isDeleteExpression(call)) return undefined;
          continue;
        }
        if (!ts.isCallExpression(call) || call.expression !== outerOf(p) || call.arguments.some(ts.isSpreadElement) || !this.isLibrary(a.checker.getResolvedSignature(call)?.declaration)) return undefined;
        put.push(...(p.name.text === "set" ? call.arguments.slice(1) : call.arguments));
      }
    }
    const out = { names, put };
    this.collections.set(first, out);
    return out;
  }
  private readonly collections = new Map<ts.Node, { names: ReadonlySet<ts.Declaration>; put: readonly ts.Expression[] } | undefined>();
  /** The calls of a trigger by its name, but where it is registered; undefined when one may not be seen. */
  private callsBesides(d: ts.ParameterDeclaration): Array<{ x: ts.Expression | undefined }> | undefined {
    const { a } = this;
    const f = a.declName(d.parent as FnNode)?.parent as ts.Declaration | undefined;
    if (!f) return a.callers.triggers.some((c) => skipOuter(c.arguments[1]!) === d.parent) ? [] : undefined;
    if (a.reassigned(f) || a.references.exposed(f)) return undefined;
    const out: Array<{ x: ts.Expression | undefined }> = [];
    for (const r of a.references.of(f)) {
      const x = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      const call = x.parent;
      if (!ts.isCallExpression(call) || call.arguments.some(ts.isSpreadElement)) return undefined;
      if (call.arguments[1] === x && a.callers.triggers.includes(call)) continue;
      if (call.expression !== x) return undefined;
      out.push({ x: call.arguments[1] });
    }
    return out;
  }
  /**
   * Whether what the triggers are told stays what convex-helpers made: each `Triggers` only registers and wraps, no trigger, nor
   * a function that one gives it to, puts more than data in it, and no row of the app is a `Proxy`.
   */
  private changesArePlain(): boolean {
    if (this.plainChange !== undefined) return this.plainChange;
    this.plainChange = false; // (What asks meanwhile, for what is put there, goes by the type.)
    const { a } = this;
    if (!this.rowsArePlain()) return false;
    const params = new Set<ts.Declaration>();
    for (const c of a.callers.triggers) {
      const d = a.registryOf((skipOuter(c.expression) as ts.PropertyAccessExpression).expression)!;
      const isAlone = !a.references.exposed(d) && a.references.of(d).every((r) => {
        const p = outerOf(r).parent;
        const call = outerOf(p).parent;
        return ts.isPropertyAccessExpression(p) && writeOf(p) === undefined && (p.name.text === "wrapDB" || (p.name.text === "register" && ts.isCallExpression(call) && call.expression === outerOf(p)));
      });
      const f = c.arguments.length === 2 && c.arguments[1] ? a.functionOf(c.arguments[1]) : undefined;
      if (!isAlone || !f || usesArguments(f) || paramsOf(f).some((p) => p.dotDotDotToken)) return false;
      if (paramsOf(f)[1]) params.add(paramsOf(f)[1]!);
    }
    return (this.plainChange = [...params].every((d) => this.stays(d, true)));
  }
  /** Whether no `Proxy` of the app goes by the type of a row. */
  private rowsArePlain(): boolean {
    return !this.written.trapped.some((x) => x.types.some((t) => !!t.getProperty("_creationTime")));
  }
  /**
   * Whether nothing that has what `first` names puts more than data in it, nor hands it to what is not followed: under every
   * name that it goes on by, at the calls of a function that gives it back too. (`isTold`: what triggers are told is asked for.)
   */
  private stays(first: ts.Node, isTold = false): boolean {
    const hit = isTold ? undefined : this.staying.get(first);
    if (hit !== undefined) return hit;
    const { a } = this;
    const all = new Set<ts.Node>([first]);
    const from: Origin = { names: all, told: false, made: false, read: false, part: false };
    const isText = (t: ts.Type | undefined): boolean => !!t && partsOf(t).every(isValue);
    const isPut = (y: ts.Expression): boolean => (this.isPlain(y) && !this.isTrappedIn(a.checker.getTypeAtLocation(y))) || this.isMade(y, from);
    /** `return change.newDoc;`: whoever calls it has it. */
    const goesBack = (y: ts.Expression): boolean => {
      let f: ts.Node = y;
      while (!isFnNode(f)) f = f.parent;
      if (isText(a.checker.getTypeAtLocation(y)) || a.callers.triggers.some((c) => c.arguments[1] && a.functionOf(c.arguments[1]) === f)) return true;
      const at = outerOf(f).parent;
      if (ts.isCallExpression(at) && at.expression !== outerOf(f) && this.isLibrary(a.checker.getResolvedSignature(at)?.declaration)) return !!all.add(at);
      if (a.candidates.get(f)?.role === "handler" || a.callers.isRegistered(f)) return true; // (Convex has it, as a text.)
      const calls = f.asteriskToken ? undefined : this.callsTo(f, true);
      return !!calls?.every((x) => {
        if (isText(a.checker.getAwaitedType(a.checker.getTypeAtLocation(x)))) return true;
        const up = outerOf(x).parent;
        return isAsync(f) ? ts.isAwaitExpression(up) && !!all.add(up) : !!all.add(x);
      });
    };
    const is = (d: ts.Node): boolean => {
      const { put, given, open, kept, flat, back } = this.fills(d);
      if (open === true || !put.every(isPut) || !back.every(goesBack)) return false;
      for (const x of kept) {
        const list = this.collection(x);
        const own = a.declOf(x);
        if (list) list.names.forEach((y) => all.add(y));
        else if (this.isFirstName(own)) all.add(own);
        else return false;
      }
      return [...given, ...flat].every(({ x, i }) => {
        const fs = ts.isCallExpression(x) && !x.arguments.some(ts.isSpreadElement) ? (this.targets(x.expression) ?? this.handed(x.expression)) : undefined;
        return !!fs?.length && fs.every((f) => {
          if (!f.body || usesArguments(f) || paramsOf(f).some((q) => q.dotDotDotToken)) return false;
          if (paramsOf(f)[i]) all.add(paramsOf(f)[i]!);
          return true;
        });
      });
    };
    const names = (n: ts.BindingName): ts.Node[] => (ts.isIdentifier(n) ? [n.parent] : n.elements.flatMap((y) => (ts.isBindingElement(y) ? names(y.name) : [])));
    let ok = true;
    for (const d of all) if (!(ok = ts.isVariableDeclaration(d) || ts.isParameter(d) ? names(d.name).every(is) : ts.isExpression(d) && is(d))) break;
    ok &&= (!from.told || isTold || this.changesArePlain()) && (!from.read || this.rowsArePlain());
    if (isTold) return ok;
    if (ok) for (const d of all) this.staying.set(d, true);
    else this.staying.set(first, false);
    return ok;
  }
  private readonly staying = new Map<ts.Node, boolean>();
  /** Every call of a function of the app, by its name. Undefined when one may not be seen. `isByList`: with `xs.map(f)`, which has what `f` gives. */
  private callsTo(fn: FnNode, isByList = false): ts.CallExpression[] | undefined {
    const { a } = this;
    const f = a.declName(fn)?.parent as ts.Declaration | undefined;
    if (!f || a.reassigned(f) || a.references.exposed(f)) return undefined;
    const out: ts.CallExpression[] = [];
    for (const r of a.references.of(f)) {
      const callee = outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r);
      if (!ts.isCallExpression(callee.parent) || (callee.parent.expression !== callee && !(isByList && this.listOver(callee)))) return undefined;
      out.push(callee.parent);
    }
    return out;
  }
  /**
   * Whether `e` is the name of what a `catch` caught, where nothing that the app throws may be an object that runs code when it
   * is read: then what is caught is an error, of the app, of Convex or of a package. (Not what is in it: `e.data.row`.)
   */
  private isCaught(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    return !!d && ts.isCatchClause(d.parent) && !this.a.reassigned(d) && !this.written.everywhere && this.throwsErrors();
  }
  private throwsOnly: boolean | undefined;
  private throwsErrors(): boolean {
    if (this.throwsOnly !== undefined) return this.throwsOnly;
    this.throwsOnly = false; // (asked for again on the way: `throw e`, of what it is asked for)
    const isCatchs = (e: ts.Expression): boolean => ((x) => ts.isIdentifier(x) && ((d) => !!d && ts.isCatchClause(d.parent) && !this.a.reassigned(d))(this.a.declOf(x)))(skipOuter(e));
    // (Where a `Proxy` may be of any type, `throw follow(error)`: only what is made there, or in the function that gives it.)
    const hasHandlers = this.written.handlers.length > 0 || this.written.trapped.some((t) => t.by);
    const isMade = (e: ts.Expression, seen: readonly ts.Node[] = []): boolean => {
      const x = skipOuter(e);
      const next = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
      if (isCatchs(x) || isValue(this.a.checker.getTypeAtLocation(x))) return true;
      if (next && next !== x) return isMade(next, seen);
      if (ts.isConditionalExpression(x)) return isMade(x.whenTrue, seen) && isMade(x.whenFalse, seen);
      if (ts.isNewExpression(x)) return !this.isProxy(x.expression);
      const f = ts.isCallExpression(x) ? this.a.functionOf(x.expression) : undefined;
      return !!f && !seen.includes(f) && this.a.returnsOf(f).every((r) => !!r && isMade(r, [...seen, f]));
    };
    const isError = (e: ts.Expression): boolean => !ts.isSpreadElement(e) && (isCatchs(e) || (!this.isTrap(e) && (!hasHandlers || isMade(e))));
    // (`new Promise((done, fail) => ...)`: `fail(x)`, and nothing else is done with it.)
    const fails = (n: ts.NewExpression): boolean => {
      const f = n.arguments?.[0] && skipOuter(n.arguments[0]);
      if (!f || !isFnNode(f) || usesArguments(f) || paramsOf(f).some((q) => q.dotDotDotToken)) return false;
      const by = paramsOf(f)[1];
      return !by || (ts.isIdentifier(by.name) && this.a.references.of(by).every((y) => ts.isCallExpression(y.parent) && y.parent.expression === y && y.parent.arguments.every(isError)));
    };
    return (this.throwsOnly = this.written.thrown.every(isError) && this.written.promises.every(fails));
  }
  /** Whether a read of `e` (of one of the members `names`; undefined: of any) runs code that is not seen. */
  private isTrap(e: ts.Expression, names?: readonly (string | undefined)[]): boolean {
    return this.written.trapped.length > 0 && this.sources(e).some((x) => this.isTrapped(x.t, names, x.made, x.isRow)) && !this.isHere(e) && !this.isCaught(e);
  }
  /** The same of `e` and of all that is in it, for what reads all of that: `JSON.stringify({ client })`. `quiet`: takes those of which it is known what a read runs. */
  private isTrapIn(e: ts.Expression, quiet: Set<Handler>, seen = new Set<ts.Node>()): boolean {
    if (!this.written.trapped.length || this.isPlain(e) || this.isHere(e)) return false;
    const x = skipOuter(e);
    if (ts.isArrayLiteralExpression(x)) return x.elements.some((y) => this.isTrapIn(ts.isSpreadElement(y) ? y.expression : y, quiet, seen));
    const names = new Set<ts.Declaration>();
    const all = this.sources(e, names);
    if (!all.some((y) => y.made)) return all.some((y) => this.isTrappedIn(y.t, quiet));
    // (What is put in it later, by one of its names.)
    const later: Fills[] = [];
    for (const d of names) {
      const f = this.fills(d);
      later.push(f);
      // (A function that is given it, and gives nothing back that it may be in: what it puts there counts too.)
      for (const { x: call, f: to, i } of f.given) {
        const p = paramsOf(to)[i];
        if (p && ts.isIdentifier(p.name) && !p.dotDotDotToken && isValue(this.a.checker.getTypeAtLocation(call))) names.add(p);
        else f.open = true;
      }
    }
    if (later.some((f) => f.open)) return this.isTrappedIn(this.a.checker.getTypeAtLocation(e), quiet);
    return [...all, ...later.flatMap((f) => f.put)].some((y) => {
      if ("kind" in y) {
        // (`by.box = box;`: what `box` is in is filled with `box`. One that is asked for already has its answer there.)
        if (seen.has(y)) return false;
        if (!ts.isObjectLiteralExpression(y)) seen.add(y);
        return this.isTrapIn(y, quiet, seen);
      }
      if (!y.made) return this.isTrappedIn(y.t, quiet);
      if (isNotQuiet(this.trapsAt(y.t, undefined, y.made), quiet)) return true;
      if (seen.has(y.made)) return false;
      seen.add(y.made);
      return y.made.properties.some((p) => (ts.isPropertyAssignment(p) ? this.isTrapIn(p.initializer, quiet, seen) : ts.isShorthandPropertyAssignment(p) ? this.isTrapIn(p.name, quiet, seen) : ts.isSpreadAssignment(p) && this.isTrapIn(p.expression, quiet, seen)));
    });
  }
  /** Whether `call`, in the `get` of the `Proxy` that `n` makes of `d`, is given (`x`) a member of `d`, and what it gives goes back from there only. */
  private isMemberOf(call: ts.Expression, x: ts.Expression, n: ts.NewExpression, d: ts.ParameterDeclaration): boolean {
    const { a } = this;
    const by = n.arguments?.[1] && skipOuter(n.arguments[1]);
    const m = by && ts.isObjectLiteralExpression(by) ? by.properties.find((p) => nameOf(p.name) === "get") : undefined;
    const trap = m && ts.isPropertyAssignment(m) ? skipOuter(m.initializer) : m;
    if (!trap || !isFnNode(trap)) return false;
    x = skipOuter(x);
    x = skipOuter((ts.isIdentifier(x) && a.constInit(x)) || x);
    const isGet = ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && x.expression.name.text === "get" && ts.isIdentifier(x.expression.expression) && x.expression.expression.text === "Reflect" && this.isLibrary(a.declOf(x.expression.expression));
    const on = isGet ? (x as ts.CallExpression).arguments[0] : ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) ? x.expression : undefined;
    const of = on && paramOf(a, on);
    return !!of && (of === d || (of === paramsOf(trap)[0] && !a.reassigned(of))) && this.goesBack(call, trap, new Set());
  }
  /** Whether `e` goes nowhere but back from `f`: `return e;`, `kept ??= e; return kept;`. */
  private goesBack(e: ts.Expression, f: FnNode, seen: Set<ts.Node>): boolean {
    const x = outerOf(e);
    const p = x.parent;
    if (ts.isIfStatement(p) || (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken)) return true;
    if (ts.isReturnStatement(p) || p === f) {
      let of: ts.Node = p;
      while (!isFnNode(of)) of = of.parent;
      return of === f;
    }
    if (ts.isConditionalExpression(p)) return p.condition === x || this.goesBack(p, f, seen);
    const isSet = ts.isBinaryExpression(p) && [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken].includes(p.operatorToken.kind);
    if (ts.isBinaryExpression(p) && !isSet) return LOGICAL.has(p.operatorToken.kind) && this.goesBack(p, f, seen);
    const to = isSet ? skipOuter(p.left) : undefined;
    const v = to && ts.isIdentifier(to) ? this.a.declOf(to) : ts.isVariableDeclaration(p) && p.initializer === x ? p : undefined;
    if (!v || !ts.isVariableDeclaration(v) || !ts.isIdentifier(v.name) || this.a.references.exposed(v) || (isSet && !ts.isExpressionStatement(outerOf(p).parent) && !this.goesBack(p, f, seen))) return false;
    if (seen.has(v)) return true;
    seen.add(v);
    return this.a.references.of(v).every((r) => {
      const w = outerOf(r).parent;
      return writeOf(r) === undefined ? this.goesBack(r, f, seen) : ts.isBinaryExpression(w) && (ts.isExpressionStatement(outerOf(w).parent) || this.goesBack(w, f, seen));
    });
  }
  /**
   * Whether `n` names what puts a getter, or another prototype, on an object that may be any: `Object.defineProperty` that is not called
   * there (`defines`), `const { defineProperty } = Object`, and `Object[name]`, which may be each of them.
   */
  private putsTrap(n: ts.Node, all: Written): boolean {
    if (ts.isBindingElement(n)) return ts.isObjectBindingPattern(n.parent) && TRAPS.has(nameOf(n.propertyName ?? n.name) ?? "");
    // (`({ defineProperty: put } = Object)`)
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && TRAPS.has(nameOf(n.name) ?? "")) {
      const to = outerOf(n.parent);
      return ts.isBinaryExpression(to.parent) && to.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && to.parent.left === to;
    }
    if (ts.isPropertyAccessExpression(n)) return TRAPS.has(n.name.text) && !this.defines(n, n.name.text, all);
    if (!ts.isElementAccessExpression(n)) return false;
    const key = skipOuter(n.argumentExpression);
    if (!ts.isStringLiteralLike(key)) return ["Object", "Reflect"].includes(this.globalOf(n.expression) ?? "");
    return TRAPS.has(key.text) && !this.defines(n, key.text, all);
  }
  /** `Object.defineProperty(o, key, descriptor)` and the like (`method`), called there: false when it may be of any object. */
  private defines(n: ts.PropertyAccessExpression | ts.ElementAccessExpression, method: string, all: Written): boolean {
    const on = skipOuter(n.expression);
    const call = outerOf(n).parent;
    if (!ts.isIdentifier(on) || !["Object", "Reflect"].includes(on.text) || !this.isLibrary(this.a.declOf(on)) || !ts.isCallExpression(call) || skipOuter(call.expression) !== n) return false;
    const [o, second, third] = call.arguments;
    if (!o || !second || call.arguments.some(ts.isSpreadElement)) return false;
    const [of] = ofLibrary(o);
    if (of && this.isLibrary(this.a.declOf(of))) return false; // (`Object.defineProperty(Array.prototype, ...)`)
    const types = this.goesBy(call, o);
    const by = skipOuter(second);
    const to = this.sources(o);
    // (`this` of a class, and its `prototype`, are no object literal.)
    const isOfClass = o.kind === ts.SyntaxKind.ThisKeyword ? ts.isClassLike(thisOf(o)) || ts.isClassLike(thisOf(o).parent) : ts.isPropertyAccessExpression(o) && o.name.text === "prototype" && ts.isIdentifier(o.expression) && !!this.a.declOf(o.expression) && ts.isClassLike(this.a.declOf(o.expression)!);
    const made = isOfClass ? new Set<ts.Node>() : to.every((y) => y.made) ? new Set<ts.Node>(to.map((y) => y.made!)) : undefined;
    if (method === "setPrototypeOf") {
      if (by.kind !== ts.SyntaxKind.NullKeyword && !(skipOuter(o).kind === ts.SyntaxKind.ThisKeyword && this.isOwnPrototype(by))) this.trap(all, types, undefined, made, false);
      return true;
    }
    const put = (key: string | undefined, e: ts.Expression | undefined): void => {
      const d = e && skipOuter(e);
      if (!d || !ts.isObjectLiteralExpression(d) || !d.properties.every((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) && DATA.has(nameOf(p.name)!))) return this.trap(all, types, key, made, false);
      // (It runs nothing: it is a member that is set there.)
      const value = d.properties.find((p) => nameOf(p.name) === "value");
      if (!value) return;
      push(all.members, key ?? ANY_NAME, value);
      all.defined.set(value, types);
      if (key !== "@@iterator" && key !== "@@asyncIterator") return;
      all.iterators.push(undefined);
      all.iterated.push(...types);
    };
    if (method === "defineProperty") put(ts.isStringLiteralLike(by) ? by.text : symbolIn(by), third);
    else if (method !== "defineProperties") return false;
    else if (!ts.isObjectLiteralExpression(by)) this.trap(all, types, undefined, made, false);
    else for (const p of by.properties) {
      const key = ts.isSpreadAssignment(p) ? undefined : nameOf(p.name);
      put(key === ANY_NAME ? undefined : key, ts.isPropertyAssignment(p) ? p.initializer : undefined);
    }
    return true;
  }
  /** `Object.assign(o, v)`, `Object.setPrototypeOf(o, v)`, `Reflect.set(o, key, v)`, of a `v` that may be anything: `o` has it as a member then, under any name. */
  private puts(n: ts.CallExpression, all: Written): void {
    const f = skipOuter(n.expression);
    const on = ts.isPropertyAccessExpression(f) ? skipOuter(f.expression) : undefined;
    if (!on || !ts.isIdentifier(on) || !["Object", "Reflect"].includes(on.text) || !this.isLibrary(this.a.declOf(on))) return;
    const [o, ...given] = n.arguments;
    const name = memberName(f);
    const key = name === "set" && given[0] ? skipOuter(given[0]) : undefined;
    const vs = name === "assign" ? given : name === "setPrototypeOf" ? given.slice(0, 1) : key ? given.slice(1, 2) : [];
    for (const v of vs) {
      const { checker } = this.a;
      if (!o || !isOpen(checker.getTypeAtLocation(v))) continue;
      const by = ts.isSpreadElement(v) ? n : v; // (`...parts`)
      push(all.members, key && ts.isStringLiteralLike(key) ? key.text : ANY_NAME, by);
      all.defined.set(by, [checker.getTypeAtLocation(o)]);
    }
  }
  /** `new.target.prototype`, or the `prototype` of the class it is written in: what the object has already. */
  private isOwnPrototype(e: ts.Expression): boolean {
    if (!ts.isPropertyAccessExpression(e) || e.name.text !== "prototype") return false;
    const x = skipOuter(e.expression);
    let c: ts.Node = e;
    while (c.parent && !ts.isClassLike(c)) c = c.parent;
    return ts.isMetaProperty(x) || (ts.isIdentifier(x) && this.a.declOf(x) === c);
  }
  /** `this`: of its class. */
  private withThis(t: ts.Type): ts.Type {
    return t.flags & ts.TypeFlags.TypeParameter && t.symbol && t.symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface) ? (this.a.checker.getBaseConstraintOfType(t) ?? t) : t;
  }
  /** `any`, `{}`, a type parameter, a record of anything: a value of any type may go by it. */
  private isAnything(t: ts.Type): boolean {
    if (t.isIntersection()) return t.types.every((p) => this.isAnything(p));
    const of = t.flags & ts.TypeFlags.Object ? this.a.checker.getIndexInfosOfType(t) : [];
    return isOpen(t) && (!of.length || of.some((i) => !!(i.type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))));
  }
  /** The parts of a union, and of a type parameter those of what it extends: whatever is behind `T extends Settings` has its members. */
  private parts(t: ts.Type): readonly ts.Type[] {
    return partsOf(t).flatMap((p) => (p.flags & (ts.TypeFlags.Instantiable | ts.TypeFlags.Intersection) ? partsOf(this.a.checker.getBaseConstraintOfType(p) ?? p) : [p]));
  }
  private readonly traps = new Map<ts.Type, readonly Trap[]>();
  /** Whether a value of the type may be an object of which a read (of one of the members `names`; undefined: of any) runs code. */
  private isTrapped(t: ts.Type, names?: readonly (string | undefined)[], made?: ts.Node, isRow = false): boolean {
    return this.trapsAt(t, names, made, isRow).some((x) => !x.by);
  }
  /** Those that a value of the type may be; `by`: the ones of which it is known what a read of a member runs. */
  private trapsAt(t: ts.Type, names?: readonly (string | undefined)[], made?: ts.Node, isRow = false): readonly Trap[] {
    const { trapped } = this.written;
    if (!trapped.length) return [];
    let mine = this.traps.get(t);
    if (!mine) {
      const ps = this.parts(t).filter((p) => !isValue(p));
      mine = trapped.filter((x) => ps.some((p) => this.isAnything(p) || x.types.some((y) => this.isOneOf(p, y)) || [...(x.said ?? [])].some((y) => this.isEither(p, y))));
      this.traps.set(t, mine);
    }
    return mine.filter((x) => (!isRow || !x.isNew || this.mayGiveRow(x, t)) && (!made || !x.made || x.made.has(made)) && (x.name === undefined || !names || names.some((k) => k === undefined || k === ANY_NAME || k === x.name)));
  }
  /** Whether such a new object may be what the app's own `db.get` gives for a row that goes by `t`: by a type that a row has too. */
  private mayGiveRow({ types }: Trap, t: ts.Type): boolean {
    return types.some((y) => this.isAnything(y) || ["_id", "_creationTime"].some((k) => !!y.getProperty(k)) || this.a.checker.getIndexInfosOfType(y).length > 0 || this.a.checker.isTypeAssignableTo(t, y));
  }
  /** Whether one value may be of both: one type is the wider of the two, or has every member that the other asks for. */
  private isOneOf(a: ts.Type, b: ts.Type): boolean {
    const { checker } = this.a;
    if (this.isEither(a, b)) return true;
    const isBeside = this.isRowBeside(a, b) || this.isRowBeside(b, a);
    const has = (x: ts.Type, y: ts.Type): boolean => {
      const all = y.getProperties();
      const of = checker.getIndexInfosOfType(x);
      // (A list has a member by a number, not by a name.)
      const is = (q: ts.Symbol): boolean => !!x.getProperty(q.name) || of.some((i) => (!(i.keyType.flags & ts.TypeFlags.Number) || /^\d+$/.test(q.name)) && this.isEither(checker.getTypeOfSymbol(q), i.type));
      return all.some(is) && all.every((q) => q.flags & ts.SymbolFlags.Optional || is(q));
    };
    return (!isBeside && (has(a, b) || has(b, a))) || this.modelsOf(b).some((m) => fits(m, a));
  }
  /**
   * Whether `row` is what has an `_id`, a text, as a row does, and `other` one of the closed list of Convex's own that a ctx has,
   * none of which has one. Asked for since what has any member by its type (`{ [x: string]: any; _id: Id<T> }`, the row of a
   * table that is a type parameter) has those of a database too. Not of a row that names one of its members itself, nor where the
   * app may give an `_id` to such an object (`takesId`). (Nothing else is known to be no row by its type: a class with a
   * method, of which the constructor traps `this`, may be extended by one that has an `_id`. So may a database
   * that the app makes itself: `modelsOf`.)
   */
  private isRowBeside(row: ts.Type, other: ts.Type): boolean {
    const { checker } = this.a;
    const id = row.getProperty("_id");
    if (!id || id.flags & ts.SymbolFlags.Optional || row.getCallSignatures().length || row.getConstructSignatures().length) return false;
    const isText = (t: ts.Type): boolean => !!(t.flags & ts.TypeFlags.StringLike) || (t.isIntersection() && t.types.some(isText));
    if (!partsOf(checker.getTypeOfSymbol(id)).every(isText)) return false;
    if (!CAPABILITY.test(other.symbol?.name ?? "") || !other.symbol.declarations?.length || !other.symbol.declarations.every((d) => OF_SERVER.test(d.getSourceFile().fileName))) return false;
    return !other.getProperties().some((q) => row.getProperty(q.name)) && !this.takesId(other) && !this.modelsOf(other).some((m) => !!m.getProperty("_id")) && !this.mayBeGiven(other.symbol.name);
  }
  private rowLike: ReadonlySet<string> | undefined;
  /**
   * Whether the app gives a value that may be a row (one of any type, one that has any member, one that has an `_id`) where
   * Convex's `name` (`GenericDatabaseReader`) is asked for, or says by a cast that it is one: `watch(row as any)`,
   * `watch(JSON.parse(text))`. So too where a ctx is asked for, which has one.
   */
  private mayBeGiven(name: string): boolean {
    const { checker, program } = this.a;
    const kindOf = (t: ts.Type): string | undefined => {
      const s = t.symbol ?? t.aliasSymbol;
      return s && CAPABILITY.test(s.name) && s.declarations?.every((d) => OF_SERVER.test(d.getSourceFile().fileName)) ? /Database|Table|Scheduler|Storage|Auth/.exec(s.name)?.[0] : undefined;
    };
    if (!this.rowLike) {
      const all = new Set<string>();
      const give = (e: ts.Expression, to: ts.Type | undefined): void => {
        const kinds = to ? this.parts(to).filter((p) => !isValue(p)).flatMap((p) => [kindOf(p), ...["db", "scheduler", "storage", "auth"].map((k) => { const q = isOpen(p) ? undefined : p.getProperty(k); return q && kindOf(checker.getNonNullableType(checker.getTypeOfSymbol(q))); })]).filter((k) => k !== undefined && !all.has(k)) : [];
        if (!kinds.length || this.a.ctxPath(e)) return;
        const isRowLike = (p: ts.Type): boolean => this.isAnything(p) || (!isValue(p) && (!!p.getProperty("_id") || checker.getIndexInfosOfType(p).length > 0));
        if (this.parts(checker.getTypeAtLocation(skipOuter(e))).some(isRowLike)) for (const k of kinds) all.add(k!);
      };
      const visit = (n: ts.Node): void => {
        if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) give(n.expression, checker.getTypeFromTypeNode(n.type));
        ts.forEachChild(n, visit);
      };
      this.goes(give);
      for (const sf of program.getSourceFiles()) if (this.isSeen(sf)) visit(sf);
      this.rowLike = all;
    }
    return this.rowLike.has(/Database|Table|Scheduler|Storage|Auth/.exec(name)?.[0] ?? "");
  }
  private ids: readonly ts.Type[] | undefined;
  /** Whether what is a `t` may be given an `_id`, by that name or by one that is not known: `x._id = id`, `Reflect.set(x, key, id)`. */
  private takesId(t: ts.Type): boolean {
    if (!this.ids) {
      const all = new Set<ts.Type>();
      const on = (e: ts.Expression): void => this.sources(e).forEach((x) => x.made || this.parts(x.t).forEach((p) => isValue(p) || all.add(p)));
      const isId = (key: ts.Expression | undefined): boolean => !key || !partsOf(this.a.checker.getTypeAtLocation(key)).every((p) => p.isStringLiteral() && p.value !== "_id");
      const visit = (n: ts.Node): void => {
        if (ts.isPropertyAccessExpression(n) && n.name.text === "_id" && writeOf(n) !== undefined) on(n.expression);
        else if (ts.isElementAccessExpression(n) && writeOf(n) !== undefined && !this.isByNumber(n) && isId(n.argumentExpression)) on(n.expression);
        else if (ts.isCallExpression(n) && n.arguments[0]) {
          const name = memberName(n.expression);
          const isGiven = name === "assign" ? n.arguments.slice(1).some((y) => ts.isSpreadElement(y) || this.parts(this.a.checker.getTypeAtLocation(y)).some((p) => this.isAnything(p) || !!p.getProperty("_id") || this.a.checker.getIndexInfosOfType(p).length > 0)) : name === "defineProperties" || name === "setPrototypeOf" || ((name === "defineProperty" || (name === "set" && ofLibrary(n.expression)[0]?.text === "Reflect")) && isId(n.arguments[1]));
          if (isGiven) ts.isSpreadElement(n.arguments[0]) ? all.add(this.a.checker.getAnyType()) : on(n.arguments[0]);
        }
        ts.forEachChild(n, visit);
      };
      for (const sf of this.a.program.getSourceFiles()) if (this.isSeen(sf)) visit(sf);
      this.ids = [...all];
    }
    return this.ids.some((p) => this.isAnything(p) || this.a.checker.isTypeAssignableTo(t, p));
  }
  private readonly models = new Map<ts.Type, readonly ts.Type[]>();
  private kinds: ReadonlySet<ts.Type> | undefined;
  /** What the app declares or writes that is a `t`, and may have more than `t` says: `class Model extends Base { title }`. */
  private modelsOf(t: ts.Type): readonly ts.Type[] {
    const { checker, program } = this.a;
    if (!this.kinds) {
      const all = new Set<ts.Type>();
      const visit = (n: ts.Node): void => {
        const s = ts.isClassLike(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) ? checker.getSymbolAtLocation(n.name ?? n) ?? (n as ts.ClassExpression & { symbol?: ts.Symbol }).symbol : undefined;
        if (s) partsOf(checker.getDeclaredTypeOfSymbol(s)).forEach((p) => all.add(p));
        else if (ts.isObjectLiteralExpression(n) || (ts.isCallExpression(n) && memberName(n.expression) === "assign")) all.add(checker.getTypeAtLocation(n));
        ts.forEachChild(n, visit);
      };
      for (const sf of program.getSourceFiles()) if (this.isSeen(sf)) visit(sf);
      this.kinds = all;
    }
    let hit = this.models.get(t);
    if (!hit) this.models.set(t, (hit = [...this.kinds].filter((k) => k !== t && !isValue(k) && fits(k, t))));
    return hit;
  }
  private isEither(a: ts.Type, b: ts.Type): boolean {
    return this.a.checker.isTypeAssignableTo(a, b) || this.a.checker.isTypeAssignableTo(b, a);
  }
  /** The same of all that is in it. */
  private isTrappedIn(t: ts.Type, quiet?: Set<Handler>, seen = new Set<ts.Type>()): boolean {
    if (!this.written.trapped.length) return false;
    const { checker } = this.a;
    return this.parts(t).some((p) => {
      if (isValue(p) || seen.has(p)) return false;
      seen.add(p);
      if (isNotQuiet(this.trapsAt(p), quiet) || seen.size > 200) return true;
      const args = (p as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(p as ts.TypeReference) : [];
      return [...args, ...(this.isKnown(p) && !p.getProperty("_creationTime") ? [] : [...p.getProperties().map((q) => checker.getTypeOfSymbol(q)), ...checker.getIndexInfosOfType(p).map((i) => i.type)])].some((x) => this.isTrappedIn(x, quiet, seen));
    });
  }
  /** `"name" in e`, `e instanceof C`, `e[0]`, `for (const k in e)`: nothing of the language's own runs code there. */
  private asked(e: ts.Expression, all: () => void): void {
    if (this.a.ctxPath(e)) return;
    const { traps, everywhere } = this.written;
    // (One that goes by `any` may be behind any type, as for `access`.)
    if (this.isTrap(e) || (traps && !this.isKnown(this.a.checker.getTypeAtLocation(e)) && (everywhere || !(this.isRow(e) || this.isHere(e))))) all();
  }
  /** The accessors that a read of (or a write to) the member may run. `name` undefined: any of them, or all. */
  private access(kind: "get" | "set", on: ts.Expression | ts.Declaration, name: string | undefined, t: ts.Type, own: Own, all: () => void, value?: ts.Expression, isWhole = true): void {
    const { accessors, traps, handlers } = this.written;
    if (ts.isExpression(on) && this.a.ctxPath(on)) return;
    // (`Object.prototype.hasOwnProperty`: of the language's own too, which nothing in the app has changed.)
    if (kind === "get" && !this.written.everywhere && ts.isExpression(on) && this.isPrototype(skipOuter(on))) return;
    // (`Object.keys`: the language's own.)
    if (!(ts.isIdentifier(on) && this.isLibrary(this.a.declOf(on)))) {
      if (ts.isExpression(on) && isWhole ? this.isTrap(on, [name]) : this.isTrapped(t, [name])) return all();
      const by = this.handlersAt(on, t, isWhole);
      if (by.length && (kind === "set" || this.mayGive([name], by))) return all();
      for (const { get } of by) if (get) this.enter({ f: get, on }, own);
    }
    if ((!accessors.size && !traps && !handlers.length) || this.isKnown(t)) return;
    if ((traps || handlers.length) && !(ts.isExpression(on) && isWhole && !this.written.everywhere && (this.isRow(on) || this.isHere(on)))) {
      if (traps) return all();
      if (kind === "get") {
        // (A function of its own, that is called somewhere by the name that the target has for one.)
        const ps = this.parts(t).flatMap((p) => (isValue(p) ? [] : name === undefined ? p.getProperties() : (p.getProperty(name) ?? [])));
        if (this.mayGive([name]) && ps.some((q) => partsOf(this.a.checker.getTypeOfSymbol(q)).some((p) => p.getCallSignatures().length + p.getConstructSignatures().length > 0))) return all();
        this.handled(on, own);
      }
    }
    const from = ts.isExpression(on) && isWhole ? this.sources(on) : [{ t }];
    for (const g of name === undefined ? [...accessors.values()].flat() : [...(accessors.get(name) ?? []), ...(accessors.get(ANY_NAME) ?? [])])
      if (ts.isGetAccessor(g) === (kind === "get") && from.some((x) => (x.made ? g.parent === x.made : this.mayBe(g.parent, x.t)))) g.body ? this.enter({ f: g, on, value }, own) : all();
  }
  /** Whether `e` is a row of a table wherever it comes from, also where it goes by a part of its type: `record: Pick<Doc<"notes">, "title">`. */
  private isRow(e: ts.Expression): boolean {
    const from = this.sources(e);
    return from.length > 0 && from.every((x) => !x.made && partsOf(x.t).every((p) => isValue(p) || !!p.getProperty("_creationTime")));
  }
  /** Whether `e` is written there, of nothing but data: `{ a: [doc.body] }`. */
  private isPlain(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (ts.isArrayLiteralExpression(x)) return x.elements.every((y) => this.isPlain(ts.isSpreadElement(y) ? y.expression : y));
    if (!ts.isObjectLiteralExpression(x)) return this.isData(this.a.checker.getTypeAtLocation(x));
    return x.properties.every((y) => (ts.isPropertyAssignment(y) ? this.isPlain(y.initializer) : ts.isShorthandPropertyAssignment(y) ? this.isPlain(y.name) : ts.isSpreadAssignment(y) && this.isPlain(y.expression)));
  }
  private enter(c: Call, own: Own): void {
    own.runs.push(c.f.body!, ...c.f.parameters);
    own.calls.push(c);
  }
  /** `{ next }`, `[first]`, `{ ...rest }` of a pattern. */
  private taken(x: ts.BindingElement, read: (on: ts.Expression | ts.Declaration, name: string | undefined, t: ts.Type, isWhole: boolean) => void, own: Own, all: () => void): void {
    const v = ownerOf(x) as ts.VariableDeclaration | ts.ParameterDeclaration;
    const loop = ts.isVariableDeclaration(v) && ts.isForOfStatement(v.parent.parent) ? v.parent.parent.expression : undefined;
    const on = loop ?? (ts.isVariableDeclaration(v) ? v.initializer : undefined) ?? v;
    const t = this.a.checker.getTypeAtLocation(x.parent);
    if (ts.isArrayBindingPattern(x.parent)) this.over(on, own, all, t);
    else read(on, x.dotDotDotToken ? undefined : nameOf(x.propertyName ?? (x.name as ts.Identifier)), t, v.name === x.parent && !loop);
  }
  /** `e` is gone over: `for (const x of e)`, `[...e]`. */
  private over(e: ts.Expression | ts.Declaration, own: Own, all: () => void, t = this.a.checker.getTypeAtLocation(e)): void {
    if (ts.isExpression(e)) {
      const x = skipOuter(e);
      if (this.a.isQueryValue(e)) return this.query(e, own);
      // (A generator that is called there: read with the call. And what the language gives.)
      if (ts.isCallExpression(x) && (this.functionOf(x.expression)?.asteriskToken || this.isLibrary(this.a.checker.getResolvedSignature(x)?.declaration))) return;
      // (One that was called elsewhere runs here.)
      const { calls, isAll } = this.a.generators.given(e);
      if (isAll) return calls.forEach((c) => this.call(c, own, e, all));
    }
    const isIt = ts.isExpression(e) && t === this.a.checker.getTypeAtLocation(e);
    if (isIt ? this.isTrap(e) : this.isTrapped(t)) return all();
    const by = this.handlersAt(e, t, isIt);
    const isAtOnce = (p: ts.Type): boolean => isValue(p) || this.a.checker.isArrayType(p) || this.a.checker.isTupleType(p) || (this.isOfLibrary(p) && !LAZY.test(p.symbol.name));
    const ps = this.parts(t);
    this.stepped(e, ps.filter((p) => !isAtOnce(p)), own);
    if (this.written.iterated.some((y) => ps.some((p) => !isValue(p) && (isOpen(p) || isOpen(y) || this.isOneOf(p, y))))) return all();
    if (by.length === 0 && ps.every(isAtOnce)) return;
    if ([this.written.handlers, by].some((x) => this.mayGive(["@@iterator", "@@asyncIterator"], x))) return all();
    this.handled(e, own, by);
    if (ps.some((p) => !isAtOnce(p) && (this.isOfPackage(p) || this.mayIterate(p)))) all();
  }
  /** What the app writes for how `e`, one of `ps`, is gone over runs there: `[Symbol.iterator]() { ... }`. */
  private stepped(e: ts.Expression | ts.Declaration, ps: readonly ts.Type[], own: Own): void {
    if (ps.length && this.written.iterators.length)
      for (const m of ITERATORS.flatMap((k) => this.written.members.get(k) ?? [])) {
        const f = this.codeOf(m);
        if (f?.body && ps.some((p) => this.isLater(m) || isOpen(p) || this.isOfLibrary(p) || this.mayBe(m.parent, p))) this.enter({ f, on: e }, own);
      }
  }
  /** Whether a value of the type may be a generator of the app, or an object that says how it is gone over. */
  private mayIterate(t: ts.Type): boolean {
    const { iterators, generates } = this.written;
    if (!iterators.length && !generates) return false;
    if (isOpen(t) || this.isOfLibrary(t) || (generates && t.getProperties().some((q) => ITERATOR.test(q.name)))) return true;
    return iterators.some((o) => !o || this.mayBe(o, t));
  }
  /** Whether `e` is a Promise of the language's own, whatever its type says: a call on a ctx, or of an async function. */
  private isPromise(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (!ts.isCallExpression(x)) return false;
    return this.a.isSyncCtxCall(x) || this.a.isQueryTerminal(x) || !!this.a.components.turnCtx(x) || !!this.targets(x.expression)?.every((f) => isAsync(f) && !(f as ts.FunctionDeclaration).asteriskToken);
  }
  /** What of a `t` is made a text with it: of a list, its elements. */
  private textsOf(t: ts.Type, depth = 4): ts.Type[] {
    const { checker } = this.a;
    return partsOf(t).flatMap((p) => (depth && (checker.isArrayType(p) || checker.isTupleType(p)) ? checker.getTypeArguments(p as ts.TypeReference).flatMap((y) => this.textsOf(y, depth - 1)) : [p]));
  }
  /** `e` is made a text or a number, or waited for: a method of its own says how. */
  private turned(e: ts.Expression | undefined, by: readonly string[], own: Own, all: () => void): void {
    const ms = e ? by.flatMap((k) => this.written.members.get(k) ?? []) : [];
    if (!e || (!ms.length && !this.written.traps && !this.written.handlers.length && !this.written.trapped.length)) return;
    const t = this.a.checker.getTypeAtLocation(e);
    const names = new Set<ts.Declaration>();
    const from = this.sources(e, names);
    // (`Object.assign(row, { toString() { ... } })`: any of them.)
    const isGivenOne = from.some((x) => x.made) && [...names].some((d) => this.isGivenOn(d, names));
    const parts = from.flatMap((x) => (x.made ? [] : this.textsOf(x.t)));
    const isError = this.isCaught(e);
    const inside = new Set<Handler>();
    if ((!isError && (this.isTrap(e, by) || (by === TO_TEXT && parts.some((p) => this.isTrapped(p, by))))) || (by === TO_JSON && this.isTrapIn(e, inside))) return all();
    // (`inside`: of what an error has, `new ConvexError({ client })`, which is read all the same.)
    const handlers = [...new Set([...inside, ...(isError ? [] : [...this.handlersAt(e, t), ...parts.flatMap((p) => this.handlersAt(e, p, false))])])];
    if (!handlers.length && this.isData(t)) return;
    for (const m of ms) {
      if (!this.isLater(m) && by !== TO_JSON && !parts.some((p) => this.mayBe(m.parent, p)) && !from.some((x) => x.made === m.parent) && !isGivenOne && !this.isMixedIn(m, parts, from)) continue;
      const f = this.codeOf(m);
      f ? this.enter({ f, on: e }, own) : all();
    }
    if (this.written.traps || this.mayGive(by) || this.mayGive(by, handlers)) return all();
    this.handled(e, own, handlers);
  }
  /**
   * Whether the member `m` may have come to the object by a spread, by `Object.assign`, or from the class above its own: it is then in
   * no literal, and no class, that has the rest of the object (`{ name: "a", ...part }`, `Object.assign({ name }, { go })`).
   */
  private isMixedIn(m: ts.Node, parts: readonly ts.Type[], from: readonly Source[] = []): boolean {
    const { mixed, derived, cast } = this.written;
    // (It is asked for while those are being found, too.)
    if (!this.mixes || this.mixes.of !== mixed.length + derived.length + cast.size)
      this.mixes = {
        of: mixed.length + derived.length + cast.size,
        by: new MixedIn({
          checker: this.a.checker,
          mixed,
          derived,
          sources: (e) => this.sourcesNow(e),
          goesBy: (n, o) => this.goesBy(n, o),
          mayBe: (o, t) => this.mayBe(o, t),
          asksOf: (t) => this.asksOf(t),
          namesOf: (o) => this.namesOf(o),
          isCast: (o) => cast.has(o),
          isOne: (x, y) => this.isAlike(x, y) || this.isOneOf(x, y),
          isOpen,
          often: (name) => this.written.members.get(name)?.length ?? 0,
        }),
      };
    return this.mixes.by.has(m, parts, from);
  }
  private mixes: { of: number; by: MixedIn } | undefined;
  /** Whether the object literal that `d` holds goes to something that may put a method in it: all but what reads it, and what `names` has. */
  private isGivenOn(d: ts.Declaration, names: ReadonlySet<ts.Declaration>): boolean {
    return this.a.references.of(d).some((r) => {
      const y = outerOf(r);
      const p = y.parent;
      if (ts.isCallExpression(p) && p.expression !== y) {
        const f = this.functionOf(p.expression);
        const to = f && paramsOf(f)[p.arguments.indexOf(y as ts.Expression)];
        const callee = skipOuter(p.expression);
        const name = memberName(callee) ?? (ts.isIdentifier(callee) ? callee.text : "");
        return to ? !names.has(to) : name === "assign" || !(isPure(name) || READS_TEXT.has(name) || READS_ALL.has(name)) || !this.isLibrary(this.a.checker.getResolvedSignature(p)?.declaration);
      }
      if (ts.isVariableDeclaration(p)) return !names.has(p);
      if (ts.isBinaryExpression(p)) return LOGICAL.has(p.operatorToken.kind) || (p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment);
      return !((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === y) && ![ts.SyntaxKind.TemplateSpan, ts.SyntaxKind.SpreadAssignment, ts.SyntaxKind.SpreadElement, ts.SyntaxKind.ReturnStatement, ts.SyntaxKind.IfStatement, ts.SyntaxKind.PrefixUnaryExpression, ts.SyntaxKind.TypeOfExpression, ts.SyntaxKind.AwaitExpression, ts.SyntaxKind.ExpressionStatement].includes(p.kind) && !(ts.isArrowFunction(p) && p.body === y);
    });
  }
  /** The function that a member is. */
  private codeOf(m: ts.Node): FnNode | undefined {
    const w = isWrittenTo(m) ? setTo(m) : undefined;
    const e = w && typeof w !== "string" ? w : ts.isPropertyAssignment(m) || ts.isPropertyDeclaration(m) ? m.initializer : ts.isShorthandPropertyAssignment(m) ? m.name : undefined;
    return ts.isMethodDeclaration(m) ? (m.body ? m : undefined) : e && this.callback(e);
  }
  /** Whether a value of the type may be what `o` (an object literal, a class) makes: it has every member that the type asks for. */
  private mayBe(o: ts.Node, t: ts.Type): boolean {
    // (`new Own() as unknown as ActionCtx`)
    if (this.written.cast.get(o)?.some((y) => this.isAlike(y, t))) return true;
    const has = this.namesOf(o);
    return has === "any" || this.asksOf(t).some((names) => names === "any" || names.every((name) => has.has(name)));
  }
  private namesOf(o: ts.Node): ReadonlySet<string> | "any" {
    const { checker } = this.a;
    // (`{ ... } as unknown as Quiet`: it has what it has.)
    let at = o.parent;
    while (ts.isParenthesizedExpression(at)) at = at.parent;
    if (ts.isObjectLiteralExpression(o) && ts.isAsExpression(at)) return "any";
    let out = this.named.get(o);
    if (!out) {
      const own = checker.getTypeAtLocation(o);
      const made = ts.isClassExpression(o) ? own.getConstructSignatures().map((s) => s.getReturnType()) : [];
      out = new Set([own, ...made, ...(ts.isClassLike(o) && o.name ? [checker.getTypeOfSymbolAtLocation(checker.getSymbolAtLocation(o.name)!, o)] : [])].flatMap((x) => x.getProperties().map((p) => p.name)));
      this.named.set(o, out);
    }
    return out;
  }
  private readonly named = new Map<ts.Node, ReadonlySet<string>>();
  /** The members that each part of the type asks for; `"any"`: it says nothing. */
  private asksOf(t: ts.Type): ReadonlyArray<readonly string[] | "any"> {
    let out = this.asks.get(t);
    if (!out) {
      const parts = this.parts(t).filter((p) => !isValue(p));
      out = parts.some(isOpen) ? ["any"] : parts.map((p) => p.getProperties().flatMap((q) => (q.flags & ts.SymbolFlags.Optional ? [] : [q.name])));
      this.asks.set(t, out);
    }
    return out;
  }
  private readonly asks = new Map<ts.Type, ReadonlyArray<readonly string[] | "any">>();
  /** The one function that `callee` calls, when nothing in the app puts another in its place. */
  only(callee: ts.Expression): FnNode | undefined {
    const [f, ...others] = this.targets(callee) ?? [];
    const x = skipOuter(callee);
    const d = f && (ts.isFunctionDeclaration(f) ? f : ts.isIdentifier(x) ? this.a.declOf(x) : undefined);
    return !f || others.length || (d && this.a.references.of(d).some((r) => writeOf(outerOf(r) as ts.Expression) !== undefined)) ? undefined : f;
  }
  /**
   * What `R.isOpen(...)` may run: the function that its name says, and those of the same name that may be behind it, since
   * another class or object has one too, or it is set later. Undefined: one of them is not seen.
   */
  targets(callee: ts.Expression): FnNode[] | undefined {
    const x = skipOuter(callee);
    // (`desk.seats()`, `RULES[kind](row)`, `const run = RUNS[name]; run(row)`, of an object that is followed from where it is written to here, and that nothing changes: no name says it)
    return this.byName(x) ?? this.returnedTo(x) ?? this.namedBy(x) ?? ((ts.isIdentifier(x) || ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) && this.a.mayBeOwn(x) ? this.a.callers.records.calledAt(x) : undefined) ?? this.visitorOf(x);
  }
  /**
   * `ask(rule)` in `walk(rule, ask)`, which hands `ask` to itself, or is of a package of the same repository: what all others give it.
   * (Any other of the app is followed from each call of its own.)
   */
  private visitorOf(x: ts.Expression): FnNode[] | undefined {
    const d = ts.isIdentifier(x) ? paramOf(this.a, x) : undefined;
    const isItself = (y: ts.Expression | undefined) => !!y && ts.isIdentifier(skipOuter(y)) && paramOf(this.a, y) === d;
    const all = d && (!this.a.inProject(d) || this.callsOf(d)?.some((c) => isItself(c.x))) ? this.handed(x) : undefined;
    return all?.length ? [...new Set(all)] : undefined;
  }
  /** The same of what a call is given to run: one of several, or nothing (`isShort ? null : desk.seats`, `opts.seats ?? seatsOf`). */
  private anyOf(e: ts.Expression): readonly FnNode[] | undefined {
    const x = skipOuter(e);
    if (x.kind === ts.SyntaxKind.NullKeyword || !isThere(x)) return [];
    if (isFnNode(x)) return [x];
    const isOr = ts.isBinaryExpression(x) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(x.operatorToken.kind);
    if (!isOr && !ts.isConditionalExpression(x)) return this.targets(x);
    const [one, two] = ts.isConditionalExpression(x) ? [this.anyOf(x.whenTrue), this.anyOf(x.whenFalse)] : [this.anyOf(x.left), this.anyOf(x.right)];
    return one && two && [...new Set([...one, ...two])];
  }
  /** `const cell = cellOf`: the function of which that `const` is another name, or a name of one. */
  private namedBy(x: ts.Expression, depth = 0): FnNode[] | undefined {
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (depth > 8 || !d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !d.initializer || !ts.isVariableDeclarationList(d.parent) || !(d.parent.flags & ts.NodeFlags.Const) || !this.isSeen(d)) return undefined;
    const y = skipOuter(d.initializer);
    if (!ts.isIdentifier(y)) return undefined;
    return this.functionOf(y) ? this.byName(y) : (this.returnedTo(y) ?? this.namedBy(y, depth + 1));
  }
  /** `const write = lineOf(FORMAT)`: the functions that `lineOf` returns, where each `return` of it has one that is written there. */
  private returnedTo(x: ts.Expression): FnNode[] | undefined {
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || !d.initializer || !ts.isVariableDeclarationList(d.parent) || !(d.parent.flags & ts.NodeFlags.Const) || !this.isSeen(d)) return undefined;
    const call = skipOuter(d.initializer);
    if (!ts.isCallExpression(call) || this.making.has(d)) return undefined;
    this.making.add(d); // (`const make = make();`)
    const f = this.functionOf(call.expression);
    this.making.delete(d);
    if (!f?.body || isAsync(f) || f.asteriskToken || this.a.builderKind(call.expression) || this.a.candidates.get(f)?.mixed || (ts.isPropertyAccessExpression(skipOuter(call.expression)) && !ts.isFunctionDeclaration(f))) return undefined;
    const all = this.a.returnsOf(f).map((r) => {
      const y = r && skipOuter(r);
      if (!y || isFnNode(y)) return y || undefined;
      const v = ts.isIdentifier(y) ? this.a.declOf(y) : undefined;
      const isOwn = !!v && this.isIn(v, f) && (ts.isFunctionDeclaration(v) || (ts.isVariableDeclaration(v) && ts.isVariableDeclarationList(v.parent) && !!(v.parent.flags & ts.NodeFlags.Const)));
      return isOwn && !this.a.reassigned(v) ? this.a.bodyOf(v) : undefined;
    });
    return all.length && all.every((g) => g?.body) ? [...new Set(all as FnNode[])] : undefined;
  }
  private byName(x: ts.Expression): FnNode[] | undefined {
    const f = this.functionOf(x);
    const handed = f ? undefined : this.a.handedTo(x); // (`fn(x)`, of a function that is given it by all that call it)
    if (handed?.length) return handed;
    if (!f?.body || this.a.declaredAs(ts.isPropertyAccessExpression(x) ? x.name : x).length > 1) return undefined;
    if (!ts.isPropertyAccessExpression(x) || this.isSuper(x.expression) || ts.isFunctionDeclaration(f)) return [f];
    const hit = this.behind.get(x);
    if (hit !== undefined) return hit ?? undefined;
    const given = this.isMadeOf(x.expression, outerOf(f).parent) ? this.givenTo(x.expression) : "app";
    if (given === "others") return void this.behind.set(x, null);
    const isItself = !given;
    const t = this.a.checker.getTypeAtLocation(x.expression);
    const more = this.writtenAs(x.name.text, t, isItself, f);
    this.behind.set(x, more ? [f, ...more] : null);
    return more && [f, ...more];
  }
  /**
   * `matches(filter, (rule) => rule.field === "kind")`: the functions that a parameter `test` of `matches` is, by all the calls of
   * that, when each is seen and gives one that is. Also of a function that hands it on to itself, or to another. (`handedTo` says
   * it of the helpers that have a ctx.) Undefined: one is not seen, or there is none.
   */
  private handedOver(d: ts.Declaration | undefined): FnNode[] | undefined {
    if (!d || !ts.isParameter(d) || !ts.isIdentifier(d.name) || d.initializer) return undefined;
    const hit = this.overTo.get(d);
    if (hit !== undefined) return hit ?? undefined;
    const out = new Set<FnNode>();
    const seen = new Set<ts.ParameterDeclaration>([d]);
    let isAll = true;
    for (const p of seen) {
      const calls = p.initializer ? undefined : this.callsOf(p);
      if (!calls) isAll = false;
      for (const { x } of calls ?? []) {
        if (x === undefined) continue; // (`test?: ...`, not given)
        const y = skipOuter(x);
        const by = ts.isIdentifier(y) ? this.a.declOf(y) : undefined;
        const f = isFnNode(y) ? y : by && !ts.isParameter(by) ? this.only(y) : undefined;
        if (f?.body) out.add(f);
        else if (by && ts.isParameter(by) && ts.isIdentifier(by.name)) seen.add(by);
        else isAll = false;
      }
      if (!isAll) break;
    }
    const all = isAll && out.size ? [...out] : undefined;
    this.overTo.set(d, all ?? null);
    return all;
  }
  private readonly overTo = new Map<ts.ParameterDeclaration, FnNode[] | null>();
  /** The functions that the app writes as the member `name` of what may be a `t`, but for `f`. Undefined: one of them is not seen. */
  private writtenAs(name: string, t: ts.Type, isItself: boolean, f?: FnNode, isConvexs?: (e: ts.Expression) => boolean): FnNode[] | undefined {
    const out: FnNode[] = [];
    // (Of a class that is not given only what is found. By themselves they are not all: nothing is found then.)
    const partly: FnNode[] = [];
    let ok = true;
    for (const m of [...(this.written.members.get(name) ?? []), ...(this.written.members.get(ANY_NAME) ?? [])]) {
      if (f && (m === f || (f.parent as ts.Node) === m || outerOf(f).parent === m)) continue;
      const defined = this.written.defined.get(m);
      const later = defined ?? (isWrittenTo(m) ? [this.a.checker.getTypeAtLocation(m.expression)] : undefined);
      if (later ? !later.some((y) => this.isAlike(y, t) || (defined && this.isOneOf(t, y))) : isItself || (!this.mayBe(m.parent, t) && !this.isMixedIn(m, this.parts(t)))) continue;
      // (`abstract note(): void`, `note?: () => void`: what gives it one is another of them.)
      if (!later && (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) && !(m as ts.MethodDeclaration).body && !(m as ts.PropertyDeclaration).initializer) continue;
      const g = this.codeOf(m);
      const to = isWrittenTo(m) ? setTo(m) : undefined;
      const given = ts.isParameter(m) ? this.injectedAs(m) : undefined;
      if (g) out.push(g);
      else if (given) (given.isOpen ? partly : out).push(...given.fs);
      else if (isConvexs && ts.isPropertyAssignment(m) && isConvexs(m.initializer)) continue;
      else if (to === "value") continue;
      else if (to === "other" || ts.isAccessor(m) || (this.mayBeCode(to ?? (ts.isPropertyAssignment(m) ? m.initializer : m)) && !isSetByTrap(this.a, m))) ok = false;
    }
    if (ok && !isItself)
      for (const e of this.proxiedAs(name, t)) {
        if (isConvexs?.(e) || !this.mayBeCode(e) || this.behindIt.has(skipOuter(e))) continue;
        const code = this.codeOnce(e);
        if (code.isOpen || code.ds.size) return undefined;
        out.push(...[...code.fs].filter((g) => g !== f && !out.includes(g)));
      }
    return ok ? (out.length ? [...out, ...partly] : out) : undefined;
  }
  /**
   * What a parameter of a constructor that is a member too, `constructor(readonly go: () => void = stay) {}`, has of the app: what each
   * `new` of the class gives, and what it is by itself. One that is not found counts for nothing: such a class is no reason to doubt
   * another object that has a `now()`.
   */
  private injectedAs(p: ts.ParameterDeclaration): { fs: readonly FnNode[]; isOpen: boolean } {
    const c = p.parent.parent;
    const i = p.parent.parameters.indexOf(p);
    const given = p.initializer ? [p.initializer] : [];
    for (const r of ts.isClassDeclaration(c) ? this.a.references.of(c) : []) {
      const by = outerOf(r).parent;
      const args = ts.isNewExpression(by) && by.expression === outerOf(r) ? (by.arguments ?? []) : [];
      if (args[i] && !args.slice(0, i + 1).some(ts.isSpreadElement)) given.push(args[i]);
    }
    const out = new Set<Runs>();
    let isOpen = false;
    for (const e of given) {
      const code = this.codeOnce(e);
      const more = [...code.ds].map((d) => this.handedOver(d as ts.Declaration));
      isOpen ||= code.isOpen || more.includes(undefined);
      for (const f of [...code.fs, ...more.flatMap((fs) => fs ?? [])]) out.add(f);
    }
    return { fs: [...out].filter((f) => isFnNode(f)), isOpen };
  }
  /** `functionsIn`, of one that may be asked again on the way: `if (k === "put") return desk.put;`, where `desk` may be that `Proxy`. That is one not found. */
  private codeOnce(e: ts.Expression): Code {
    if (this.putThere.has(e)) return { fs: new Set(), ds: new Set(), isOpen: true };
    this.putThere.add(e);
    const out = this.functionsIn(e);
    this.putThere.delete(e);
    return out;
  }
  private readonly putThere = new Set<ts.Expression>();
  /** What a `Proxy` that may be a `t` gives for `name`. No type: any. */
  private proxiedAs(name: string, t: ts.Type | undefined): ts.Expression[] {
    return (this.written.proxied.get(name) ?? []).filter(({ by }) => !t || this.goesBy(by, by.arguments?.[0]).some((y) => this.isAlike(y, t))).map(({ e }) => e);
  }
  /** Whether the value `n` may be a function by its type, or by that of what is cast to it: `go?: () => void`, `any`, `f as never`. */
  private mayBeCode(n: ts.Node): boolean {
    return [n, ...(ts.isExpression(n) ? [skipOuter(n)] : [])].some((x) =>
      partsOf(this.a.checker.getTypeAtLocation(x)).some((t) => !isValue(t) && (t.getCallSignatures().length > 0 || t.getConstructSignatures().length > 0 || t.symbol?.name === "Function" || !!(t.flags & ts.TypeFlags.Never) || (isOpen(t) && !this.isBare(t)))),
    );
  }
  /** `hooks.note = ...`, or `Object.defineProperty(hooks, "note", { value: ... })`, among the members of a name. */
  private isLater(m: ts.Node): boolean {
    return isWrittenTo(m) || this.written.defined.has(m);
  }
  private readonly behind = new Map<ts.Node, FnNode[] | null>();
  /** Whether two types may be of one object. */
  private isAlike(a: ts.Type, b: ts.Type): boolean {
    // (`schemas[name]`, of a `name` that is a type parameter: one of those that what it extends names.)
    const [mine, others] = [a, b].map((t) => this.parts(t).filter((p) => !isValue(p))) as [ts.Type[], ts.Type[]];
    return this.isEither(a, b) || mine.some((x) => others.some((y) => isOpen(x) || isOpen(y) || this.isEither(x, y)));
  }
  /** Whether `e` is the object that is written at `o`, or one made with `new` of the class that `e` says: no other can be there. */
  private isMadeOf(e: ts.Expression, o: ts.Node, depth = 0): boolean {
    const x = skipOuter(e);
    const of = ts.isPropertyAssignment(o) || ts.isPropertyDeclaration(o) ? o.parent : o;
    if (depth > 8) return false;
    if (x === of) return true;
    if (ts.isNewExpression(x)) return this.classWith(x.expression, nameOf((o as ts.ClassElement).name)) === of;
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : ts.isPropertyAccessExpression(x) ? this.a.declOf(x.name) : undefined;
    if (!d || !this.isSeen(d)) return false;
    if (ts.isClassDeclaration(d) || ts.isNamespaceImport(d) || ts.isSourceFile(d) || ts.isModuleDeclaration(d)) return true;
    if (ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const) return !!d.initializer && this.isMadeOf(d.initializer, o, depth + 1);
    // (`RULES.docs.visible(...)`, of a member that is set nowhere else.)
    return ts.isPropertyAssignment(d) && ts.isPropertyAccessExpression(x) && this.isMadeOf(x.expression, d, depth + 1) && !(this.written.members.get(x.name.text) ?? []).some((m) => this.isLater(m)) && this.isMadeOf(d.initializer, o, depth + 1);
  }
  private readonly gone = new Map<ts.Node, "app" | "others" | undefined>();
  /**
   * Who else has the object that `e` is, or is in, and may give it another method: `Object.assign(hooks, loud)`,
   * `patch(hooks)` of a package, which nothing here shows; code of the app, whose writes are in the index.
   */
  private givenTo(e: ts.Expression): "app" | "others" | undefined {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x)) x = skipOuter(x.expression);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (!d || !ts.isVariableDeclaration(d)) return undefined;
    if (this.gone.has(d)) return this.gone.get(d);
    let to: "app" | "others" | undefined;
    for (const r of this.a.references.of(d)) {
      let y: ts.Node = outerOf(r);
      while ((ts.isPropertyAccessExpression(y.parent) || ts.isElementAccessExpression(y.parent)) && y.parent.expression === y) y = outerOf(y.parent);
      const p = y.parent;
      if (ts.isTypeQueryNode(p) || ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isExportSpecifier(p) || ts.isSpreadAssignment(p)) continue;
      if (!ts.isExpression(y) || (ts.isCallExpression(p) && p.expression === y) || ts.isExpressionStatement(p) || writeOf(y) !== undefined || this.isFlat(this.a.checker.getTypeAtLocation(y))) continue;
      if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
        const callee = skipOuter(p.expression);
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
        // (What is given to it by its descriptors is in the index too.)
        const isRead = this.isLibrary(this.a.checker.getResolvedSignature(p)?.declaration) && (isPure(name) || ["freeze", "defineProperty", "defineProperties"].includes(name));
        if (isRead || this.a.ctxPath(callee) || this.a.importOf(callee)?.module === "convex/values") continue;
        if (!(ts.isCallExpression(p) && this.functionOf(callee))) to = "others";
      }
      to ??= "app";
    }
    this.gone.set(d, to);
    return to;
  }
  /** The class that has the member `name`, of the one that `e` names and those above it. */
  private classWith(e: ts.Expression, name: string | undefined, depth = 0): ts.Node | undefined {
    const c = this.classOf(e);
    if (!c || name === undefined || depth > 8) return undefined;
    if (c.members.some((m) => nameOf(m.name) === name)) return c;
    const base = baseOf(c);
    return base && this.classWith(base, name, depth + 1);
  }
  private classOf(e: ts.Expression): ts.ClassDeclaration | undefined {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    return d && ts.isClassDeclaration(d) && this.isSeen(d) ? d : undefined;
  }
  /** Whether an instance is new, and (`deep`) has nothing but what it is given and what its class makes for it. */
  private isNew(x: ts.NewExpression, deep: boolean, isOwn: (y: ts.Expression) => boolean): boolean {
    const c = this.classOf(x.expression);
    if (!c) return false;
    const ctor = c.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
    const has = (n: ts.Node, is: (y: ts.Node) => boolean): boolean => is(n) || (!ts.isFunctionLike(n) && !!ts.forEachChild(n, (y) => has(y, is) || undefined));
    if (ctor && ctor.body!.statements.some((y) => has(y, ts.isReturnStatement))) return false;
    if (!deep) return true;
    if (baseOf(c) || !(x.arguments ?? []).every(isOwn)) return false;
    // (`all.push(this)`: others have it.)
    const isKept = (y: ts.Node): boolean => y.kind === ts.SyntaxKind.ThisKeyword && !(ts.isPropertyAccessExpression(y.parent) && y.parent.expression === y);
    const isPut = (y: ts.Node): boolean => ts.isBinaryExpression(y) && y.operatorToken.kind === ts.SyntaxKind.EqualsToken && !this.isOwn(y.right, ctor!.body!, true) && !(ts.isIdentifier(skipOuter(y.right)) && ctor!.parameters.includes(this.a.declOf(skipOuter(y.right)) as ts.ParameterDeclaration));
    return !(ctor && has(ctor.body!, (y) => isKept(y) || isPut(y))) && !ctor?.parameters.some((p) => p.initializer || !ts.isIdentifier(p.name)) && c.members.every((m) => !ts.isPropertyDeclaration(m) || !m.initializer || this.isOwn(m.initializer, m.initializer, true));
  }
  private isSuper(e: ts.Expression): boolean {
    return e.kind === ts.SyntaxKind.SuperKeyword;
  }
  /** `state.count` of `import * as state`: the variable of the module. */
  private variableOf(x: ts.PropertyAccessExpression | ts.ElementAccessExpression): ts.VariableDeclaration | ts.BindingElement | undefined {
    const on = skipOuter(x.expression);
    if (!(ts.isIdentifier(on) || ts.isPropertyAccessExpression(on))) return undefined;
    const k = memberOf(x);
    const s = this.a.symbolOf(ts.isIdentifier(on) ? on : on.name);
    const m = s && s.flags & ts.SymbolFlags.Alias ? this.a.checker.getAliasedSymbol(s) : s;
    if (!m || !(m.flags & ts.SymbolFlags.Module) || k === undefined) return undefined;
    const e = m.exports?.get(ts.escapeLeadingUnderscores(k)) ?? this.a.checker.getExportsOfModule(m).find((y) => y.name === k);
    const d = (e && e.flags & ts.SymbolFlags.Alias ? this.a.checker.getAliasedSymbol(e) : e)?.valueDeclaration;
    return d && (ts.isVariableDeclaration(d) || ts.isBindingElement(d)) && this.isSeen(d) ? d : undefined;
  }
  /** A text, a number, a function: what a variable that is never set again holds, and nobody changes. */
  private isFixed(t: ts.Type): boolean {
    return isValue(t) || t.getCallSignatures().length > 0;
  }
  /** The language's own, or a row of a table: a read of it runs nothing. */
  private isKnown(t: ts.Type): boolean {
    return partsOf(t).every((p) => isValue(p) || !!p.getProperty("_creationTime") || this.a.checker.isArrayType(p) || this.a.checker.isTupleType(p) || (this.isOfLibrary(p) && !isOpen(p)));
  }
  /** Of such things, whole. */
  private isData(t: ts.Type, depth = 3): boolean {
    const { checker } = this.a;
    return partsOf(t).every((p) => {
      if (isValue(p) || p.getProperty("_creationTime")) return true;
      if (isOpen(p) || !depth) return false;
      const args = (p as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(p as ts.TypeReference) : [];
      return this.isKnown(p) && args.every((x) => this.isData(x, depth - 1));
    });
  }
  /** One of a class or an interface that a package declares, which is not the language's. */
  private isOfPackage(t: ts.Type): boolean {
    const d = t.symbol?.declarations?.[0];
    return !!d && (ts.isClassLike(d) || ts.isInterfaceDeclaration(d)) && !this.isSeen(d) && !this.isLibrary(d);
  }
  /** `x.name`: an accessor of a package, or a member of what a package has and says nothing of. */
  private isUnknown(x: ts.PropertyAccessExpression): boolean {
    const d = this.a.declOf(x.name);
    if (d) return ts.isAccessor(d) && !this.isSeen(d) && !this.isLibrary(d);
    let e = skipOuter(x.expression);
    while (ts.isPropertyAccessExpression(e)) e = skipOuter(e.expression);
    if (!ts.isIdentifier(e) || (ts.isCallExpression(outerOf(x).parent) && (outerOf(x).parent as ts.CallExpression).expression === outerOf(x))) return false;
    const own = this.a.symbolOf(e)?.declarations?.[0];
    if (!own || !(ts.isImportSpecifier(own) || ts.isImportClause(own) || ts.isNamespaceImport(own)) || this.a.declOf(e)) return false;
    // (`internal.notes.count`: Convex's own names of functions.)
    return !/(^|\/)_generated\//.test(this.a.importOf(e)?.module ?? "");
  }

  private call(x: ts.CallExpression | ts.NewExpression, own: Own, n: ts.Node, all: () => void): void {
    const a = this.a;
    if (this.away.keeps(x)) own.asks = true;
    const run = (f: FnNode, by?: Made): void => {
      if (f.body) this.enter({ f, x: by }, own);
    };
    const callee = skipOuter(x.expression);
    const segs = ts.isCallExpression(x) ? a.ctxPath(callee) : undefined;
    if (segs?.[0] === "ctx") {
      const [, member, op] = segs;
      if (member === "auth" || op === "normalizeId") return;
      if ((member === "db" || member === "innerDb") && op && segs.length === 3) {
        if (a.passesOn.has(x)) return; // (what `ctx.db.insert("logs", …)` asked for, which is counted there)
        // (`ctx.db.get(mark.id)`, `ctx.db.patch(mark.id, ...)`, an id of one of several tables: it reads any of them, and writes any.)
        const each = this.tablesOf(x as ts.CallExpression);
        if (each.includes(ALL)) own.unknown ??= x;
        for (const t of each) {
          if (!READS.has(op)) own.writes.add(t);
          if (op !== "insert") own.reads.add(t); // (which of two that write one row is the last)
        }
        // (`innerDb`, that a trigger has: the database without them.)
        for (const f of READS.has(op) || member !== "db" ? [] : new Set(each.flatMap((t) => a.triggersOf(t)))) f ? run(f) : all();
      } else if (member === "db") own.reads.add("_system");
      else if ((member === "scheduler" || member === "storage") && op) (ASKS.has(op) ? own.reads : own.writes).add(`_${member}`);
      else if (member === "runQuery") own.reads.add(ALL);
      else if (member === "meta" && op === "getTransactionMetrics" && segs.length === 3) own.sees.add(USED);
      else if (this.addsTo(x as ts.CallExpression, member)) isClaim(x) ? change(own.changes, "ctx", CLAIM) : own.changes.set("added", "");
      else if (isClaim(x) && ts.isPropertyAccessExpression(callee) && this.isSet(callee.expression) && this.isLibrary(a.checker.getResolvedSignature(x)?.declaration)) return; // (`ctx.run.ids.has(id)`, before that)
      else all();
      return;
    }
    if (ts.isCallExpression(x) && this.isJobOf(x)) return void own.writes.add("_scheduler");
    const component = ts.isCallExpression(x) ? a.components.touches(x) : undefined;
    if (component) {
      if (component.what === "*") return all();
      own.reads.add(component.what);
      if (component.writes) own.writes.add(component.what);
      return;
    }
    // (`authComponent.getAuthUser(ctx)`: of the component's own tables.)
    if (ts.isCallExpression(x) && a.auth?.classify(x)?.k === "sync" && !(ts.isPropertyAccessExpression(callee) && callee.name.text === "setUserId")) return void own.reads.add("_auth");
    for (const e of x.arguments ?? []) {
      const f = isFnNode(skipOuter(e)) ? undefined : this.callbacks(e);
      const all_ = f && this.anyOf(e);
      if (all_) for (const g of all_) run(g, x); // (`ids.map(load)`, `rows.filter(R.isOpen)`)
      else if (f) all();
    }
    if (ts.isCallExpression(x) && this.a.promiseStatic(x)) this.list(x.arguments[0], own);
    if (ts.isCallExpression(x) && a.asyncMapOf(x)) return this.over(x.arguments[0]!, own, all); // (it calls what it is given)
    if (isFnNode(callee) || a.importOf(callee)?.module === "convex/values") return; // (walked; `new ConvexError(...)`)
    const fs = ts.isCallExpression(x) ? (this.targets(callee) ?? (this.followsGiven && ts.isIdentifier(callee) ? this.handedOver(a.declOf(callee)) : undefined)) : undefined;
    if (fs) {
      // (There, `ctx.org` is a member of what it is given.)
      if (fs.some((f) => !a.inProject(f)) && x.arguments?.some((e) => a.ctxPath(skipOuter(e)))) own.sees.add("ctx");
      return fs.forEach((f) => run(f, x));
    }
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
    if (ts.isPropertyAccessExpression(callee) && QUERY_TERMINALS.has(name) && ts.isCallExpression(x) && a.isQueryTerminal(x)) {
      return this.query(callee.expression, own);
    }
    if (this.isLibrary(a.checker.getResolvedSignature(x)?.declaration)) {
      // (One of the language's calls what it is given, and nothing else.)
      if (x.arguments?.some((e) => this.isUnseen(e))) return all();
      const of = ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
      const global = of && this.globalOf(of);
      const isStatic = !!global;
      // (`re[Symbol.match](text)`: as `text.match(re)`.)
      const key = ts.isElementAccessExpression(callee) ? skipOuter(callee.argumentExpression) : undefined;
      if (key && ts.isPropertyAccessExpression(key) && /^(match|replace)$/.test(key.name.text) && !this.isRestarted((callee as ts.ElementAccessExpression).expression)) this.changes((callee as ts.ElementAccessExpression).expression, undefined, "", own, n);
      // (`tags.map(String)`, `Array.from(tags, String)`: a `toString` of each.)
      for (const e of x.arguments ?? []) {
        const y = skipOuter(e);
        if (!ts.isIdentifier(y) || !TURNS.has(y.text) || !this.isLibrary(a.declOf(y)) || this.isTurning(y)) continue;
        const t = this.givenBy(y);
        for (const m of TO_TEXT.flatMap((k) => this.written.members.get(k) ?? []))
          if (!t || this.isLater(m) || this.textsOf(t).some((p) => isOpen(p) || this.mayBe(m.parent, p))) ((f) => (f ? this.enter({ f, on: of && !isStatic ? of : x.arguments![0]! }, own) : all()))(this.codeOf(m));
      }
      // (`Array.prototype.push.call(names, name)`)
      const by = of && (name === "call" || name === "apply") ? skipOuter(of) : undefined;
      // (`Object.prototype.hasOwnProperty.call(TABLE, name)`: as `name in TABLE`, and `name` is made a text.)
      if (by && this.isAskingOwn(x, by)) {
        this.asked(x.arguments![0]!, all);
        return this.turned(x.arguments![1], TO_TEXT, own, all);
      }
      if (by && x.arguments?.[0] && !(ts.isPropertyAccessExpression(by) && (isPure(by.name.text) || by.name.text === "hasOwnProperty"))) this.changed(x.arguments[0], "", own.changes, n);
      // (`f.call(box)`, `Reflect.set(...)`, `eval(...)`, and a generator that was made elsewhere: what runs is not the call's.)
      if ((of && (isStatic ? global === "Reflect" && !isPure(name) : a.checker.getTypeAtLocation(of).getCallSignatures().length > 0 || (LAZY.test(a.checker.getTypeAtLocation(of).symbol?.name ?? "") && (this.written.generates || this.written.iterators.length > 0) && !this.isOwn(of, n)))) || TRAPS.has(name) || RUNS_TEXT.has(name || (ts.isIdentifier(callee) ? callee.text : ""))) return all();
      this.within(x, of && !isStatic ? of : undefined, name, own, all);
      // (`Reflect.get(o, "name")`: as `o.name`.)
      const [o, member] = global === "Reflect" && name === "get" ? (x.arguments ?? []) : [];
      if (o && !ts.isSpreadElement(o)) this.access("get", o, member && ts.isStringLiteralLike(skipOuter(member)) ? (skipOuter(member) as ts.StringLiteralLike).text : undefined, a.checker.getTypeAtLocation(o), own, all);
      const on = isStatic ? (["assign", "freeze", "seal", "preventExtensions"].includes(name) ? x.arguments?.[0] : undefined) : FILLS_ARGUMENT.has(name) ? x.arguments?.[x.arguments.length - 1] : (of ?? x.arguments?.[0]);
      if (of && (name === "test" || name === "exec") && a.checker.getTypeAtLocation(of).symbol?.name === "RegExp") return this.isStateless(of) ? undefined : this.changes(of, undefined, "", own, n);
      // (`text.match(re)`, `text.replace(re, "b")`: with a `y` the next one goes on from where this one ended.)
      const re = name === "match" || name === "replace" ? x.arguments?.[0] : undefined;
      if (re && !ts.isSpreadElement(re) && !this.isRestarted(re)) this.changes(re, undefined, "", own, n);
      if (isPure(name) || (!of && CLEARS.has(name)) || isStatic && !on || ts.isNewExpression(x) || this.isLeftBy(x)) return;
      if (!on) {
        own.unknown ??= x;
        return void own.changes.set("any", "");
      }
      const isAlone = ts.isExpressionStatement(outerOf(x).parent);
      this.changes(on, undefined, isAlone && name === "set" && isClaim(x) ? CLAIM : isAlone && name === "add" && this.isSet(on) ? (isClaim(x) ? CLAIM : "add") : isAlone && name === "push" && this.isArray(on) ? "push" : "", own, n);
      return;
    }
    if (ts.isPropertyAccessExpression(callee) && PURE.has(name) && this.isQuery(callee.expression)) return; // (`q.withIndex(...)`)
    if (this.isRange(callee)) return;
    if (ts.isNewExpression(x) && this.made(callee, own)) return;
    const isAny = this.mayReach(x);
    // (And what it is given, or is a method of, for who asks which variables it changes: races.ts.)
    if (isAny) {
      all();
      if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(callee) && this.runner(x).fs.length) this.changes(callee.expression, undefined, "", own, n);
    }
    for (const e of x.arguments ?? []) if (!this.isOwn(e, n, true)) this.changes(e, undefined, "", own, n);
    if (isAny) return;
    // (`tally.set(5)`, of an object that a package has; `R.sum(rows)` of `import * as R` is a function of it.)
    const of = ts.isPropertyAccessExpression(callee) ? this.objectOf(callee.expression) : undefined;
    if (of && isPure(name)) own.sees.add(of);
    else if (of) {
      change(own.changes, of, "");
      (own.at ??= []).push({ of: (callee as ts.PropertyAccessExpression).expression, name: undefined });
    }
  }
  /** `Object`, `Reflect`: the name of what the language has under one with a capital, also as `globalThis.Reflect` or by a `const` of it. */
  private globalOf(e: ts.Expression, depth = 0): string | undefined {
    const x = skipOuter(e);
    if (ts.isPropertyAccessExpression(x)) return ts.isIdentifier(x.expression) && GLOBAL.has(x.expression.text) && /^[A-Z]/.test(x.name.text) && this.isLibrary(this.a.declOf(x.name)) ? x.name.text : undefined;
    if (!ts.isIdentifier(x)) return undefined;
    if (/^[A-Z]/.test(x.text) && this.isLibrary(this.a.declOf(x))) return x.text;
    const init = depth < 4 ? this.a.constInit(x) : undefined;
    return init && this.globalOf(init, depth + 1);
  }
  /** `Object.prototype`: that of a value of the language (`by`: of that one). */
  private isPrototype(x: ts.Expression, by?: string): boolean {
    return ts.isPropertyAccessExpression(x) && x.name.text === "prototype" && ts.isIdentifier(x.expression) && (!by || x.expression.text === by) && this.isLibrary(this.a.declOf(x.expression));
  }
  /** Whether `x` calls the `hasOwnProperty` (`by`) that the language has, written out, by its `call`, and nothing puts another in the place of these. */
  private isAskingOwn(x: ts.CallExpression | ts.NewExpression, by: ts.Expression): boolean {
    const of = ts.isPropertyAccessExpression(by) && by.name.text === "hasOwnProperty" ? skipOuter(by.expression) : undefined;
    return !!of && this.isPrototype(of, "Object") && !this.written.everywhere && x.arguments?.length === 2 && !x.arguments.some(ts.isSpreadElement) && memberName(x.expression) === "call" && !["hasOwnProperty", "call"].some((k) => this.isPutOver(k));
  }
  /** Whether `x` calls such a method of the language, and the app has none of that name that may be there instead, on an object or a prototype. */
  private isLeftBy(x: ts.CallExpression): boolean {
    const d = this.a.checker.getResolvedSignature(x)?.declaration;
    const by = d && ts.isMethodSignature(d) && ts.isInterfaceDeclaration(d.parent) && this.isLibrary(d) ? d : undefined;
    const name = by && nameOf(by.name);
    return !!name && !!LEAVES.get((by.parent as ts.InterfaceDeclaration).name.text)?.has(name) && !this.written.members.has(name) && !this.written.everywhere;
  }
  /** Whether a regular expression keeps no place in what it was last given: one with `g` or `y` does (`lastIndex`). */
  private isStateless(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (this.a.checker.getTypeAtLocation(x).symbol?.name !== "RegExp") return true;
    const y = this.constAs(x);
    return ts.isRegularExpressionLiteral(y) && !/[gy][a-z]*$/.test(y.text);
  }
  /** Whether `match` and `replace` leave no place in `e`: they start again from 0 with a `g`, and without one go on from there with a `y`. */
  private isRestarted(e: ts.Expression): boolean {
    const x = skipOuter(e);
    // (In an app that has one: also what may be one by an `any`, or is of a class that is made of it.)
    if (!this.written.sticky || !partsOf(this.a.checker.getTypeAtLocation(x)).some((t) => isOpen(t) || this.isRegExp(t))) return true;
    // (One that is written in the call is a new one each time.)
    if (ts.isRegularExpressionLiteral(x)) return true;
    const y = this.constAs(x);
    if (this.written.compiled) return false;
    if (ts.isRegularExpressionLiteral(y)) return !this.isSticky(y);
    if (!isRegExpCall(y)) return false;
    const [of, flags] = y.arguments ?? [];
    return y === x || (!this.isSticky(y) && (!!flags || (!!of && isValue(this.a.checker.getTypeAtLocation(of)))));
  }
  private isRegExp(t: ts.Type): boolean {
    return t.symbol?.name === "RegExp" || (t.isClassOrInterface() && this.a.checker.getBaseTypes(t).some((p) => this.isRegExp(p)));
  }
  /** Whether `n` names `RegExp` for something else than to make one there, or to ask what is one: `const Re = RegExp`, `extends RegExp`, `Reflect.construct(RegExp, …)`. */
  private isRegExpGiven(n: ts.Node): boolean {
    if (!ts.isIdentifier(n) || n.text !== "RegExp" || inType(n)) return false;
    const x = outerOf(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n);
    const p = x.parent;
    if (isRegExpCall(p) && p.expression === x) return false;
    if (isWrittenTo(p) && p.expression === x) return false; // (`RegExp.prototype`, `RegExp.escape`: of its own)
    // (`x instanceof RegExp`, `x.constructor === RegExp`)
    return !(ts.isBinaryExpression(p) && /^(instanceof|[!=]==?)$/.test(p.operatorToken.getText())) && this.isLibrary(this.a.declOf(n));
  }
  /** Whether `n` makes a regular expression with a `y` and no `g`, or with flags that nothing says. */
  private isSticky(n: ts.Node): boolean {
    const isOne = (flags: string): boolean => flags.includes("y") && !flags.includes("g");
    if (ts.isRegularExpressionLiteral(n)) return isOne(n.text.slice(n.text.lastIndexOf("/")));
    if (!isRegExpCall(n)) return false;
    const [of, flags] = n.arguments ?? [];
    if (!flags) return !!of && ts.isSpreadElement(of);
    return partsOf(this.a.checker.getTypeAtLocation(skipOuter(flags))).some((t) => (t.isStringLiteral() ? isOne(t.value) : !(t.flags & ts.TypeFlags.Undefined)));
  }
  /** What a `const` that `x` names is written as, or `x`. */
  private constAs(x: ts.Expression): ts.Expression {
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    // (Also a `const` of a package of the same repository, which is read by its source.)
    const init = d && ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) && d.parent.flags & ts.NodeFlags.Const && ts.isIdentifier(d.name) ? d.initializer : undefined;
    return init ? skipOuter(init) : x;
  }
  /** What a package exports that is an object: one that `e` is, or is a member of. */
  private objectOf(e: ts.Expression): ts.Node | undefined {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x)) x = skipOuter(x.expression);
    const own = ts.isIdentifier(x) ? this.a.symbolOf(x)?.declarations?.[0] : undefined;
    if (!own || ts.isNamespaceImport(own)) return undefined;
    const d = this.a.declOf(x);
    return d && !ts.isVariableDeclaration(d) && !ts.isImportSpecifier(d) && !ts.isImportClause(d) ? undefined : (d ?? own);
  }
  /** What the language does with what it is given: it goes over it, reads all of it, or makes a text of it. */
  private within(x: Made, on: ts.Expression | undefined, name: string, own: Own, all: () => void): void {
    const { members, accessors, iterators, generates, traps, handlers, trapped } = this.written;
    if (!accessors.size && !iterators.length && !generates && !traps && !handlers.length && !trapped.length && ![...TO_TEXT, ...TO_JSON].some((k) => members.has(k))) return;
    for (const e of [...(on ? [on] : []), ...(x.arguments ?? [])]) {
      const y = ts.isSpreadElement(e) ? e.expression : e;
      const t = this.a.checker.getTypeAtLocation(y);
      if (this.isFixed(t)) continue;
      if (e !== on && (ts.isNewExpression(x) || GOES_OVER.has(name))) this.over(y, own, all);
      // (`Object.keys(client)`, `String(client)`; `xs.push(client)` asks it nothing.)
      const inside = new Set<Handler>();
      if (!on && (this.isTrap(y) || (DEEP.has(name) && this.isTrapIn(y, inside)))) return all();
      if ((!on || name === "isPrototypeOf") && ASKS_OF.has(name)) this.asked(y, all);
      const by = [...new Set([...(this.isCaught(y) ? [] : this.handlersAt(y, t)), ...inside])];
      if (!on && by.length && !READS_ALL.has(name) && !READS_TEXT.has(name) && !LOOKS.has(name)) return all();
      if (!by.length && (this.isData(t) || this.isPlain(y) || ((traps || handlers.length) && this.isHere(y)))) continue;
      if (!name || READS_TEXT.has(name)) this.turned(y, TO_TEXT, own, all);
      if (name === "stringify") this.turned(y, TO_JSON, own, all);
      if (e === on && ["values", "entries"].includes(name)) continue; // (`all.values()` of a `Map`: only `Object.values(all)` reads what is in it.)
      if (READS_ALL.has(name)) {
        if (traps) return all();
        this.handled(y, own, by);
      }
      const from = DEEP.has(name) ? undefined : this.sources(y);
      if (READS_ALL.has(name)) for (const g of [...accessors.values()].flat()) if (from?.every((z) => z.made && z.made !== g.parent)) continue; else g.body ? this.enter({ f: g, on: y }, own) : all();
    }
  }
  /** The calls that `Promise.all(ps)` or `Promise.all([p, q])` waits for, started under a name. */
  private list(e: ts.Expression | undefined, own: Own): void {
    const x = e && skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (!x) return;
    if (ts.isArrayLiteralExpression(x)) return x.elements.forEach((y) => this.list(y, own));
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : undefined;
    if (!init) return;
    own.runs.push(init);
    this.list(init, own);
  }
  /**
   * What is put in the list, the map or the object that `d` holds, by any name, and the calls of the app that are given
   * it. `open`: it goes where it is not followed, and anything may be put in it there.
   */
  private fills(d: ts.Node): Fills {
    const hit = this.filled.get(d);
    if (hit) return hit;
    // (The same: anything may be put in it.)
    const all: Fills = { put: [], given: [], open: this.filling.has(d), kept: [], flat: [], back: [], isMixed: false };
    if (all.open) return all;
    this.filling.add(d);
    const isCut = this.knots.isCut(() => this.fill(d, all));
    this.filling.delete(d);
    if (!isCut) this.filled.set(d, all);
    return all;
  }
  private fill(d: ts.Node, all: Fills): void {
    const names = new Set<ts.Node>(ts.isExpression(d) ? [] : [d]);
    const under = (n: ts.BindingName): void => (ts.isIdentifier(n) ? void names.add(n.parent) : n.elements.forEach((y) => ts.isBindingElement(y) && under(y.name)));
    const flows = new Set<ts.Node>();
    /** What is done with `e`, which holds it, a part of it, or is made of its parts. */
    const flow = (e: ts.Node): void => {
      e = outerOf(e);
      if (flows.has(e)) return;
      flows.add(e);
      while ((ts.isPropertyAccessExpression(e.parent) || ts.isElementAccessExpression(e.parent)) && e.parent.expression === e) e = outerOf(e.parent);
      const p = e.parent;
      const w = ts.isExpression(e) ? writeOf(e) : undefined;
      if (w !== undefined && ts.isDeleteExpression(p)) return;
      if (w !== undefined) return void (w === "other" ? ts.isBinaryExpression(p) && p.left === e ? all.put.push(p.right) : isValue(this.a.checker.getTypeAtLocation(e)) || (all.open = true) : all.put.push(w));
      if (ts.isCallExpression(p) && p.expression === e) {
        // `xs.push(box)`, `xs.map((x) => ...)`: what it is given goes in it, and what is in it goes to the callback.
        const name = ts.isPropertyAccessExpression(e) ? e.name.text : "";
        if (this.functionOf(e as ts.Expression)) return void (all.open === true || this.isStill(p) || (all.open = true));
        if (this.a.mayBeOwn(e as ts.Expression)) return void (all.open = true);
        all.isMixed ||= !isPure(name) && !LEAVES_EACH.has(name) && !((ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) && isValue(this.a.checker.getTypeAtLocation(e.expression)));
        for (const y of p.arguments) {
          const fns = this.callbacks(y);
          if (fns) for (const f of fns) f.parameters.forEach((q) => under(q.name));
          else if (!isPure(name)) all.put.push(y);
          else if (this.isUnseen(y)) all.open = true;
        }
        return isValue(this.a.checker.getTypeAtLocation(p)) ? undefined : flow(p);
      }
      if (ts.isExpression(e) && isValue(this.a.checker.getTypeAtLocation(e))) return;
      if (ts.isVariableDeclaration(p) && p.initializer === e) return under(p.name);
      if (ts.isForOfStatement(p) && p.expression === e) return void (ts.isVariableDeclarationList(p.initializer) ? p.initializer.declarations.forEach((y) => under(y.name)) : (all.open = true));
      if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
        const callee = skipOuter(p.expression);
        const isFlat = this.isFlat(this.a.checker.getTypeAtLocation(e));
        const i = p.arguments!.indexOf(e as ts.Expression);
        const into = ts.isPropertyAccessExpression(callee) && PUTS.has(callee.name.text) && ts.isExpressionStatement(outerOf(p).parent) ? skipOuter(callee.expression) : undefined;
        if (into && ts.isIdentifier(into) && this.isLibrary(this.a.checker.getResolvedSignature(p)?.declaration)) return void (all.kept.push(into), isFlat || (all.open ||= "kept"));
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
        // (What the language makes of it has the same parts.)
        if (this.isLibrary(this.a.checker.getResolvedSignature(p)?.declaration) && (ts.isNewExpression(p) ? !this.isProxy(callee) : isPure(name))) {
          for (const y of p.arguments ?? []) if (y !== e) this.callback(y)?.parameters.forEach((q) => under(q.name)) ?? (this.isUnseen(y) && (all.open = true));
          return flow(p);
        }
        if (this.a.promiseStatic(p)) return flow(p);
        const path = this.a.ctxPath(callee);
        if ((path && OF_CONVEX.get(path[1]!)?.has(path[2] ?? "")) || this.isRange(callee) || this.a.importOf(callee)?.module === "convex/values") return;
        if (isFlat) return void all.flat.push({ x: p, i });
        const f = ts.isCallExpression(p) ? this.functionOf(callee) : undefined;
        if (f) {
          // (After `...ids`, and of it, it may be any that comes later.)
          const spread = p.arguments!.slice(0, i + 1).findIndex(ts.isSpreadElement);
          for (let j = spread < 0 ? i : spread; j <= (spread < 0 ? i : Math.max(i, paramsOf(f).length - 1)); j++) all.given.push({ x: p as ts.CallExpression, f, i: j });
          return;
        }
        // (`visit(node)`, of a function that is given it: followed by `stays`.)
        if (ts.isCallExpression(p) && this.handed(callee)?.length) return void (all.flat.push({ x: p, i }), (all.open ||= "kept"));
        return void (all.open = true);
      }
      if (ts.isBinaryExpression(p)) {
        const op = p.operatorToken.kind;
        if (op < ts.SyntaxKind.FirstAssignment || op > ts.SyntaxKind.LastAssignment) return LOGICAL.has(op) || op === ts.SyntaxKind.CommaToken ? flow(p) : undefined;
        // (`ys = xs`, `box.xs = xs`)
        let to = skipOuter(p.left);
        while (ts.isPropertyAccessExpression(to) || ts.isElementAccessExpression(to)) to = skipOuter(to.expression);
        const other = ts.isIdentifier(to) ? this.a.declOf(to) : undefined;
        const isName = !!other && (ts.isVariableDeclaration(other) || ts.isParameter(other) || ts.isBindingElement(other));
        // (`box.xs = xs`: what else has that `box` is seen when it is an object written there, and nothing else.)
        isName && (to === skipOuter(p.left) || this.isBox(other, p.left)) ? names.add(other) : (all.open = true);
        return flow(p);
      }
      if (ts.isConditionalExpression(p)) return p.condition === e ? undefined : flow(p);
      if (ts.isSpreadAssignment(p) && this.isOfTexts(e as ts.Expression)) return; // (a copy has nothing of it that can be changed)
      if (ts.isPropertyAssignment(p) && this.isTextThere(e as ts.Expression)) return;
      if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isSpreadAssignment(p)) return flow(p.parent);
      if (ts.isArrayLiteralExpression(p) || ts.isSpreadElement(p) || ts.isAwaitExpression(p)) return flow(p);
      if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === e)) all.back.push(e as ts.Expression);
      // (Given to the caller, who has it under a name of its own; or only asked for.)
      if (ts.isReturnStatement(p) || ts.isArrowFunction(p) || ts.isExpressionStatement(p) || ts.isTypeOfExpression(p) || ts.isVoidExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isDeleteExpression(p) || (ts.isTemplateSpan(p) && !ts.isTaggedTemplateExpression(p.parent.parent))) return;
      if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isForStatement(p) || ts.isForInStatement(p) || ts.isSwitchStatement(p) || ts.isCaseClause(p) || ts.isElementAccessExpression(p) || ts.isExportSpecifier(p) || ts.isExportAssignment(p)) return;
      all.open = true;
    };
    if (ts.isExpression(d)) flow(d);
    for (const x of names) for (const r of this.a.references.of(x)) flow(r); // (a `Set` goes on to what is added)
  }
  /** Whether `to` is a member of what `d` names, when nothing else has that: `const box = {}; box.xs = xs`. */
  private isBox(d: ts.Declaration, to: ts.Expression): boolean {
    const m = skipOuter(to);
    return isWrittenTo(m) && ts.isIdentifier(skipOuter(m.expression)) && this.isFirstName(d);
  }
  /** Whether `d` only ever names an object or a list that is written there, or that the database makes for it. */
  private isFirstName(d: ts.Node | undefined): d is ts.VariableDeclaration {
    if (!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name)) return false;
    return !!this.valuesIn(d)?.length && this.valuesIn(d)!.every((v) => {
      const x = skipOuter(v);
      return ts.isObjectLiteralExpression(x) || ts.isArrayLiteralExpression(x) || (ts.isAwaitExpression(x) && this.isDbRead(x.expression));
    });
  }
  /** The functions that a parameter is given by all calls of its own: `visit`, also where that calls itself with it. */
  private handed(e: ts.Expression, seen = new Set<ts.Node>()): FnNode[] | undefined {
    const d = paramOf(this.a, e);
    const calls = d && !d.initializer ? this.callsOf(d) : undefined;
    if (!d || !calls?.length) return undefined;
    if (seen.has(d)) return [];
    seen.add(d);
    const all = calls.map(({ x }) => {
      const f = x && this.callback(x);
      return f ? [f] : x && this.handed(x, seen);
    });
    return all.every((x) => !!x) ? all.flat() : undefined;
  }
  private readonly filled = new Map<ts.Node, Fills>();
  /**
   * Whether `e` names an object that has texts and numbers and nothing else: its type says so, and it is written out, member by
   * member, wherever it comes from (`queue(ctx, { table, id: change.id })`). What came by a spread, or by a wider type, may have
   * a member that the type of `e` does not name.
   */
  private isOfTexts(e: ts.Expression, seen = new Set<ts.Node>()): boolean {
    const { checker } = this.a;
    const isText = (t: ts.Type): boolean => this.parts(t).every(isValue);
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    const isTyped = partsOf(checker.getTypeAtLocation(x)).every((t) => isValue(t) || (!isOpen(t) && !t.getCallSignatures().length && !checker.getIndexInfosOfType(t).length && t.getProperties().length > 0 && t.getProperties().every((m) => isText(checker.getTypeOfSymbol(m)))));
    if (!d || !isTyped || this.a.reassigned(d as ts.Declaration)) return false;
    if (seen.has(d)) return true;
    seen.add(d);
    // (A member of a row that has no type is what the type it is put under says it is. A whole row is not.)
    const isTextOf = (y: ts.Expression): boolean => {
      const t = checker.getTypeAtLocation(y);
      const m = skipOuter(y);
      return isText(t) || (!!(t.flags & ts.TypeFlags.Any) && ts.isPropertyAccessExpression(m) && !["newDoc", "oldDoc"].includes(m.name.text));
    };
    const isWritten = (y: ts.Expression | undefined): boolean => {
      const o = y && skipOuter(y);
      if (!o || !ts.isObjectLiteralExpression(o)) return !!o && this.isOfTexts(o, seen);
      return o.properties.every((p) => (ts.isPropertyAssignment(p) ? !ts.isComputedPropertyName(p.name) && nameOf(p.name) !== "__proto__" && isTextOf(p.initializer) : ts.isShorthandPropertyAssignment(p) ? isText(checker.getTypeAtLocation(p.name)) : ts.isSpreadAssignment(p) && this.isOfTexts(p.expression, seen)));
    };
    const from = ts.isVariableDeclaration(d) ? this.valuesIn(d) : ts.isParameter(d) && !d.initializer ? this.callsOf(d)?.map((c) => c.x) : undefined;
    return !!from?.length && from.every(isWritten);
  }
  /**
   * `{ shelf: row.shelf }`, given for a `{ shelf?: string }`: a member of a row that has no type is what the type it is put under
   * says it is, as in `isOfTexts`. Then the object has nothing of the row, whatever else its function is given by others.
   */
  private isTextThere(e: ts.Expression): boolean {
    const m = skipOuter(e);
    if (!ts.isPropertyAccessExpression(m) || ["newDoc", "oldDoc"].includes(m.name.text) || !(this.a.checker.getTypeAtLocation(e).flags & ts.TypeFlags.Any)) return false;
    const t = this.a.checker.getContextualType(e);
    return !!t && this.parts(t).every(isValue);
  }
  /** A list of texts, an object of numbers: nothing that is put in it can be changed there. */
  private isFlat(t: ts.Type): boolean {
    const { checker } = this.a;
    return partsOf(t).every((p) => {
      if (isValue(p)) return true;
      if (isOpen(p) || p.getCallSignatures().length || (p.symbol?.declarations ?? []).some((d) => ts.isClassLike(d))) return false;
      const args = (p as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(p as ts.TypeReference) : [];
      if (this.isOfLibrary(p)) return args.length > 0 && args.every((x) => partsOf(x).every(isValue));
      return p.getProperties().length > 0 && checker.getIndexInfosOfType(p).every((i) => partsOf(i.type).every(isValue)) && p.getProperties().every((q) => partsOf(checker.getTypeOfSymbol(q)).every(isValue));
    });
  }
  /** Whether a method of the app only reads the object it is called on. */
  private isStill(x: ts.CallExpression): boolean {
    const fs = this.targets(x.expression);
    return !!fs?.every((f) => !f.body || ![...this.ownOf(f.body).changes.keys()].some((d) => d === f || d === "any" || d === "added"));
  }
  /** Whether all of it is `isOwn`. */
  private isFilledOwn(d: ts.VariableDeclaration, isOwn: (x: ts.Expression) => boolean): boolean {
    const { put, given, open } = this.fills(d);
    return !open && !given.length && put.every(isOwn);
  }
  /** `new Denied("...")`: what making one of a class of the app runs. False when it is not all seen. */
  private made(callee: ts.Expression, own: Own, depth = 0): boolean {
    const d = ts.isIdentifier(callee) ? this.a.declOf(callee) : undefined;
    if (this.isLibrary(d) || this.a.importOf(callee)?.module === "convex/values") return true;
    if (!d || !ts.isClassDeclaration(d) || !this.isSeen(d) || depth > 8) return false;
    for (const m of d.members) {
      if (ts.isConstructorDeclaration(m) && m.body) {
        own.runs.push(m.body);
        own.runs.push(...m.parameters);
        own.calls.push({ f: m, x: callee.parent as ts.NewExpression });
      }
      else if (ts.isPropertyDeclaration(m) && m.initializer && !isFnNode(skipOuter(m.initializer))) own.runs.push(m.initializer);
    }
    const base = baseOf(d);
    return !base || this.made(skipOuter(base), own, depth + 1);
  }

  /**
   * Of the app, or of a package of the same repository: its source is in the program, by a workspace link or a path of the
   * tsconfig. It is read for what it does, and nothing else: a call on a ctx there is not followed (`ctxPath` is the app's).
   */
  private isSeen(d: ts.Node): boolean {
    const sf = d.getSourceFile();
    return this.a.inProject(d) || (!sf.isDeclarationFile && /\.[cm]?tsx?$/.test(sf.fileName) && !/\/node_modules\//.test(sf.fileName));
  }
  private functionOf(e: ts.Expression): FnNode | undefined {
    const x = skipOuter(e);
    const f = this.a.functionOf(x);
    if (f || !(ts.isIdentifier(x) || ts.isPropertyAccessExpression(x))) return f;
    const d = this.a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
    if (d && ts.isBindingElement(d)) return this.madeBy(d);
    return d && !this.a.inProject(d) && this.isSeen(d) && !this.a.reassigned(d) ? this.a.bodyOf(d) : undefined;
  }
  private readonly making = new Set<ts.Node>();
  /** `const { inZone } = makeClock();`: the member of the object literal that `makeClock` returns. */
  private madeBy(d: ts.BindingElement): FnNode | undefined {
    const v = d.parent.parent;
    if (this.making.has(d) || d.initializer || d.dotDotDotToken || !ts.isIdentifier(d.name) || !ts.isObjectBindingPattern(d.parent) || !ts.isVariableDeclaration(v) || !v.initializer || !ts.isVariableDeclarationList(v.parent) || !(v.parent.flags & ts.NodeFlags.Const)) return undefined;
    const call = skipOuter(v.initializer);
    this.making.add(d); // (`const { make } = make();`)
    const f = ts.isCallExpression(call) && !call.arguments.length ? this.functionOf(call.expression) : undefined;
    this.making.delete(d);
    const all = f?.body && !paramsOf(f).length && !isAsync(f) && !f.asteriskToken ? this.a.returnsOf(f) : [];
    const made = all.length === 1 && all[0] ? skipOuter(all[0]) : undefined;
    if (!made || !ts.isObjectLiteralExpression(made) || made.properties.some((p) => ts.isSpreadAssignment(p) || nameOf(p.name) === ANY_NAME)) return undefined;
    const m = made.properties.find((p) => nameOf(p.name) === nameOf(d.propertyName ?? d.name));
    return m && this.codeOf(m);
  }
  private valuesIn(d: ts.VariableDeclaration): ts.Expression[] | null {
    return this.a.assignedValues(d, this.isSeen(d));
  }
  /** A function that is named: `load`, `R.isOpen`. */
  private callback(e: ts.Expression): FnNode | undefined {
    const x = skipOuter(e);
    return isFnNode(x) ? x : ts.isIdentifier(x) || (ts.isPropertyAccessExpression(x) && this.a.declaredAs(x.name).length <= 1) ? this.functionOf(x) : undefined;
  }
  /** The function that `ids.map(e)` runs, or those that all who call the function around it hand over as `e`, a parameter of it or a member of one. */
  private callbacks(e: ts.Expression): readonly FnNode[] | undefined {
    const f = this.callback(e);
    return f ? [f] : (this.returnedTo(skipOuter(e)) ?? this.namedBy(skipOuter(e)) ?? this.a.handedTo(e) ?? this.a.callbacksOf(e));
  }
  /** Of the language, or of what runs it: `console` and `Buffer` are declared by `@types/node` and the like. */
  private isLibrary(d: ts.Node | undefined): boolean {
    return isLanguages(this.a, d);
  }
  /** A class or an interface of the language. (`Readonly<Seq>`, `Pick<Ctx, "db">` are written there too, and are what they are given.) */
  private isOfLibrary(t: ts.Type): boolean {
    return !!t.symbol && !!(t.symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface | ts.SymbolFlags.Function | ts.SymbolFlags.ValueModule) || t.getConstructSignatures().length) && this.isLibrary(t.symbol.declarations?.[0]);
  }
  /** A function that is given to be called, and is not seen: `ids.map(load)`, of a `load` that came by a parameter. */
  private isUnseen(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (isFnNode(x) || this.callbacks(x) || !this.a.checker.getContextualType(e)?.getCallSignatures().length) return false;
    return !(ts.isIdentifier(x) && this.isLibrary(this.a.declOf(x))); // (`filter(Boolean)`)
  }
  /** Whether a call that is not followed may come to a ctx: what it is given, or what it is a member of, may hold one. */
  private mayReach(x: ts.CallExpression | ts.NewExpression): boolean {
    if (x.arguments?.some((e) => this.holds(e))) return true;
    // `f(...)`, `ns.f(...)`: an import of what the app does not write. All else may be a value made with a ctx.
    let e = skipOuter(x.expression);
    while (ts.isPropertyAccessExpression(e)) e = skipOuter(e.expression);
    if (!ts.isIdentifier(e)) return true;
    const own = this.a.symbolOf(e)?.declarations?.[0];
    const d = this.a.declOf(e);
    const isImport = !!own && (ts.isImportSpecifier(own) || ts.isImportClause(own) || ts.isNamespaceImport(own));
    // (`console.log(...)` in an app without the types of what runs it.)
    if (!d && !own) return !["console", "process", "Buffer"].includes(e.text);
    return !(isImport || this.isLibrary(d)) || (!!d && this.isSeen(d));
  }
  private holds(e: ts.Expression): boolean {
    const x = skipOuter(ts.isSpreadElement(e) ? e.expression : e);
    if (isFnNode(x)) return false; // (walked where it is written)
    if (ts.isArrayLiteralExpression(x)) return x.elements.some((y) => this.holds(y));
    if (ts.isObjectLiteralExpression(x))
      return x.properties.some((p) => (ts.isPropertyAssignment(p) ? this.holds(p.initializer) : ts.isSpreadAssignment(p) ? this.holds(p.expression) : ts.isShorthandPropertyAssignment(p) ? this.holds(p.name) : false));
    return !this.callbacks(x) && this.mayHold(this.a.checker.getTypeAtLocation(x), x, 2);
  }
  /** The types that are being looked at. */
  private readonly openTypes = new Set<ts.Type>();
  /** Whether a value of the type may hold a ctx, up to `depth` levels in: a ctx, a function (made with one), or no type (`unknown`). */
  mayHold(t: ts.Type, at: ts.Node, depth: number, unknown = true): boolean {
    const { checker } = this.a;
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) return unknown && !(t.flags & ts.TypeFlags.StringLike);
    if (t.isUnion()) return t.types.some((x) => this.mayHold(x, at, depth, unknown));
    if (t.isIntersection()) return !t.types.some((x) => x.flags & VALUE) && t.types.some((x) => this.mayHold(x, at, depth, unknown));
    if (!(t.flags & ts.TypeFlags.Object) || this.openTypes.has(t)) return false; // (`type Json = string | Json[]`)
    this.openTypes.add(t);
    const out = this.isHolder(t, at, depth, unknown);
    this.openTypes.delete(t);
    return out;
  }
  private isHolder(t: ts.Type, at: ts.Node, depth: number, unknown: boolean): boolean {
    const { checker } = this.a;
    const args = (t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(t as ts.TypeReference) : [];
    // (After those it declares comes its own `this`.)
    if (args.slice(0, checker.isTupleType(t) ? undefined : ((t as ts.TypeReference).target?.typeParameters?.length ?? 0)).some((x) => this.mayHold(x, at, depth, unknown))) return true;
    if (checker.isArrayType(t) || checker.isTupleType(t) || this.isOfLibrary(t)) return t.getCallSignatures().length > 0;
    if (t.getCallSignatures().length || OF_CTX.some((k) => t.getProperty(k))) return true;
    if (!depth) return false;
    return [...t.getProperties().map((p) => checker.getTypeOfSymbolAtLocation(p, at)), ...checker.getIndexInfosOfType(t).map((i) => i.type)].some((x) => this.mayHold(x, at, depth - 1, unknown));
  }
  /** Whether `d`, that `x` names and is no variable of the app, is an object that may be changed: `Box.count++`, `config.n++`. */
  /** What stands for all that the app puts on `globalThis`: the first place that names it so. */
  private ofGlobal: ts.Node | undefined;
  /** `globalThis.hits`: a variable that everything has, and that the language does not. */
  private isOfGlobal(x: ts.Identifier): boolean {
    if (!GLOBAL.has(x.text) || (ts.isPropertyAccessExpression(x.parent) && x.parent.name === x)) return false;
    const d = this.a.declOf(x);
    if (d && this.isSeen(d)) return false;
    const e = outerOf(x);
    return !(ts.isPropertyAccessExpression(e.parent) && e.parent.expression === e && this.isLibrary(this.a.declOf(e.parent.name)));
  }
  private isKept(d: ts.Node | undefined, x: ts.Identifier): boolean {
    if (!d) return x.text !== "undefined" && x.text !== "arguments";
    if (ts.isVariableDeclaration(d) || ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d)) return !this.isLibrary(d) || !this.a.program.isSourceFileDefaultLibrary(d.getSourceFile());
    return ts.isClassLike(d) || ts.isFunctionDeclaration(d) || ts.isEnumDeclaration(d) || ts.isExportAssignment(d);
  }
  /** The variable that `x` names, when it is not `n`'s own and what it holds may be changed. */
  private sharedOf(x: ts.Identifier, n: ts.Node): ts.Declaration | undefined {
    const p = x.parent;
    if ((ts.isPropertyAccessExpression(p) && p.name === x) || (ts.isPropertyAssignment(p) && p.name === x) || (ts.isBindingElement(p) && p.propertyName === x)) return undefined;
    const d = ts.isShorthandPropertyAssignment(p) ? this.a.checker.getShorthandAssignmentValueSymbol(p)?.valueDeclaration : this.a.declOf(x);
    const other = d ?? this.a.symbolOf(x)?.declarations?.[0];
    if (other && ts.isPropertyAccessExpression(p) && !(ts.isCallExpression(p.parent) && p.parent.expression === p) && !(d && this.isSeen(d) && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d))) && this.isKept(other, x)) return other;
    if (!d || this.isIn(d, n) || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d) || ts.isExportAssignment(d)) || !this.isSeen(d) || isGiven(d, n) || this.a.ctxPath(x)) return undefined;
    const t = this.a.checker.getTypeAtLocation(x);
    // (A list that goes by the type of a text: `(names as unknown as string[]).length`.)
    return this.a.reassigned(d) || !(isValue(t) || t.getCallSignatures().length > 0) || (isValue(t) && this.written.texts.has(d)) ? d : undefined;
  }
  /** `d`, and what its value was made of: `const wrap = { box }` holds `box` too. (`isPart` false: what `d` itself may be.) */
  private names(d: ts.Declaration, to: { has(x: Held): boolean; add(x: Held): unknown }, isPart = true): void {
    if (this.isOneText(d) || this.isJobName(d)) return void to.add(d);
    const all = this.knots.ask(this.holding[isPart ? 1 : 0], d, (found) => {
      found.add(d);
      this.valuesOf(d, found, (x) => this.roots(x, x, found, isPart), isPart);
      // (Put there by a function, of what it was given: whose that is, is not known here.)
      for (const x of [...found]) if (x !== d && typeof x !== "string" && (ts.isParameter(x) || isFnNode(x)) && !this.isIn(d, ts.isParameter(x) ? x.parent : x)) found.add("any");
    });
    for (const x of all) to.add(x);
  }
  /** What a variable holds, what a function gives and what a call changes are made of each other: `a.b = b; b.a = a`. */
  private readonly knots = new Knots<Held>();
  private readonly holding = [new Map<ts.Node, ReadonlySet<Held>>(), new Map<ts.Node, ReadonlySet<Held>>()] as const;
  /** What `d` may hold: what it is made of, set to, and filled with. */
  private valuesOf(d: ts.Declaration, to: Set<Held>, visit: (x: ts.Expression) => void, isPart: boolean): void {
    if (ts.isExportAssignment(d)) return isPart ? visit(d.expression) : undefined; // (`export default { box }`)
    const v = ownerOf(d);
    if (ts.isVariableDeclaration(v)) {
      const list = v.parent.parent;
      if (ts.isForOfStatement(list)) visit(list.expression);
      else for (const x of (v === d && this.valuesIn(v)) || (v.initializer ? [v.initializer] : [])) visit(x);
    }
    if (ts.isBindingElement(d)) defaultsIn((v as ts.VariableDeclaration).name).forEach(visit);
    if (!isPart || !(ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isBindingElement(d))) return;
    const { put, given, open, kept, flat } = this.fills(d);
    // (`all.set(id, box)`, and nowhere else: who takes it out of `all` may put something in it, which is in `all` then.)
    if (open === "kept" && !flat.length && kept.length) kept.forEach(visit);
    else if (open) to.add("any");
    put.forEach(visit);
    for (const { x, f, i } of given) {
      const p = paramsOf(f)[i];
      if (!p || !f.body || p.dotDotDotToken || !ts.isIdentifier(p.name)) to.add("any");
      else this.through(x, f, p, to, visit, (y, all) => this.valuesOf(p, all, y, true));
    }
  }
  private readonly inside = new Map<ts.Node, ReadonlySet<Held>>();
  /** What `ask` finds in the body of `f`, seen from its call `x`: for a parameter, what the call gives. (`of`: `f`, or its parameter that is asked for. What is found there is the same for every call.) */
  private through(x: ts.CallExpression, f: FnNode, of: ts.Node, to: Set<Held>, visit: (x: ts.Expression) => void, ask: (visit: (x: ts.Expression) => void, all: Set<Held>) => void): void {
    const all = this.knots.ask(this.inside, of, (found) => ask((y) => this.roots(y, f.body!, found), found));
    for (const h of all) {
      if (typeof h === "string" || !(h === (f as ts.Node) || (ts.isParameter(h) && h.parent === f))) to.add(h);
      else for (const e of this.argsOf({ f, x }, h)) e && ts.isExpression(e) ? visit(e) : to.add(e ?? "any");
    }
  }
  /** The variables outside of `n`, and the parameters of `n`, that the value of `e`, or (`isPart`) what is in it, may come from. */
  private roots(e: ts.Expression, n: ts.Node, to: Set<Held>, isPart = true): void {
    const { a } = this;
    const seen = new Set<ts.Node>();
    const visit = (x: ts.Node): void => {
      if (ts.isExpressionWithTypeArguments(x)) return visit(x.expression);
      if (ts.isTypeNode(x) || isFnNode(x) || seen.has(x)) return;
      seen.add(x);
      if (x.kind === ts.SyntaxKind.ThisKeyword || x.kind === ts.SyntaxKind.SuperKeyword) return void to.add(thisOf(x));
      if (ts.isExpression(x) && isValue(a.checker.getTypeAtLocation(x)) && !this.isObject(x)) return;
      if (ts.isCallExpression(x)) {
        if (this.isOwn(x, n, true)) return;
        const f = this.functionOf(x.expression);
        if (f) {
          const fs = f.asteriskToken ? undefined : this.targets(x.expression);
          if (!fs) return void to.add("any");
          return fs.forEach((g) => this.through(x, g, g, to, visit, (y) => a.returnsOf(g).forEach((r) => r && y(r))));
        }
        // (What a package keeps, and gives.)
        const d = a.checker.getResolvedSignature(x)?.declaration;
        if (d ? !this.isLibrary(d) : a.mayBeOwn(x.expression)) to.add(d ?? "any");
        // (`ids.map((id) => CACHE[id])`: what the callback gives.)
        for (const e of x.arguments) {
          for (const cb of this.callbacks(e) ?? []) {
            const gives = (y: (r: ts.Expression) => void): void => a.returnsOf(cb).forEach((r) => r && y(r));
            if (cb === skipOuter(e)) gives(visit);
            else if (cb.body) this.through(x, cb, cb, to, visit, gives);
          }
        }
      }
      const ofModule = ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x) ? this.variableOf(x) : undefined;
      if (ofModule) return this.names(ofModule, to, isPart || x !== skipOuter(e));
      if (ts.isIdentifier(x) && x.text === "arguments" && !a.declOf(x)) return void to.add("any");
      if (ts.isIdentifier(x) && this.isOfGlobal(x)) return void to.add((this.ofGlobal ??= x));
      if (ts.isIdentifier(x) && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x)) {
        const at = ts.isShorthandPropertyAssignment(x.parent) ? a.checker.getShorthandAssignmentValueSymbol(x.parent)?.valueDeclaration : a.declOf(x);
        if (a.ctxPath(x)) return void to.add("ctx");
        // (A function, a class or what a package has may be changed too; the language's own `Object` is not what is meant.)
        if (!at || !(ts.isVariableDeclaration(at) || ts.isParameter(at) || ts.isBindingElement(at)) || !this.isSeen(at)) return void (this.isKept(at ?? a.symbolOf(x)?.declarations?.[0], x) && to.add(at ?? a.symbolOf(x)?.declarations?.[0] ?? "any"));
        const d = ownerOf(at);
        // (What is caught may be anything that was thrown.)
        if (ts.isCatchClause(d.parent)) return void to.add("any");
        if (isGiven(at, n)) to.add(d);
        else if (!this.isIn(at, n)) this.names(at, to, isPart || x !== skipOuter(e));
        else {
          // (A name in `n` of what may come from outside.)
          const from = ts.isParameter(d) ? outerOf(d.parent).parent : undefined;
          if (from && ts.isCallExpression(from) && !this.functionOf(from.expression) && !this.a.mayBeOwn(from.expression)) [from.expression, ...from.arguments].forEach(visit);
          else if (from) to.add("any");
          this.valuesOf(at, to, visit, isPart || x !== skipOuter(e));
        }
      }
      ts.forEachChild(x, visit);
    };
    visit(e);
  }
  /** `ctx.org`, `(ctx.db as any).mode`: what the app put there. */
  private isOnCtx(x: ts.Identifier, path = this.a.ctxPath(x)): boolean {
    if (!path) return false;
    const names = path.slice(1);
    for (let e = outerOf(x), p = e.parent; (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === e; e = outerOf(p), p = e.parent)
      names.push(ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : "");
    const [member, of] = names;
    return member !== undefined && (!OF_CONVEX.has(member) || (of !== undefined && !OF_CONVEX.get(member)!.has(of)));
  }
  /**
   * `ctx.scheduler.runAfter(0, ref, args)` of a helper that is given a part of a ctx, `(ctx: { scheduler: MutationCtx["scheduler"] })`,
   * where all that call it are seen to give it a ctx, or `{ scheduler: ctx.scheduler }`. (Where the app has put its own scheduler on
   * a ctx, the item is there: `ctx-wrapper`.)
   */
  private isJobOf(x: ts.CallExpression): boolean {
    const hit = this.jobs.get(x);
    if (hit !== undefined) return hit;
    const is = this.isJob(x);
    this.jobs.set(x, is);
    return is;
  }
  private readonly jobs = new Map<ts.CallExpression, boolean>();
  /** Whether a parameter is only there for the scheduler of the ctx that it is given. */
  private isForJobs(d: ts.Node): boolean {
    return ts.isParameter(d) && !this.a.reassigned(d) && this.a.references.of(d).every((r) => {
      const job = ts.isPropertyAccessExpression(r.parent) && ts.isPropertyAccessExpression(r.parent.parent) ? r.parent.parent.parent : undefined;
      return !!job && ts.isCallExpression(job) && this.isJobOf(job);
    });
  }
  private isJob(x: ts.CallExpression): boolean {
    const callee = skipOuter(x.expression);
    const of = ts.isPropertyAccessExpression(callee) && STARTS.has(callee.name.text) ? skipOuter(callee.expression) : undefined;
    const by = of && ts.isPropertyAccessExpression(of) && of.name.text === "scheduler" ? skipOuter(of.expression) : undefined;
    const d = by && ts.isIdentifier(by) ? this.a.declOf(by) : undefined;
    const isConvexs = (y: ts.Node | undefined): boolean => !!y && this.packageOf(y) === "convex";
    if (!d || !ts.isParameter(d) || d.initializer || !isConvexs(this.a.checker.getResolvedSignature(x)?.declaration)) return false;
    const calls = this.callsOf(d);
    return !!calls?.length && calls.every(({ x: e }) => {
      const has = e && this.a.checker.getTypeAtLocation(e).getProperty("scheduler")?.declarations;
      return !!has?.length && has.every((y) => isConvexs(y) || (ts.isPropertyAssignment(y) && this.a.ctxPath(y.initializer)?.join(".") === "ctx.scheduler"));
    });
  }
  /** `ctx.run.ids.add(id);`: a `Set` that the app keeps on the ctx, and nothing is read of it. */
  private addsTo(x: ts.CallExpression, member: string | undefined): boolean {
    const callee = skipOuter(x.expression);
    if (member === undefined || OF_CONVEX.has(member) || !ts.isPropertyAccessExpression(callee) || callee.name.text !== "add" || !ts.isExpressionStatement(outerOf(x).parent)) return false;
    return x.arguments.length === 1 && this.isSet(callee.expression) && this.isLibrary(this.a.checker.getResolvedSignature(x)?.declaration);
  }
  /**
   * Whether all that `n` changes of what is not its own is what it adds to a `Set` on the ctx, and all it asks of what the app
   * put there is whether it is there: so it does the same whatever the others have added.
   */
  addsOnly(n: ts.Node): boolean {
    if ([...this.of(n).changes.keys()].some((d) => typeof d === "string" && d !== "added")) return false;
    return !this.firstOf(n, this.askingNone, (f) => this.firstAsked(f, NONE));
  }
  private readonly askingNone = new Map<ts.Node, ts.Node | null>();
  /** The first place in `n` that asks for what the app put on the ctx, but as `isOnlyAsked` says. */
  private firstAsked(n: ts.Node, claims: Claims): ts.Node | undefined {
    const visit = (x: ts.Node): ts.Node | undefined => (ts.isTypeNode(x) ? undefined : ts.isIdentifier(x) ? (this.isOnCtx(x) && !this.isOnlyAsked(x, claims) ? x : undefined) : ts.forEachChild(x, visit));
    return visit(n);
  }
  /**
   * What `n` does once in a transaction, by a mark on what the app put on the ctx (claims.ts), when that is all it changes there.
   * Of those that come to one of them, in any order, one does what it is for. Undefined when it changes more, or nothing.
   */
  claimsOf(n: ts.Node): Claims | undefined {
    const { changes } = this.of(n);
    if (changes.get("ctx") !== CLAIM || [...changes.keys()].some((d) => typeof d === "string" && d !== "ctx")) return undefined;
    const out = new Set<ts.Node>();
    const seen = new Set<ts.Node>([n]);
    for (const f of seen) {
      const visit = (x: ts.Node): void => {
        if (ts.isTypeNode(x)) return;
        const by = ts.isPropertyAccessExpression(x) ? claimOf(x) : undefined;
        if (by) out.add(by);
        ts.forEachChild(x, visit);
      };
      visit(f);
      for (const g of this.ownOf(f).runs) seen.add(g);
    }
    return out;
  }
  /** `const run = ctx.run`, `if (run && ...)`, `run.ids.add(id);`. And one of `claims`, or to be given to a function that asks no more of it. */
  private isOnlyAsked(x: ts.Identifier, claims: Claims, seen: ReadonlySet<ts.Node> = NONE): boolean {
    let e = outerOf(x) as ts.Expression;
    while (ts.isPropertyAccessExpression(e.parent) && e.parent.expression === e) e = outerOf(e.parent) as ts.Expression;
    const p = e.parent;
    const callee = ts.isCallExpression(p) && p.expression === e ? skipOuter(e) : undefined;
    if (claims.size) {
      const by = claimOf(callee && ts.isPropertyAccessExpression(callee) ? callee.expression : e);
      if (by) return claims.has(by);
      // (`if (run.sorted) ...`: what may be marked by then, or not.)
      const of = skipOuter(e);
      if (ts.isPropertyAccessExpression(of) && this.written.members.get(of.name.text)?.some(isWrittenTo)) return false;
      if (ts.isCallExpression(p) && !callee) return this.isGivenToAsk(p, e, claims, seen);
      if (ts.isPropertyAssignment(p) && p.initializer === e) return this.isPutToAsk(p, claims, seen);
    }
    if (callee) return !claims.size && this.addsTo(p as ts.CallExpression, this.a.ctxPath(callee)?.[1]);
    if (ts.isVariableDeclaration(p)) return p.name === e || (p.initializer === e && ts.isIdentifier(p.name) && !this.a.reassigned(p) && !!this.a.ctxPath(p.name));
    // (`if (run.ids.size)`: how many there are, and not whether the object is there.)
    const t = this.a.checker.getNonNullableType(this.a.checker.getTypeAtLocation(e));
    if (isValue(t) || (ts.isPropertyAccessExpression(skipOuter(e)) && (skipOuter(e) as ts.PropertyAccessExpression).name.text === "size") || (claims.size > 0 && partsOf(t).some((p) => isOpen(p) || isValue(p)))) return false;
    for (let y: ts.Node = e; ; y = y.parent) {
      const q = y.parent;
      if (ts.isIfStatement(q)) return q.expression === y;
      if (!ts.isParenthesizedExpression(q) && !(ts.isPrefixUnaryExpression(q) && q.operator === ts.SyntaxKind.ExclamationToken) && !(ts.isBinaryExpression(q) && (q.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || q.operatorToken.kind === ts.SyntaxKind.BarBarToken))) return false;
    }
  }
  /** `enqueue(ctx.db, id, ctx.run)`, of one function that is seen, which has it by one name, and asks no more of that. */
  private isGivenToAsk(call: ts.CallExpression, e: ts.Expression, claims: Claims, seen: ReadonlySet<ts.Node>): boolean {
    const f = this.only(call.expression);
    const i = call.arguments.indexOf(e);
    const d = f && paramsOf(f)[i];
    if (!f?.body || !d || d.dotDotDotToken || d.initializer || !ts.isIdentifier(d.name) || this.a.reassigned(d) || usesArguments(f) || call.arguments.slice(0, i).some(ts.isSpreadElement)) return false;
    if (seen.has(d)) return true;
    const all = new Set([...seen, d]);
    return this.a.references.of(d).every((r) => ts.isIdentifier(r) && this.isOnlyAsked(r, claims, all));
  }
  /**
   * `run: ctx.run` of `remake({ db: ctx.db, run: ctx.run }, id)`: a ctx that is made there, for one function that is seen, which has
   * it by one name, takes each member of it by its name, and asks no more of that one.
   */
  private isPutToAsk(p: ts.PropertyAssignment, claims: Claims, seen: ReadonlySet<ts.Node>): boolean {
    const key = keyOf(p.name);
    const made = outerOf(p.parent) as ts.Expression;
    const call = made.parent;
    if (key === undefined || seen.has(p) || !p.parent.properties.every((q) => ts.isPropertyAssignment(q) && !ts.isComputedPropertyName(q.name)) || !ts.isCallExpression(call) || call.expression === made) return false;
    const f = this.only(call.expression);
    const i = call.arguments.indexOf(made);
    const d = f && paramsOf(f)[i];
    if (!f?.body || !d || d.dotDotDotToken || d.initializer || !ts.isIdentifier(d.name) || this.a.reassigned(d) || usesArguments(f) || call.arguments.slice(0, i).some(ts.isSpreadElement)) return false;
    const all = new Set([...seen, p]);
    return this.a.references.of(d).every((r) => {
      const at = outerOf(r).parent;
      return ts.isIdentifier(r) && ts.isPropertyAccessExpression(at) && at.expression === outerOf(r) && (at.name.text !== key || this.isOnlyAsked(r, claims, all));
    });
  }
  /** Whether nothing that `n` runs asks for or changes what the app put on the ctx, but as `addsOnly` says or by one of `claims`, or may: by its name, or by what it is given. */
  leavesCtx(n: ts.Node, claims: Claims = NONE): boolean {
    const { sees, changes } = this.of(n);
    const isSent = (d: ts.Node): boolean => ts.isParameter(d) && this.a.candidates.get(d.parent as FnNode)?.role === "handler" && paramsOf(d.parent as FnNode)[1] === d;
    const all = [...sees, ...changes.keys()];
    const by = changes.get("ctx");
    // (What is added with no word of whether it was there is taken from one that would have done it.)
    const adds = all.some((d) => d === "ctx" || d === "added") && (claims.size ? (by === undefined || by === CLAIM) && !this.firstOf(n, this.askingBy(claims), (f) => this.firstAsked(f, claims)) : this.addsOnly(n));
    return all.every((d) => (typeof d === "string" ? adds && (d === "ctx" || (d === "added" && !claims.size)) : false) || (typeof d !== "string" && !isFnNode(d) && !ts.isClassLike(d) && (!ts.isParameter(ownerOf(d)) || isSent(ownerOf(d)) || (claims.size > 0 && this.isOneText(d)))));
  }
  /**
   * The first place in `n`, or in a function that it runs, where what is on the ctx could get another name, or be kept, so that
   * `leavesCtx` would not see it asked for; undefined when there is none. What is accepted of the ctx: a call of what Convex has
   * there (`ctx.db.get(id)`), what `addsOnly` asks of the app's, another name for it that is followed, and to be given, whole or
   * one member of it, to a function that gives back only data and is given nothing else that could keep it: one of the app,
   * which has it under a name that is followed, or one of a package. The answer of each function is kept: many calls that
   * are caught may run the same.
   */
  keepsCtx(n: ts.Node, claims: Claims = NONE): ts.Node | undefined {
    return this.firstOf(n, claims.size ? this.byClaims(this.keepingBy, claims) : this.keeping, (f, to) => this.firstKept(f, to, claims));
  }
  private askingBy(claims: Claims): Map<ts.Node, ts.Node | null> {
    return this.byClaims(this.askedBy, claims);
  }
  private readonly keepingBy = new Map<string, Map<ts.Node, ts.Node | null>>();
  private readonly askedBy = new Map<string, Map<ts.Node, ts.Node | null>>();
  /** The answers for these `claims`. */
  private byClaims(all: Map<string, Map<ts.Node, ts.Node | null>>, claims: Claims): Map<ts.Node, ts.Node | null> {
    const key = [...claims].map((c) => `${c.getSourceFile().fileName}:${c.pos}`).sort().join("\n");
    return all.get(key) ?? all.set(key, new Map()).get(key)!;
  }
  /** The first place that `first` finds in `n` or in what it runs, with what it adds to that. The answer of each function is kept in `known`. */
  private firstOf(n: ts.Node, known: Map<ts.Node, ts.Node | null>, first: (f: ts.Node, to: Set<ts.Node>) => ts.Node | undefined): ts.Node | undefined {
    const hit = known.get(n);
    if (hit !== undefined) return hit ?? undefined;
    const seen = new Set<ts.Node>([n]);
    const by = new Map<ts.Node, ts.Node[]>();
    const bad: ts.Node[] = [];
    for (const f of seen) {
      let at = known.get(f);
      if (at === undefined) {
        const to = new Set<ts.Node>(this.ownOf(f).runs);
        at = first(f, to) ?? null;
        for (const g of to) {
          by.set(g, [...(by.get(g) ?? []), f]);
          seen.add(g);
        }
      }
      if (at) {
        known.set(f, at);
        bad.push(f);
      }
    }
    for (const g of bad) for (const f of by.get(g) ?? []) if (!known.get(f)) {
      known.set(f, known.get(g)!);
      bad.push(f);
    }
    for (const f of seen) if (!known.has(f)) known.set(f, null);
    return known.get(n) ?? undefined;
  }
  /**
   * The first place in `n`, or in what it runs, that has something of a package whose code is not known. It may keep what it is
   * given, before that is on the ctx too, and give it to another package.
   */
  ofPackage(n: ts.Node): ts.Node | undefined {
    return this.firstOf(n, this.packaged, (f) => {
      const visit = (x: ts.Node): ts.Node | undefined => {
        if (ts.isTypeNode(x)) return undefined;
        const by = ts.isCallExpression(x) || ts.isNewExpression(x) ? this.packageBy(x) : ts.isIdentifier(x) ? this.packageAt(x) : undefined;
        return by ? x : ts.forEachChild(x, visit);
      };
      return visit(f);
    });
  }
  private readonly packaged = new Map<ts.Node, ts.Node | null>();
  /** The package that a call is of: by what it declares, or by the name that it begins with. Undefined also for one whose code is known. */
  private packageBy(x: ts.CallExpression | ts.NewExpression): string | undefined {
    const d = this.a.checker.getResolvedSignature(x)?.declaration;
    const of = d && this.packageOf(d);
    if (of) return KEEPS_NONE.test(of) ? undefined : of;
    let e = skipOuter(x.expression);
    while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isCallExpression(e) || ts.isAwaitExpression(e)) e = skipOuter(e.expression);
    return ts.isIdentifier(e) ? this.packageAt(e) : undefined;
  }
  /** The package that a name is of: an import, also through the app's own files, or a `const` that is made with one. */
  private packageAt(x: ts.Identifier, seen = new Set<ts.Node>()): string | undefined {
    const { a } = this;
    const p = x.parent;
    if ((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p)) && p.name === x) return undefined;
    const d = a.declOf(x);
    const from = a.symbolOf(x)?.declarations?.[0];
    let of = d && this.packageOf(d);
    if (!of && !d) {
      const spec = from && (ts.isImportSpecifier(from) ? from.parent.parent.parent : ts.isNamespaceImport(from) ? from.parent.parent : ts.isImportClause(from) ? from.parent : undefined)?.moduleSpecifier;
      of = a.exportOf(x)?.module ?? (spec && ts.isStringLiteral(spec) && !a.moduleOf(spec) ? spec.text : undefined);
      of = of && moduleName(of);
    }
    if (of) return KEEPS_NONE.test(of) ? undefined : of;
    const home = d && (ts.isVariableDeclaration(d) || ts.isBindingElement(d)) ? ownerOf(d) : undefined;
    if (!home || !ts.isVariableDeclaration(home) || !home.initializer || seen.has(home)) return undefined;
    seen.add(home);
    const visit = (y: ts.Node): string | undefined => (ts.isTypeNode(y) ? undefined : ((ts.isIdentifier(y) ? this.packageAt(y, seen) : undefined) ?? ts.forEachChild(y, visit)));
    return visit(home.initializer);
  }
  /** The package that has a declaration: `@acme/limits`. */
  private packageOf(d: ts.Node): string | undefined {
    if (this.isLibrary(d)) return undefined;
    for (let m = d.parent as ts.Node | undefined; m; m = m.parent) if (ts.isModuleDeclaration(m) && ts.isStringLiteral(m.name)) return moduleName(m.name.text);
    const [, name] = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(d.getSourceFile().fileName) ?? [];
    return name;
  }
  private readonly keeping = new Map<ts.Node, ts.Node | null>();
  /** The first place in `n` itself; `to`: the functions that it gives the ctx to are added. */
  private firstKept(n: ts.Node, to: Set<ts.Node>, claims: Claims): ts.Node | undefined {
    const visit = (x: ts.Node): ts.Node | undefined => (ts.isTypeNode(x) ? undefined : ts.isIdentifier(x) ? (this.isCtxLeft(x, to, claims) ? undefined : x) : ts.forEachChild(x, visit));
    return visit(n);
  }
  /** What `x` is of a ctx: also the `ctx` of `({ ctx, id }: { ctx: QueryCtx; id: Id }) => …`. */
  private partOf(x: ts.Identifier): string[] | undefined {
    const path = this.a.ctxPath(x);
    const d = path ? undefined : this.a.declOf(x);
    if (!d || !ts.isBindingElement(d) || d.dotDotDotToken || d.initializer || !ts.isObjectBindingPattern(d.parent) || !ts.isParameter(d.parent.parent) || this.a.reassigned(d)) return path;
    const m = this.a.checker.getTypeAtLocation(d.parent.parent).getProperty(keyOf(d.propertyName ?? d.name) ?? "")?.valueDeclaration;
    return m && ts.isPropertySignature(m) ? this.a.ctxType(m.type)?.path : undefined;
  }
  private isCtxLeft(x: ts.Identifier, given: Set<ts.Node>, claims: Claims): boolean {
    const path = this.partOf(x);
    const at = x.parent;
    const isName = (ts.isPropertyAccessExpression(at) || ts.isPropertyAssignment(at) || ts.isParameter(at) || ts.isVariableDeclaration(at)) && at.name === x;
    if (!path || isName || ts.isBindingElement(at)) return !(ts.isBindingElement(at) && at.dotDotDotToken);
    if (this.isOnCtx(x, path)) return this.isOnlyAsked(x, claims);
    let e = outerOf(x) as ts.Expression;
    // (`ctx.db.get(id)`, `ctx.runQuery(ref, args)`. What is given on is `e`: the ctx, or `ctx.db`.)
    for (let isPart = path.length > 1; ; ) {
      const up = e.parent;
      if (ts.isPropertyAccessExpression(up) && up.expression === e) isPart = true;
      else if (!ts.isCallExpression(up)) break;
      else if (up.expression === e) return isPart;
      else if (!this.a.isWrapDB(up) && !this.a.isStreamDb(up)) break;
      e = outerOf(up) as ts.Expression;
    }
    const p = e.parent;
    const followed = (name: ts.BindingName): boolean => (ts.isIdentifier(name) ? !!this.partOf(name) || (claims.size > 0 && this.isForJobs(name.parent)) : name.elements.every((el) => ts.isBindingElement(el) && !el.dotDotDotToken && !el.initializer && followed(el.name)));
    // (`const mine = ctx`, `const { db } = ctx`)
    if (ts.isVariableDeclaration(p)) return p.initializer === e && followed(p.name) && (!ts.isIdentifier(p.name) || !this.a.reassigned(p));
    let key: string | undefined;
    const part = this.a.ctxPath(e);
    if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && !p.parent.properties.some(ts.isSpreadAssignment)) {
      if (!p.parent.properties.every((q) => q === p || (ts.isPropertyAssignment(q) ? this.isPlainData(q.initializer) || (claims.size > 0 && this.isPartOfCtx(q.initializer)) : ts.isShorthandPropertyAssignment(q) && this.isPlainData(q.name)))) return false;
      key = keyOf(p.name);
      if (key === undefined) return false;
      e = outerOf(p.parent) as ts.Expression;
    }
    const call = e.parent;
    if (!ts.isCallExpression(call) || call.expression === e || !call.arguments.every((y) => y === e || this.isPlainData(y) || this.isStep(y) || (claims.size > 0 && (this.isPartOfCtx(y) || this.isHere(y))))) return false;
    const out = outerOf(ts.isAwaitExpression(outerOf(call).parent) ? outerOf(call).parent : call).parent;
    if (!ts.isExpressionStatement(out) && !this.isPlainData(call)) return false;
    const fns = this.targets(call.expression);
    if (!fns) return this.isPackaged(call);
    for (const f of fns) if (f.body) given.add(f.body);
    return fns.every((f) => {
      const to = paramsOf(f)[call.arguments.indexOf(e)]?.name;
      // (`{ db: ctx.db }`, of a function that has it as its ctx.)
      if (claims.size && to && key !== undefined && ts.isIdentifier(to) && this.a.ctxPath(to)?.join() === "ctx" && part?.join(".") === `ctx.${key}`) return !!f.body && !usesArguments(f);
      const el = to && key !== undefined && ts.isObjectBindingPattern(to) ? to.elements.find((y) => keyOf(y.propertyName ?? y.name) === key)?.name : key === undefined ? to : undefined;
      return !!f.body && !usesArguments(f) && (!to || (!!el && followed(el)));
    });
  }
  /** `ctx.db` or `ctx.run`, by names: which is judged where it is written. */
  private isPartOfCtx(e: ts.Expression): boolean {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x)) x = skipOuter(x.expression);
    return ts.isIdentifier(x) && !!this.partOf(x);
  }
  /** Whether a call is of a function of a package, by an import or by an object that one made: `limiter.limit(ctx, "send")`. */
  private isPackaged(x: ts.CallExpression): boolean {
    const d = this.a.checker.getResolvedSignature(x)?.declaration;
    if (d) return !this.isSeen(d) && !this.isLibrary(d);
    let e = skipOuter(x.expression);
    while (ts.isPropertyAccessExpression(e)) e = skipOuter(e.expression);
    const init = ts.isIdentifier(e) ? this.a.constInit(e) : undefined;
    const by = init && skipOuter(init);
    const of = by && (ts.isCallExpression(by) || ts.isNewExpression(by)) ? skipOuter(by.expression) : e;
    return ts.isIdentifier(of) && !!this.a.importOf(of) && !this.a.declOf(of);
  }
  /** `(id) => …`, whose parameters are data or a ctx: what it does is looked at where it is written. */
  private isStep(e: ts.Expression): boolean {
    const f = skipOuter(e);
    return isFnNode(f) && !usesArguments(f) && paramsOf(f).every((q) => (ts.isIdentifier(q.name) && !!this.a.ctxPath(q.name)) || this.isDataType(this.a.checker.getTypeAtLocation(q)));
  }
  private isPlainData(e: ts.Expression): boolean {
    return this.isDataType(this.a.checker.getTypeAtLocation(e));
  }
  /** Texts, numbers, documents, and lists and plain objects of these, or a Promise of one: nothing that could hold what is on the ctx. */
  private isDataType(t: ts.Type, depth = 0): boolean {
    const { checker } = this.a;
    if (t.isUnion()) return t.types.every((u) => this.isDataType(u, depth));
    const of = checker.getAwaitedType(t);
    if (of && of !== t) return this.isDataType(of, depth);
    // (`T extends "books" | "loans"`: whatever `T` is, it is one of these.)
    const least = t.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(t) : undefined;
    if (least && partsOf(least).every(isValue)) return true;
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) return false;
    if (t.isIntersection() && t.types.some((u) => !(u.flags & (ts.TypeFlags.Object | ts.TypeFlags.Instantiable)))) return true; // (`string & { __tableName: "items" }`)
    if (!(t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return true;
    if (checker.isArrayType(t) || checker.isTupleType(t)) return checker.getTypeArguments(t as ts.TypeReference).every((u) => this.isDataType(u, depth + 1));
    const props = checker.getPropertiesOfType(t);
    if (depth > 4 || t.getCallSignatures().length || t.getConstructSignatures().length || !props.length) return false;
    if (props.some((q) => q.name === "_id") && props.some((q) => q.name === "_creationTime")) return true;
    const index = t.getStringIndexType();
    return (!index || this.isDataType(index, depth + 1)) && props.every((q) => !!q.valueDeclaration && this.isDataType(checker.getTypeOfSymbolAtLocation(q, q.valueDeclaration), depth + 1));
  }
  /** `seen.add(id);` and `cut = true;`: nothing is read of what they change. */
  private isFilled(x: ts.Identifier): boolean {
    const p = outerOf(x).parent;
    if (ts.isBinaryExpression(p) && p.left === outerOf(x)) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    return ts.isPropertyAccessExpression(p) && ts.isCallExpression(p.parent) && p.parent.expression === p && ts.isExpressionStatement(outerOf(p.parent).parent) && ((p.name.text === "add" && this.isSet(x)) || (p.name.text === "push" && this.isArray(x)));
  }
  private isArray(e: ts.Expression): boolean {
    return this.a.checker.isArrayType(this.a.checker.getNonNullableType(this.a.checker.getTypeAtLocation(e)));
  }
  private isSet(e: ts.Expression): boolean {
    const t = this.a.checker.getNonNullableType(this.a.checker.getTypeAtLocation(e));
    return t.symbol?.name === "Set" && this.isLibrary(t.symbol.declarations?.[0]);
  }
  /** `e = value`, `e++`, `delete e.x`. */
  private write(e: ts.Expression, how: string, own: Own, n: ts.Node, all: () => void, value?: ts.Expression): void {
    const x = skipOuter(e);
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) {
      if (this.isSuper(x.expression)) return all();
      if (this.isByNumber(x)) this.asked(x.expression, all);
      else this.access("set", x.expression, memberOf(x), this.a.checker.getTypeAtLocation(x.expression), own, all, value);
      if (ts.isPropertyAccessExpression(x) && this.isUnknown(x)) return all();
      // (`Date.now = ...`: everything that calls it.)
      const [of] = ofLibrary(x.expression);
      if (of && this.isLibrary(this.a.declOf(of))) return all();
      // (`this.code = code` in a constructor.)
      if (x.expression.kind === ts.SyntaxKind.ThisKeyword && ts.isConstructorDeclaration(n.parent)) return;
      return this.changes(x.expression, this.isByNumber(x) ? undefined : memberOf(x), claimOf(x) ? CLAIM : "", own, n);
    }
    if (!ts.isIdentifier(x)) return all(); // (`[a, b] = ...`)
    const d = this.a.declOf(x);
    if (!d) {
      own.unknown ??= x;
      own.changes.set("any", "");
    }
    else if (!this.isIn(d, n) && !isGiven(d, n)) change(own.changes, d, BINDING + how);
  }
  /** The same, of a member of it, where that is written. */
  private changes(e: ts.Expression, name: string | undefined, how: string, own: Own, n: ts.Node): void {
    const wasKnown = !own.changes.has("any");
    this.changed(e, how, own.changes, n);
    const at = outerOf(e).parent;
    if (wasKnown && own.changes.has("any")) own.lost ??= ts.isPropertyAccessExpression(at) || ts.isElementAccessExpression(at) ? at : e;
    (own.at ??= []).push({ of: e, name });
  }
  /** The object that `e` gives is changed, or (`deep`) a part of it: whose it may be, when it is not `n`'s own. */
  private changed(e: ts.Expression, how: string, to: Map<Held, string>, n: ts.Node, deep = false): void {
    const x = skipOuter(e);
    const kept = this.heldBy[deep ? 1 : 0];
    let of = kept.get(e);
    if (!of) kept.set(e, (of = new Map()));
    // (Asked again for each that comes to the call.)
    const all = this.knots.ask(of, n, (found) => {
      if (!this.isOwn(e, n, deep)) this.roots(ts.isSpreadElement(x) ? x.expression : x, n, found, deep || !ts.isIdentifier(x));
    });
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    for (const y of all) change(to, y, y === d || how === CLAIM ? how : "");
  }
  private readonly heldBy = [new Map<ts.Node, Map<ts.Node, ReadonlySet<Held>>>(), new Map<ts.Node, Map<ts.Node, ReadonlySet<Held>>>()] as const;
  private isIn(d: ts.Node | undefined, n: ts.Node): d is ts.Declaration {
    return !!d && n.pos <= d.pos && d.end <= n.end && d.getSourceFile() === n.getSourceFile();
  }
  /** Whether nothing outside of `n` has the value of `e`: it was made in `n`. `deep`: nor anything that is in it. */
  private isOwn(e: ts.Expression, n: ts.Node, deep = false): boolean {
    const known = this.owned[deep ? 1 : 0];
    let of = known.get(n);
    if (!of) known.set(n, (of = new Map()));
    let is = of.get(e);
    if (is === undefined && !this.knots.isCut(() => (is = this.isMadeIn(e, n, deep, 0, [new Map(), new Map()])))) of.set(e, is!);
    return is!;
  }
  /**
   * Whether what goes by the type of a text or a number is an object: a cast of it says so (`(tally as unknown as { n: number }).n`), there,
   * of the same name elsewhere, or in a function that is given it (`Written.texts`).
   */
  private isObject(e: ts.Expression): boolean {
    const x = skipOuter(e);
    const { texts } = this.written;
    return isValue(this.a.checker.getTypeAtLocation(x)) && (this.isNoText(x) || (texts.size > 0 && (texts.has(x) || (ts.isIdentifier(x) && texts.has(this.a.declOf(x)!)))));
  }
  /** Whether that cast is around `x`. (Of one to `any`: where a member of it is written.) */
  private isNoText(x: ts.Expression): boolean {
    const y = outerOf(x) as ts.Expression;
    if (y === x) return false;
    const t = this.a.checker.getTypeAtLocation(y);
    return isOpen(t) ? isMember(y.parent) && (y.parent as ts.PropertyAccessExpression).expression === y && writeOf(y.parent as ts.Expression) !== undefined : !isValue(t);
  }
  private readonly owned = [new Map<ts.Node, Map<ts.Node, boolean>>(), new Map<ts.Node, Map<ts.Node, boolean>>()] as const;
  /** `seen`: what was asked on the way (by `deep`, and of which `n`). All of it has to be so: one that is not has ended it already. */
  private isMadeIn(e: ts.Expression, n: ts.Node, deep: boolean, depth: number, seen: ReadonlyArray<Map<ts.Node, Set<ts.Node>>>): boolean {
    const a = this.a;
    const to = (y: ts.Expression, d = deep): boolean => this.isMadeIn(y, n, d, depth + 1, seen);
    const x = skipOuter(e);
    if (depth > 12) return false;
    const of = seen[deep ? 1 : 0]!;
    const asked = of.get(n) ?? of.set(n, new Set()).get(n)!;
    if (asked.has(x)) return true;
    asked.add(x);
    if (isFnNode(x) || (isValue(a.checker.getTypeAtLocation(x)) && !this.isObject(e))) return true;
    if (ts.isAwaitExpression(x)) return to(x.expression);
    if (ts.isSpreadElement(x)) return to(x.expression);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) && to(x.whenFalse);
    if (ts.isBinaryExpression(x)) return to(x.left) && to(x.right);
    if (ts.isArrayLiteralExpression(x)) return !deep || x.elements.every((y) => to(y));
    if (ts.isObjectLiteralExpression(x)) return !deep || x.properties.every((p) => (ts.isPropertyAssignment(p) ? to(p.initializer) : ts.isSpreadAssignment(p) ? to(p.expression) : ts.isShorthandPropertyAssignment(p) && to(p.name)));
    if (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) return to(x.expression, true);
    if (ts.isIdentifier(x)) {
      let d = a.declOf(x);
      if (!this.isIn(d, n)) return false;
      const isPart = ts.isBindingElement(d);
      while (ts.isBindingElement(d)) d = d.parent.parent;
      if (ts.isParameter(d)) {
        // `rows.reduce((all, row) => ..., {})`: what it starts with, and the elements of the list.
        const call = isFnNode(d.parent) ? outerOf(d.parent).parent : undefined;
        const callee = call && ts.isCallExpression(call) ? skipOuter(call.expression) : undefined;
        if (!callee || !ts.isPropertyAccessExpression(callee) || !ts.isCallExpression(call!) || !this.isLibrary(a.checker.getResolvedSignature(call)?.declaration)) return false;
        const isFirst = paramsOf(d.parent)[0] === d && callee.name.text.startsWith("reduce");
        if (isPart && !defaultsIn(d.name).every((v) => to(v, true))) return false;
        return isFirst ? !!call.arguments[1] && to(call.arguments[1], deep || isPart) : to(callee.expression, true);
      }
      if (!ts.isVariableDeclaration(d) || !ts.isVariableDeclarationList(d.parent)) return false;
      if (ts.isForOfStatement(d.parent.parent)) return to(d.parent.parent.expression, true);
      const values = isPart ? d.initializer && [d.initializer, ...defaultsIn(d.name)] : this.valuesIn(d);
      return !!values?.length && values.every((v) => to(v, deep || isPart)) && (!(deep || isPart) || this.isFilledOwn(d, (y) => to(y, true)));
    }
    if (!ts.isCallExpression(x) && !ts.isNewExpression(x)) return false;
    if (ts.isNewExpression(x) && this.classOf(x.expression)) return this.isNew(x, deep, (y) => to(y, true));
    if (ts.isCallExpression(x) && (a.isSyncCtxCall(x) || a.isQueryTerminal(x) || this.isQuery(x))) return true; // (a row is read anew each time)
    const f = ts.isCallExpression(x) ? this.functionOf(x.expression) : undefined;
    if (f?.asteriskToken) return false;
    if (f?.body) return !!this.targets(x.expression)?.every((g) => !g.asteriskToken && a.returnsOf(g).every((r) => !r || this.isMadeIn(r, g.body!, deep, depth + 1, seen)));
    if (!this.isLibrary(a.checker.getResolvedSignature(x)?.declaration)) return false;
    const callee = skipOuter(x.expression);
    if (ts.isNewExpression(x)) return !(deep || VIEW.test(callee.getText()) || this.isProxy(callee)) || (x.arguments ?? []).every((y) => to(y));
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    // (`groups.get(key)`: one of what it holds.)
    if (["get", "at", "find", "findLast", "pop", "shift", "sort", "reverse"].includes(name)) return to((callee as ts.PropertyAccessExpression).expression, true);
    if (!NEW.has(name)) return false;
    const each = ts.isCallExpression(x) && x.arguments[0] ? skipOuter(x.arguments[0]) : undefined;
    if (deep && (name === "map" || name === "flatMap") && each && isFnNode(each)) return a.returnsOf(each).every((y) => !y || to(y));
    return !deep || (["filter", "slice", "toSorted", "toReversed"].includes(name) && to((callee as ts.PropertyAccessExpression).expression));
  }
  private isQuery(e: ts.Expression): boolean {
    const segs = this.a.chain(e);
    return this.a.isQueryValue(e) || (segs?.[1] === "innerDb" && segs[2] === "query");
  }
  /** `q.eq("owner", owner)`, `q.field("a")`: of the callback that a query is given. */
  private isRange(callee: ts.Expression): boolean {
    let x = skipOuter(callee);
    while (ts.isPropertyAccessExpression(x) || ts.isCallExpression(x)) x = skipOuter(x.expression);
    if (ts.isConditionalExpression(x)) return this.isRange(x.whenTrue) && this.isRange(x.whenFalse);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (d && ts.isVariableDeclaration(d)) {
      // (`const scoped = q.eq("org", org); return after ? scoped.gt("name", after) : scoped;`)
      if (this.asking.has(d)) return true;
      this.asking.add(d);
      const values = this.valuesIn(d);
      const ok = !!values?.length && values.every((v) => this.isRange(v));
      this.asking.delete(d);
      return ok;
    }
    const call = d && ts.isParameter(d) && isFnNode(d.parent) ? outerOf(d.parent).parent : undefined;
    return !!call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && ["withIndex", "withSearchIndex", "filter"].includes(call.expression.name.text) && this.isQuery(call.expression.expression);
  }
  /** What a query that has a name reads: the table is where it is made. (One that is made in `e` is walked, or the function that makes it is.) */
  private query(e: ts.Expression, own: Own): void {
    const made = this.a.givenQueries.sourcesOf(e);
    if (!made) return void own.reads.add(ALL);
    for (const { reads, runs } of [...made].map((y) => this.ownOf(y))) {
      for (const t of reads) own.reads.add(t);
      own.runs.push(...runs);
    }
  }
  /** Each table that `ctx.db.<op>(...)` may be of: named by its first argument, or by the type of the id. `ALL`: any. */
  private tablesOf(x: ts.CallExpression): readonly string[] {
    const segs = this.a.ctxPath(x.expression);
    if (segs?.[1] !== "db" && segs?.[1] !== "innerDb") return [ALL];
    return dbTables(this.a.checker, segs[2]!, x.arguments) ?? [ALL];
  }

  /** Whether the rest parameter `p` is only read, there and then, so that it has what it was given all along: each use of it is `p[i]` or `p.length`, read, `for (const x of p)`, or `f(...p)`. */
  private isReadThere(p: ts.ParameterDeclaration): boolean {
    return this.a.refsOf(p).every((r) => {
      if (r === p.name) return true;
      const x = outerOf(r);
      const by = x.parent;
      if (ts.isForOfStatement(by)) return by.expression === x;
      if (ts.isSpreadElement(by)) return ts.isCallExpression(by.parent);
      const isPart = (ts.isElementAccessExpression(by) || (ts.isPropertyAccessExpression(by) && by.name.text === "length")) && by.expression === x;
      return isPart && writeOf(outerOf(by) as ts.Expression) === undefined && !(ts.isCallExpression(outerOf(by).parent) && (outerOf(by).parent as ts.CallExpression).expression === outerOf(by));
    });
  }
  /**
   * What `each`, that runs for every element of a list, does with a row that another element may write: a query of a table
   * that it also writes, or a `get` or a write by an id that is not the element, nor its own `_id` (`line.product`: two
   * lines may have one). The elements read before any of them wrote, and now each sees the ones before it. One of `each`, and
   * one of each function that it is given to call (`(x) => fn(x)`). It is looked for in all that `of` follows, by the same
   * names (`o.bump(ctx, id)`, `RULES[kind](ctx, id)`), and in a function once for each way that it is given what is the
   * element's own. A component that it writes is as a table (`componentTurns`).
   */
  sharedRead(each: FnNode, list: ts.Expression | undefined): SharedRow[] {
    const { writes } = this.of(each.body!);
    if (!writes.size || this.isOneTurn(each)) return [];
    const hits = new Map<FnNode, SharedRow>();
    const seen = new Map<Runs, Set<string>>();
    /** What is done with the item's own row, in the order that it runs. */
    let turns: OwnTurn[] = [];
    let calls: OwnTurn["calls"] = [];
    const runBy = (x: ts.CallExpression | undefined, does: () => void): void => {
      const was = calls;
      calls = [...calls, x];
      does();
      calls = was;
    };
    /** `row`, or `_id` of `{ _id, ...rest }`: a name that is given nothing else, later or for want of one, of a row whose `_id` nothing writes. */
    const named = (d: ts.VariableDeclaration | ts.ParameterDeclaration, to: Map<ts.Node, Its>, is: Its): void => {
      const add = (x: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement, its: Its): void => void (!(!ts.isVariableDeclaration(x) && x.initializer) && !this.a.reassigned(x) && to.set(x, its));
      if (ts.isIdentifier(d.name)) return add(d, is);
      if (is === "id" || !ts.isObjectBindingPattern(d.name) || (ts.isParameter(d) && d.initializer) || this.takesId(this.a.checker.getTypeAtLocation(d.name))) return;
      for (const x of d.name.elements) if (!x.dotDotDotToken && ts.isIdentifier(x.name) && nameOf(x.propertyName ?? x.name) === "_id") add(x, is === "row" ? "id" : is);
    };
    /** `by`: `each`, or the one that it was given, which `f` runs for. */
    const run = (f: Runs, items: ReadonlyMap<ts.Node, Its>, by: FnNode): void => {
      if (!f.body || hits.has(by)) return;
      const ways = seen.get(f) ?? new Set();
      const way = [by, ...items.keys()].map((x) => `${x.pos}:${x.getSourceFile().fileName}`).sort().join();
      if (ways.has(way)) return;
      seen.set(f, ways.add(way));
      const mine = new Map(items);
      /** What each of `...lines` is, which has the element alone. */
      const inRest = (e: ts.Expression): Its | undefined => {
        const x = skipOuter(e);
        const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
        return d && ts.isParameter(d) && d.dotDotDotToken ? mine.get(d) : undefined;
      };
      /** The element, its id, the row that it is the id of, or one that is made here. (`_id` is an id only of a row that the database gave.) */
      const its = (e: ts.Expression | undefined): Its | undefined => {
        const x = e && skipOuter(e);
        if (!x) return undefined;
        if (ts.isAwaitExpression(x)) return its(x.expression);
        if (ts.isIdentifier(x)) return inRest(x) ? undefined : mine.get(this.a.declOf(x) as ts.Node);
        if (ts.isElementAccessExpression(x)) return inRest(x.expression);
        if (ts.isPropertyAccessExpression(x)) {
          const of = x.name.text === "_id" ? its(x.expression) : undefined;
          return of && of !== "id" && !this.takesId(this.a.checker.getTypeAtLocation(x.expression)) ? (of === "row" ? "id" : of) : undefined;
        }
        const segs = ts.isCallExpression(x) ? this.a.ctxPath(x.expression) : undefined;
        if (segs?.[1] !== "db") return undefined;
        const args = (x as ts.CallExpression).arguments;
        if (segs[2] === "insert") return "new";
        if (segs[2] === "normalizeId") return its(args[1]);
        const of = segs[2] === "get" ? its(dbArgs(this.a.checker, "get", args).id) : undefined;
        return of && (of === "new" ? of : "row");
      };
      const visit = (n: ts.Node): void => {
        if (hits.has(by)) return;
        const from = turns.length;
        const is = ts.isVariableDeclaration(n) ? its(n.initializer) : undefined;
        if (is) named(n as ts.VariableDeclaration, mine, is);
        const ofRest = ts.isForOfStatement(n) && !n.awaitModifier && ts.isVariableDeclarationList(n.initializer) ? inRest(n.expression) : undefined;
        if (ofRest) named(((n as ts.ForOfStatement).initializer as ts.VariableDeclarationList).declarations[0]!, mine, ofRest);
        // (`q.collect()`, of a query that was made elsewhere.)
        const made = ts.isCallExpression(n) || ts.isForOfStatement(n) ? this.a.givenQueries.readBy(n) : undefined;
        if (made === "unknown") return void hits.set(by, { read: n, table: [...writes][0]!, isWrite: false });
        made?.forEach(visit);
        if (ts.isCallExpression(n)) {
          const segs = this.a.ctxPath(n.expression);
          const op = segs?.[1] === "db" && segs.length === 3 ? segs[2]! : undefined;
          if (op === "query" || (op && op !== "insert" && op !== "normalizeId" && !its(dbArgs(this.a.checker, op, n.arguments).id))) {
            const table = this.tablesOf(n).find((t) => isShared(new Set([t]), writes));
            if (table !== undefined) hits.set(by, { read: n, table, isWrite: !READS.has(op) });
          } else if (op && op !== "insert" && op !== "normalizeId") {
            if (its(dbArgs(this.a.checker, op, n.arguments).id) !== "new") turns.push({ n, op, calls });
          } else if (!segs && !this.targets(n.expression) && !this.a.mayRun(n.expression)) hits.set(by, { read: n, table: [...writes][0]!, isWrite: false }); // (not seen: it may)
          else if (!segs) {
            const isGiven = !this.functionOf(n.expression) && !!this.a.handedTo(n.expression)?.length;
            for (const g of this.calleesOf(n)) {
              const to = new Map<ts.Node, Its>();
              paramsOf(g).forEach((p, i) => {
                // (After `...ids`, which argument it is, is not known. `...lines`, of the element alone: each of them is it.)
                if (n.arguments.slice(0, p.dotDotDotToken ? undefined : i).some(ts.isSpreadElement)) return;
                const given = its(n.arguments[i]);
                if (!given) return;
                if (!p.dotDotDotToken) named(p, to, given);
                else if (n.arguments.slice(i).every((x) => its(x) === given) && this.isReadThere(p)) to.set(p, given);
              });
              runBy(n, () => run(g, to, isGiven ? g : by));
            }
          }
        }
        const own = turns.length;
        ts.forEachChild(n, visit);
        // (`patch(id, { n: (await ctx.db.get(id)).n + 1 })`: what a call is given is there before it runs.)
        if (own > from && turns.length > own) turns = [...turns.slice(0, from), ...turns.slice(own), ...turns.slice(from, own)];
      };
      for (const at of [f.body, ...f.parameters]) {
        visit(at);
        // (What runs there without a call of its name: `ids.map(load)`, an accessor. Not the triggers of a write: each write waits for those of the one before it.)
        for (const { f: g, x, on } of this.ownOf(at).calls)
          if (on || (x && (!ts.isCallExpression(x) || !this.calleesOf(x).includes(g as FnNode) || x.arguments.some((y) => !isFnNode(skipOuter(y)) && this.targets(y)?.includes(g as FnNode))))) runBy(undefined, () => run(g, new Map(), by));
      }
    };
    const items = new Map<ts.Node, Its>();
    const row = paramsOf(each)[0];
    this.mayRepeat = undefined;
    const of = row && list && this.elementsOf(list);
    const given = of && (this.mayRepeat as ts.Expression | undefined);
    if (of) named(row, items, of);
    run(each, items, each);
    const all = [...hits.values()];
    const own = given && !all.length && !this.isCheckedForDoubles(given) ? this.ownRead(turns) : undefined;
    if (own && given) all.push({ read: own.read, table: this.tablesOf(own.read)[0] ?? ALL, isWrite: false, own: { write: own.write, given } });
    for (const t of writes) if (t.startsWith("_component:") || t === ALL) all.push(...this.componentTurns(each, t));
    return all;
  }
  /** The list that the caller gives, or that a row holds, of what `elementsOf` was asked last: it may have one id twice. */
  private mayRepeat: ts.Expression | undefined;
  /** The first read of an item's own row by which something goes that a later write of that row changes. */
  private ownRead(turns: readonly OwnTurn[]): { read: ts.CallExpression; write: ts.CallExpression } | undefined {
    for (const [i, { n: read, op, calls }] of turns.entries()) {
      if (op !== "get") continue;
      for (const { n: write, op: how } of turns.slice(i + 1)) {
        if (READS.has(how)) continue;
        if (this.rowGoesBy(read, this.rowChange(write, how), calls)) return { read, write };
      }
    }
    return undefined;
  }
  /** What `ctx.db.patch(id, value)` changes. (`replace(id, { ...row, done: true })`: as the `patch` of what it adds.) */
  private rowChange(x: ts.CallExpression, op: string): RowChange {
    if (op === "delete") return "gone";
    const last = x.arguments.at(-1);
    const value = last && skipOuter(last);
    if (!value || (op !== "patch" && op !== "replace")) return "all";
    const fields = (e: ts.Expression): readonly string[] | undefined => {
      const t = this.a.checker.getTypeAtLocation(e);
      return partsOf(t).some((y) => isOpen(y) || this.a.checker.getIndexInfosOfType(y).length) ? undefined : partsOf(t).flatMap((y) => y.getProperties().map((m) => m.name));
    };
    if (op === "patch") return new Set(fields(value) ?? []).size ? new Set(fields(value)) : "all";
    if (!ts.isObjectLiteralExpression(value) || !value.properties[0] || !ts.isSpreadAssignment(value.properties[0])) return "all";
    const names = value.properties.slice(1).map((m) => (ts.isSpreadAssignment(m) || !m.name ? undefined : nameOf(m.name)));
    return names.every((m) => m !== undefined) ? new Set(names) : "all";
  }
  /**
   * Whether anything goes by what `e`, which is a row or none, has of what a write changes: `row.n` where that is written. A field
   * that is not written is the same for both items, and so is whether there is a row, where it is not deleted. What is not seen here goes by all of it.
   */
  private rowGoesBy(e: ts.Node, changed: RowChange, calls: OwnTurn["calls"], seen = new Set<ts.Node>()): boolean {
    const x = outerOf(e);
    const p = x.parent;
    if (seen.has(x)) return false;
    seen.add(x);
    const up = (): boolean => this.rowGoesBy(p, changed, calls, seen);
    const isGone = changed === "gone";
    const isChanged = (name: string | undefined): boolean => isGone || (name !== "_id" && name !== "_creationTime" && (changed === "all" || name === undefined || changed.has(name)));
    const named = (name: ts.BindingName, to = calls): boolean =>
      ts.isIdentifier(name)
        ? this.a.refsOf(name.parent as ts.VariableDeclaration | ts.ParameterDeclaration).some((r) => r !== name && this.rowGoesBy(r, changed, to, seen))
        : ts.isArrayBindingPattern(name) || name.elements.some((y) => !!y.dotDotDotToken || isChanged(nameOf(y.propertyName ?? y.name)));
    if (ts.isAwaitExpression(p)) return up();
    if (ts.isPropertyAccessExpression(p) && p.expression === x) return isChanged(p.name.text);
    if (ts.isElementAccessExpression(p) && p.expression === x) return isChanged(ts.isStringLiteralLike(skipOuter(p.argumentExpression)) ? (skipOuter(p.argumentExpression) as ts.StringLiteralLike).text : undefined);
    if (ts.isVariableDeclaration(p) && p.initializer === x) return named(p.name);
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p) || ts.isTypeOfExpression(p)) return false;
    if (ts.isPrefixUnaryExpression(p) || ts.isIfStatement(p)) return isGone;
    if (ts.isConditionalExpression(p)) return p.condition === x ? isGone : up();
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken && p.left === x) return isGone;
      if (LOGICAL.has(op)) return up();
      const isNone = (y: ts.Expression): boolean => { const z = skipOuter(y); return z.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(z) && z.text === "undefined"); };
      return !([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(op) && isNone(p.left === x ? p.right : p.left)) || isGone;
    }
    // (`ctx.db.replace(id, { ...row, done: true })`: what it does not change it writes back.)
    if (ts.isSpreadAssignment(p)) {
      const call = outerOf(p.parent).parent;
      return changed === "all" || isGone || !(ts.isCallExpression(call) && this.a.ctxPath(call.expression)?.[1] === "db" && this.a.ctxPath(call.expression)?.[2] === "replace" && p.parent.properties[0] === p);
    }
    if (ts.isReturnStatement(p) || ts.isArrowFunction(p)) {
      const call = calls.at(-1);
      return !call || this.rowGoesBy(call, changed, calls.slice(0, -1), seen);
    }
    if (ts.isCallExpression(p) && p.expression !== x) {
      const [on] = this.a.chain(p.expression) ?? [];
      if (on === "console") return false;
      const f = p.arguments.some(ts.isSpreadElement) ? undefined : this.only(p.expression);
      const q = f?.body && !usesArguments(f) ? paramsOf(f)[p.arguments.indexOf(x as ts.Expression)] : undefined;
      return !q || !!q.dotDotDotToken || named(q.name, [...calls, p]);
    }
    return true;
  }
  /** `if (new Set(ids).size !== ids.length) throw …`, before the list is gone over, in a block that it is in. */
  private isCheckedForDoubles(list: ts.Expression): boolean {
    const text = list.getText();
    const isSize = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      const of = ts.isPropertyAccessExpression(x) && x.name.text === "size" ? skipOuter(x.expression) : undefined;
      return !!of && ts.isNewExpression(of) && of.expression.getText() === "Set" && this.isLibrary(this.a.declOf(of.expression)) && of.arguments?.length === 1 && skipOuter(of.arguments[0]!).getText() === text;
    };
    const isLength = (e: ts.Expression): boolean => { const x = skipOuter(e); return ts.isPropertyAccessExpression(x) && x.name.text === "length" && skipOuter(x.expression).getText() === text; };
    const isCheck = (e: ts.Expression): boolean => {
      const x = skipOuter(e);
      if (!ts.isBinaryExpression(x)) return false;
      const op = x.operatorToken.kind;
      if (op === ts.SyntaxKind.BarBarToken) return isCheck(x.left) || isCheck(x.right);
      const isOther = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
      return ((isOther || op === ts.SyntaxKind.LessThanToken) && isSize(x.left) && isLength(x.right)) || ((isOther || op === ts.SyntaxKind.GreaterThanToken) && isLength(x.left) && isSize(x.right));
    };
    for (let at: ts.Node = list; !isFnNode(at) && at.parent; at = at.parent) {
      if (!ts.isBlock(at.parent)) continue;
      for (const y of at.parent.statements) {
        if (y === at) break;
        const last = ts.isIfStatement(y) && isCheck(y.expression) ? (ts.isBlock(y.thenStatement) ? y.thenStatement.statements.at(-1) : y.thenStatement) : undefined;
        if (last && (ts.isThrowStatement(last) || ts.isReturnStatement(last))) return true;
      }
    }
    return false;
  }
  /**
   * What the elements of a list are, each another one: the rows that the database gave, their ids, or ids that the query or the
   * mutation was given, or a row holds. (Of ids that are given, one may be there twice: `mayRepeat`.) Undefined of
   * any other list, which may be made of what is one for all of them: `ids.map((i) => ({ _id: id, i }))`, `ids.map(() => id)`.
   */
  private elementsOf(list: ts.Expression, seen = new Set<ts.Node>()): Its | undefined {
    const { a } = this;
    const x = skipOuter(list);
    const to = (y: ts.Expression): Its | undefined => this.elementsOf(y, seen);
    const both = (all: ReadonlyArray<Its | undefined>): Its | undefined => (all.length && all.every((y) => y === all[0]) ? all[0] : undefined);
    if (this.isStored(x)) return (this.mayRepeat = x), "id";
    if (ts.isAwaitExpression(x)) {
      const y = skipOuter(x.expression);
      if (this.isDbRead(y)) return "row";
      const each = ts.isCallExpression(y) ? a.asyncMapOf(y) : undefined;
      if (each) return this.madeOf(each.list, each.fn, seen);
      if (ts.isCallExpression(y) && a.promiseStatic(y) === "all" && y.arguments[0]) return to(y.arguments[0]);
      return ts.isCallExpression(y) ? this.givenBack(y, seen) : undefined;
    }
    if (ts.isConditionalExpression(x)) return both([x.whenTrue, x.whenFalse].filter((y) => !isEmpty(y)).map(to));
    if (ts.isBinaryExpression(x)) return x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && isEmpty(x.right) ? to(x.left) : undefined;
    // (`(await query.paginate(opts)).page`)
    if (ts.isPropertyAccessExpression(x)) return x.name.text === "page" ? to(x.expression) : undefined;
    // (`[...ids]`; `[id]`, of which there is no other one.)
    if (ts.isArrayLiteralExpression(x)) {
      const [y] = x.elements;
      if (!y || x.elements.length > 1 || ts.isOmittedExpression(y)) return undefined;
      return ts.isSpreadElement(y) ? to(y.expression) : partsOf(a.checker.getTypeAtLocation(y)).every(isValue) ? "id" : "row";
    }
    if (ts.isNewExpression(x)) {
      const was = this.mayRepeat;
      const of = ts.isIdentifier(x.expression) && x.expression.text === "Set" && this.isLibrary(a.declOf(x.expression)) && x.arguments?.length === 1 ? to(x.arguments[0]!) : undefined;
      // (Two rows of one id are two objects.)
      if (of === "id") this.mayRepeat = was;
      return of;
    }
    if (ts.isCallExpression(x)) {
      const callee = skipOuter(x.expression);
      if (!ts.isPropertyAccessExpression(callee) || !this.isLibrary(a.checker.getResolvedSignature(x)?.declaration)) return this.givenBack(x, seen);
      if (callee.name.text === "map" && x.arguments.length === 1) return this.madeOf(callee.expression, x.arguments[0]!, seen);
      if (callee.name.text === "from" && x.arguments.length === 1 && ts.isIdentifier(callee.expression) && callee.expression.text === "Array") return to(x.arguments[0]!);
      return KEEPS_EACH.has(callee.name.text) ? to(callee.expression) : undefined;
    }
    const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
    if (!d || seen.has(d) || a.reassigned(d) || !this.isAsGiven(d)) return undefined;
    seen.add(d);
    // (`const { page } = await query.paginate(opts);`)
    if (ts.isBindingElement(d)) return !d.initializer && !d.dotDotDotToken && nameOf(d.propertyName ?? d.name) === "page" && ts.isVariableDeclaration(d.parent.parent) && d.parent.parent.initializer ? to(d.parent.parent.initializer) : undefined;
    if (ts.isVariableDeclaration(d)) return d.initializer && ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const ? to(d.initializer) : undefined;
    const calls = ts.isParameter(d) && ts.isIdentifier(d.name) && !d.initializer && !d.dotDotDotToken && isFnNode(d.parent) && !usesArguments(d.parent) ? this.callsOf(d) : undefined;
    return calls && both(calls.map((c) => (c.x ? to(c.x) : undefined)));
  }
  /** The list that a function of the app gives: the same of each `return`. */
  private givenBack(x: ts.CallExpression, seen: Set<ts.Node>): Its | undefined {
    const f = x.questionDotToken ? undefined : this.only(x.expression);
    if (!f?.body || f.asteriskToken || seen.has(f)) return undefined;
    seen.add(f);
    const all = this.a.returnsOf(f).map((r) => (r ? (isAsync(f) && this.isDbRead(r) ? "row" : this.elementsOf(r, seen)) : undefined));
    return all.length && all.every((y) => y === all[0]) ? all[0] : undefined;
  }
  /** `ids.map((id) => ctx.db.get(id))`, `rows.map((row) => row._id)`: of each element itself, its id or its row. */
  private madeOf(list: ts.Expression, fn: ts.Expression, seen: Set<ts.Node>): Its | undefined {
    const f = skipOuter(fn);
    const from = this.elementsOf(list, seen);
    const p = isFnNode(f) && f.body && !f.asteriskToken ? paramsOf(f)[0] : undefined;
    if (!from || !p || !isFnNode(f) || p.initializer || p.dotDotDotToken || this.a.reassigned(p)) return undefined;
    const gives = (e: ts.Expression): Its | undefined => {
      const x = skipOuter(e);
      if (ts.isAwaitExpression(x)) return gives(x.expression);
      if (ts.isIdentifier(x)) {
        const d = this.a.declOf(x);
        if (d === p) return from;
        return !!d && from === "row" && ts.isBindingElement(d) && d.parent === p.name && !d.initializer && !d.dotDotDotToken && !this.a.reassigned(d) && nameOf(d.propertyName ?? d.name) === "_id" && !this.takesId(this.a.checker.getTypeAtLocation(p.name)) ? "id" : undefined;
      }
      if (ts.isPropertyAccessExpression(x)) return x.name.text === "_id" && gives(x.expression) === "row" && !this.takesId(this.a.checker.getTypeAtLocation(x.expression)) ? "id" : undefined;
      return ts.isCallExpression(x) && this.isDbRead(x) && x.arguments.length > 0 && this.a.ctxPath(x.expression)?.[2] === "get" && gives(dbArgs(this.a.checker, "get", x.arguments).id ?? x) ? "row" : undefined;
    };
    const all = this.a.returnsOf(f).map((r) => (r ? gives(r) : undefined));
    return all.length && all.every((y) => y === all[0]) ? all[0] : undefined;
  }
  /** `ids`, `args.ids` of what a query or a mutation is given; `shelf.bookIds` of a row that the database gave. */
  private isStored(x: ts.Expression): boolean {
    const { a } = this;
    let e = x;
    const names: Array<string | undefined> = [];
    while (ts.isPropertyAccessExpression(e)) (names.push(e.name.text), (e = skipOuter(e.expression)));
    let d = ts.isIdentifier(e) ? a.declOf(e) : undefined;
    if (names.length && !names.includes("_id") && !names.includes("page") && this.originOf(x)?.read && !this.originOf(x)!.made && !this.originOf(x)!.told) return true;
    if (d && ts.isBindingElement(d)) {
      if (!this.isAsGiven(d)) return false;
      while (ts.isBindingElement(d)) {
        if (d.initializer || d.dotDotDotToken || a.reassigned(d)) return false;
        names.push(nameOf(d.propertyName ?? d.name));
        d = d.parent.parent;
      }
    }
    if (!d || !names.length || !ts.isParameter(d) || !isFnNode(d.parent) || a.reassigned(d) || paramsOf(d.parent)[1] !== d) return false;
    return a.candidates.get(d.parent)?.role === "handler" && !this.a.references.of(d).some((r) => r !== e && this.isWrittenIn(outerOf(r)));
  }
  /** `args.ids = …`, `args.ids.push(id)`: what is under a name gets something else. */
  private isWrittenIn(e: ts.Node): boolean {
    let x = e;
    while (ts.isPropertyAccessExpression(x.parent) || ts.isElementAccessExpression(x.parent)) {
      if (x.parent.expression !== x) return false;
      x = outerOf(x.parent);
      if (writeOf(x as ts.Expression) !== undefined || (ts.isCallExpression(x.parent) && x.parent.expression === x && !KEEPS_EACH.has(memberName(x as ts.Expression) ?? "") && !isPure(memberName(x as ts.Expression) ?? ""))) return true;
    }
    return false;
  }
  /** Whether nothing is put in the list that `d` names, nor one of its own once more, there or by a function that is given it. */
  private isAsGiven(d: ts.Node, seen = new Set<ts.Node>()): boolean {
    if (seen.has(d)) return true;
    seen.add(d);
    const { put, given, open, flat, isMixed } = this.fills(d);
    const isNoId = (y: ts.Expression): boolean => partsOf(this.a.checker.getTypeAtLocation(y)).every((t) => !!(t.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
    const isLeft = (f: FnNode, i: number): boolean => {
      // (`...lines` is a list of its own, which has it as a part.)
      const p = paramsOf(f).find((q, j) => j === i || (j < i && q.dotDotDotToken));
      return !usesArguments(f) && (!p || (ts.isIdentifier(p.name) && this.isAsGiven(p, seen)));
    };
    // (`flat`: a list of texts, given to anything. A package may put something in it too; the language's own `new Set(ids)` does not.)
    return !open && !isMixed && put.every(isNoId) && given.every(({ f, i }) => isLeft(f, i)) && flat.every(({ x, i }) => {
      if (this.isLibrary(this.a.checker.getResolvedSignature(x)?.declaration)) return true;
      const fs = ts.isCallExpression(x) && !x.arguments.slice(0, i).some(ts.isSpreadElement) ? this.targets(x.expression) : undefined;
      return !!fs?.length && fs.every((f) => isLeft(f, i));
    });
  }
  /** The functions of the app that a call may run by what it names: as `of` has them, and one that it is only seen to name. */
  private calleesOf(x: ts.CallExpression): readonly FnNode[] {
    return this.targets(x.expression) ?? this.a.mayRun(x.expression) ?? [];
  }
  /**
   * How the elements of a list take turns at a component: `check` and then `limit`, or one `limit` that an element reaches later than
   * the ones after it. None where each has one call of it, after as many waits as the others, all for what is done at once.
   */
  private componentTurns(each: FnNode, what: string): SharedRow[] {
    const { components } = this.a;
    const [first, second] = this.turnsOf(each, what);
    // (What it writes by a way that is not followed here.)
    if (!first) return what === ALL ? [] : [{ read: each, table: what, isWrite: true }];
    const writes = (x: ts.CallExpression): boolean => components.touches(x)!.writes;
    const at = second ? (writes(second) || !writes(first) ? second : first) : writes(first) && !this.isEvenTo(each, what) ? first : undefined;
    return at ? [{ read: at, table: what === ALL ? components.touches(at)!.what : what, isWrite: writes(at) }] : [];
  }
  /** What a function calls, in the order it is written: a component, or a function of the app (`isGiven`: that another one runs). */
  private stepsOf(f: FnNode): readonly Step[] {
    let out = this.steps.get(f);
    if (out) return out;
    this.steps.set(f, (out = []));
    if (f.body) out.push(...this.stepsAt(f.body));
    return out;
  }
  private stepsAt(from: ts.Node): Step[] {
    const all: Step[] = [];
    const visit = (n: ts.Node): void => {
      ts.forEachChild(n, visit); // (its arguments come first)
      if (!ts.isCallExpression(n)) return;
      const own = this.a.components.touches(n);
      if (own) return void all.push({ at: n, what: own.what });
      const segs = this.a.ctxPath(n.expression);
      if (segs?.[1] === "db" && segs.length === 3 && !READS.has(segs[2]!)) {
        const each = this.tablesOf(n);
        if (segs[2] === "insert") for (const t of each) all.push({ at: n, what: rowsOf(t) });
        const by = [...new Set(each.flatMap((t) => this.a.triggersOf(t)))].filter((f) => !!f);
        if (by.length) all.push({ at: n, by });
      }
      if (segs) return;
      for (const to of this.targets(n.expression) ?? []) all.push({ at: n, to, isGiven: false });
      for (const e of n.arguments) if (!isFnNode(skipOuter(e)) && this.callbacks(e)) for (const to of this.targets(e) ?? []) all.push({ at: n, to, isGiven: true });
    };
    visit(from);
    return all;
  }
  private readonly steps = new Map<FnNode, Step[]>();
  /**
   * The first two calls of a component that a run of `f` comes to, through what it calls: a function that it calls twice is two. Asked
   * of each function once, however many ways there are to it; one that calls itself comes to its calls again.
   */
  private turnsOf(f: FnNode, what: string): readonly ts.CallExpression[] {
    let known = this.turns.get(what);
    if (!known) this.turns.set(what, (known = new Map()));
    const done = known.get(f);
    if (done) return done;
    // All that it reaches and that is not known, each after what it calls (but for those that call each other).
    const all: FnNode[] = [];
    const reach = (g: FnNode): void => {
      if (known.has(g)) return;
      known.set(g, []);
      if (!g.body || !(isRows(what) ? this.of(g.body).writes.size : isShared(new Set([what]), this.of(g.body).reads))) return;
      for (const s of this.stepsOf(g)) if (s.to) reach(s.to);
      else if (isRows(what)) s.by?.forEach(reach);
      all.push(g);
    };
    reach(f);
    for (let changed = true; changed; ) {
      changed = false;
      for (const g of all) {
        const was = known.get(g)!;
        if (was.length > 1) continue;
        const now: ts.CallExpression[] = [];
        for (const s of this.stepsOf(g)) {
          if (s.to) now.push(...known.get(s.to)!);
          // (convex-helpers runs the triggers of one write after those of another: whatever they insert is of that write.)
          else if (s.by ? isRows(what) && s.by.some((t) => known.get(t)!.length) : isStep(s.what, what)) now.push(s.at);
          if (now.length > 1) break;
        }
        if (now.length <= was.length) continue;
        known.set(g, now.slice(0, 2));
        changed = true;
      }
    }
    return known.get(f)!;
  }
  private readonly turns = new Map<string, Map<FnNode, readonly ts.CallExpression[]>>();
  /**
   * The rows that the elements of a list insert into one table, where these may come in another order: an element inserts twice, or
   * waits longer than another before it does. In Convex they go on by turns. (#653)
   */
  rowsApart(each: FnNode): Array<{ at: ts.Node; table: string }> {
    if (this.isOneTurn(each)) return [];
    return [...this.of(each.body!).writes].flatMap((table) => {
      const [first, second] = this.turnsOf(each, rowsOf(table));
      return first && (second || !this.isEvenTo(each, rowsOf(table))) ? [{ at: second ?? first, table }] : [];
    });
  }
  /** The table that both `n` and `x`, which comes after it in a list, insert into, unless `n` does it at once. */
  rowsOfBoth(n: ts.Node, x: ts.Node): string | undefined {
    return [...this.of(n).writes].find((table) => {
      const what = rowsOf(table);
      const [mine, others] = [this.insertsIn(n, what), this.insertsIn(x, what)];
      const [one, ...more] = mine;
      if (!one || !others.length) return false;
      if (more.length) return true;
      // (The same function, which comes to it after as many waits each time.)
      const f = one.to;
      return f ? !this.isFirstIn(f, what) && !(others.length === 1 && others[0]!.to === f && this.turnsOf(f, what).length === 1 && this.isEvenTo(f, what)) : !!one.by;
    });
  }
  private insertsIn(n: ts.Node, what: string): readonly Step[] {
    return this.stepsAt(n).filter((s) => (s.to ? this.turnsOf(s.to, what).length > 0 : s.by ? s.by.some((t) => this.turnsOf(t, what).length > 0) : isStep(s.what, what)));
  }
  /** Whether `f` does nothing before its one insert that it waits for. */
  private isFirstIn(f: FnNode, what: string): boolean {
    if (this.turnsOf(f, what).length !== 1) return false;
    const step = this.insertsIn(f.body!, what)[0]!;
    let isFirst = !step.by && !step.isGiven && !(step.at.pos < f.body!.pos);
    const visit = (x: ts.Node): void => {
      if (!isFirst || x.pos >= step.at.end) return;
      if (ts.isAwaitExpression(x) && !isIn_(step.at, x)) isFirst = false;
      if (ts.isIterationStatement(x, false) && isIn_(step.at, x)) isFirst = false;
      ts.forEachChild(x, visit);
    };
    visit(f.body!);
    return isFirst && (!step.to || this.isFirstIn(step.to, what));
  }
  /** Whether all elements come as late to the one call that `turnsOf` has of `f`: along the one way there. */
  private isEvenTo(f: FnNode, what: string): boolean {
    if (isRows(what)) {
      const [step] = this.insertsIn(f.body!, what);
      return !!step && !step.isGiven && this.isEven(step.at, f, true) && (!step.to || this.isEvenTo(step.to, what));
    }
    const step = this.stepsOf(f).find((s) => (s.to ? this.turnsOf(s.to, what).length : !s.by && isStep(s.what, what)));
    if (!step || step.isGiven || this.a.ctxPath(step.at.expression) || !this.isEven(step.at, f)) return false;
    return step.to ? this.isEvenTo(step.to, what) : this.a.components.isSame(step.at, step.at);
  }
  /**
   * Whether all that come to the call `n` in `f` have waited as often when it is made: each wait before it, its arguments' too, is one
   * that all of them do, for what is done at once. `isRow`: `n` inserts, and a function of the app that
   * waits as often each time (`isSteady`) may be waited for.
   */
  private isEven(n: ts.Node, f: FnNode, isRow = false): boolean {
    for (let x = n; x !== f.body; x = x.parent) if (isFnNode(x) || ts.isIterationStatement(x, false)) return false;
    const isAlways = (x: ts.Node): boolean => {
      for (let c = x; c !== f.body; c = c.parent) {
        const p = c.parent;
        // (What `n` is in too: of an `if`, its condition is before either branch.)
        if (p === f.body || (n.pos >= p.pos && n.end <= p.end) ? ts.isTryStatement(p) && c === p.tryBlock : !runs(p, c)) return false;
      }
      return true;
    };
    let ok = true;
    const visit = (x: ts.Node): void => {
      if (!ok || x.pos >= n.end) return;
      if (ts.isForOfStatement(x) && x.awaitModifier) return void (ok = false);
      // (`break find;`: over what is between.)
      if (ts.isBreakOrContinueStatement(x) && x.label) return void (ok = false);
      if (ts.isAwaitExpression(x) && !(n.pos >= x.pos && n.end <= x.end)) ok = isAlways(x) && (this.isAtOnce(x.expression) || this.a.components.isSame(x.expression, x.expression) || (isRow && this.isSteady(x.expression)));
      if (!isFnNode(x) || (n.pos >= x.pos && n.end <= x.end)) ts.forEachChild(x, visit);
    };
    visit(f.body!);
    return ok;
  }
  /** Whether `e` calls an async function of the app that waits as often whatever it is given: every wait in it is done, for what is done at once, and it ends after them all. */
  private isSteady(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    const [f, ...more] = (ts.isCallExpression(x) && !this.a.ctxPath(x.expression) && this.targets(x.expression)) || [];
    if (!f?.body || more.length || depth > 4 || f.asteriskToken || !ts.canHaveModifiers(f) || !ts.getModifiers(f)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return false;
    const waits: ts.Expression[] = [];
    const ends: ts.Node[] = [];
    let ok = true;
    const visit = (y: ts.Node): void => {
      if (isFnNode(y) || ts.isClassLike(y)) return;
      if (ts.isAwaitExpression(y)) waits.push(y);
      else if (ts.isReturnStatement(y)) ends.push(y);
      else if (ts.isForOfStatement(y) && y.awaitModifier) ok = false;
      ts.forEachChild(y, visit);
    };
    visit(f.body);
    const given = ts.isBlock(f.body) ? ends.flatMap((y) => (y as ts.ReturnStatement).expression ?? []) : [f.body];
    // (`return load(ctx, id)`: it waits for that too.)
    if (given.some((y) => !ts.isAwaitExpression(skipOuter(y)) && !!this.a.checker.getPropertyOfType(this.a.checker.getTypeAtLocation(y), "then"))) return false;
    return ok && waits.every((y) => {
      for (let c: ts.Node = y; c !== f.body; c = c.parent) if (c.parent !== f.body && !runs(c.parent, c)) return false;
      const to = (y as ts.AwaitExpression).expression;
      return !ends.some((z) => z.end <= y.pos) && (this.isAtOnce(to) || this.isSteady(to, depth + 1));
    });
  }
}
/** A call in a function: of a component's (`what` it touches), an insert (`rowsOf`), one of the app's (`to`), or a write with triggers (`by`). */
type Step =
  | { at: ts.CallExpression; what: string; to?: undefined; isGiven?: undefined; by?: undefined }
  | { at: ts.CallExpression; to: FnNode; isGiven: boolean; what?: undefined; by?: undefined }
  | { at: ts.CallExpression; by: readonly FnNode[]; what?: undefined; to?: undefined; isGiven?: undefined };
/** What an insert into a table is among the steps: its rows, beside what a component touches. */
const rowsOf = (table: string): string => `+${table}`;
const isRows = (what: string): boolean => what.startsWith("+");
const isStep = (step: string, what: string): boolean => step === what || step === (isRows(what) ? rowsOf(ALL) : ALL);
const isIn_ = (n: ts.Node, of: ts.Node): boolean => n.pos >= of.pos && n.end <= of.end;
/** Whether `p` always does its part `c`, where it is done: these forms alone. */
function runs(p: ts.Node, c: ts.Node): boolean {
  if (ts.isBlock(p) || ts.isVariableStatement(p) || ts.isVariableDeclarationList(p) || ts.isExpressionStatement(p) || ts.isReturnStatement(p) || ts.isThrowStatement(p)) return true;
  if (ts.isVariableDeclaration(p)) return c === p.initializer;
  if (ts.isIfStatement(p) || ts.isSwitchStatement(p)) return c === p.expression;
  if (ts.isConditionalExpression(p)) return c === p.condition;
  // (`[first = await next()] = all`: only where there is none.)
  if (ts.isBinaryExpression(p)) return c === p.left || (!SKIPS.has(p.operatorToken.kind) && (p.operatorToken.kind !== ts.SyntaxKind.EqualsToken || ts.isExpressionStatement(outerOf(p).parent)));
  if (ts.isCallExpression(p) || ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) return c === p.expression || !(p.flags & ts.NodeFlags.OptionalChain);
  return (
    ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isAwaitExpression(p) || ts.isNewExpression(p) || ts.isPrefixUnaryExpression(p) ||
    ts.isTypeOfExpression(p) || ts.isVoidExpression(p) || ts.isTemplateExpression(p) || ts.isTemplateSpan(p) || ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isPropertyAssignment(p) || ts.isSpreadAssignment(p) || ts.isSpreadElement(p)
  );
}
const SKIPS: ReadonlySet<ts.SyntaxKind> = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken]);
/** `cut = true;`, by its literal. */
function howOf(x: ts.BinaryExpression): string {
  const v = skipOuter(x.right);
  const isLiteral = ts.isLiteralExpression(v) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(v.kind);
  return isLiteral && x.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isExpressionStatement(outerOf(x).parent) ? `=${v.getText()}` : "";
}
/** The variable or the parameter that a name of a pattern is in. */
function ownerOf(d: ts.Node): ts.Node {
  while (ts.isBindingElement(d)) d = d.parent.parent;
  return d;
}
/** The function or the class whose `this` it is. */
function thisOf(x: ts.Node): ts.Node {
  let f = x.parent;
  while (!ts.isSourceFile(f) && !ts.isClassLike(f) && !(ts.isFunctionLike(f) && !ts.isArrowFunction(f))) f = f.parent;
  return f;
}
const push = <K, V>(to: Map<K, V[]>, k: K, v: V): unknown => to.get(k)?.push(v) ?? to.set(k, [v]);
const partsOf = (t: ts.Type): readonly ts.Type[] => (t.isUnion() ? t.types : [t]);
/** A type that says nothing of what it has. */
const isOpen = (t: ts.Type): boolean => !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) || (!!(t.flags & ts.TypeFlags.Object) && !t.getProperties().length && !t.getCallSignatures().length);
/** `(() => { ... })()` */
const isCallee = (f: ts.Node): boolean => ((x) => ts.isCallExpression(x.parent) && x.parent.expression === x)(outerOf(f));
/** All that a call has: what it is a member of, and its arguments. */
const givenAt = (x: Called): readonly ts.Expression[] => {
  const callee = skipOuter(ts.isTaggedTemplateExpression(x) ? x.tag : x.expression);
  const args = ts.isTaggedTemplateExpression(x) ? (ts.isTemplateExpression(x.template) ? x.template.templateSpans.map((y) => y.expression) : []) : (x.arguments ?? []);
  return [...(ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? [callee.expression] : []), ...args];
};
const isCalled = (n: ts.Node): n is Called => ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n);
const isRuns = (n: ts.Node): n is Runs => isFnNode(n) || ts.isConstructorDeclaration(n) || ts.isAccessor(n);
/** The name of a member; `@@iterator` for `[Symbol.iterator]`, `*` for one that is worked out. */
function nameOf(n: ts.PropertyName | ts.BindingName | undefined): string | undefined {
  if (!n) return undefined;
  if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) return n.text;
  const e = ts.isComputedPropertyName(n) ? skipOuter(n.expression) : undefined;
  if (e && ts.isStringLiteralLike(e)) return e.text;
  return (e && symbolIn(e)) ?? ANY_NAME;
}
/** `@@iterator`: `Symbol.iterator`. */
function symbolIn(e: ts.Expression): string | undefined {
  return ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "Symbol" ? `@@${e.name.text}` : undefined;
}
const joined = (x: ReadonlySet<string> | "any" | undefined, y: ReadonlySet<string> | "any"): ReadonlySet<string> | "any" => (x === "any" || y === "any" ? "any" : new Set([...(x ?? []), ...y]));
/** What is known to hold where the function around `n` comes to `n`: each condition on the way, and whether it was met. */
function factsAt(n: ts.Node): Array<[ts.Expression, boolean]> {
  const out: Array<[ts.Expression, boolean]> = [];
  const add = (e: ts.Expression, is: boolean): void => {
    const y = skipOuter(e);
    if (ts.isPrefixUnaryExpression(y) && y.operator === ts.SyntaxKind.ExclamationToken) return add(y.operand, !is);
    if (ts.isBinaryExpression(y) && y.operatorToken.kind === (is ? ts.SyntaxKind.AmpersandAmpersandToken : ts.SyntaxKind.BarBarToken)) {
      add(y.left, is);
      return add(y.right, is);
    }
    out.push([y, is]);
  };
  const ends = (s: ts.Statement | undefined): boolean => !!s && (ts.isReturnStatement(s) || ts.isThrowStatement(s) || (ts.isBlock(s) && ends(s.statements.at(-1))));
  for (let x = n; (x === n || !isFnNode(x)) && x.parent; x = x.parent) {
    const p = x.parent;
    if (ts.isIfStatement(p) && p.expression !== x) add(p.expression, p.thenStatement === x);
    if (ts.isConditionalExpression(p) && p.condition !== x) add(p.condition, p.whenTrue === x);
    if (ts.isBinaryExpression(p) && p.right === x && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) add(p.left, true);
    if (ts.isBinaryExpression(p) && p.right === x && p.operatorToken.kind === ts.SyntaxKind.BarBarToken) add(p.left, false);
    // (`if (key !== "system") return value;`, above it.)
    if (ts.isBlock(p)) for (const s of p.statements) {
      if (s === x) break;
      if (ts.isIfStatement(s) && !s.elseStatement && ends(s.thenStatement)) add(s.expression, false);
    }
  }
  return out;
}
/**
 * The names that the trap `get(target, k)` around `n` is asked for where it comes to `n`: `if (k === "system") { ... }`, and
 * `if (names.includes(k)) { ... }` of a list of which all is known (`inList`).
 */
function keysAt(a: Analysis, n: ts.Node, inList: (e: ts.Expression) => ReadonlySet<string> | undefined): ReadonlySet<string> | "any" {
  let trap = n.parent;
  while (!isFnNode(trap)) trap = trap.parent;
  const each = (e: ts.Expression, is: boolean): ReadonlySet<string> | "any" => {
    const y = skipOuter(e);
    if (!ts.isBinaryExpression(y)) return (is && inList(y)) || "any";
    if (y.operatorToken.kind === (is ? ts.SyntaxKind.BarBarToken : ts.SyntaxKind.AmpersandAmpersandToken)) return joined(each(y.left, is), each(y.right, is));
    const k = paramOf(a, y.left);
    return y.operatorToken.kind === (is ? ts.SyntaxKind.EqualsEqualsEqualsToken : ts.SyntaxKind.ExclamationEqualsEqualsToken) && k && k === paramsOf(trap)[1] && !a.reassigned(k) && ts.isStringLiteralLike(y.right) ? new Set([y.right.text]) : "any";
  };
  return factsAt(n).map(([e, is]) => each(e, is)).find((keys) => keys !== "any") ?? "any";
}
/** Whether `x`, a name that is given its value once, is known not to be a function where `n` is: by its `typeof`. */
function isNoFunctionAt(a: Analysis, n: ts.Node, x: ts.Expression): boolean {
  const y = skipOuter(x);
  const d = ts.isIdentifier(y) ? a.declOf(y) : undefined;
  if (!d || !(ts.isVariableDeclaration(d) || ts.isParameter(d)) || a.reassigned(d)) return false;
  return factsAt(n).some(([e, is]) => {
    if (!ts.isBinaryExpression(e)) return false;
    const of = skipOuter(e.left);
    const said = skipOuter(e.right);
    if (!ts.isTypeOfExpression(of) || !ts.isStringLiteralLike(said)) return false;
    const on = skipOuter(of.expression);
    if (!ts.isIdentifier(on) || a.declOf(on) !== d) return false;
    const op = e.operatorToken.kind;
    const isIt = (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) === is;
    const isAsked = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
    return isAsked && (said.text === "function" ? !isIt : isIt);
  });
}
/** `target[key] = value` in the `set` trap of a `Proxy`: what was to be written anyway, by a write that is seen for itself. */
function isSetByTrap(a: Analysis, m: ts.Node): boolean {
  const by = writeOf(m as ts.Expression);
  if (!ts.isElementAccessExpression(m) || !by || by === "other") return false;
  const [target, key, value] = [m.expression, m.argumentExpression, by].map((x) => paramOf(a, x));
  const f = value?.parent;
  if (!f || !isFnNode(f) || paramsOf(f)[0] !== target || paramsOf(f)[1] !== key || paramsOf(f)[2] !== value || [target, key, value].some((d) => !d || a.reassigned(d))) return false;
  const trap = ts.isPropertyAssignment(outerOf(f).parent) ? outerOf(f).parent : f;
  const traps = ts.isObjectLiteralElement(trap) && nameOf(trap.name) === "set" ? outerOf(trap.parent) : undefined;
  return !!traps && ts.isNewExpression(traps.parent) && traps.parent.arguments?.[1] === traps && ts.isIdentifier(traps.parent.expression) && traps.parent.expression.text === "Proxy";
}
/** Whether what is a `k` has every member that `t` asks for. */
function fits(k: ts.Type, t: ts.Type): boolean {
  const all = t.getProperties();
  return all.some((q) => !!k.getProperty(q.name)) && all.every((q) => q.flags & ts.SymbolFlags.Optional || !!k.getProperty(q.name));
}
/** Whether `e` is used only where it is a function: `typeof value === "function" ? value.bind(box) : value`. */
function isAskedToBeCode(e: ts.Identifier): boolean {
  const asks = (y: ts.Expression, is: ts.SyntaxKind): boolean => {
    const z = skipOuter(y);
    const of = ts.isBinaryExpression(z) && z.operatorToken.kind === is ? skipOuter(z.left) : undefined;
    const text = of && skipOuter((z as ts.BinaryExpression).right);
    return !!of && ts.isTypeOfExpression(of) && skipOuter(of.expression).getText() === e.text && ts.isStringLiteralLike(text!) && text.text === "function";
  };
  for (let n: ts.Node = e; !isRuns(n) && !ts.isSourceFile(n); n = n.parent) {
    const p = n.parent;
    if (ts.isConditionalExpression(p) ? p.whenTrue === n && asks(p.condition, ts.SyntaxKind.EqualsEqualsEqualsToken) : ts.isIfStatement(p) && p.thenStatement === n && asks(p.expression, ts.SyntaxKind.EqualsEqualsEqualsToken)) return true;
    // (`if (typeof value !== "function") return value;`, before it.)
    if (ts.isBlock(p) && p.statements.some((y) => y.end <= n.pos && ts.isIfStatement(y) && asks(y.expression, ts.SyntaxKind.ExclamationEqualsEqualsToken) && ts.isReturnStatement(ts.isBlock(y.thenStatement) ? (y.thenStatement.statements.at(-1) ?? y) : y.thenStatement))) return true;
  }
  return false;
}
/** What runs in `own` but for the functions that a call names, or is given. */
const withoutNamed = ({ runs, calls }: Own): readonly ts.Node[] => {
  const named = new Set<ts.Node | undefined>(calls.flatMap(({ f, x }) => (x ? [f.body, ...f.parameters] : [])));
  return runs.filter((b) => !named.has(b));
};
/** Whether one of them may do more than answer a read; the others go to `quiet`, or count too. */
const isNotQuiet = (traps: readonly Trap[], quiet: Set<Handler> | undefined): boolean => {
  for (const { by } of traps) if (!by || !quiet?.add(by)) return true;
  return false;
};
const memberName = (e: ts.Expression): string | undefined => (ts.isPropertyAccessExpression(e) ? e.name.text : undefined);
/** `desk.put`, `desk["put"]`. */
const isMember = (e: ts.Node): boolean => ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e);
/** `new RegExp(text, flags)`, `RegExp(text)`, `new globalThis.RegExp(text)`. */
const isRegExpCall = (e: ts.Node): e is ts.NewExpression | ts.CallExpression => (ts.isNewExpression(e) || ts.isCallExpression(e)) && ((ts.isIdentifier(e.expression) && e.expression.text === "RegExp") || memberName(e.expression) === "RegExp");
/** The parameter that `e` is the name of. */
function paramOf(a: Analysis, e: ts.Expression): ts.ParameterDeclaration | undefined {
  const x = skipOuter(e);
  const d = ts.isIdentifier(x) ? a.declOf(x) : undefined;
  return d && ts.isParameter(d) && ts.isIdentifier(d.name) ? d : undefined;
}
/** `counts[k]++`, `total[k] += 1`: what is put there is no function. */
function isCounted(x: ts.Expression): boolean {
  const p = outerOf(x).parent;
  if (ts.isBinaryExpression(p)) return p.left === outerOf(x) && p.operatorToken.kind > ts.SyntaxKind.EqualsToken && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ![ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken].includes(p.operatorToken.kind);
  return (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken);
}
/** The member that `on.name` or `on["name"]` is; undefined: one that is worked out. */
function memberOf(x: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined {
  if (ts.isPropertyAccessExpression(x)) return x.name.text;
  const k = skipOuter(x.argumentExpression);
  return ts.isStringLiteralLike(k) ? k.text : undefined;
}
const baseOf = (c: ts.ClassLikeDeclaration): ts.Expression | undefined => c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
/** What a member is set to: `f` of `desk[k] = f` and of `desk[k] ??= f`; "value": what is no function (`counts[k]++`, `counts[k] += n`); "other": it is not seen. */
function setTo(m: ts.Expression): ts.Expression | "value" | "other" | undefined {
  const to = writeOf(m);
  const p = outerOf(m).parent;
  if (to !== "other") return to;
  if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return "value";
  if (!ts.isBinaryExpression(p) || skipOuter(p.left) !== m || p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return "other";
  return LOGICAL_SETS.has(p.operatorToken.kind) ? p.right : "value";
}
const LOGICAL_SETS = new Set([ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);
/** An object, a list, a function or a class instance, written there. */
const isObjectMade = (e: ts.Expression): boolean => ts.isObjectLiteralExpression(e) || ts.isArrayLiteralExpression(e) || ts.isNewExpression(e) || isFnNode(e);
/** `hooks.note = ...`, among the members of a name. */
const isWrittenTo = (m: ts.Node): m is ts.PropertyAccessExpression | ts.ElementAccessExpression => ts.isPropertyAccessExpression(m) || ts.isElementAccessExpression(m);
/** The values that a pattern gives where there is none: `{ at = next() }`. */
export function defaultsIn(n: ts.BindingName): ts.Expression[] {
  return ts.isIdentifier(n) ? [] : n.elements.flatMap((x) => (ts.isBindingElement(x) ? [...(x.initializer ? [x.initializer] : []), ...defaultsIn(x.name)] : []));
}
/** Whether `d` is a parameter of the function of which `n` is the body. */
function isGiven(d: ts.Node, n: ts.Node): boolean {
  d = ownerOf(d);
  return ts.isParameter(d) && d.parent === n.parent && ts.isFunctionLike(n.parent);
}
const GLOBALS = /\/node_modules\/(@types\/(node|bun)|bun-types|undici-types|@cloudflare\/workers-types)\//;
const VALUE = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never;
/** Of the language, or of what runs it: `console` and `Buffer` are declared by `@types/node` and the like. */
export const isLanguages = (a: Analysis, d: ts.Node | undefined): boolean => {
  const sf = d?.getSourceFile();
  return !!sf && (a.program.isSourceFileDefaultLibrary(sf) || GLOBALS.test(sf.fileName));
};
/**
 * Whether the call or `new` runs nothing of the app's: `Date.now()`, `console.log(name)`, `name.trim()`, `new Error("late")`. Not one that is given a
 * function, nor a method of an object (`controller.abort()`, `waiting.shift()`), which may call one that it has.
 */
export function isInert(a: Analysis, x: ts.CallExpression | ts.NewExpression): boolean {
  const callee = skipOuter(x.expression);
  const on = ts.isPropertyAccessExpression(callee) ? skipOuter(callee.expression) : callee;
  const isIts = (ts.isIdentifier(on) && isLanguages(a, a.declOf(on))) || (on !== callee && isValue(a.checker.getTypeAtLocation(on)));
  return isIts && !x.arguments?.some((e) => a.checker.getTypeAtLocation(e).getCallSignatures().length > 0);
}
/** What cannot be changed: a text, a number, an id. */
const isValue = (t: ts.Type): boolean => (t.isUnion() ? t.types.every(isValue) : t.isIntersection() ? t.types.some(isValue) : !!(t.flags & VALUE));
