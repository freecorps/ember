// The official components that have a `/convex` entry in Ember (`ember migrate convex`, #239): where a Convex package goes, which of its
// names the entry has, and what a call of one is once queries and mutations are synchronous (`Out<Ctx, T>`: a value where the ctx has a
// `db`, a Promise in an action). All of it by component-entries.ts, which is read from the entries.

import ts from "typescript";
import { keyOf, norm, skipOuter, type Analysis, type Finding, type FnNode, type Klass } from "./analyze.ts";
import { COMPONENT_CALLBACKS } from "./apis.ts";
import { COMPONENT_ENTRIES } from "./component-entries.ts";
import type { ConvexAppConfig, EmberInstall, InstalledComponent } from "./env.ts";

/**
 * What a call of an entry's function returns: a Promise always (`"promise"`), never one (`"value"`), or a value where the ctx has a
 * `db` and a Promise in an action. `ctx`: which argument that ctx is; `writes`: it needs a `runMutation`.
 */
export type EntryCall = "promise" | "value" | { ctx: number; writes: boolean };
/** A name that an entry exports: a type alone, a class by its members, or a value. */
export type EntryName = "type" | EntryCall | { class: Readonly<Record<string, EntryCall>> };
export interface ComponentEntry {
  /** The Ember package. */
  to: string;
  component: { export: string; name: string; functions: Readonly<Record<string, readonly string[]>> };
  /** By the entry's path in the package (`/convex`). */
  paths: Readonly<Record<string, Readonly<Record<string, EntryName>>>>;
}

/** The entry that has a Convex package's names: `@convex-dev/agent/validators` is of `/convex` too. */
export interface EntryModule {
  entry: ComponentEntry;
  /** The Convex package. */
  from: string;
  /** What to import instead. */
  module: string;
  names: Readonly<Record<string, EntryName>>;
  /** Whether it is the package itself: only there is a default export the entry's. */
  isMain: boolean;
}
export function entryOf(module: string): EntryModule | undefined {
  const [, from, rest] = /^(@[^/]+\/[^/]+)(\/.*)?$/.exec(module.replace(/\.js$/, "")) ?? [];
  const entry = from !== undefined && Object.hasOwn(COMPONENT_ENTRIES, from) ? COMPONENT_ENTRIES[from] : undefined;
  if (!entry || /^\/(convex\.config|_generated)(\/|$)/.test(rest ?? "")) return undefined;
  const path = entry.paths[`/convex${rest ?? ""}`] ? `/convex${rest ?? ""}` : "/convex";
  return { entry, from: from!, module: `${entry.to}${path}`, names: entry.paths[path]!, isMain: !rest };
}
/** What an entry has under a name that is imported from a module; undefined: nothing. */
export const nameIn = (of: EntryModule, name: string): EntryName | undefined => (Object.hasOwn(of.names, name) && (name !== "default" || of.isMain) ? of.names[name] : undefined);

/** The entry whose component a `convex.config.ts` installs: `@convex-dev/workpool/convex.config`. */
export function installOf(module: string): ComponentEntry | undefined {
  const [, from] = /^(@[^/]+\/[^/]+)\/convex\.config(\.js)?$/.exec(module) ?? [];
  return from !== undefined && Object.hasOwn(COMPONENT_ENTRIES, from) ? COMPONENT_ENTRIES[from] : undefined;
}

const packageOf = (c: InstalledComponent): string => c.module.replace(/\/convex\.config(\.js)?$/, "");

/** What `ember.config.ts` installs of a `convex.config.ts`, and what is left of its components for a person. */
export function emberInstalls(file: string, config: ConvexAppConfig): { installs: EmberInstall[]; done: Array<{ from: string; line: number }>; left: number; items: Finding[] } {
  const out: ReturnType<typeof emberInstalls> = { installs: [], done: [], left: 0, items: [] };
  for (const c of config.installed) {
    const entry = installOf(c.module);
    if (!entry) continue;
    const item = (message: string) => out.items.push({ file, line: c.line, severity: "manual", code: "convex-config", message });
    const use = `\`.use(${entry.component.export})\`, from ${entry.to}/convex`;
    const why = !c.isPlain ? "is not installed by a statement of its own on `defineApp()`" : c.name === null || !c.options ? "is installed with options that cannot be read in this file" : undefined;
    if (why || c.name === null || !c.options) {
      out.left++;
      item(`${packageOf(c)} ${why}: install it in ember/ember.config.ts with ${use}, under the name that \`components\` has it by`);
      continue;
    }
    if (c.options.length) item(`${packageOf(c)} is installed with ${c.options.map((o) => `\`${o}\``).join(", ")}, which no install of Ember's takes from Convex: see what ${use}, takes (\`{ name?, config?, httpPrefix? }\`)`);
    out.installs.push({ module: `${entry.to}/convex`, export: entry.component.export, name: c.name === entry.component.name ? "" : c.name });
    out.done.push({ from: packageOf(c), line: c.line });
  }
  return out;
}

