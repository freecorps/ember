// What a mutation does with its `ctx`, followed from its handler into the functions of the app it is handed to
// (`ember migrate convex`).
//
// The writes that fired no trigger in Convex. There a trigger of convex-helpers runs for what is
// written through `triggers.wrapDB(ctx).db`; in Ember it runs for every write to its table. So: which of them write to a table
// with a trigger, or to one that is not known, through a `db` that is not wrapped.
//
// And the reads of what a builder kept for its triggers (states.ts). There only the functions built with it have
// `ctx.touched`, and code may ask (`ctx.touched?.add(id)`); in Ember every mutation has the state.

import ts from "typescript";
import { isFnNode, paramsOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { appStates, keepsOf, runsWith } from "./builders.ts";
import { readsOfState } from "./states.ts";
import { CUSTOM_BUILDERS, type BuilderKind } from "./apis.ts";
import { componentRuns } from "./callers.ts";

/** What a name holds: a `ctx` or a `db`, wrapped or not, an object with such in it, or a function. */
type Held = { is: "ctx" | "db"; fires: boolean; keeps?: ReadonlySet<string> } | { is: "object"; has: Map<string, Held> } | { is: "fn"; fn: FnNode };
type Names = Map<ts.Symbol, Held>;
/** The arguments before the document of each write, when the table is named. */
const WRITES: Record<string, number> = { insert: 2, patch: 3, replace: 3, delete: 2 };

const keyText = (h: Held | undefined): string => (!h ? "" : h.is === "fn" ? `f${h.fn.getSourceFile().fileName}:${h.fn.pos}` : h.is === "object" ? `{${[...h.has].map(([k, x]) => `${k}:${keyText(x)}`).join()}}` : `${h.is}${h.fires}${h.keeps ? [...h.keeps].join("+") : ""}`);

/** What is asked of the ways a `ctx` goes. `name`: the registered function it is of, `lend (loans.ts:12)`. */
interface Watch {
  /** The functions followed. `host`: a trigger, a builder's own function and what flushes a state. */
  from: ReadonlySet<BuilderKind | "host">;
  /** A write through a `db` that fires no triggers. */
  write?(name: string, call: ts.CallExpression, method: string): void;
  /** Such a `ctx` goes to a function of the app that is not told. */
  lost?(name: string): void;
  /** A migration returns what is patched into a row of `table`. */
  patches?(name: string, table: string): void;
  /** `ctx.<key>`; `keeps`: what the builders of the function keep. `isRun`: it is not one that refuses every call. */
  read?(name: string, n: ts.PropertyAccessExpression, keeps: ReadonlySet<string>, isRun: boolean): void;
}

/** The functions that may write to one of `tables` with no trigger fired in Convex. */
export function unwrappedWrites(a: Analysis, tables: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  follow(a, {
    from: new Set(["mutation"]),
    write: (name, call, method) => void (mayBeOf(a, call, method, tables) && out.add(name)),
    lost: (name) => void out.add(name),
    // (What a migration returns is patched into the row.)
    patches: (name, table) => void (tables.has(table) && out.add(name)),
  });
  return [...out];
}

const none: ReadonlySet<string> = new Set();
/** Follows the `ctx` of each function of the app that `on` asks about. */
function follow(a: Analysis, watch: Watch): void {
  /** The one whose handler is followed. */
  let name = "";
  let isRun = true;
  /** In a builder's own function: what it keeps, there from the object that has the rest of `ctx`. */
  let adds: ReadonlySet<string> | undefined;
  let seen = new Set<string>();

  const symbolOf = (n: ts.Node) => a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? n.parent : n);
  const bind = (at: ts.BindingName, h: Held | undefined, names: Names): void => {
    if (!h) return;
    if (ts.isIdentifier(at)) {
      const s = a.symbolOf(at);
      if (s) names.set(s, h);
    } else if (ts.isObjectBindingPattern(at)) {
      for (const x of at.elements) {
        const key = x.propertyName ?? x.name;
        if (x.dotDotDotToken) bind(x.name, h, names);
        else if (ts.isIdentifier(key) || ts.isStringLiteral(key)) bind(x.name, member(h, key.text), names);
      }
    }
  };
  const member = (h: Held | undefined, key: string): Held | undefined => (h?.is === "ctx" ? (key === "db" ? { is: "db", fires: h.fires } : key === "innerDb" ? { is: "db", fires: false } : undefined) : h?.is === "object" ? h.has.get(key) : undefined);
  const held = (e: ts.Expression, names: Names): Held | undefined => {
    const x = skipOuter(e);
    if (isFnNode(x)) return { is: "fn", fn: x };
    if (ts.isIdentifier(x)) {
      const s = symbolOf(x);
      const f = s && names.get(s);
      const fn = f ? undefined : a.functionOf(x);
      return f || (fn && { is: "fn", fn });
    }
    if (ts.isAwaitExpression(x)) return held(x.expression, names);
    if (ts.isPropertyAccessExpression(x)) return member(held(x.expression, names), x.name.text);
    if (ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression)) return member(held(x.expression, names), x.argumentExpression.text);
    if (ts.isCallExpression(x)) {
      const h = a.isWrapDB(x) && x.arguments[0] ? held(x.arguments[0], names) : undefined;
      return a.isWrapDB(x) ? { ...(h?.is === "ctx" ? h : { is: "ctx" }), fires: true } : undefined;
    }
    if (ts.isConditionalExpression(x) || (ts.isBinaryExpression(x) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(x.operatorToken.kind))) {
      const both = ts.isConditionalExpression(x) ? [held(x.whenTrue, names), held(x.whenFalse, names)] : [held(x.left, names), held(x.right, names)];
      return both.find((h) => h && "fires" in h && !h.fires) ?? both.find((h) => h);
    }
    if (!ts.isObjectLiteralExpression(x)) return undefined;
    // `{ ...ctx, reader }` is a `ctx` too, with the `db` that comes last.
    let ctx: Extract<Held, { is: "ctx" | "db" }> | undefined;
    const has = new Map<string, Held>();
    for (const p of x.properties) {
      const h = ts.isSpreadAssignment(p) ? held(p.expression, names) : ts.isPropertyAssignment(p) ? held(p.initializer, names) : ts.isShorthandPropertyAssignment(p) ? held(p.name, names) : undefined;
      if (ts.isSpreadAssignment(p)) {
        if (h?.is === "ctx") ctx = h;
        if (h?.is === "object") for (const [k, y] of h.has) has.set(k, y);
      } else if (h && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
        has.set(p.name.text, h);
        if (ctx && p.name.text === "db" && h.is === "db") ctx = { ...ctx, fires: h.fires };
      }
    }
    if (ctx?.is === "ctx" && adds) return { ...ctx, keeps: new Set([...(ctx.keeps ?? none), ...adds]) };
    return ctx ?? (has.size ? { is: "object", has } : undefined);
  };
  const isOpen = (h: Held | undefined): boolean => !!h && (h.is === "object" ? [...h.has.values()].some(isOpen) : h.is !== "fn" && !h.fires);

  const call = (n: ts.CallExpression, names: Names): void => {
    const callee = skipOuter(n.expression);
    const on = ts.isPropertyAccessExpression(callee) ? held(callee.expression, names) : undefined;
    if (on?.is === "db" && ts.isPropertyAccessExpression(callee)) {
      if (!on.fires && Object.hasOwn(WRITES, callee.name.text)) watch.write?.(name, n, callee.name.text);
      return;
    }
    const given = n.arguments.map((x) => (ts.isSpreadElement(x) ? undefined : held(x, names)));
    if (!given.some((h) => h && h.is !== "fn") || a.isWrapDB(n)) return;
    const f = held(callee, names);
    const own = f?.is === "fn" ? f.fn : a.functionOf(callee);
    const to = own ? [own] : a.callers.records.calledAt(callee);
    if (to) return to.forEach((fn) => walk(fn, given, names));
    // (One of the app that is not told: it may write. A library knows none of the app's tables.)
    const d = ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee) ? a.declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee) : undefined;
    if (d && a.inProject(d) && given.some(isOpen)) watch.lost?.(name);
  };
  const walk = (fn: FnNode, given: ReadonlyArray<Held | undefined>, around: Names): void => {
    const key = `${fn.getSourceFile().fileName}:${fn.pos}|${given.map(keyText).join()}`;
    if (seen.has(key) || !fn.body) return;
    seen.add(key);
    const names: Names = new Map(around);
    paramsOf(fn).forEach((p, i) => bind(p.name, p.dotDotDotToken ? undefined : given[i], names));
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
      if (ts.isVariableDeclaration(n) && n.initializer) bind(n.name, held(n.initializer, names), names);
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) bind(n.left, held(n.right, names), names);
      if (ts.isCallExpression(n)) call(n, names);
      if (watch.read && ts.isPropertyAccessExpression(n)) {
        const h = held(n.expression, names);
        if (h?.is === "ctx") watch.read(name, n, h.keeps ?? none, isRun);
      }
      ts.forEachChild(n, visit);
    };
    visit(fn.body);
  };
  const start = (fn: FnNode, at: ts.Node, fires: boolean, keeps = none, i = 0) => {
    name = `\`${a.nameOf(at)}\` (${a.where(at)})`;
    seen = new Set();
    walk(fn, [...new Array<undefined>(i), { is: "ctx", fires, keeps }], new Map());
  };

  // (What this follows is not what decides who calls a function.)
  const before = a.followed;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const kind = a.builderKind(n.expression);
      const h = kind && watch.from.has(kind) ? a.handlerOf(n) : undefined;
      if (h && kind !== "mutation") start(h, n, false);
      else if (h) {
        const { refuses, fires } = runsWith(a, n.expression);
        isRun = !refuses;
        if (isRun || watch.read) start(h, n, fires, watch.read ? keepsOf(a, n.expression) : none);
        isRun = true;
      } else if (!kind && watch.from.has("mutation")) component(n);
      const base = watch.from.has("host") && CUSTOM_BUILDERS.has(a.importOf(n.expression)?.name ?? "") ? n.arguments[0] : undefined;
      const own = base && n.arguments[1] && a.middlewareOf(n.arguments[1]);
      if (own) {
        adds = keepsOf(a, n);
        start(own, n, false, keepsOf(a, base));
        adds = undefined;
      }
    }
    ts.forEachChild(n, visit);
  };
  /** `migrations.define({ table: "books", migrateOne })`: a component runs it in a mutation of its own. */
  const component = (n: ts.CallExpression): void => {
    const find = (e: ts.Expression, i: number, path: readonly string[], o?: ts.ObjectLiteralExpression): void => {
      const x = skipOuter(e);
      if (ts.isObjectLiteralExpression(x)) {
        for (const p of x.properties) {
          const key = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
          const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
          if (key !== undefined && value) find(value, i, [...path, key], x);
          else if (key !== undefined && ts.isMethodDeclaration(p) && componentRuns(a, n, i, [...path, key], (y) => a.builderKind(y))) start(p, n, false);
        }
        return;
      }
      const fn = a.functionOf(x);
      if (!fn || !componentRuns(a, n, i, path, (y) => a.builderKind(y))) return;
      start(fn, n, false);
      // (What it returns is patched into the row.)
      const table = path[0] === "migrateOne" ? o?.properties.find((p) => p.name?.getText() === "table") : undefined;
      const of = table && ts.isPropertyAssignment(table) ? skipOuter(table.initializer) : undefined;
      if (of && ts.isStringLiteralLike(of) && a.returnsOf(fn).some((r) => r)) watch.patches?.(name, of.text);
    };
    n.arguments.forEach((x, i) => void (ts.isSpreadElement(x) || find(x, i, [])));
  };
  for (const sf of a.program.getSourceFiles()) if (a.files.has(sf.fileName)) visit(sf);
  if (watch.from.has("host")) {
    const { states, flushes } = appStates(a);
    const every = new Set(states.map((s) => s.key));
    for (const r of a.triggerRegistrations) if (r.fn) start(r.fn, r.call, true, every);
    for (const f of flushes) start(f.fn, f.fn, true, every, f.at);
  }
  a.followed = before;
}

