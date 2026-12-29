// The crons of a Convex app, classified for due indexes (docs/design/due-indexes.md §11, #247). A cron that sweeps an
// index bounded by the clock is what `.due()` replaces; one that fans out to every tenant becomes a due row in each
// tenant's shard; the rest stay on `global:main`. Suggestions only: neither the schema nor a handler is rewritten.
//
// A handler is read statically: its body, the project functions it calls and the functions it runs or schedules by
// reference (`ctx.runQuery(internal.x.y, args)`), with the arguments followed into them. An argument the caller leaves
// out is known to be absent, so a branch taken only with it is not read. A loop over constants is read once per value.
// What cannot be followed is never guessed: the cron is reported as kept on `global:main`, with the reason, and a value
// a suggestion needs and the source does not give is left as code that cannot run.

import { CronJobs, DUE_BATCH_DEFAULT, DUE_BATCH_MAX, DUE_COALESCE_MAX_MS, nextCronMatch, parseCron, unsafeRef } from "@freecorps/ember-server";
import ts from "typescript";
import { isFnNode, norm, paramsOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { dbArgs, dbTable } from "./db-call.ts";
import { CUSTOM_BUILDERS, type BuilderKind } from "./apis.ts";

/** `sweep`: `.due()` on its index. `scan`: the same after adding an index. `schedule`: a due row per tenant. */
export type CronClass = "sweep" | "scan" | "schedule" | "global";

export interface CronSuggestion {
  /** The table the schema lines belong to. */
  table: string;
  /** `schema` is the whole table, which is new. */
  newTable?: true;
  /** The index's and `.due()`'s lines, to chain on the table's `defineTable(...)` (with `newTable`, the table). */
  schema: string;
  /** The due handler, and the module it goes in (relative to the functions directory). */
  handler: string;
  module: string;
  /** What to check when applying it. */
  notes: string[];
}

export interface CronReport {
  /** Its name in crons.ts (the source text when it is not a literal). */
  name: string;
  file: string;
  line: number;
  class: CronClass;
  /** `module:function` of its handler, or the reference's text when it was not followed. */
  fn: string;
  /** One line: what was recognized, or why it stays on `global:main`. */
  reason: string;
  suggestions: CronSuggestion[];
}

// ------------------------------------------------------------------------------------------------ the static reader

/** How a call is reached. */
interface Reach {
  /** Once per row (from inside a loop). */
  loop: boolean;
  /** Through the scheduler. */
  scheduled: boolean;
  /** Again and again, from a `while`. */
  again: boolean;
}
/** One call of a function being read (or one value of a loop over constants in it): what its names hold. */
interface Frame extends Reach {
  bind: Map<ts.Node, Value>;
  /** The functions being read, this one last. */
  stack: readonly FnNode[];
  /** The calls that led here, the same for every value of a loop over constants. */
  site: string;
  /** One value of a loop over constants: the frame of the loop, and the body read for that value. */
  parent?: Frame;
  body?: ts.Node;
}
/** An expression and the call it is read in. */
interface Value {
  e: ts.Expression;
  f: Frame;
  /** An object that may hold more than it names (a function builder of the app adds arguments). */
  open?: true;
}
/** The database query an expression's value comes from. */
interface Source {
  query: Query;
  /** The fields read from the row on the way (`session.userId`: ["userId"]). */
  path: string[];
  /** It went through a loop, or a callback per element. */
  each: boolean;
  /** It went through a `.map()` whose result is not followed. */
  mapped: boolean;
}
interface Op {
  op: string;
  field: string;
  value: Value;
}
/** `ctx.db.query("t")` and the methods chained on it. */
interface Query {
  call: ts.CallExpression;
  table: string;
  f: Frame;
  index?: string;
  /** The range's operations in order; null: it has one that cannot be read. */
  range: Op[] | null;
  /** The conditions of its `.filter()`s (the ones read). */
  filters: Op[];
  filtered: boolean;
  /** A `.filter()` condition that was not read. */
  unread: boolean;
  /** `.take(n)`: n when it is a constant. */
  take?: number;
  /** `.take()` of a number that was not read. */
  unsized?: true;
  limited: boolean;
  /** `.paginate()`: one page. */
  paged: boolean;
  /** What `.paginate()` is given. */
  page?: ts.Expression;
  /** Read again and again, from a `while`. */
  again: boolean;
  loop: boolean;
}
interface Write {
  op: string;
  /** The table, when it is named (`insert`, or Convex's table-first form). */
  table?: string;
  target?: Value;
  /** The document of an `insert`. */
  doc?: Value;
  loop: boolean;
  f: Frame;
}
interface Run {
  node: ts.CallExpression;
  ref: string;
  /** The function it runs, when it was found. */
  fn: FnNode | undefined;
  kind: BuilderKind | undefined;
  how: string;
  args: Value | undefined;
  loop: boolean;
}
interface Handler {
  /** `module:function`. */
  name: string;
  kind: BuilderKind;
  fn: FnNode;
  /** Its builder may add arguments to the caller's (`customMutation(base, { args, input })`). */
  open: boolean;
}
interface TableInfo {
  /** The tables its documents hold ids of. */
  refs: Set<string>;
  /** By field, the table of a required top-level `v.id("table")`. */
  ids: Map<string, string>;
  indexes: Map<string, string[]>;
  /** Fields that may be absent or null. */
  optional: Set<string>;
}

const RUNS = new Set(["runQuery", "runMutation", "runAction"]);
const SCHEDULES = new Set(["runAfter", "runAt"]);
const WRITES = new Set(["insert", "patch", "replace", "delete"]);
const SAME_ROWS = new Set(["filter", "slice", "sort", "toSorted", "reverse", "toReversed", "flat", "values"]);
const PER_ELEMENT = new Set(["map", "flatMap", "forEach", "filter", "some", "every", "find"]);
const QUERY_METHODS = new Set(["withIndex", "withSearchIndex", "order", "collect", "take", "first", "unique", "paginate"]);
const RANGE_OPS = new Set(["eq", "lt", "lte", "gt", "gte"]);
/** How deep values and calls are followed, and how many calls are read per cron. */
const MAX_DEPTH = 40;
const MAX_CALLS = 2000;
/** How many steps one value may take to its query: functions that return each other branch at each call. */
const MAX_STEPS = 5000;
/** The longest list of constants a loop is read for, value by value. */
const MAX_VALUES = 20;

/** An argument the caller leaves out, and a caller that passes none. */
const ABSENT = ts.factory.createIdentifier("undefined");
const NO_ARGS = ts.factory.createObjectLiteralExpression([]);
const ROOT: Frame = { bind: new Map(), loop: false, scheduled: false, again: false, stack: [], site: "" };

export const methodOf = (n: ts.CallExpression): { name: string; on: ts.Expression } | undefined => {
  const c = skipOuter(n.expression);
  return ts.isPropertyAccessExpression(c) ? { name: c.name.text, on: skipOuter(c.expression) } : undefined;
};
export const strip = (e: ts.Expression): ts.Expression => {
  for (e = skipOuter(e); ts.isAwaitExpression(e); ) e = skipOuter(e.expression);
  return e;
};
/** `ctx.db`, `db`, `x.db`: the receiver of a database call. */
export const isDb = (e: ts.Expression): boolean => (ts.isIdentifier(e) ? e.text === "db" : ts.isPropertyAccessExpression(e) && e.name.text === "db");
const outer = (n: ts.Node): ts.Node => {
  while (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isNonNullExpression(n.parent)) n = n.parent;
  return n;
};

class HandlerReader {
  readonly queries: Query[] = [];
  readonly writes: Write[] = [];
  readonly runs: Run[] = [];
  /** `fetch`, `ctx.runAction` or an action's body, not through the scheduler. */
  io = false;
  clock = false;
  /** Too much to read: some calls were not followed. */
  cut = false;
  private calls = 0;
  private steps = 0;
  private nested = 0;
  /** The frame each call was read in, by the frame of its caller (a loop over constants: its first value's). */
  private readonly frames = new Map<ts.Node, Map<Frame, Frame>>();
  private readonly a: Analysis;
  private readonly refs: References;

  constructor(a: Analysis, refs: References) {
    this.a = a;
    this.refs = refs;
  }

  /** Reads `fn` as called with `args` at `at` in `from` (a cron: the root), and every function it reaches. */
  read(fn: FnNode, args: Array<Value | undefined>, how: Reach, from: Frame = ROOT, at?: ts.Node): void {
    if (!fn.body || from.stack.includes(fn)) return;
    if (from.stack.length > MAX_DEPTH || ++this.calls > MAX_CALLS) {
      this.cut = true;
      return;
    }
    const f = this.frame(fn, args, how, from, at);
    if (at) this.frames.set(at, (this.frames.get(at) ?? new Map<Frame, Frame>()).set(from, f));
    this.visit(fn.body, f);
  }

  private frame(fn: FnNode, args: Array<Value | undefined>, how: Reach, from: Frame, at?: ts.Node): Frame {
    const f: Frame = { bind: new Map(), ...how, stack: [...from.stack, fn], site: `${from.site}/${at ? `${at.getSourceFile().fileName}:${at.pos}` : ""}` };
    paramsOf(fn).forEach((p, i) => {
      const v = args[i];
      if (v) f.bind.set(p, v.e === ABSENT && p.initializer ? { e: p.initializer, f } : v);
    });
    return f;
  }
  /** The arguments of a call, the ones it leaves out as absent (not known after a spread). */
  private argsOf(n: ts.CallExpression, fn: FnNode, f: Frame): Array<Value | undefined> {
    const spread = n.arguments.findIndex(ts.isSpreadElement);
    const given: Array<Value | undefined> = n.arguments.slice(0, spread < 0 ? undefined : spread).map((e) => ({ e, f }));
    if (spread < 0) for (const p of paramsOf(fn).slice(given.length)) given.push(p.dotDotDotToken ? undefined : { e: ABSENT, f });
    return given;
  }

  private visit(n: ts.Node, f: Frame): void {
    if (ts.isBlock(n) || ts.isSourceFile(n)) {
      // What follows a `return` that is taken is not read.
      for (const s of n.statements) {
        this.visit(s, f);
        if (this.leaves(s, f)) return;
      }
      return;
    }
    if (ts.isForOfStatement(n)) {
      const values = this.constants({ e: n.expression, f });
      const d = ts.isVariableDeclarationList(n.initializer) ? n.initializer.declarations[0] : undefined;
      if (values && d) {
        this.visit(n.expression, f);
        for (const g of this.perValue(n, n.statement, d, values, f)) this.visit(n.statement, g);
        return;
      }
    }
    if (ts.isCallExpression(n)) {
      this.call(n, f);
      const { rows, cb } = elementsOf(n);
      const values = rows && cb && isFnNode(cb) && cb.body && paramsOf(cb)[0] ? this.constants({ e: rows, f }) : undefined;
      if (values && cb && isFnNode(cb) && cb.body) {
        this.visit(n.expression, f);
        for (const g of this.perValue(n, cb, paramsOf(cb)[0]!, values, f)) this.visit(cb.body, g);
        return;
      }
    }
    const skip = this.untaken(n, f);
    ts.forEachChild(n, (c) => {
      if (c !== skip) this.visit(c, f);
    });
  }

  /** The elements of a list of constants (an array literal, in place or a `const`), or undefined. */
  private constants(v: Value): Value[] | undefined {
    const { e, f } = this.resolve(v);
    if (!ts.isArrayLiteralExpression(e) || !e.elements.length || e.elements.length > MAX_VALUES) return undefined;
    const values = e.elements.map((x) => ({ e: x, f }));
    return values.every((x) => !ts.isSpreadElement(x.e) && (this.literal(x) || ts.isObjectLiteralExpression(this.resolve(x).e))) ? values : undefined;
  }
  /** One frame per value of a loop over constants (`at`), `d` holding the value in `body`. */
  private perValue(at: ts.Node, body: ts.Node, d: ts.Node, values: Value[], f: Frame): Frame[] {
    const frames = values.map((v): Frame => ({ ...f, bind: new Map(f.bind).set(d, v), parent: f, body }));
    // Reading a value of the loop from outside it (`(await Promise.all(STATES.map(...))).flat()`) starts at the first.
    if (frames[0]) this.frames.set(at, (this.frames.get(at) ?? new Map<Frame, Frame>()).set(f, frames[0]));
    return frames;
  }
  /** The frame `at` was read in from `f`, or from a loop over constants around it. */
  private frameAt(at: ts.Node, f: Frame): Frame | undefined {
    const from = this.frames.get(at);
    for (let g: Frame | undefined = f; from && g; g = g.parent) {
      const found = from.get(g);
      if (found) return found;
    }
    return undefined;
  }

  // --------------------------------------------------------------------------------------- branches not taken

  /** The child of `n` that never runs in `f`, when its condition is decided. */
  private untaken(n: ts.Node, f: Frame): ts.Node | undefined {
    if (ts.isIfStatement(n)) {
      const t = this.truth({ e: n.expression, f });
      return t === undefined ? undefined : t ? n.elseStatement : n.thenStatement;
    }
    if (ts.isConditionalExpression(n)) {
      const t = this.truth({ e: n.condition, f });
      return t === undefined ? undefined : t ? n.whenFalse : n.whenTrue;
    }
    if (ts.isBinaryExpression(n) && isLogical(n)) return this.choose(n, f)?.e === n.left ? n.right : undefined;
    return undefined;
  }
  /** Whether `s` always ends the block it is in (`return`, `throw`, `continue`, an `if` that is taken and does). */
  private leaves(s: ts.Statement, f: Frame): boolean {
    if (ts.isReturnStatement(s) || ts.isThrowStatement(s) || ts.isContinueStatement(s) || ts.isBreakStatement(s)) return true;
    if (ts.isBlock(s)) return s.statements.some((x) => this.leaves(x, f));
    if (!ts.isIfStatement(s)) return false;
    const skip = this.untaken(s, f);
    const [yes, no] = [s.thenStatement, s.elseStatement];
    if (skip) return skip === yes ? !!no && this.leaves(no, f) : this.leaves(yes, f);
    // Decided, and the branch not taken is an `else` that is not there.
    if (!no && this.truth({ e: s.expression, f })) return this.leaves(yes, f);
    return !!no && this.leaves(yes, f) && this.leaves(no, f);
  }
  /** Whether `n` runs, in the function `f` is a call of. */
  private live(n: ts.Node, f: Frame): boolean {
    const fn = f.stack[f.stack.length - 1];
    for (let c = n; c !== fn && c.parent; c = c.parent) {
      const p = c.parent;
      if (this.untaken(p, f) === c) return false;
      if (ts.isBlock(p)) for (const s of p.statements) if (s === c) break; else if (this.leaves(s, f)) return false;
    }
    return true;
  }
  /** Whether a value is truthy; undefined when it is not known. */
  private truth(v: Value): boolean | undefined {
    const w = strip(v.e);
    if (ts.isPrefixUnaryExpression(w) && w.operator === ts.SyntaxKind.ExclamationToken) {
      const t = this.truth({ e: w.operand, f: v.f });
      return t === undefined ? undefined : !t;
    }
    if (ts.isBinaryExpression(w)) {
      const op = w.operatorToken.kind;
      const [l, r] = [{ e: w.left, f: v.f }, { e: w.right, f: v.f }];
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
        const decides = op === ts.SyntaxKind.BarBarToken;
        const a = this.truth(l);
        if (a === decides) return a;
        const b = this.truth(r);
        return b === decides || a !== undefined ? b : undefined;
      }
      const loose = op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
      if (loose || op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        const equal = this.equal(l, r, loose);
        return equal === undefined ? undefined : equal === (op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsEqualsToken);
      }
    }
    const r = this.resolve(v);
    if (isNothing(r.e)) return false;
    const lit = this.literal(r);
    return lit ? !!lit.value : this.something(r) || undefined;
  }
  private equal(l: Value, r: Value, loose: boolean): boolean | undefined {
    const [a, b] = [this.resolve(l), this.resolve(r)];
    const [x, y] = [isNothing(a.e), isNothing(b.e)];
    if (x && y) return loose || isAbsent(a.e) === isAbsent(b.e);
    if (x || y) return this.something(x ? b : a) ? false : undefined;
    const [m, n] = [this.literal(a), this.literal(b)];
    return m && n ? m.value === n.value : undefined;
  }
  /** Certainly neither `undefined` nor `null`: a literal, the clock, the id of a row. */
  private something(v: Value): boolean {
    const { e } = v;
    if (ts.isObjectLiteralExpression(e) || ts.isArrayLiteralExpression(e) || ts.isNewExpression(e) || ts.isTemplateExpression(e) || isFnNode(e)) return true;
    if (ts.isPropertyAccessExpression(e) && e.name.text === "_id") return true;
    return (!isNothing(e) && !!this.literal(v)) || !!this.now(v);
  }
  /** What `a ? b : c`, `a ?? b`, `a || b` and `a && b` give, when the condition is decided. */
  private choose(e: ts.Expression, f: Frame): Value | undefined {
    if (ts.isConditionalExpression(e)) {
      const t = this.truth({ e: e.condition, f });
      return t === undefined ? undefined : { e: t ? e.whenTrue : e.whenFalse, f };
    }
    if (!ts.isBinaryExpression(e) || !isLogical(e)) return undefined;
    const [l, r] = [{ e: e.left, f }, { e: e.right, f }];
    if (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      const a = this.resolve(l);
      return isNothing(a.e) ? r : this.something(a) ? l : undefined;
    }
    const t = this.truth(l);
    if (t === undefined) return undefined;
    return t === (e.operatorToken.kind === ts.SyntaxKind.BarBarToken) ? l : r;
  }

  // ------------------------------------------------------------------------------------------------ calls

  private call(n: ts.CallExpression, f: Frame): void {
    const fn = f.stack[f.stack.length - 1]!;
    const m = methodOf(n);
    const loop = f.loop || inLoop(n, fn, f);
    const again = f.again || inWhile(n, fn);
    if (m && m.name === "now" && ts.isIdentifier(m.on) && m.on.text === "Date") this.clock = true;
    const callee = skipOuter(n.expression);
    if (ts.isIdentifier(callee) && callee.text === "fetch" && !f.scheduled && !this.a.writtenFn(callee)) this.io = true;
    if (m && m.name === "query" && (isDb(m.on) || (ts.isPropertyAccessExpression(m.on) && m.on.name.text === "system")) && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) {
      this.queries.push(...this.queriesOf(n, f, loop, again));
      return;
    }
    if (m && WRITES.has(m.name) && isDb(m.on)) {
      const { table: first, id: target } = dbArgs(this.a.checker, m.name, n.arguments);
      const table = first && dbTable(this.a.checker, m.name, n.arguments);
      this.writes.push({ op: m.name, loop, f, ...(table !== undefined ? { table } : {}), ...(target ? { target: { e: target, f } } : {}), ...(m.name === "insert" && n.arguments[1] ? { doc: { e: n.arguments[1], f } } : {}) });
      return;
    }
    const scheduled = !!m && SCHEDULES.has(m.name) && ((ts.isPropertyAccessExpression(m.on) && m.on.name.text === "scheduler") || (ts.isIdentifier(m.on) && m.on.text === "scheduler"));
    if (m && (RUNS.has(m.name) || scheduled)) {
      const ref = n.arguments[scheduled ? 1 : 0];
      const args = n.arguments[scheduled ? 2 : 1];
      const target = ref && this.refs.handler(ref);
      const v = args ? { e: args, f } : undefined;
      if (ref) this.runs.push({ node: n, fn: target?.fn, ref: target?.name ?? this.refs.nameOf(ref) ?? norm(ref), kind: target?.kind, how: m.name, args: v, loop });
      if (m.name === "runAction" && !f.scheduled) this.io = true;
      if (target) this.read(target.fn, [undefined, { ...(v ?? { e: NO_ARGS, f }), ...(target.open ? { open: true } : {}) }], { loop, scheduled: f.scheduled || scheduled, again }, f, n);
      return;
    }
    // A function of the project: called, or handed the elements of a list (`rows.map(expireOne)`, `asyncMap(rows, f)`).
    const direct = this.projectFn(callee);
    if (direct && !within(n, direct)) this.read(direct, this.argsOf(n, direct, f), { loop, scheduled: f.scheduled, again }, f, n);
    const { rows, cb } = elementsOf(n);
    const named = rows && cb && !isFnNode(cb) ? this.projectFn(cb) : undefined;
    if (!rows || !cb || !named) return;
    const values = this.constants({ e: rows, f });
    for (const v of values ?? [{ e: rows, f }]) this.read(named, [v], { loop: !values || loop, scheduled: f.scheduled, again }, f, cb);
  }

  /** The project function an expression names: a name, or a member of an imported namespace. */
  private projectFn(e: ts.Expression): FnNode | undefined {
    return ts.isIdentifier(e) || (ts.isPropertyAccessExpression(e) && this.a.importOf(e)) ? this.a.writtenFn(e) : undefined;
  }

  private queriesOf(call: ts.CallExpression, f: Frame, loop: boolean, again: boolean): Query[] {
    return this.chain(call, { call, table: (call.arguments[0] as ts.StringLiteral).text, f, range: [], filters: [], filtered: false, unread: false, limited: false, paged: false, loop, again });
  }
  /**
   * Follows the methods chained on `n`, through a branch (`all ? q.order("asc") : q`) and a `const` (`const q =
   * ctx.db.query("t")`): one query per use of the `const` that runs.
   */
  private chain(n: ts.Node, q: Query, depth = 0): Query[] {
    const { f } = q;
    for (;;) {
      const at = outer(n);
      const p = at.parent;
      if (ts.isConditionalExpression(p) && p.condition !== at) {
        n = p;
        continue;
      }
      if (ts.isVariableDeclaration(p) && p.initializer === at && ts.isIdentifier(p.name) && ts.isVariableDeclarationList(p.parent) && p.parent.flags & ts.NodeFlags.Const) {
        const uses = depth < MAX_DEPTH ? this.uses(p, f) : [];
        if (uses.length === 1) return this.chain(uses[0]!, q, depth + 1);
        return uses.length ? uses.flatMap((u) => this.chain(u, { ...q, call: outer(outer(u).parent).parent as ts.CallExpression, filters: [...q.filters] }, depth + 1)) : [q];
      }
      const c = ts.isPropertyAccessExpression(p) ? outer(p).parent : undefined;
      if (!ts.isPropertyAccessExpression(p) || !c || !ts.isCallExpression(c)) return [q];
      const [x, y] = c.arguments;
      if (p.name.text === "paginate") {
        q.paged = true;
        if (x) q.page = x;
      }
      if (p.name.text === "withIndex" && x) {
        q.index = ts.isStringLiteralLike(x) ? x.text : norm(x);
        q.range = y ? this.rangeOf(y, f) : [];
      } else if (p.name.text === "withSearchIndex" && x) {
        q.index = ts.isStringLiteralLike(x) ? x.text : norm(x);
        q.range = null;
      } else if (p.name.text === "filter" && x) {
        q.filtered = true;
        const ops = this.filterOf(x, f);
        q.filters.push(...ops.read);
        if (ops.unread) q.unread = true;
      } else if (p.name.text === "take" && x) {
        q.limited = true;
        const k = this.number({ e: x, f });
        if (k !== undefined) q.take = k;
        else q.unsized = true;
      } else if (p.name.text === "first" || p.name.text === "unique") q.limited = true;
      n = c;
    }
  }
  /** Where the query a `const` holds is used (`q.withIndex(...)`), the uses that run in `f`. */
  private uses(d: ts.VariableDeclaration, f: Frame): ts.Identifier[] {
    const name = (d.name as ts.Identifier).text;
    const out: ts.Identifier[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && n.text === name && n !== d.name) {
        const p = outer(n).parent;
        if (ts.isPropertyAccessExpression(p) && p.expression === outer(n) && ts.isCallExpression(outer(p).parent) && this.a.declOf(n) === d && this.live(n, f)) out.push(n);
      }
      ts.forEachChild(n, visit);
    };
    const body = f.stack[f.stack.length - 1]?.body;
    if (body) visit(body);
    return out;
  }

  /** `(q) => q.eq("a", x).lt("b", y)`: its operations in order, or null when it is anything else. */
  private rangeOf(cb: ts.Expression, f: Frame): Op[] | null {
    const fn = this.a.writtenFn(cb);
    const body = fn && returnsOf(fn);
    if (body?.length !== 1) return null;
    const ops: Op[] = [];
    for (let e = skipOuter(body[0]!); ; ) {
      if (ts.isIdentifier(e)) return ops;
      const m = ts.isCallExpression(e) ? methodOf(e) : undefined;
      const [field, value] = ts.isCallExpression(e) ? e.arguments : [];
      if (!m || !RANGE_OPS.has(m.name) || !field || !value || !ts.isStringLiteralLike(field)) return null;
      ops.unshift({ op: m.name, field: field.text, value: { e: value, f } });
      e = m.on;
    }
  }

  /** The comparisons of a `.filter((q) => ...)` that must all hold: `q.lt(q.field("f"), x)`, through `q.and(...)`. */
  private filterOf(cb: ts.Expression, f: Frame): { read: Op[]; unread: boolean } {
    const fn = this.a.writtenFn(cb);
    const body = fn && returnsOf(fn);
    if (body?.length !== 1) return { read: [], unread: true };
    const ops: Op[] = [];
    let unread = false;
    const fieldOf = (e: ts.Expression): string | undefined => {
      const x = skipOuter(e);
      const arg = ts.isCallExpression(x) && methodOf(x)?.name === "field" ? x.arguments[0] : undefined;
      return arg && ts.isStringLiteralLike(arg) ? arg.text : undefined;
    };
    const FLIP: Record<string, string> = { eq: "eq", lt: "gt", lte: "gte", gt: "lt", gte: "lte" };
    const visit = (e: ts.Expression): void => {
      const x = skipOuter(e);
      const m = ts.isCallExpression(x) ? methodOf(x) : undefined;
      if (m?.name === "and" && ts.isCallExpression(x)) return x.arguments.forEach(visit);
      const [l, r] = ts.isCallExpression(x) ? x.arguments : [];
      if (!m || !RANGE_OPS.has(m.name) || !l || !r) {
        unread = true;
        return;
      }
      const [lf, rf] = [fieldOf(l), fieldOf(r)];
      if (lf !== undefined && rf === undefined) ops.push({ op: m.name, field: lf, value: { e: r, f } });
      else if (rf !== undefined && lf === undefined) ops.push({ op: FLIP[m.name]!, field: rf, value: { e: l, f } });
      else unread = true;
    };
    visit(body[0]!);
    return { read: ops, unread };
  }

  // ---------------------------------------------------------------------------------------------- values

  /** What a declaration holds in `f`: an argument, a `const`'s initializer, a property of either. */
  private held(d: ts.Node | undefined, f: Frame): Value | undefined {
    if (!d) return undefined;
    const bound = f.bind.get(d);
    if (bound) return bound;
    if (ts.isVariableDeclaration(d)) {
      const list = d.parent;
      return d.initializer && this.a.inProject(d) && ts.isVariableDeclarationList(list) && list.flags & ts.NodeFlags.Const ? { e: d.initializer, f } : undefined;
    }
    if (ts.isBindingElement(d)) {
      const name = d.propertyName ?? d.name;
      const base = this.held(d.parent.parent, f);
      const v = base && !d.dotDotDotToken && ts.isIdentifier(name) ? this.member(base, name.text) : undefined;
      return v && d.initializer && isAbsent(this.resolve(v).e) ? { e: d.initializer, f } : v;
    }
    return undefined;
  }
  /** The property `name` of an object literal (what `base` holds): absent when it certainly does not have it. */
  member(base: Value, name: string): Value | undefined {
    const v = this.resolve(base);
    if (!ts.isObjectLiteralExpression(v.e)) return undefined;
    let whole = !v.open;
    // The last one wins, and a spread after it may replace it.
    for (const p of [...v.e.properties].reverse()) {
      if (!p.name || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
        whole = false;
        continue;
      }
      if (p.name.text !== name) continue;
      if (ts.isPropertyAssignment(p)) return { e: p.initializer, f: v.f };
      if (ts.isShorthandPropertyAssignment(p)) return { e: p.name, f: v.f };
      return undefined;
    }
    return whole ? { e: ABSENT, f: v.f } : undefined;
  }
  private declOf(id: ts.Identifier): ts.Node | undefined {
    if (!id.parent) return undefined; // ABSENT
    if (ts.isShorthandPropertyAssignment(id.parent)) {
      const s = this.a.symbolOf(id.parent);
      const d = s?.valueDeclaration ?? s?.declarations?.[0];
      // An imported name: its declaration, through the import.
      return d && ts.isImportSpecifier(d) ? this.a.declOf(d.name) : d;
    }
    return this.a.declOf(id);
  }
  /** Follows names, arguments, properties of object literals and decided branches to the expression that gives the value. */
  resolve(v: Value): Value {
    // `const { a } = a` (an error in the app) would come back here for ever.
    if (this.nested > MAX_DEPTH) return v;
    this.nested++;
    try {
      return this.follow(v);
    } finally {
      this.nested--;
    }
  }
  private follow(v: Value): Value {
    for (let i = 0; i < MAX_DEPTH; i++) {
      const e = strip(v.e);
      let next: Value | undefined;
      if (ts.isIdentifier(e)) next = this.held(this.declOf(e), v.f);
      else if (ts.isPropertyAccessExpression(e)) next = this.member({ e: e.expression, f: v.f }, e.name.text);
      else next = this.choose(e, v.f);
      if (!next) return { ...v, e };
      v = v.open ? { ...next, open: true } : next;
    }
    return v;
  }

  /** A constant number: literals, `const`s, arguments, + - * /. */
  number(v: Value, depth = 0): number | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const { e, f } = this.resolve(v);
    if (ts.isNumericLiteral(e)) return Number(e.text);
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken) {
      const x = this.number({ e: e.operand, f }, depth + 1);
      return x === undefined ? undefined : -x;
    }
    if (!ts.isBinaryExpression(e)) return undefined;
    const l = this.number({ e: e.left, f }, depth + 1);
    const r = this.number({ e: e.right, f }, depth + 1);
    if (l === undefined || r === undefined) return undefined;
    switch (e.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken: return l + r;
      case ts.SyntaxKind.MinusToken: return l - r;
      case ts.SyntaxKind.AsteriskToken: return l * r;
      case ts.SyntaxKind.SlashToken: return l / r;
      default: return undefined;
    }
  }
  /** A constant `where` can hold. */
  literal(v: Value): { value: string | number | boolean | null } | undefined {
    const { e } = this.resolve(v);
    if (ts.isStringLiteralLike(e)) return { value: e.text };
    if (e.kind === ts.SyntaxKind.TrueKeyword) return { value: true };
    if (e.kind === ts.SyntaxKind.FalseKeyword) return { value: false };
    if (e.kind === ts.SyntaxKind.NullKeyword) return { value: null };
    const n = this.number(v);
    return n === undefined ? undefined : { value: n };
  }
  isUndefined(v: Value): boolean {
    return isAbsent(this.resolve(v).e);
  }
  /** Certainly `undefined` or `null`. */
  nothing(v: Value): boolean {
    return isNothing(this.resolve(v).e);
  }
  /** The clock plus `offset` (null: an offset that is not a constant), or undefined when it is not the clock. */
  now(v: Value, depth = 0): { offset: number | null } | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const { e, f } = this.resolve(v);
    if (ts.isCallExpression(e)) {
      const m = methodOf(e);
      if (m?.name === "now" && ts.isIdentifier(m.on) && m.on.text === "Date") return { offset: 0 };
      const on = m && this.resolve({ e: m.on, f }).e;
      if (m?.name === "getTime" && on && ts.isNewExpression(on) && ts.isIdentifier(on.expression) && on.expression.text === "Date" && !on.arguments?.length) return { offset: 0 };
      return undefined;
    }
    if (!ts.isBinaryExpression(e)) return undefined;
    const minus = e.operatorToken.kind === ts.SyntaxKind.MinusToken;
    if (!minus && e.operatorToken.kind !== ts.SyntaxKind.PlusToken) return undefined;
    const at = (base: { offset: number | null }, k: number | undefined) => ({ offset: base.offset === null || k === undefined ? null : base.offset + (minus ? -k : k) });
    const l = this.now({ e: e.left, f }, depth + 1);
    if (l) return at(l, this.number({ e: e.right, f }));
    const r = minus ? undefined : this.now({ e: e.right, f }, depth + 1);
    return r && at(r, this.number({ e: e.left, f }));
  }

  /** The properties of an object literal; undefined when it is not one, or has a spread. */
  entries(v: Value): Array<readonly [string, Value]> | undefined {
    const { e, f } = this.resolve(v);
    if (!ts.isObjectLiteralExpression(e)) return undefined;
    const out: Array<readonly [string, Value]> = [];
    for (const p of e.properties) {
      if (!p.name || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return undefined;
      if (ts.isPropertyAssignment(p)) out.push([p.name.text, { e: p.initializer, f }]);
      else if (ts.isShorthandPropertyAssignment(p)) out.push([p.name.text, { e: p.name, f }]);
      else return undefined;
    }
    return out;
  }

  /** The query a value (a row, a field of one, a list of rows) comes from. */
  source(v: Value, depth = 0): Source | undefined {
    if (depth === 0) this.steps = 0;
    if (depth > MAX_DEPTH || ++this.steps > MAX_STEPS) return undefined;
    const to = (e: ts.Expression, f = v.f) => this.source({ e, f }, depth + 1);
    const each = (s: Source | undefined): Source | undefined => s && { ...s, each: true };
    const field = (s: Source | undefined, name: string): Source | undefined => (s && name !== "page" ? { ...s, path: [...s.path, name] } : s);
    const e = strip(v.e);
    if (ts.isIdentifier(e)) return this.sourceOfDecl(this.declOf(e), v.f, depth);
    if (ts.isPropertyAccessExpression(e)) {
      for (const base of this.returned({ e: e.expression, f: v.f })) {
        const p = this.member(base, e.name.text);
        if (p) return this.source(p, depth + 1);
      }
      return field(to(e.expression), e.name.text);
    }
    if (ts.isElementAccessExpression(e)) return each(to(e.expression));
    const taken = this.choose(e, v.f);
    if (taken) return this.source(taken, depth + 1);
    if (ts.isConditionalExpression(e)) return to(e.whenTrue) ?? to(e.whenFalse);
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return to(e.left) ?? to(e.right);
    if (ts.isArrayLiteralExpression(e)) {
      const x = e.elements[0];
      return x && to(ts.isSpreadElement(x) ? x.expression : x);
    }
    if (ts.isNewExpression(e)) return e.arguments?.[0] && to(e.arguments[0]);
    if (!ts.isCallExpression(e)) return undefined;
    // `ctx.db.query("t")....collect()`: down the chain to the query.
    for (let x: ts.Expression = e; ts.isCallExpression(x); ) {
      const m = methodOf(x);
      if (!m) break;
      const at = x;
      const q = this.queries.find((o) => o.call === at && inFrame(v.f, o.f));
      if (q) return { query: q, path: [], each: false, mapped: false };
      x = m.on;
    }
    const m = methodOf(e);
    if (m?.name === "get" && isDb(m.on)) {
      // The same row read again by its id.
      const s = e.arguments.length && to(e.arguments[e.arguments.length - 1]!);
      return s && s.path.join() === "_id" ? { ...s, path: [] } : undefined;
    }
    // `q.collect()` of a `const q = ctx.db.query("t")`, and the lists made of the rows.
    if (m && (SAME_ROWS.has(m.name) || QUERY_METHODS.has(m.name))) return to(m.on);
    if (m && (m.name === "map" || m.name === "flatMap") && e.arguments[0]) {
      const cb = this.a.writtenFn(e.arguments[0]);
      const body = cb && returnsOf(cb);
      const s = body?.length === 1 && isFnNode(skipOuter(e.arguments[0])) ? to(body[0]!, this.frameAt(e, v.f)) : undefined;
      if (s) return s;
      const rows = to(m.on);
      return rows && { ...rows, mapped: true };
    }
    if (m && ts.isIdentifier(m.on) && ((m.on.text === "Promise" && m.name === "all") || (m.on.text === "Array" && m.name === "from")) && this.a.isGlobal(m.on)) return e.arguments[0] && to(e.arguments[0]);
    for (const r of this.returned({ e, f: v.f })) if (r.e !== e) return this.source(r, depth + 1);
    return undefined;
  }
  private sourceOfDecl(d: ts.Node | undefined, f: Frame, depth: number): Source | undefined {
    if (!d || depth > MAX_DEPTH) return undefined;
    const bound = f.bind.get(d);
    if (bound) return this.source(bound, depth + 1);
    const from = (e: ts.Expression, each: boolean): Source | undefined => {
      const s = this.source({ e, f }, depth + 1);
      return s && (each ? { ...s, each: true } : s);
    };
    if (ts.isVariableDeclaration(d)) {
      if (this.a.reassigned(d)) return undefined;
      if (d.initializer) return from(d.initializer, false);
      const loop = d.parent.parent;
      return ts.isForOfStatement(loop) ? from(loop.expression, true) : undefined;
    }
    if (ts.isBindingElement(d)) {
      const held = this.held(d, f);
      if (held) return this.source(held, depth + 1);
      const s = this.sourceOfDecl(d.parent.parent, f, depth + 1);
      const name = d.propertyName ?? d.name;
      return s && ts.isObjectBindingPattern(d.parent) && ts.isIdentifier(name) && name.text !== "page" ? { ...s, path: [...s.path, name.text] } : s;
    }
    if (ts.isParameter(d) && isFnNode(d.parent) && paramsOf(d.parent)[0] === d) {
      // A callback's element: `rows.map((row) => ...)`, `asyncMap(rows, (row) => ...)`.
      const call = outer(d.parent).parent;
      if (!ts.isCallExpression(call)) return undefined;
      const m = methodOf(call);
      if (m && PER_ELEMENT.has(m.name)) return from(m.on, true);
      const rows = call.arguments[0];
      return rows && skipOuter(rows) !== d.parent ? from(rows, true) : undefined;
    }
    return undefined;
  }
  /** `v`, or what it returns when it is a call of a project function or of a function by reference. */
  private returned(v: Value): Value[] {
    const r = this.resolve(v);
    if (!ts.isCallExpression(r.e)) return [r];
    const m = methodOf(r.e);
    const ref = m && RUNS.has(m.name) ? r.e.arguments[0] : undefined;
    const fn = ref ? this.refs.handler(ref)?.fn : this.projectFn(skipOuter(r.e.expression));
    if (!fn) return [r];
    // The frame it was read in: the one whose queries `source` looks up.
    const frame = this.frameAt(r.e, r.f) ?? this.frame(fn, [], r.f, r.f);
    return returnsOf(fn).map((e) => ({ e, f: frame }));
  }
}