/** For the report: the packages that are Ember's now, to add, and to read about. */
export function entryFindings(used: ReadonlyMap<string, { file: string; line: number }>): Finding[] {
  return [...used].sort(([a], [b]) => (a < b ? -1 : 1)).map(([from, at]) => {
    const { to } = COMPONENT_ENTRIES[from]!;
    return { ...at, severity: "review", code: "component-entry", message: `${from} is ${to}/convex now: add ${to} to package.json, and read "Coming from Convex" in its README, which says what is not as in Convex (${readmeUrl(to)})` };
  });
}
/**
 * What is said of the uses of a component's classes: a method that the entry has not, and a batch of a workpool that may be undone in part.
 * (Ember's takes 1,000 items a transaction, each undone alone; Convex's splits only past 8 MB.)
 */
export function entryItems(a: Analysis): void {
  const visit = (n: ts.Node): void => {
    ts.forEachChild(n, visit);
    if (ts.isPropertyAccessExpression(n)) {
      const own = a.components.memberOf(n);
      if (own && !own.is) a.find(n.name, "manual", "convex-component", `\`${own.name}\` of ${own.of.from}: ${own.of.module} does not have it. What is not there, and what differs: "Coming from Convex" in the README of ${own.of.entry.to}`);
    }
    if (!ts.isCallExpression(n) || !a.components.turnCtx(n)) return;
    const { name, of } = a.components.called(n)!;
    const isBatch = of.from === "@convex-dev/workpool" && name.endsWith("Batch") && !n.arguments.some((x) => ts.isArrayLiteralExpression(skipOuter(x)) && !(skipOuter(x) as ts.ArrayLiteralExpression).elements.some(ts.isSpreadElement));
    const by = isBatch && a.isInSync(n) ? a.held.swallowed(n) : undefined;
    if (by) a.find(n, "manual", "component-batch", `\`${norm(n, 60)}\`: its failure may be caught at ${a.where(by)}. Of more than 1,000 items, those before the thousand that failed stay in the pool, where Convex undoes them all: let the error end the mutation, or enqueue at most 1,000 at a time`);
  };
  a.eachFile(visit);
}

/** `components.workpool.lib.pause`, of a function that Ember's component has not. */
export function componentCalls(a: Analysis, installs: readonly EmberInstall[]): Finding[] {
  const entries = Object.values(COMPONENT_ENTRIES);
  const byName = new Map(installs.map((i) => [i.name || i.export, entries.find((e) => i.module === `${e.to}/convex`)!]));
  const out: Finding[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n)) {
      const segs: string[] = [];
      let e: ts.Expression = n;
      for (; ts.isPropertyAccessExpression(e); e = e.expression) segs.unshift(e.name.text);
      const from = ts.isIdentifier(e) ? a.importOf(e) : undefined;
      const entry = from?.name === "components" && /(^|\/)_generated\/(api|server)(\.js)?$/.test(from.module) ? byName.get(segs[0]!) : undefined;
      const [, module, fn] = segs;
      const all = module !== undefined ? entry?.component.functions[module] : [];
      if (entry && (!all || (fn !== undefined && !all.includes(fn))))
        out.push({ file: a.name(n.getSourceFile().fileName), line: a.line(n), severity: "manual", code: "convex-component", message: `\`${n.getText()}\`: the component of ${entry.to}/convex has no such function. What is not there, and what differs: "Coming from Convex" in its README` });
    }
    ts.forEachChild(n, visit);
  };
  if (byName.size) a.eachFile((sf) => void (sf.text.includes("components") && visit(sf)));
  return out;
}
const readmeUrl = (to: string): string => `https://github.com/freecorps/ember/tree/main/packages/${to.replace("@freecorps/ember-", "")}#coming-from-convex`;

/** Those whose calls touch their own tables alone. (A migration runs in the call that starts it: a function of the app.) */
const ALONE = new Set(["@convex-dev/agent", "@convex-dev/rate-limiter", "@convex-dev/workpool"]);

interface Called {
  of: EntryModule;
  /** `Workpool.enqueueAction`. */
  name: string;
  /** Undefined: the entry has no such function. */
  is: EntryCall | undefined;
}