const reached = new WeakMap<Analysis, Map<ts.Node, string>>();
/** Every `ctx.<name>` that a query or an action comes to, and one that does. */
export function readsOutside(a: Analysis): ReadonlyMap<ts.Node, string> {
  let out = reached.get(a);
  if (out) return out;
  const all = new Map<ts.Node, string>();
  reached.set(a, (out = all));
  follow(a, { from: new Set(["query", "action"]), read: (name, n) => void (all.has(n) || all.set(n, name)) });
  return out;
}

/** The items about what a builder kept, one for each: the functions that come to a read of it, and are built without it. */
export function stateReadsItems(a: Analysis): void {
  const { states } = appStates(a);
  if (!states.length) return;
  const by = new Map(states.map((s) => [s.key, new Set<string>()]));
  const told = new Set<ts.Node>();
  follow(a, {
    from: new Set(["mutation", "host"]),
    read: (name, n, keeps, isRun) => {
      told.add(n);
      if (isRun && !keeps.has(n.name.text)) by.get(n.name.text)?.add(name);
    },
  });
  for (const s of states) {
    const without = [...by.get(s.key)!];
    const { reads } = readsOfState(a, s.key);
    for (const r of reads) if (!told.has(r)) without.push(`what calls ${a.where(r)}, which is not seen`);
    if (!without.length) continue;
    a.find(reads.find((r) => !told.has(r)) ?? s.at, "manual", "txn-state", `\`ctx.${s.key}\` was there only in what is built with the builder that made it, and \`ctx.txn.get(${s.name})\` is there in every mutation. So where the code does without it (\`?.\`, \`if (ctx.${s.key})\`, a parameter that may be missing), it now has it, and ${s.flush ? "what it puts there is flushed" : "keeps what it puts there"}: ${list(without)}. Decide what these do`);
  }
}
const list = (xs: readonly string[]) => `${xs.slice(0, 40).join(", ")}${xs.length > 40 ? `, and ${xs.length - 40} more` : ""}`;