const within = (n: ts.Node, fn: ts.Node): boolean => {
  for (let p: ts.Node | undefined = n; p; p = p.parent) if (p === fn) return true;
  return false;
};
const isAbsent = (e: ts.Expression): boolean => ts.isIdentifier(e) && e.text === "undefined";
const isNothing = (e: ts.Expression): boolean => isAbsent(e) || e.kind === ts.SyntaxKind.NullKeyword;
const isLogical = (e: ts.BinaryExpression): boolean => [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(e.operatorToken.kind);
/** Whether `f` is `g`, or one value of a loop over constants in it. */
const inFrame = (f: Frame | undefined, g: Frame): boolean => {
  for (; f; f = f.parent) if (f === g) return true;
  return false;
};
/** The list and the callback of `rows.map(cb)` and `asyncMap(rows, cb)`. */
function elementsOf(n: ts.CallExpression): { rows?: ts.Expression; cb?: ts.Expression } {
  const m = methodOf(n);
  const [x, y] = n.arguments;
  if (m && PER_ELEMENT.has(m.name)) return x ? { rows: m.on, cb: skipOuter(x) } : {};
  return x && y ? { rows: x, cb: skipOuter(y) } : {};
}
/** Inside a `while`, a `do` or a `for (;;)` of `fn`. */
function inWhile(n: ts.Node, fn: FnNode): boolean {
  for (let c = n; c !== fn && c.parent; c = c.parent) {
    const p = c.parent;
    if ((ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isForStatement(p)) && p.statement === c) return true;
  }
  return false;
}
/** Inside a `for` body, or a callback run per element, of `fn` (a loop over constants is not one). */
function inLoop(n: ts.Node, fn: FnNode, f: Frame): boolean {
  for (let c = n; c !== fn && c.parent; c = c.parent) {
    let g: Frame | undefined = f;
    while (g && g.body !== c) g = g.parent;
    if (g) continue;
    const p = c.parent;
    if ((ts.isForOfStatement(p) || ts.isForInStatement(p) || ts.isForStatement(p)) && p.statement === c) return true;
    if (c !== fn && isFnNode(c)) {
      const call = outer(c).parent;
      if (!ts.isCallExpression(call)) continue;
      const m = methodOf(call);
      if ((m && PER_ELEMENT.has(m.name)) || (call.arguments[0] && skipOuter(call.arguments[0]) !== c)) return true;
    }
  }
  return false;
}
/** The expressions a function returns (not its nested functions'). */
function returnsOf(fn: FnNode): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out: ts.Expression[] = [];
  const visit = (n: ts.Node): void => {
    if (isFnNode(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(fn.body, visit);
  return out;
}

// ----------------------------------------------------------------------------------- references and the schema

/** A read of a table through an index, by the values of `fields`. */
interface Lookup {
  table: string;
  fields: string[];
  /** By one field's value and nothing else: by another one too, there are several rows of the field alone. */
  alone: boolean;
  /** Ends in `.unique()` or `.first()`. */
  one: boolean;
  /** Ends in `.unique()`, with no `.filter()` before it. */
  unique: boolean;
}

/** `internal.module.fn` and the schema's tables, looked up in the program. */
export class References {
  private readonly tables = new Map<string, TableInfo>();
  private readonly modules = new Map<string, ts.SourceFile>();
  private readonly a: Analysis;

  constructor(a: Analysis) {
    this.a = a;
    for (const sf of a.program.getSourceFiles()) if (a.files.has(sf.fileName)) this.modules.set(a.rel(sf.fileName).replace(/\.[^./]+$/, ""), sf);
    const schema = this.modules.get("schema");
    if (schema) this.readSchema(schema);
  }

  table(name: string): TableInfo | undefined {
    return this.tables.get(name);
  }

  /** `module:function` of a reference (`internal.a.b.fn`, `api["a/b"].fn`, a `const` holding one). */
  nameOf(e: ts.Expression): string | undefined {
    const segs: string[] = [];
    for (e = skipOuter(e); ; e = skipOuter(e)) {
      if (ts.isPropertyAccessExpression(e)) {
        segs.unshift(e.name.text);
        e = e.expression;
      } else if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {
        segs.unshift(e.argumentExpression.text);
        e = e.expression;
      } else if (ts.isIdentifier(e)) {
        const imp = this.a.importOf(e);
        if (imp && /(^|\/)_generated\/api(\.js)?$/.test(imp.module) && (imp.name === "internal" || imp.name === "api") && segs.length > 1) return `${segs.slice(0, -1).join("/")}:${segs[segs.length - 1]}`;
        const init = this.a.constInit(e);
        if (!init || segs.length) return undefined;
        e = init;
      } else return undefined;
    }
  }

  /** Whether a module exports `fn`. */
  has(mod: string, fn: string): boolean {
    return !!this.exported(mod, fn);
  }
  private exported(mod: string, fn: string): ts.Symbol | undefined {
    const sf = this.modules.get(mod);
    const module = sf && this.a.checker.getSymbolAtLocation(sf);
    return module && this.a.checker.getExportsOfModule(module).find((x) => x.name === fn);
  }

  handler(e: ts.Expression): Handler | undefined {
    const name = this.nameOf(e);
    if (!name) return undefined;
    const [mod, fn] = name.split(":") as [string, string];
    let s = this.exported(mod, fn);
    if (s && s.flags & ts.SymbolFlags.Alias) s = this.a.checker.getAliasedSymbol(s);
    const d = s?.valueDeclaration;
    const init = d && ts.isVariableDeclaration(d) && d.initializer && skipOuter(d.initializer);
    if (!init || !ts.isCallExpression(init)) return undefined;
    const kind = this.a.builderKind(init.expression);
    const h = kind && this.a.handlerOf(init);
    return kind && h ? { name, kind, fn: h, open: this.addsArgs(init.expression) } : undefined;
  }
  /** Whether a function builder may hand its handlers arguments the caller did not pass. */
  private addsArgs(e: ts.Expression, depth = 0): boolean {
    e = skipOuter(e);
    if (depth > MAX_DEPTH) return true;
    const imp = this.a.importOf(e);
    if (imp && (/(^|\/)_generated\/server(\.js)?$/.test(imp.module) || imp.module === "convex/server")) return false;
    if (ts.isCallExpression(e)) {
      const [base, mod] = e.arguments;
      const name = this.a.importOf(e.expression)?.name;
      if (!name || !CUSTOM_BUILDERS.has(name) || !base || !mod) return true;
      const m = this.valueOf(mod);
      const ctxOnly = ts.isCallExpression(m) ? this.a.importOf(m.expression)?.name === "customCtx" : this.addsNone(m);
      return !ctxOnly || this.addsArgs(base, depth + 1);
    }
    const d = ts.isIdentifier(e) || ts.isPropertyAccessExpression(e) ? this.a.declOf(ts.isPropertyAccessExpression(e) ? e.name : e) : undefined;
    return !d || !ts.isVariableDeclaration(d) || !d.initializer || this.addsArgs(d.initializer, depth + 1);
  }

  /** Whether `{ args, input }` certainly adds no argument: `args: {}`, there and in all that `input` returns. */
  private addsNone(mod: ts.Expression): boolean {
    const short = ts.isObjectLiteralExpression(mod) ? mod.properties.find((p) => ts.isShorthandPropertyAssignment(p) && p.name.text === "input") : undefined;
    const input = short ? this.a.fnOfDecl(this.a.declOf(short)) : this.a.middlewareOf(mod);
    const returns = input ? returnsOf(input) : [];
    return returns.length > 0 && [mod, ...returns].every((e) => {
      const o = skipOuter(e);
      // Every property by name: a spread may hold any.
      if (!ts.isObjectLiteralExpression(o) || !o.properties.every((p) => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))) return false;
      return o.properties.some((p) => {
        if (!ts.isPropertyAssignment(p) || (p.name as ts.Identifier).text !== "args") return false;
        const args = skipOuter(p.initializer);
        return ts.isObjectLiteralExpression(args) && !args.properties.length;
      });
    });
  }

  /** Whether another table holds ids of `name`; undefined when the schema was not read. */
  referenced(name: string): boolean | undefined {
    if (!this.tables.has(name)) return undefined;
    return [...this.tables].some(([t, info]) => t !== name && info.refs.has(name));
  }
  /**
   * How the app reads `table` by `field`: `one` row at a time (`.unique()`, `.first()`), or `many`. `unique`: by exactly
   * the field with `.unique()`, which throws on a second row, so the app itself says that the field names one.
   */
  lookups(table: string, field: string): { unique: boolean; one: boolean; many: boolean } {
    if (!this.reads) {
      this.reads = [];
      for (const sf of this.modules.values()) if (sf.text.includes("withIndex") || sf.text.includes("From")) this.readLookups(sf, this.reads);
    }
    const of = this.reads.filter((x) => x.table === table && x.fields.includes(field));
    return { unique: of.some((x) => x.unique && x.alone), one: of.some((x) => x.one && x.alone), many: of.some((x) => !x.one || !x.alone) };
  }
  private reads: Lookup[] | undefined;
  private readLookups(sf: ts.SourceFile, out: Lookup[]): void {
    const visit = (n: ts.Node): void => {
      ts.forEachChild(n, visit);
      if (!ts.isCallExpression(n)) return;
      // convex-helpers' getOneFrom(db, "table", "index", value) and getManyFrom.
      const helper = ts.isIdentifier(skipOuter(n.expression)) ? /^get(One|Many)From(OrThrow)?$/.exec((skipOuter(n.expression) as ts.Identifier).text) : null;
      const [, t, i] = n.arguments;
      if (helper && t && i && ts.isStringLiteralLike(t) && ts.isStringLiteralLike(i)) {
        const field = this.tables.get(t.text)?.indexes.get(i.text)?.[0];
        if (field) out.push({ table: t.text, fields: [field], alone: true, one: helper[1] === "One", unique: helper[1] === "One" });
        return;
      }
      const m = methodOf(n);
      const on = m?.name === "withIndex" && ts.isCallExpression(m.on) ? m.on : undefined;
      const q = on && methodOf(on)?.name === "query" ? on.arguments[0] : undefined;
      const cb = n.arguments[1] && this.a.writtenFn(n.arguments[1]);
      const range = cb && returnsOf(cb);
      if (!q || !ts.isStringLiteralLike(q) || range?.length !== 1) return;
      const fields: string[] = [];
      let alone = true;
      for (let e = skipOuter(range[0]!); ts.isCallExpression(e); ) {
        const op = methodOf(e);
        const f = e.arguments[0];
        if (!op) return;
        if (op.name === "eq" && f && ts.isStringLiteralLike(f)) fields.push(f.text);
        else alone = false;
        e = op.on;
      }
      let last = "";
      let filtered = false;
      for (let e: ts.Node = n; ; ) {
        const p = outer(e).parent;
        const c = ts.isPropertyAccessExpression(p) ? outer(p).parent : undefined;
        if (!ts.isPropertyAccessExpression(p) || !c || !ts.isCallExpression(c)) break;
        last = p.name.text;
        filtered ||= last === "filter";
        e = c;
      }
      if (last) out.push({ table: q.text, fields, alone: alone && fields.length === 1, one: last === "unique" || last === "first", unique: last === "unique" && !filtered });
    };
    visit(sf);
  }

  private readSchema(sf: ts.SourceFile): void {
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && this.a.importOf(n.expression)?.name === "defineSchema" && n.arguments[0]) this.readTables(n.arguments[0]);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  /** What a name of constants holds, through them. */
  valueOf(e: ts.Expression): ts.Expression {
    for (let i = 0; i < MAX_DEPTH; i++) {
      e = skipOuter(e);
      const init = ts.isIdentifier(e) ? this.a.constInit(e) : undefined;
      if (!init) return e;
      e = init;
    }
    return e;
  }
  private readTables(e: ts.Expression, depth = 0): void {
    const o = this.valueOf(e);
    if (!ts.isObjectLiteralExpression(o) || depth > MAX_DEPTH) return;
    for (const p of o.properties) {
      if (ts.isSpreadAssignment(p)) this.readTables(p.expression, depth + 1);
      else if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) this.readTable(p.name.text, p.initializer);
      else if (ts.isShorthandPropertyAssignment(p)) {
        const s = this.a.symbolOf(p);
        const d = s?.valueDeclaration ?? s?.declarations?.[0];
        const v = d && ts.isImportSpecifier(d) ? this.a.declOf(d.name) : d;
        if (v && ts.isVariableDeclaration(v) && v.initializer) this.readTable(p.name.text, v.initializer);
      }
    }
  }
  private readTable(name: string, e: ts.Expression): void {
    const t: TableInfo = { indexes: new Map(), optional: new Set(), refs: new Set(), ids: new Map() };
    for (let x = this.valueOf(e); ts.isCallExpression(x); ) {
      const m = methodOf(x);
      if (!m) {
        const doc = x.arguments[0] && this.valueOf(x.arguments[0]);
        for (const [, id] of doc?.getText().matchAll(/\bv\.id\(\s*["'`]([^"'`]+)["'`]/g) ?? []) t.refs.add(id!);
        if (doc && ts.isObjectLiteralExpression(doc)) {
          for (const p of doc.properties) {
            if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) continue;
            const v = this.valueOf(p.initializer);
            const of = ts.isCallExpression(v) && methodOf(v)?.name === "id" ? v.arguments[0] : undefined;
            if (of && ts.isStringLiteralLike(of)) t.ids.set(p.name.text, of.text);
            if (ts.isCallExpression(v) && (methodOf(v)?.name === "optional" || /\bv\.null\(\)/.test(v.getText()))) t.optional.add(p.name.text);
          }
        }
        this.tables.set(name, t);
        return;
      }
      const [n, fields] = x.arguments;
      if (m.name === "index" && n && ts.isStringLiteralLike(n) && fields) {
        const list = this.valueOf(fields);
        if (ts.isArrayLiteralExpression(list) && list.elements.every(ts.isStringLiteralLike)) t.indexes.set(n.text, list.elements.map((f) => (f as ts.StringLiteralLike).text));
      }
      x = this.valueOf(m.on);
    }
  }
}

// ------------------------------------------------------------------------------------------------------- crons.ts

interface CronEntry {
  name: string;
  line: number;
  file: string;
  ref: ts.Expression;
  args: ts.Expression | undefined;
  /** `interval`'s period. */
  every?: number;
  /** The cron expression (UTC, as Convex's), when the schedule is a literal. */
  schedule?: string;
}

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function cronEntries(a: Analysis): CronEntry[] {
  const out: CronEntry[] = [];
  const sf = a.program.getSourceFiles().find((f) => a.files.has(f.fileName) && /^crons\.[^./]+$/.test(a.rel(f.fileName)));
  if (!sf) return out;
  const constant = new HandlerReader(a, new References(a));
  const f = ROOT;
  const visit = (n: ts.Node): void => {
    ts.forEachChild(n, visit);
    const m = ts.isCallExpression(n) ? methodOf(n) : undefined;
    if (!m || !ts.isCallExpression(n) || !ts.isIdentifier(m.on) || !["interval", "hourly", "daily", "weekly", "monthly", "cron"].includes(m.name)) return;
    const init = a.constInit(m.on);
    const made = init && skipOuter(init);
    if (!made || !ts.isCallExpression(made) || a.importOf(made.expression)?.name !== "cronJobs") return;
    const [name, when, ref, args] = n.arguments;
    if (!name || !when || !ref) return;
    /** A part of the schedule: NaN when it cannot be read, or is not there and has no default. */
    const part = (k: string, absent = NaN): number => {
      const v = constant.member({ e: when, f }, k);
      if (!v) return NaN;
      if (constant.isUndefined(v)) return absent;
      const x = constant.literal(v)?.value;
      return typeof x === "number" ? x : typeof x === "string" && k === "dayOfWeek" ? DAYS.indexOf(x.toLowerCase()) : NaN;
    };
    const e: CronEntry = { name: ts.isStringLiteralLike(name) ? name.text : norm(name), line: a.line(n), file: a.name(sf.fileName), ref, args };
    if (m.name === "interval") {
      const every = part("seconds", 0) * 1000 + part("minutes", 0) * 60_000 + part("hours", 0) * 3_600_000;
      if (every > 0) e.every = every;
    } else {
      const text = m.name === "cron" ? constant.literal({ e: when, f })?.value : undefined;
      // Ember's own builder gives the expression of `daily`, `weekly`...
      const jobs = new CronJobs({ shard: "global:main" });
      const fn = unsafeRef<"mutation">("crons:x");
      const time = { hour: part("hourUTC"), minute: part("minuteUTC") };
      try {
        if (m.name === "cron") jobs.cron("x", String(text), fn);
        else if (m.name === "hourly") jobs.hourly("x", { minute: time.minute }, fn);
        else if (m.name === "daily") jobs.daily("x", time, fn);
        else if (m.name === "weekly") jobs.weekly("x", { ...time, dayOfWeek: part("dayOfWeek") }, fn);
        else jobs.monthly("x", { ...time, day: part("day") }, fn);
        parseCron(jobs.jobs[0]!.schedule);
        e.schedule = jobs.jobs[0]!.schedule;
      } catch {
        // Not a literal schedule: the suggestion leaves its place open, as code that cannot run.
      }
    }
    out.push(e);
  };
  visit(sf);
  return out.sort((x, y) => x.line - y.line);
}

/** The shortest time between two runs (what the app accepts as latency), or undefined when it is not known. */
function period(c: CronEntry): number | undefined {
  if (c.every) return c.every;
  if (!c.schedule) return undefined;
  const expr = parseCron(c.schedule);
  let min = Infinity;
  let at = nextCronMatch(expr, 0);
  for (let i = 0; at !== null && i < 24; i++) {
    const next = nextCronMatch(expr, at);
    if (next === null) break;
    min = Math.min(min, next - at);
    at = next;
  }
  return Number.isFinite(min) ? min : undefined;
}

// ------------------------------------------------------------------------------------------------- classification

/** An index range (or a filter) up to the clock over rows the handler then handles. */
interface Sweep {
  q: Query;
  field: string;
  after: number;
  where: Array<[string, string | number | boolean | null]>;
  /** The equality on the tenant being iterated, which the shard makes redundant. */
  tenant?: string;
  lower: boolean;
}

const row = (s: Source | undefined): boolean => !!s && (s.path.length === 0 || (s.path.length === 1 && s.path[0] === "_id"));
const rowId = (s: Source | undefined): boolean => !!s && ((s.path.length === 1 && s.path[0] === "_id") || (s.path.length === 0 && s.mapped));

const NOT_CONSTANT = "Date.now() and a value that is not a constant (`after` is one)";

/** Why `ops` over `q` is not a sweep, or the sweep. */
function sweepOf(r: HandlerReader, refs: References, q: Query, ops: Op[], fields: string[] | undefined): Sweep | string {
  const what = q.index ? `\`${q.table}.${q.index}\`` : `\`${q.table}\``;
  const eqs = ops.filter((o) => o.op === "eq");
  const upper = ops.filter((o) => o.op === "lt" || o.op === "lte");
  const lower = ops.filter((o) => o.op === "gt" || o.op === "gte");
  const ahead = lower.find((o) => r.now(o.value));
  if (ahead) return `a \`${ahead.op}\` bound on \`${ahead.field}\` of ${what}: a window of time, not the rows that are due`;
  const up = upper.find((o) => r.now(o.value));
  if (!up) return "";
  const { offset } = r.now(up.value)!;
  if (offset === null) return `\`${up.field}\` of ${what} is compared with ${NOT_CONSTANT}`;
  if (offset > 0) return `\`${up.field}\` of ${what} is compared with a time ahead of now: rows not due yet`;
  if (lower.some((o) => o.field !== up.field || (r.number(o.value) === undefined && !r.isUndefined(o.value) && !r.literal(o.value)))) return `the range of ${what} has a lower bound that is not a constant`;
  const s: Sweep = { q, field: up.field, after: -offset, where: [], lower: lower.length > 0 };
  for (const o of eqs) {
    const lit = r.literal(o.value);
    if (lit) {
      s.where.push([o.field, lit.value]);
      continue;
    }
    if (r.isUndefined(o.value)) return `the equality on \`${o.field}\` of ${what} is \`undefined\`, which \`where\` cannot hold`;
    const from = r.source(o.value);
    // The tenant: the id of the row iterated, or a key of it (the same name on both sides, or one row per value).
    const by = from?.path.length === 1 ? from.path[0]! : undefined;
    const tenant = from?.each && from.query.table !== q.table && (rowId(from) || (by !== undefined && (by === o.field || refs.lookups(from.query.table, by).one)));
    if (tenant && !s.tenant) s.tenant = o.field;
    else return `the equality on \`${o.field}\` of ${what} is not a literal (\`${norm(o.value.e, 40)}\`): \`where\` holds one value`;
  }
  const all = fields && [...fields, "_creationTime"];
  if (all && (eqs.some((o, i) => all[i] !== o.field) || all[eqs.length] !== up.field)) return `\`${up.field}\` is not the field of ${what} right after its equalities`;
  return s;
}

/** Whether the handler does something to the rows `q` returned: writes them, or hands them to another function. */
function handles(r: HandlerReader, q: Query): boolean {
  if (r.writes.some((w) => w.target && isFrom(r, w.target, q))) return true;
  return r.runs.some((x) => x.args && some(x.args, (v) => isFrom(r, v, q)));
}
function isFrom(r: HandlerReader, v: Value, q: Query): boolean {
  const s = r.source(v);
  return row(s) && s!.query.call === q.call;
}
/** Whether `test` holds for an argument or a value inside it (`{ id: s._id }`, `{ ids: rows.map(...) }`). */
function some(v: Value, test: (v: Value) => boolean): boolean {
  if (test(v)) return true;
  const e = skipOuter(v.e);
  if (ts.isArrayLiteralExpression(e)) return e.elements.some((x) => some({ e: ts.isSpreadElement(x) ? x.expression : x, f: v.f }, test));
  if (!ts.isObjectLiteralExpression(e)) return false;
  return e.properties.some((p) => {
    const x = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : ts.isSpreadAssignment(p) ? p.expression : undefined;
    return !!x && some({ e: x, f: v.f }, test);
  });
}

interface FanOut {
  run: Run;
  query: Query;
  /** The field that holds the tenant's key, when it is not the row's own `_id`. */
  field?: string;
  /** The argument the tenant's key is passed as. */
  arg: string | undefined;
  reason: string;
}
/**
 * A function run for every row of a table that holds one row per tenant: the fan-out, why it is not one, or undefined.
 * What says a row is a tenant: another table holds its id, the app reads the table one row at a time by the field, or
 * the function reads another table by the value it is handed. Several rows of one value read anywhere say it is not,
 * unless the app reads the table by that field with `.unique()`: then such a read is only a cautious one.
 */
function fanOut(r: HandlerReader, refs: References): FanOut | string | undefined {
  let why: string | undefined;
  for (const run of r.runs) {
    if (!run.loop || !run.args) continue;
    const args = r.entries(run.args) ?? [[undefined, run.args] as const];
    const from = args.flatMap(([arg, v]) => {
      const s = r.source(v);
      return s?.each && !s.query.table.startsWith("_") && (rowId(s) || s.path.length === 1) ? [{ arg, s }] : [];
    });
    const id = from.find((x) => rowId(x.s));
    const by = from.filter((x) => !rowId(x.s) && x.s.path[0] !== "_creationTime" && (!id || x.s.query === id.s.query));
    const { query } = (id ?? by[0])?.s ?? {};
    if (!query) continue;
    const { table } = query;
    if (query.limited || query.filtered || query.range === null || query.range.length || !everyPage(r, query)) {
      why ??= `it runs \`${run.ref}\` for the rows of \`${table}\` a query selects, not for each one: if they are tenants, a due row per tenant replaces it`;
      continue;
    }
    /** The table the function run reads by the value of the row's `path`. */
    const keyed = (path: string) =>
      r.queries.find((q) => q.table !== table && q.range?.some((o) => {
        const s = o.op === "eq" ? r.source(o.value) : undefined;
        return !!s?.each && s.query.call === query.call && (path === "_id" ? rowId(s) : s.path.length === 1 && s.path[0] === path);
      }))?.table;
    // A row handed on by its own id is the row's work, unless rows are tenants.
    for (const x of by) {
      const field = x.s.path[0]!;
      const read = refs.lookups(table, field);
      const other = keyed(field);
      if (!read.unique && (read.many || (!read.one && (id || !other)))) continue;
      const evidence = read.one ? `the app reads \`${table}\` one row at a time by it` : `\`${run.ref}\` reads \`${other}\` by it`;
      return { run, query, field, arg: x.arg, reason: `runs \`${run.ref}\` for every row of \`${table}\`, whose \`${field}\` is taken for the tenant (${evidence}): a due row in each tenant's shard replaces the fan-out` };
    }
    if (id && (refs.referenced(table) !== false || keyed("_id"))) return { run, query, arg: id.arg, reason: `runs \`${run.ref}\` for every row of \`${table}\`: a due row in each tenant's shard replaces the fan-out` };
    why ??= `it runs \`${run.ref}\` for every row of \`${table}\`, and nothing shows that a row is one tenant's (a queue is read the same way): if it is, a due row per tenant replaces it`;
  }
  return why;
}
/** Whether every page of a paginated query is read: in a `while`, or by the function going on from the page's cursor. */
function everyPage(r: HandlerReader, q: Query): boolean {
  if (!q.paged || q.again) return true;
  return r.runs.some((x) => {
    const onward = x.fn && q.f.stack.includes(x.fn) && x.args;
    return !!onward && !fromStart(r, q, x.fn!, onward) && some(onward, (v) => {
      const s = r.source(v);
      return s?.query.call === q.call && s.path[s.path.length - 1] === "continueCursor";
    });
  });
}
/** Whether `fn`, run with `args`, certainly reads the first page again: its `.paginate()` takes no cursor from them. */
function fromStart(r: HandlerReader, q: Query, fn: FnNode, args: Value): boolean {
  const param = paramsOf(fn)[1];
  // A query of another function gets the cursor through a call: not followed again.
  if (!param || !q.page || q.f.stack[q.f.stack.length - 1] !== fn) return false;
  const cursor = r.member({ e: q.page, f: { ...q.f, bind: new Map(q.f.bind).set(param, args) } }, "cursor");
  return !!cursor && r.nothing(cursor);
}

/** A write to one row (or one new row) of another table per run, whatever rows are due: state of the whole app. */
function globalWrite(r: HandlerReader, sweeps: Sweep[]): string | undefined {
  const own = new Set(sweeps.map((s) => s.q.table));
  // Keyed on a swept row (not on how many there are): one write per row.
  const ofRow = (v: Value) => {
    const s = r.source(v);
    return !!s && own.has(s.query.table) && s.path[s.path.length - 1] !== "length";
  };
  for (const w of r.writes) {
    if (w.op === "insert") {
      if (w.table && !own.has(w.table) && !w.loop && !(w.doc && some(w.doc, ofRow))) return w.table;
      continue;
    }
    const s = w.target && r.source(w.target);
    if (s && !own.has(s.query.table) && !s.each && !s.query.loop && !s.query.range?.some((o) => ofRow(o.value))) return s.query.table;
  }
  return undefined;
}

const code = (names: Iterable<string>) => [...names].map((n) => `\`${n}\``).join(", ");

/** Classifies every cron of `crons.ts` (none: an empty list) and adds the findings of the ones to change. */
export function classifyCrons(a: Analysis): CronReport[] {
  const entries = cronEntries(a);
  if (!entries.length) return [];
  const refs = new References(a);
  const used = new Map<string, number>();
  /** The cron a sweep was first suggested for: another cron of the same handler and rows needs nothing more. */
  const first = new Map<string, string>();
  return entries.map((c) => {
    const at = { name: c.name, file: c.file, line: c.line };
    const h = refs.handler(c.ref);
    const fn = h?.name ?? refs.nameOf(c.ref) ?? norm(c.ref);
    const global = (reason: string): CronReport => ({ ...at, fn, class: "global", reason, suggestions: [] });
    if (!h) return global("its handler was not found statically");
    const r = new HandlerReader(a, refs);
    r.read(h.fn, [undefined, { e: c.args ?? NO_ARGS, f: ROOT, ...(h.open ? { open: true } : {}) }], ROOT);
    if (h.kind === "action") r.io = true;

    const why: string[] = [];
    const sweeps: Sweep[] = [];
    const scans: Sweep[] = [];
    /** A range whose bound is a policy of the row or the tenant, over rows the handler handles. */
    let policy: string | undefined;
    for (const q of r.queries) {
      if (q.table.startsWith("_")) continue;
      const fields = q.index === "by_creation_time" ? [] : q.index !== undefined ? refs.table(q.table)?.indexes.get(q.index) : undefined;
      if (q.range === null) {
        why.push(`the range of \`${q.table}.${q.index}\` is not a plain chain of comparisons`);
        continue;
      }
      let s = sweepOf(r, refs, q, q.range, fields);
      let list = sweeps;
      if (s === "" && q.filters.length) {
        s = sweepOf(r, refs, q, q.filters, undefined);
        list = scans;
        if (typeof s !== "string" && q.index !== undefined) s = `\`${s.field}\` is compared with Date.now() in a .filter() after the index \`${q.table}.${q.index}\`, not in its range`;
      }
      if (typeof s === "string") {
        if (s) why.push(s);
        if (s.endsWith(NOT_CONSTANT) && handles(r, q)) policy ??= s;
        continue;
      }
      if (!handles(r, q)) {
        why.push(`it reads the due rows of \`${q.table}\` and neither changes them nor hands them on`);
        continue;
      }
      list.push(s);
    }

    const found = sweeps.length ? sweeps : scans;
    if (found.length) {
      const other = globalWrite(r, found);
      if (other) return global(`it sweeps ${code(new Set(found.map((s) => s.q.table)))} but also writes \`${other}\` once per run: state of the whole app, not of a row`);
      const scan = !sweeps.length;
      // The values of a loop over constants: the same code, so one handler with a binding per value.
      const groups = new Map<string, Sweep[]>();
      for (const s of found) {
        // Reached twice (a helper called from two places, two crons of one function), it is one sweep.
        const same = JSON.stringify([fn, s.q.table, s.q.index, s.field, s.after, s.where]);
        if (first.has(same)) continue;
        first.set(same, c.name);
        const loop = `${s.q.f.site}:${s.q.call.pos}`;
        groups.set(loop, [...(groups.get(loop) ?? []), s]);
      }
      const suggestions = [...groups.values()].map((g) => suggestSweep(c, h, r, g, refs, used, scan));
      const what = [...new Set(found.map((s) => `\`${s.q.table}.${s.field}\``))].join(", ");
      const reason = scan
        ? `scans for rows whose time in ${what} has passed: add an index on ${code(new Set(found.map((s) => s.field)))}, then \`.due()\` on it replaces the cron`
        : `sweeps the rows whose time in ${what} has passed: \`.due()\` on that index replaces the cron`;
      a.findings.push({ file: c.file, line: c.line, severity: scan ? "review" : "manual", code: "due-index", message: `cron "${c.name}" (\`${fn}\`) ${reason} (see "Crons")` });
      return { ...at, fn, class: scan ? "scan" : "sweep", reason, suggestions };
    }

    // Before any reason to stay: what the function run per tenant reads is that tenant's own data.
    const out = fanOut(r, refs);
    if (typeof out === "object" && !policy) {
      a.findings.push({ file: c.file, line: c.line, severity: "manual", code: "due-schedule", message: `cron "${c.name}" (\`${fn}\`) ${out.reason} (see "Crons")` });
      return { ...at, fn, class: "schedule", reason: out.reason, suggestions: [suggestSchedule(c, h, r, out, refs, used)] };
    }
    if (policy) return global(policy);
    const subset = typeof out === "string" ? out : undefined;

    const reads = new Set(r.queries.map((q) => q.table));
    const written = new Set(r.writes.flatMap((w) => w.table ?? (w.target && r.source(w.target)?.query.table) ?? []));
    if (why.length) return global(why[0]!);
    if (subset) return global(subset);
    if (reads.size > 1 && [...written].some((t) => !r.queries.some((q) => q.table === t && !q.limited))) return global(`a read model over ${code(reads)}. If that is a row per tenant, \`defineProjection\` keeps it without a cron: docs/migrate-from-convex.md "A cron that counts for every tenant"`);
    const whole = new Set(r.queries.filter((q) => q.index === undefined).map((q) => q.table));
    if (r.clock && whole.size) return global(`no index range on Date.now(): it reads ${code(whole)} whole (if it compares a time in code, an index on that field makes it a due index)`);
    return global(r.cut ? "it reaches too many functions to be read statically" : "no index range on Date.now()");
  });
}

// --------------------------------------------------------------------------------------------------- suggestions

const pascal = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("") || "Run";
const camel = (s: string) => s[0]!.toLowerCase() + s.slice(1);
const num = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, "_");
const key = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
/** `internal.a.b.fn` of `a/b:fn`. */
const refOf = (name: string) => {
  const [mod, fn] = name.split(":") as [string, string];
  return `internal${[...mod.split("/"), fn].map((s) => (/^[A-Za-z_$][\w$]*$/.test(s) ? `.${s}` : `[${JSON.stringify(s)}]`)).join("")}`;
};
const up = (mod: string) => (mod.includes("/") ? "../".repeat(mod.split("/").length - 1) : "./");

function suggestSweep(c: CronEntry, h: Handler, r: HandlerReader, group: Sweep[], refs: References, used: Map<string, number>, scan: boolean): CronSuggestion {
  const s = group[0]!;
  const { table } = s.q;
  const info = refs.table(table);
  const notes: string[] = [];
  const fields = [...s.where.map(([k]) => k), s.field];
  const nameFor = (f: string[]) => `by_${f.map((x) => (x === "_creationTime" ? "created" : x)).join("_")}`;
  // The index it reads today, unless the tenant leaves it, it is the system one or there is none.
  let index = s.q.index;
  let columns = (index !== undefined && info?.indexes.get(index)) || fields;
  const keep = index !== undefined && index !== "by_creation_time" && !s.tenant && !scan;
  if (!keep) {
    const same = [...(info?.indexes ?? [])].find(([, f]) => f.length === fields.length && f.every((x, i) => x === fields[i]));
    index = same?.[0] ?? nameFor(fields);
    columns = fields;
    if (!same) notes.push(`\`${index}\` is a new index${s.tenant ? ` without \`${s.tenant}\`: each tenant has its own shard, so the rows of one shard are one tenant's` : ""}.`);
  }
  // One binding per index: a second sweep over the same index needs its own copy.
  const slot = `${table}.${index}`;
  if (used.has(slot)) notes.push(`\`${index}\` already drives another cron's rows and an index has one \`.due()\`, so this one is a copy of it.`);
  if (group.length > 1) notes.push(`The cron sweeps ${group.length} values of ${code(new Set(s.where.flatMap(([k, v], i) => (group.some((g) => g.where[i]![1] !== v) ? [k] : []))))} in a loop: \`where\` holds one and an index has one \`.due()\`, so each value has a copy of the index, all with the same handler.`);

  const every = period(c);
  const coalesce = every === undefined ? undefined : Math.min(every, DUE_COALESCE_MAX_MS);
  if (every === undefined) notes.push("The cron's schedule is not a literal, so there is no `coalesceMs`: the rows are delivered as they fall due. Set it to the delay the app accepts.");
  if (every !== undefined && every > DUE_COALESCE_MAX_MS) notes.push("`coalesceMs` is at its maximum, 1 h: the cron ran less often, so the rows are now handled sooner.");
  if (s.q.unsized) notes.push(`The number in the cron's \`.take()\` is not a constant: \`batch\` is left at its default, ${DUE_BATCH_DEFAULT}.`);
  if (s.q.take !== undefined && s.q.take > DUE_BATCH_MAX) notes.push(`The cron took ${num(s.q.take)} rows per run; a batch holds at most ${num(DUE_BATCH_MAX)}, and the next one follows at once.`);
  if (s.q.filtered && (!scan || s.q.unread)) notes.push("The query's `.filter()` has other conditions: a row they leave out is due all the same. Add their fields to the index and to `where`, or make such a row not due.");
  if (info?.optional.has(s.field) && !s.lower) notes.push(`\`${s.field}\` may be absent or null: Convex's range matched those rows too, and \`.due()\` never delivers them.`);
  if (r.runs.some((x) => x.how === "runAfter" && x.ref === h.name)) notes.push("The handler schedules itself to go on; `.due()` calls it again while rows are due, so that goes away.");

  const [mod, fn] = h.name.split(":") as [string, string];
  const wrote = r.writes.some((w) => !w.f.scheduled && w.target && isFrom(r, w.target, s.q));
  const io = r.io || (!wrote && r.runs.some((x) => x.kind === "action"));
  // The handler is an internal mutation: an action keeps its name and gets one next to it.
  const own = h.kind === "mutation";
  const base = own ? fn : `${fn}Due`;
  // One handler per binding: a cron that sweeps two tables becomes two of them.
  let due = base;
  for (let i = 1; used.has(`${mod}:${due}`) || (due !== fn && refs.has(mod, due)); i++) due = i === 1 ? `${base}${pascal(table)}` : `${base}${pascal(table)}${i}`;
  used.set(`${mod}:${due}`, 1);
  const batch = s.q.take !== undefined && s.q.take >= 1 && Number.isInteger(s.q.take) ? Math.min(s.q.take, DUE_BATCH_MAX) : DUE_BATCH_DEFAULT;
  const options = (g: Sweep) => [
    ...(g.where.length ? [`where: { ${g.where.map(([k, v]) => `${key(k)}: ${JSON.stringify(v)}`).join(", ")} }`] : []),
    ...(g.after ? [`after: ${num(g.after)}`] : []),
    ...(batch !== DUE_BATCH_DEFAULT ? [`batch: ${batch}`] : []),
    ...(coalesce ? [`coalesceMs: ${num(coalesce)}`] : []),
  ];
  const schema = group
    .flatMap((g) => {
      const n = (used.get(slot) ?? 0) + 1;
      used.set(slot, n);
      const o = options(g);
      return [`.index(${JSON.stringify(n > 1 ? `${index}_${n}` : index)}, [${columns.map((f) => JSON.stringify(f)).join(", ")}])`, `.due(${JSON.stringify(g.field)}, ${refOf(`${mod}:${due}`)}${o.length ? `, { ${o.join(", ")} }` : ""})`];
    })
    .join("\n");
  const head = `import { dueArgs, internalMutation } from "${up(mod)}_generated/server";`;
  const created = s.field === "_creationTime";
  const work = `${due}Work`;
  const handler = io
    ? [
        `import { internal } from "${up(mod)}_generated/api";`,
        head,
        "",
        `export const ${due} = internalMutation({`,
        `  args: dueArgs(${JSON.stringify(table)}),`,
        "  handler: (ctx, { ids }) => {",
        `    // ${work}: an internal action taking { ids } that does the I/O, then runs a mutation that makes the rows not due.`,
        `    const jobId = ctx.scheduler.runAfter(0, ${refOf(`${mod}:${work}`)}, { ids });`,
        "    return { leaseJob: jobId }; // the rows are not delivered again until the job ends",
        "  },",
        "});",
      ]
    : [
        head,
        "",
        `export const ${due} = internalMutation({`,
        `  args: dueArgs(${JSON.stringify(table)}),`,
        `  handler: (ctx, { ids${created ? "" : ", now"} }) => {`,
        "    for (const id of ids) {",
        `      // What \`${fn}\` does to one row, which must leave it not due: delete it${created ? "" : info && !info.optional.has(s.field) ? `, move \`${s.field}\` past now` : `, clear \`${s.field}\` or move it past now`}${s.where.length ? `, or change ${code(s.where.map(([k]) => k))}` : ""}.`,
        ...(created ? [] : ["      // Compute a next time from `now`, not Date.now()."]),
        "    }",
        "  },",
        "});",
      ];
  return { table, schema, handler: handler.join("\n"), module: `${mod}.ts`, notes };
}

function suggestSchedule(c: CronEntry, h: Handler, r: HandlerReader, out: FanOut, refs: References, used: Map<string, number>): CronSuggestion {
  const { run } = out;
  const tenants = out.query.table;
  const id = pascal(c.name);
  const field = `next${id}At`;
  // A table keyed by tenant is the place itself; the tenants' own table is not in their shards.
  const table = out.field ? tenants : "tenantSettings";
  const [mod] = h.name.split(":") as [string, string];
  const base = `${camel(/^\d/.test(id) ? `Cron${id}` : id)}Due`;
  let fn = base;
  for (let i = 2; used.has(`${mod}:${fn}`) || refs.has(mod, fn); i++) fn = `${base}${i}`;
  used.set(`${mod}:${fn}`, 1);
  // One settings table for every schedule: the second one adds a field to it.
  const exists = used.has(table) || !!refs.table(table);
  used.set(table, 1);
  const next = c.every ? `now + ${num(c.every)}` : "nextCronMatch(SCHEDULE, now, \"UTC\")!";
  const known = run.ref.includes(":");
  // The arguments but the tenant's key: the literal ones, and a hole that does not compile for the others.
  const comment = (s: string) => `/* ${s.replace(/\*\//g, "")} */`;
  const rest = r.entries(run.args!)?.flatMap(([k, v]) => {
    if (k === out.arg) return [];
    const lit = r.literal(v);
    return [`${key(k)}: ${lit ? JSON.stringify(lit.value) : comment(`write it here, the cron passes ${norm(v.e, 60)}`)}`];
  });
  const args = !rest ? comment(`write them here, the cron passes ${norm(run.args!.e, 60)}`) : rest.length ? `{ ${rest.join(", ")} }` : "{}";
  const schema = [
    exists ? `// one more field: ${field}: v.optional(v.number())` : `${table}: defineTable({ ${field}: v.optional(v.number()) })`,
    `  .index("by_${field}", [${JSON.stringify(field)}])`,
    `  .due(${JSON.stringify(field)}, ${refOf(`${mod}:${fn}`)}, { batch: 1 })${exists ? "" : ","}`,
  ].join("\n");
  const handler = [
    ...(c.every ? [] : ['import { nextCronMatch, parseCron } from "@freecorps/ember-server";']),
    `import { internal } from "${up(mod)}_generated/api";`,
    `import { dueArgs, internalMutation } from "${up(mod)}_generated/server";`,
    "",
    ...(c.every ? [] : [c.schedule ? `const SCHEDULE = parseCron(${JSON.stringify(c.schedule)});` : 'const SCHEDULE = parseCron("write the schedule here"); // throws until then: the one in crons.ts is not a literal', ""]),
    `export const ${fn} = internalMutation({`,
    `  args: dueArgs(${JSON.stringify(table)}),`,
    "  handler: (ctx, { ids, now }) => {",
    "    for (const id of ids) {",
    `      ctx.scheduler.runAfter(0, ${known ? refOf(run.ref) : comment(run.ref)}, ${args}); // its arguments, without the tenant's: the shard is the tenant`,
    `      ctx.db.patch(id, { ${field}: ${next} });`,
    "    }",
    "  },",
    "});",
  ].join("\n");
  return {
    table,
    ...(exists ? {} : { newTable: true }),
    schema,
    handler,
    module: `${mod}.ts`,
    notes: [
      ...skipNotes(run, field),
      out.field
        ? `Set the first \`${field}\` where a row of \`${tenants}\` is created, and once in each existing one: a row without it is never delivered.`
        : `One row per tenant shard: insert it with its first \`${field}\` where a tenant is created, and once in each existing one.`,
      ...(out.field ? [] : [`If the rows of \`${tenants}\` live inside a tenant's shard instead of being the tenants, put \`${field}\` and the index on \`${tenants}\` itself.`]),
    ],
  };
}

/** What becomes of the rows the cron's loop skips in code. */
function skipNotes(run: Run, field: string): string[] {
  let body: ts.Node | undefined;
  for (let c: ts.Node = run.node; c.parent && !body; c = c.parent) if (isFnNode(c) || (ts.isForOfStatement(c.parent) && c.parent.statement === c)) body = c;
  const conditions: ts.Expression[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isIfStatement(n)) conditions.push(n.expression);
    ts.forEachChild(n, visit);
  };
  if (body) visit(body);
  const local = conditions.filter((x) => /hour|zone|tz\b|local/i.test(x.getText()));
  const other = conditions.filter((x) => !local.includes(x));
  return [
    ...(local.length ? [`The cron skips a row by its local time (\`${norm(local[0]!, 60)}\`): that becomes the next time in the row's own time zone, \`nextCronMatch(SCHEDULE, now, <the row's time zone>)\` with the wanted hour in SCHEDULE.`] : []),
    ...(other.length ? [`The cron skips rows in code (\`${norm(other[0]!, 60)}\`): do the same in the handler, or clear \`${field}\` while it holds.`] : []),
  ];
}