export class ComponentCalls {
  private readonly a: Analysis;
  private readonly known = new Map<ts.CallExpression, Called | null>();
  constructor(a: Analysis) {
    this.a = a;
  }
  /** What a call calls of a component: a function it exports, or a method of a `const` that holds a `new` of a class of its. */
  called(e: ts.Expression): Called | undefined {
    const x = skipOuter(e);
    if (!ts.isCallExpression(x)) return undefined;
    let hit = this.known.get(x);
    if (hit === undefined) this.known.set(x, (hit = this.look(skipOuter(x.expression)) ?? null));
    return hit ?? undefined;
  }
  private look(callee: ts.Expression): Called | undefined {
    const own = this.imported(callee);
    if (own) {
      const is = nameIn(own.of, own.name);
      return { of: own.of, name: own.name, is: is === "type" || (typeof is === "object" && "class" in is) ? undefined : is };
    }
    return ts.isPropertyAccessExpression(callee) ? this.memberOf(callee) : undefined;
  }
  /** `pool.enqueueAction`, of a `const` that holds a `new` of a class of a component. */
  memberOf(callee: ts.PropertyAccessExpression): Called | undefined {
    const made = this.madeOf(callee.expression);
    if (!made) return undefined;
    const c = nameIn(made.of, made.name);
    // (Of a class that is not there, its import says so.)
    if (typeof c !== "object" || !("class" in c)) return undefined;
    const name = callee.name.text;
    return { of: made.of, name: `${made.name}.${name}`, is: Object.hasOwn(c.class, name) ? c.class[name] : undefined };
  }
  /** The class of a component that a `const` is a `new` of, also one imported from another file of the app. */
  private madeOf(e: ts.Expression): { of: EntryModule; name: string } | undefined {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) ? this.a.constInit(x) : x;
    const y = init && skipOuter(init);
    return y && ts.isNewExpression(y) ? this.imported(y.expression) : undefined;
  }
  /** A name of a component's package, imported, also through a module of the app that exports it again. */
  imported(e: ts.Expression): { of: EntryModule; name: string } | undefined {
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.a.symbolOf(x)?.declarations?.[0] : undefined;
    const from = d && ts.isImportClause(d) && ts.isStringLiteral(d.parent.moduleSpecifier) && !this.a.moduleOf(d.parent.moduleSpecifier) ? { module: d.parent.moduleSpecifier.text, name: "default" } : this.a.exportOf(x);
    const of = from && entryOf(from.module);
    return of && { of, name: from.name };
  }

  /** The ctx of a call that gives a value where that has a `db`, and a Promise in an action; undefined for any other call. */
  turnCtx(e: ts.Expression): ts.Expression | undefined {
    const c = this.called(e);
    const x = skipOuter(e) as ts.CallExpression;
    const at = typeof c?.is === "object" ? x.arguments[c.is.ctx] : undefined;
    // (A part of a ctx, `{ runMutation }`, has no `db`: a Promise, by the entry's types.)
    return at && !x.arguments.some(ts.isSpreadElement) && this.a.ctxPath(at)?.length === 1 ? at : undefined;
  }
  /** Whether two calls are of one function: in Convex each waits as often as the other before its one call on the ctx. */
  isSame(x: ts.Expression, y: ts.Expression): boolean {
    const [a, b] = [this.called(x), this.called(y)];
    return !!a && !!b && !!this.turnCtx(x) && !!this.turnCtx(y) && a.of.from === b.of.from && a.name === b.name;
  }
  /** What a call of a component reads or writes: its tables, by a name of theirs; `"*"`: anything. */
  touches(e: ts.Expression): { what: string; writes: boolean } | undefined {
    const c = this.called(e);
    if (!c || !this.turnCtx(e) || typeof c.is !== "object") return undefined;
    return { what: ALONE.has(c.of.from) || !c.is.writes ? `_component:${c.of.from}` : "*", writes: c.is.writes };
  }

  /** A function that a component's method is given, to run in a query or a mutation: `defineOnComplete({ handler })`. `fn`: undefined where it is not seen. */
  callback(e: ts.CallExpression): { name: string; kind: "query" | "mutation"; at: ts.Expression; fn: FnNode | undefined } | undefined {
    const c = this.called(e);
    const [method] = c?.name.split(".").slice(1) ?? [];
    const spec = c && COMPONENT_CALLBACKS.find((x) => x.module === c.of.from && x.call === method);
    if (!spec?.ctx) return undefined;
    const [member, kind] = spec.ctx;
    const given = e.arguments[spec.argument];
    if (!given) return undefined;
    const o = skipOuter(given);
    if (!ts.isObjectLiteralExpression(o)) return { name: member, kind, at: given, fn: undefined };
    const p = o.properties.find((y) => keyOf(y.name) === member);
    if (!p) {
      const spread = o.properties.find(ts.isSpreadAssignment);
      return spread && { name: member, kind, at: spread.expression, fn: undefined };
    }
    if (ts.isMethodDeclaration(p)) return { name: member, kind, at: given, fn: p };
    const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
    // (`key: "all"`: a text.)
    if (!value || ts.isStringLiteralLike(skipOuter(value))) return undefined;
    return { name: member, kind, at: value, fn: this.a.functionOf(value) };
  }

  classify(e: ts.CallExpression): Klass | undefined {
    const c = this.called(e);
    if (!c) return undefined;
    const what = `\`${norm(e, 60)}\``;
    if (!c.is) return { k: "unknown", why: `${what}: ${c.of.module} has no \`${c.name}\``, root: { kind: "unknown-type", at: e } };
    if (c.is === "promise") return { k: "promise", why: `${what} (\`${c.name}\` of ${c.of.module} is for an action)`, io: true, root: { kind: "promise-type", at: e } };
    if (c.is === "value") return this.a.checker.getTypeAtLocation(e).flags & ts.TypeFlags.Any ? { k: "value" } : undefined;
    if (this.turnCtx(e)) return { k: "sync" };
    return { k: "promise", why: `${what}, which is not given a whole \`ctx\`: \`${c.name}\` of ${c.of.module} gives its value only where the ctx has a \`db\``, root: { kind: "promise-type", at: e } };
  }
}