/** Whether a write may be to one of `tables`: by the name written there, or by the type of the id. */
function mayBeOf(a: Analysis, call: ts.CallExpression, method: string, tables: ReadonlySet<string>): boolean {
  const first = call.arguments[0] && skipOuter(call.arguments[0]);
  if (!first) return true;
  if (method === "insert" || call.arguments.length === WRITES[method]) {
    if (ts.isStringLiteralLike(first)) return tables.has(first.text);
    const t = a.checker.getTypeAtLocation(first);
    const all = t.isUnion() ? t.types : [t];
    return !all.every((x) => x.isStringLiteral()) || all.some((x) => tables.has((x as ts.StringLiteralType).value));
  }
  const t = a.checker.getTypeAtLocation(first);
  return (t.isUnion() ? t.types : [t]).some((x) => {
    if (x.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) return false;
    const of = x.getProperty("__tableName");
    const named = of && a.checker.getTypeOfSymbolAtLocation(of, first);
    const all = !named ? [] : named.isUnion() ? named.types : [named];
    return !all.length || all.some((y) => !y.isStringLiteral() || tables.has(y.value));
  });
}

/** The item about triggers, one for the app: what else fires them in Ember. */
export function triggersItem(a: Analysis): void {
  const all = a.triggerRegistrations;
  const at = all[0]?.registry.valueDeclaration ?? all[0]?.call;
  if (!at) return;
  const tables = new Map<string, Set<ts.Symbol>>();
  for (const r of all) tables.set(r.table, (tables.get(r.table) ?? new Set()).add(r.registry));
  const writes = unwrappedWrites(a, new Set(tables.keys()));
  const twice = [...tables].filter(([, by]) => by.size > 1).map(([t]) => `\`${t}\``);
  const parts = ["`triggers.wrapDB(ctx)` became `ctx`: Ember fires triggers on the writes of every mutation, also of those built without it, and not on a write that changes nothing (`ctx.db.patch(id, {})`). Check that no trigger is there to refuse one of these"];
  if (writes.length) parts.push(`${writes.length === 1 ? "This function writes" : `These ${writes.length} functions write`}, or may write, to a table with a trigger (${[...tables.keys()].map((t) => `\`${t}\``).join(", ")}) without \`wrapDB\`. In Convex that ran no trigger, and in Ember it does: ${list(writes)}. Decide whether the trigger may run there`);
  if (twice.length) parts.push(`${twice.join(", ")}: more than one \`Triggers\` has a trigger on it. In Convex a write runs those of the one it is wrapped with, and in Ember all of them`);
  a.find(at, writes.length || twice.length ? "manual" : "review", "trigger-builder", parts.join(". "));
}
