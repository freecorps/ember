// The official components that have a `/convex` entry in Ember (`ember migrate convex`, #239): where a Convex package goes, which of its
// names the entry has, and what a call of one is once queries and mutations are synchronous (`Out<Ctx, T>`: a value where the ctx has a
// `db`, a Promise in an action). All of it by component-entries.ts, which is read from the entries.

import ts from "typescript";
import { keyOf, lastOf, norm, outerOf, skipOuter, type Analysis, type Finding, type FnNode, type Klass } from "./analyze.ts";
import { COMPONENT_CALLBACKS } from "./apis.ts";
import { COMPONENT_ENTRIES } from "./component-entries.ts";
import { ComponentOptions, readme } from "./component-options.ts";
import type { ConvexAppConfig, EmberInstall, InstalledComponent } from "./env.ts";

/**
 * What a call of an entry's function returns: a Promise always (`"promise"`), never one (`"value"`), or a value where the ctx has a
 * `db` and a Promise in an action. `ctx`: which argument that ctx is; `writes`: it needs a `runMutation`.
 */
export type EntryCall = "promise" | "value" | { ctx: number; writes: boolean };
/** A name that an entry exports: a type alone, a class by its members, or a value. */
export type EntryName = "type" | EntryCall | { class: Readonly<Record<string, EntryCall>> };
/**
 * What an option may be: `1`: anything its type allows; a list: one of these values; an object: its options, by their names, or
 * under `"*"` those of each element of a list, or of each value of a record.
 */
export type OptionShape = 1 | ReadonlyArray<string | number | boolean> | { readonly [name: string]: OptionShape };
export interface ComponentEntry {
  /** The Ember package. */
  to: string;
  /** What a function, a method (`Workpool.enqueueAction`) or a constructor (`Workpool`) takes, by argument; undefined: no options. */
  options: Readonly<Record<string, ReadonlyArray<OptionShape | undefined>>>;
  /** Its functions that have Convex's arguments and result, by module: the fields each takes. */
  component: { export: string; name: string; functions: Readonly<Record<string, Readonly<Record<string, OptionShape>>>> };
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
/** What is said of the uses of a component's classes and functions, wherever they are: queries, mutations and actions. */
export function entryItems(a: Analysis): void {
  const options = new ComponentOptions(a);
  const callbacks = COMPONENT_CALLBACKS.filter((c) => c.ctx && a.components.used(c.module));
  /** A method that takes a function of a query or a mutation, on what is not followed: that function stays as it is. */
  const unfollowed = (n: ts.PropertyAccessExpression | ts.ElementAccessExpression): void => {
    const name = memberName(n);
    if (name === undefined && a.components.madeOf(n.expression)) return a.find(n, "manual", "unread-handler", `\`${norm(n, 60)}\`: which method of the component it is is not read here. Write its name out`);
    const spec = callbacks.find((c) => c.call === name);
    if (!spec) return;
    const call = outerOf(n).parent;
    if (!ts.isCallExpression(call) || skipOuter(call.expression) !== n) return a.find(n, "manual", "unread-handler", unseen(n, spec.ctx!));
    if (a.components.called(call)) return;
    const given = call.arguments[spec.argument];
    const o = given && skipOuter(given);
    // (Another `define`: of a text, or of an object that has no such member.)
    if (!o || ts.isLiteralExpression(o)) return;
    if (ts.isObjectLiteralExpression(o) && o.properties.every((p) => ![spec.ctx![0], undefined].includes(keyOf(p.name)))) return;
    a.find(given, "manual", "unread-handler", unseen(call, spec.ctx!));
  };
  const unseen = (n: ts.Node, [member, kind]: readonly [string, "query" | "mutation"]) => `\`${norm(n, 60)}\`: what it is a method of was not followed to a \`const\` with a \`new\` of the component's class, so its \`${member}\` stays as it is. Ember's component runs it in a ${kind}, which is synchronous (PLAN D6): call the method on that \`const\`, or take \`async\` and \`await\` out of it by hand`;
  const visit = (n: ts.Node): void => {
    ts.forEachChild(n, visit);
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
      const own = a.components.memberOf(n);
      if (own && !own.is) a.find(ts.isPropertyAccessExpression(n) ? n.name : n, "manual", "convex-component", `\`${own.name}\` of ${own.of.from}: ${own.of.module} does not have it. ${readme(own.of)}`);
      else unfollowed(n);
    }
    // (`const { define } = migrations`)
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const name = keyOf(n.propertyName ?? (ts.isIdentifier(n.name) ? n.name : undefined));
      const spec = callbacks.find((c) => c.call === name);
      if (spec) a.find(n, "manual", "unread-handler", unseen(n, spec.ctx!));
    }
    if (ts.isNewExpression(n) || ts.isCallExpression(n)) options.look(n);
    const module = loadedAt(n);
    if (module?.startsWith("@convex-dev/") && !/^@convex-dev\/(better-auth|auth)(\/|$)/.test(module)) {
      const of = entryOf(module);
      a.find(n, "manual", "convex-component", `\`${norm(n, 60)}\` still loads Convex's: ${of ? `import what it needs of it at the top of the file, from ${of.module}. ${readme(of)}` : "no automatic port"}`);
    }
  };
  a.eachFile(visit);
}
/** The module of `import("…")`, of a value or of a type, or of `require("…")`. */
function loadedAt(n: ts.Node): string | undefined {
  if (ts.isImportTypeNode(n)) return ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal) ? n.argument.literal.text : undefined;
  if (!ts.isCallExpression(n) || !(n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) return undefined;
  const [module] = n.arguments;
  return module && ts.isStringLiteralLike(module) ? module.text : undefined;
}

/**
 * What is said of the uses of `components.<name>`: a function that has Convex's arguments and result, given to `ctx.runQuery` and the like
 * by its whole path, and the component itself given to the entry's own classes and functions. Anything else is an item.
 */
export function componentCalls(a: Analysis, installs: readonly EmberInstall[]): void {
  const entries = Object.entries(COMPONENT_ENTRIES);
  const byName = new Map(installs.map((i) => [i.name || i.export, entries.find(([, e]) => i.module === `${e.to}/convex`)!]));
  if (!byName.size) return;
  const options = new ComponentOptions(a);
  const lost = (at: ts.Node, what = "what is read of it is not followed"): void => a.find(at, "manual", "convex-component", `\`${norm(at, 60)}\`: ${what}, and Ember's components do not have all the functions of Convex's. Write the whole path of the function where it is called, \`ctx.runQuery(components.<name>.<module>.<function>, args)\``);
  const use = (id: ts.Expression): void => {
    const segs: string[] = [];
    let e: ts.Expression = id;
    for (; ts.isPropertyAccessExpression(e.parent) && e.parent.expression === e; e = e.parent) segs.push(e.parent.name.text);
    const [name, module, fn, ...more] = segs;
    if (name === undefined) {
      const on = outerOf(id).parent;
      if (ts.isVariableDeclaration(on) && ts.isObjectBindingPattern(on.name)) {
        for (const x of on.name.elements) {
          const key = keyOf(x.propertyName ?? x.name);
          if (x.dotDotDotToken || key === undefined || byName.has(key)) lost(x);
        }
        return;
      }
      if (ts.isElementAccessExpression(on) && ts.isStringLiteralLike(on.argumentExpression) && !byName.has(on.argumentExpression.text)) return;
      return lost(ts.isExpression(on) && !ts.isCallExpression(on) ? on : id);
    }
    const of = byName.get(name);
    if (!of) return;
    const [from, entry] = of;
    const at = outerOf(e);
    if (module === undefined) {
      const p = at.parent;
      // (To a name that the entry has not: that has its own item.)
      const isTaken = (ts.isNewExpression(p) || ts.isCallExpression(p)) && !!p.arguments?.includes(at as ts.Expression) && (!!a.components.imported(p.expression) || (ts.isNewExpression(p) ? !!a.components.classOf(p.expression) : p.expression.kind === ts.SyntaxKind.SuperKeyword || !!a.components.called(p)));
      return isTaken ? undefined : lost(ts.isExpression(p) && !ts.isCallExpression(p) && !ts.isNewExpression(p) ? p : e, "what it is given to is not of Ember's entry");
    }
    const shape = fn !== undefined && !more.length ? entry.component.functions[module]?.[fn] : undefined;
    const main = entryOf(from)!;
    if (shape === undefined) return a.find(e, "manual", "convex-component", `\`${e.getText()}\`: the component of ${main.module} has no such function, or one with other arguments or another result. ${readme(main)}`);
    if (!options.ofFunction(at as ts.Expression, main, `components.${segs.join(".")}`, shape)) lost(e, "what calls it is not followed");
  };
  const isIt = (of: { module: string; name: string } | undefined): boolean => of?.name === "components" && /(^|\/)_generated\/(api|server)(\.js)?$/.test(of.module);
  a.eachFile((sf) => {
    // (Under any name, also through modules of the app that export it again, or as a member of a whole module.)
    const names = new Map<string, "itself" | "module">();
    for (const d of sf.statements) {
      const c = ts.isImportDeclaration(d) && ts.isStringLiteral(d.moduleSpecifier) && !d.importClause?.isTypeOnly ? d.importClause : undefined;
      if (!c) continue;
      const from = (c.parent as ts.ImportDeclaration).moduleSpecifier;
      if (c.name && isIt(a.moduleOf(from) && a.originOf(from, "default"))) names.set(c.name.text, "itself");
      const b = c.namedBindings;
      if (b && ts.isNamespaceImport(b)) {
        if (isIt(a.originOf(from, "components"))) names.set(b.name.text, "module");
      } else for (const x of b?.elements ?? []) if (!x.isTypeOnly && isIt(a.originOf(from, (x.propertyName ?? x.name).text))) names.set(x.name.text, "itself");
    }
    /** What a name is here, unless it is one of an inner scope. */
    const isOf = (n: ts.Identifier): "itself" | "module" | undefined => {
      const d = names.has(n.text) ? a.symbolOf(n)?.declarations?.[0] : undefined;
      return d && (ts.isImportSpecifier(d) || ts.isNamespaceImport(d) || ts.isImportClause(d)) ? names.get(n.text) : undefined;
    };
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n) || ts.isTypeNode(n)) return;
      // (`export { components }`: a name that this module gives on. `export * as all`, and one of two `export *`, are not followed.)
      if (ts.isExportDeclaration(n)) {
        const c = n.exportClause;
        if (n.isTypeOnly) return;
        if (n.moduleSpecifier) {
          const isWhole = c ? ts.isNamespaceExport(c) : sf.statements.filter((x) => ts.isExportDeclaration(x) && !x.exportClause).length > 1;
          if (isWhole && isIt(a.originOf(n.moduleSpecifier, "components"))) lost(n);
        } else if (c && ts.isNamedExports(c)) for (const x of c.elements) if (!x.isTypeOnly && names.has((x.propertyName ?? x.name).text)) lost(x);
        return;
      }
      const loaded = loadedAt(n);
      if (loaded !== undefined && ts.isCallExpression(n) && sf.text.includes("components") && isIt(a.originOf(n.arguments[0]!, "components"))) lost(n);
      const isMember = ts.isIdentifier(n) && ((ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) || (ts.isPropertyAssignment(n.parent) && n.parent.name === n));
      const what = ts.isIdentifier(n) && !isMember ? isOf(n) : undefined;
      if (what === "itself") use(n as ts.Identifier);
      if (what === "module") {
        const p = n.parent;
        if (!ts.isPropertyAccessExpression(p)) lost(ts.isExpression(p) && !ts.isCallExpression(p) ? p : n);
        else if (isIt(a.exportOf(p))) use(p);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  });
}
/** `x` of `on.x` and `on["x"]`; undefined for one that is worked out. */
export const memberName = (n: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined => (ts.isPropertyAccessExpression(n) ? n.name.text : ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined);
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
  private modules: Map<string, EntryModule> | undefined;
  constructor(a: Analysis) {
    this.a = a;
  }
  /** The entry of a Convex package that the app imports. */
  used(from: string): EntryModule | undefined {
    if (!this.modules) {
      const all = (this.modules = new Map<string, EntryModule>());
      this.a.eachFile((sf) => {
        for (const d of sf.statements) {
          const of = (ts.isImportDeclaration(d) || ts.isExportDeclaration(d)) && d.moduleSpecifier && ts.isStringLiteral(d.moduleSpecifier) ? entryOf(d.moduleSpecifier.text) : undefined;
          if (of) all.set(of.from, entryOf(of.from)!);
        }
      });
    }
    return this.modules.get(from);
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
    return ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? this.memberOf(callee) : undefined;
  }
  /** `pool.enqueueAction` or `pool["enqueueAction"]`, of a `const` that holds a `new` of a class of a component. */
  memberOf(callee: ts.PropertyAccessExpression | ts.ElementAccessExpression): Called | undefined {
    const name = memberName(callee);
    if (name === undefined) return undefined;
    const made = this.madeOf(callee.expression);
    if (!made) return undefined;
    const c = nameIn(made.of, made.name);
    // (Of a class that is not there, its import says so.)
    if (typeof c !== "object" || !("class" in c)) return undefined;
    return { of: made.of, name: `${made.name}.${name}`, is: Object.hasOwn(c.class, name) ? c.class[name] : undefined };
  }
  /** The class of a component that a `const` is a `new` of, also one imported from another file of the app, or that has a second name. */
  madeOf(e: ts.Expression): { of: EntryModule; name: string } | undefined {
    let x = skipOuter(e);
    for (let i = 0; i < 8 && ts.isIdentifier(x); i++) {
      const init = this.a.constInit(x);
      if (!init) return undefined;
      x = skipOuter(init);
    }
    return ts.isNewExpression(x) ? this.imported(x.expression) : undefined;
  }
  /** The class of a component that an expression names, or that a class of the app extends without a constructor of its own. */
  classOf(e: ts.Expression | undefined, depth = 0): { of: EntryModule; name: string } | undefined {
    if (!e || depth > 8) return undefined;
    const own = this.imported(e);
    const c = own && nameIn(own.of, own.name);
    if (own) return typeof c === "object" && "class" in c ? own : undefined;
    const x = skipOuter(e);
    const d = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
    if (d && ts.isClassDeclaration(d)) return d.members.some(ts.isConstructorDeclaration) ? undefined : this.classOf(d.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression, depth + 1);
    return ts.isIdentifier(x) ? this.classOf(this.a.constInit(x), depth + 1) : undefined;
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
  /** Whether two calls are of one function, and each waits as often in Convex as the other before its one call on the ctx. */
  isSame(x: ts.Expression, y: ts.Expression): boolean {
    const [a, b] = [this.called(x), this.called(y)];
    if (!a || !b || !this.turnCtx(x) || !this.turnCtx(y) || a.of.from !== b.of.from || a.name !== b.name) return false;
    if (a.of.from !== "@convex-dev/workpool" || !/(^|\.)enqueue/.test(a.name)) return true;
    const waits = this.waitsOf(skipOuter(x) as ts.CallExpression, a.name);
    return waits !== undefined && waits === this.waitsOf(skipOuter(y) as ts.CallExpression, a.name);
  }
  /**
   * How often an `enqueue…` waits before it enqueues: once for the handle of a function (none for a text that is one already), and once
   * more for that of its `onComplete`. Undefined: that is not read here.
   */
  private waitsOf(x: ts.CallExpression, name: string): number | undefined {
    const [fn, o] = name.includes(".") ? [x.arguments[1], x.arguments[3]] : [x.arguments[3], x.arguments[5]];
    if (!fn || !this.isReference(fn)) return undefined;
    const init = o && ts.isIdentifier(skipOuter(o)) ? this.a.constInit(skipOuter(o) as ts.Identifier) : undefined;
    const options = o && skipOuter(init ?? o);
    if (!options) return 1;
    if (!ts.isObjectLiteralExpression(options) || options.properties.some((p) => keyOf(p.name) === undefined)) return undefined;
    const p = lastOf(options, "onComplete");
    const value = p && ts.isPropertyAssignment(p) ? skipOuter(p.initializer) : undefined;
    if (!p || (value && (value.kind === ts.SyntaxKind.NullKeyword || value.getText() === "undefined"))) return 1;
    return value && this.isReference(value) ? 2 : undefined;
  }
  /** `internal.loans.remind` */
  private isReference(e: ts.Expression): boolean {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x)) x = skipOuter(x.expression);
    const from = ts.isIdentifier(x) && x !== skipOuter(e) ? this.a.importOf(x) : undefined;
    return !!from && ["api", "internal"].includes(from.name) && /(^|\/)_generated\/(api|server)(\.js)?$/.test(from.module);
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
    // (The last one that may have it: a spread, or a key that is worked out, may be it too.)
    const p = [...o.properties].reverse().find((y) => [member, undefined].includes(keyOf(y.name)));
    if (!p) return undefined;
    if (keyOf(p.name) === undefined || ts.isAccessor(p)) return { name: member, kind, at: ts.isSpreadAssignment(p) ? p.expression : given, fn: undefined };
    if (ts.isMethodDeclaration(p)) return { name: member, kind, at: given, fn: p };
    const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
    // (`key: "all"`: a text.)
    if (!value || ts.isStringLiteralLike(skipOuter(value))) return undefined;
    const fn = this.a.functionOf(value);
    // (A method of a class stays as it is, and so does what calls it.)
    return { name: member, kind, at: value, fn: fn && ts.isClassLike(fn.parent) ? undefined : fn };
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
