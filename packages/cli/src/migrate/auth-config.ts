// `ember/auth.config.ts` from a Convex app's Better Auth options (#238 item 1, docs/migrate-from-convex.md "Better
// Auth"). The options object is the one holding `database: authComponent.adapter(ctx)`, usually returned by
// `createAuthOptions(ctx)`. Its text is kept, with the constants and imports it needs; what only Convex had goes
// (`database`, `baseURL`, `secret`, the `convex()` and `crossDomain()` plugins), and `process.env.X` becomes the `env` of
// `defineAuth((env) => ...)`. Better Auth runs in the Auth Durable Object, where there is no Convex ctx.
//
// What cannot be carried over never just goes: an option may be the one that keeps strangers out (`disableSignUp`, a hook
// that refuses). It becomes `todo("...")` of @freecorps/ember-auth: inside the function for a callback, which throws when
// Better Auth calls it; in its place for any other option, which throws as soon as a Worker loads the file. `ember
// codegen` warns about the second kind and goes on, `ember deploy` refuses both. Each is a manual item of the report.

import { posix } from "node:path";
import ts from "typescript";
import type { AuthTodoAdds } from "@freecorps/ember-auth";
import { isFnNode, isTypeOnly, keyOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";
import { envWrites, loadedBy, outer, quiet, type OptionsPath, type Problem, sharedPackage, writeOf } from "./auth-path.ts";
import { Edits, reindent } from "./edits.ts";

/** What a page on another origin than Ember's can do (#729): said of `crossDomain()` and of `registerRoutes`. */
export const OTHER_ORIGIN = "From a page on another origin a browser refuses the answers of Ember's HTTP API: signing in and all of `/api/auth/*`, actions, and calls of an HTTP client. `trustedOrigins` does not change that: it only says which origins Better Auth takes requests from. Queries and mutations go over the WebSocket and work. `defineApp({ origins: [...] })` in ember/ember.config.ts, with the page's origin, opens actions and the calls of an HTTP client, and not `/api/auth/*`. For that, serve Ember from the page's own origin (`/api/*` and `/ws` of its domain, or a proxy), or let the web app's server call it: `@freecorps/ember-auth/react-start` serves `/api/auth/*` on TanStack Start, and an action can go through a function of that server";
export const BETTER_AUTH_PKG = /^@convex-dev\/better-auth(\/|$)/;
const CONVEX = /^convex(-helpers|-test)?(\/|$)/;

export interface AuthConfigNote {
  node: ts.Node;
  message: string;
}
export interface AuthConfigResult {
  text: (organization: boolean, indexes: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>) => string;
  /** The `organization()` plugin is there: its tables are copied into the organization shards. */
  organization: boolean;
  teams: boolean;
  /** The calls that make Better Auth's own plugins, by the name each is exported as. */
  plugins: ReadonlyMap<string, ts.CallExpression>;
  /** `dynamicAccessControl` is on in `organization()`: it has the `organizationRole` model. */
  roles: boolean;
  /** Plugins whose code is not in sight: one may be `organization()`. */
  unknownPlugins: ts.Node[];
  /** Files of the app it imports. */
  modules: string[];
  /** The ones it loads only when a callback runs (`await import("./policy")`). */
  later: string[];
  /** The packages its own code imports, but those that keep nothing the app can change (`sharedPackage`). */
  packages: string[];
  /** The constants and functions of the options' module it has a copy of. */
  copied: ts.Statement[];
  /** What was stubbed or refused, for a person. */
  manual: AuthConfigNote[];
  /** What Ember does itself. */
  dropped: AuthConfigNote[];
  /** Left out, with something of its own in its place that is not quite the same. */
  review: AuthConfigNote[];
  /** Whether `n` is inside code the output replaced or left out (an option Ember sets, a callback that throws). */
  replaced: (n: ts.Node) => boolean;
  /** Whether what replaced or left out `n` makes the file refuse to load. */
  closes: (n: ts.Node) => boolean;
  /** Statements of the options' own functions the output has. */
  carried: (st: ts.Statement) => boolean;
  /** Makes the file throw when it loads, until `what` is ported. */
  close: (what: string, adds?: AuthTodoAdds) => void;
  /** Refuses, and reports, the variables the options read that code of these files writes. */
  written: (files: Iterable<ts.SourceFile>) => void;
}

/** Options no one's access depends on: one that cannot move is left out (and reported) instead of closing the app. */
export const HARMLESS = new Set(["appName", "logger", "telemetry"]);
/** Better Auth's hooks: functions that may refuse the request, so one that cannot move refuses every one. */
const HOOK = /^(databaseHooks\.\w+\.\w+|hooks)\.(before|after)$/;
/** Options of the top level read by name (below), which a spread of an unknown object could hide. */
const READ = new Set(["plugins", "session"]);

/** Options Ember sets itself, with what does it. */
export const OWNED: Record<string, string> = {
  database: "the Auth Durable Object's own SQLite",
  secret: "the EMBER_AUTH_SECRET secret, generated by the first deploy",
  baseURL: "`auth.url` of ember.json, or the Worker's own URL",
  secondaryStorage: "Ember has its own session cache",
};

/**
 * Modules whose names `@freecorps/ember-auth/plugins` has too (a test holds it): Better Auth's plugins at the version
 * Ember runs. A plugin of the app's own copy, at another version, would be compared with Ember's type by type, which
 * TypeScript gives up on after a minute; and only that `apiKey` knows Auth shards.
 */
export const EMBER_PLUGINS = /^(better-auth\/plugins(\/[a-z-]+)?|@better-auth\/api-key)$/;

export const nameOf = (p: ts.ObjectLiteralElementLike): string | undefined => keyOf(p.name);

/** Where an app module's file is: `./lib/x` from `auth.ts` → the file of `files` it names. */
export function resolveModule(files: ReadonlySet<string>, from: string, spec: string): string | undefined {
  const base = posix.normalize(posix.join(posix.dirname(from), spec)).replace(/\.([cm]?js|jsx)$/, "");
  for (const at of [base, `${base}/index`]) for (const c of [at, ...["ts", "tsx", "mts", "cts", "js", "mjs", "cjs", "jsx"].map((x) => `${at}.${x}`)]) if (files.has(c)) return c;
  return undefined;
}

/** What `todo()` stands for, and what it may add to the auth tables. */
interface Todo {
  what: string;
  adds?: AuthTodoAdds;
}
/** Options whose value adds tables or fields. */
const TABLES = new Set(["plugins", "user", "session", "account", "verification"]);

/** What the modules ember/auth.config.ts imports use of the platform. */
export interface ModuleReads {
  /** The variables each file reads, through `process.env` or the module-level `env`. */
  env: Map<string, Set<string>>;
  /** Why one of them cannot run in the Auth Durable Object. */
  why?: string;
}

const CONVEX_SETS = ", which Convex sets on every deployment and Ember does not";
/** A variable only Convex sets (or, for `NODE_ENV`, that a deploy's build replaces). */
const convexOnly = (name: string): boolean => name === "NODE_ENV" || name.startsWith("CONVEX_");
/** The module whose `env` is `process.env` by another name. */
const PROCESS = /^(node:)?process$/;
/** What a bundler gives each module, by where the module is. */
const OF_MODULE = /^(require|module|exports|__dirname|__filename)$/;
const GENERATED = /(^|\/)_generated(\/|$)/;
const GENERATED_SERVER = /^\.{1,2}\/(.*\/)?_generated\/server(\.js|\.ts)?$/;

/** The name `x.NAME`, `x!.NAME` or `(x as any)["NAME"]` reads; undefined when it is computed or written (`x.NAME++`), or `x` is used in any other way. */
function readOf(x: ts.Node): { name: string; node: ts.Expression } | undefined {
  x = outer(x);
  const p = x.parent;
  const name = ts.isPropertyAccessExpression(p) && p.expression === x ? p.name.text : ts.isElementAccessExpression(p) && p.expression === x && ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : undefined;
  return name === undefined || writeOf(outer(p)) ? undefined : { name, node: p as ts.Expression };
}

/** The names that `const { A, B } = process.env` reads; undefined when `x` is used in any other way. */
function namesIn(x: ts.Node): string[] | undefined {
  const d = outer(x).parent;
  if (!ts.isVariableDeclaration(d) || !ts.isObjectBindingPattern(d.name)) return undefined;
  const names = d.name.elements.map((e) => (e.dotDotDotToken ? undefined : keyOf(e.propertyName ?? e.name)));
  return names.every((n) => n !== undefined) ? names : undefined;
}

/** The local name of the module-level `env` an import of `_generated/server` brings, when that is all it brings. */
function envImport(st: ts.ImportDeclaration): string | undefined {
  const named = st.importClause?.namedBindings;
  if (!GENERATED_SERVER.test((st.moduleSpecifier as ts.StringLiteral).text) || st.importClause!.name || !named || !ts.isNamedImports(named)) return undefined;
  const values = st.importClause!.isTypeOnly ? [] : named.elements.filter((s) => !s.isTypeOnly);
  return values.length === 1 && (values[0]!.propertyName ?? values[0]!.name).text === "env" ? values[0]!.name.text : undefined;
}

/**
 * The variables a module reads, or why it cannot run in the Auth Durable Object. There, `process.env.NAME` and the
 * module-level `env.NAME` have the Worker's variables (packages/cli/test/auth-module-env.test.ts); `CONVEX_*` and
 * `NODE_ENV` are not what they were, and any other use of the platform is not known to work.
 */
function variablesOf(sf: ts.SourceFile): { names: Set<string>; why?: string } {
  const names = new Set<string>();
  const locals = new Set(sf.statements.flatMap((st) => (ts.isImportDeclaration(st) ? (envImport(st) ?? []) : [])));
  let why: string | undefined;
  const bad = (n: ts.Node): void => void (why ??= `\`${n.getText(sf).replace(/\s+/g, " ").slice(0, 60)}\` (line ${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1})`);
  const read = (x: ts.Node): void => {
    const r = readOf(x);
    if (!r || convexOnly(r.name)) bad(r?.node ?? x.parent);
    else names.add(r.name);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && PROCESS.test((n.moduleSpecifier as ts.StringLiteral).text)) return bad(n);
    if (why || ts.isImportDeclaration(n) || isTypeOnly(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
    if (ts.isMetaProperty(n)) return bad(n);
    if (ts.isPropertyAccessExpression(n) && n.name.text === "env" && ts.isIdentifier(n.expression) && n.expression.text === "process") return read(n);
    const key = ts.isIdentifier(n) && (n.parent as { name?: ts.Node }).name === n && !ts.isShorthandPropertyAssignment(n.parent) && !ts.isExportSpecifier(n.parent);
    if (ts.isIdentifier(n) && !key) {
      if (n.text === "process" || n.text === "globalThis") return bad(n.parent);
      if (locals.has(n.text)) return read(n);
    } else if (key && locals.has((n as ts.Identifier).text) && !ts.isPropertyAccessExpression(n.parent) && !ts.isPropertyAssignment(n.parent)) return bad(n.parent); // another `env`
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return why ? { names, why } : { names };
}

/**
 * A module that is plain code: it and what it imports use neither Convex nor `_generated`, but, for `config`
 * (ember/auth.config.ts), the variables of `variablesOf`, which `reads` collects. `read` gives a file's text.
 */
export function plainModule(files: ReadonlySet<string>, file: string, read: (f: string) => string, config: ModuleReads | null, seen = new Set<string>()): boolean {
  if (seen.has(file)) return true;
  seen.add(file);
  if (!/\.([cm]?ts|tsx|[cm]?js|jsx)$/.test(file)) return false;
  const text = read(file);
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (config) {
    const v = variablesOf(sf);
    if (v.why) config.why ??= `${file} has ${v.why}`;
    if (v.why) return false;
    if (v.names.size) config.env.set(file, v.names);
  }
  for (const st of sf.statements) {
    if (!(ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) || !st.moduleSpecifier) continue;
    const m = (st.moduleSpecifier as ts.StringLiteral).text;
    if (config && ts.isImportDeclaration(st) && envImport(st) !== undefined) continue;
    if (CONVEX.test(m) || BETTER_AUTH_PKG.test(m) || GENERATED.test(m)) {
      if (config) config.why ??= `${file} imports ${m}`;
      return false;
    }
    if (!m.startsWith(".")) continue;
    const to = resolveModule(files, file, m);
    if (!to || !plainModule(files, to, read, config, seen)) return false;
  }
  if (!config || !/\b(import|require)\s*\(/.test(text)) return true;
  // What it loads as it runs is part of it too.
  const later = (n: ts.Node): boolean => {
    const spec = loadedBy(n);
    if (spec !== undefined) {
      const m = spec?.text;
      const to = m?.startsWith(".") ? resolveModule(files, file, m) : undefined;
      if (m === undefined || CONVEX.test(m) || BETTER_AUTH_PKG.test(m) || GENERATED.test(m) || PROCESS.test(m) || (m.startsWith(".") && (!to || !plainModule(files, to, read, config, seen)))) {
        config.why ??= `${file} has \`${quiet(n)}\``;
        return false;
      }
    }
    return !ts.forEachChild(n, (x) => (later(x) ? undefined : true));
  };
  return later(sf);
}

interface Need {
  /** Imports by module: the specifier text (`organization`, `a as b`, `default as x`, `* as ns`). */
  imports: Map<string, Set<string>>;
  /** Statements of the module or of the options function to carry over, in source order. */
  decls: Set<ts.Statement>;
}

/** The `organization()` plugin, as the options show it (`unknown`: a plugin whose code is not in sight may be it). */
interface Plugins {
  organization: boolean;
  unknown: ts.Node[];
  teams: boolean;
  roles: boolean;
  calls: Map<string, ts.CallExpression>;
}

/** What a plugin of the list is, once followed to what makes it. */
interface MadePlugin {
  /** The call of a package that makes it (`organization({ … })`); undefined for the app's own, or one of several. */
  call?: ts.CallExpression;
  /** What changes it after it is made, or adds to it. */
  changes: ts.Node[];
  /** It is there only under a condition. */
  maybe?: true;
}
/** How long the tokens of `convex()` and `jwt()` lived when the app set nothing. */
const DEFAULT_TTL = 15 * 60;
const UNITS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86400 };
/** The seconds of `15m`, `2 hours` (`DURATION`). */
const seconds = (text: string): number => Number.parseInt(text, 10) * UNITS[/[a-z]/i.exec(text)![0].toLowerCase()]!;
const PLUGIN_PACKAGE = /better-auth|ember-auth/;

/** Object or array literals an expression may be (`x ? { a } : {}`, a `const` that holds one), or null when not known. */
export function literalsOf<T extends ts.ObjectLiteralExpression | ts.ArrayLiteralExpression>(a: Analysis, e: ts.Expression, is: (n: ts.Node) => n is T, depth = 0): T[] | null {
  const x = skipOuter(e);
  if (is(x)) return [x];
  if (depth > 8) return null;
  const all = (...list: ts.Expression[]): T[] | null => {
    const out: T[] = [];
    for (const i of list) {
      const l = literalsOf(a, i, is, depth + 1);
      if (!l) return null;
      out.push(...l);
    }
    return out;
  };
  if (ts.isConditionalExpression(x)) return all(x.whenTrue, x.whenFalse);
  if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return all(x.right);
  if (ts.isBinaryExpression(x) && (x.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || x.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return all(x.left, x.right);
  const init = ts.isIdentifier(x) ? a.constInit(x) : undefined;
  return init ? all(init) : null;
}

/** What `ember.jwtTtl` takes of what `expirationTime` does. */
const DURATION = /^\d+ ?(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)$/i;

/** What a function returns: each `return`'s expression. */
export function returned(fn: FnNode): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out: ts.Expression[] = [];
  const visit = (n: ts.Node): void => {
    if (isFnNode(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, visit);
  };
  visit(fn.body);
  return out;
}

/** An object literal's text with a comma after its last property: after the property itself, not after a comment that follows it. */
function withLastComma(text: string): string {
  const st = ts.createSourceFile("options.ts", `(${text})`, ts.ScriptTarget.Latest).statements[0];
  const o = st && ts.isExpressionStatement(st) ? skipOuter(st.expression) : undefined;
  if (!o || !ts.isObjectLiteralExpression(o) || !o.properties.length || o.properties.hasTrailingComma) return text;
  const end = o.properties[o.properties.length - 1]!.end - 1;
  return `${text.slice(0, end)},${text.slice(end)}`;
}

export class AuthConfigWriter {
  private readonly a: Analysis;
  private readonly sf: ts.SourceFile;
  private readonly rel: string;
  /** The file as a person knows it (`Analysis.name`). */
  private readonly name: string;
  private readonly files: ReadonlySet<string>;
  private readonly read: (f: string) => string;
  private readonly linked: ReadonlySet<string>;
  private readonly fn: FnNode | undefined;
  private readonly e: Edits;
  private readonly need: Need = { imports: new Map(), decls: new Set() };
  private readonly manual: AuthConfigNote[] = [];
  private readonly dropped: AuthConfigNote[] = [];
  /** Nodes the output replaced or left out: nothing inside them needs to move. */
  private readonly out = new Set<ts.Node>();
  /** What the file throws for when it loads. */
  private readonly closed: Todo[] = [];
  /** What was left out and changes what others see (a review finding). */
  private readonly review: AuthConfigNote[] = [];
  /** The `jwt()` plugin, and the lifetime it gives its tokens. */
  private jwtTtl: { node: ts.Node; text?: string } | undefined;
  /** The same of `convex()`; `seconds` is NaN when it is not a number written there. */
  private convexTtl: { node: ts.Node; seconds?: number } | undefined;
  /** `ember` settings that replace options of Convex's own plugin. */
  private readonly ember: string[] = [];
  /** The lists of plugins. */
  private readonly lists = new Set<ts.ArrayLiteralExpression>();
  private readonly plugins: Plugins = { organization: false, unknown: [], teams: false, roles: false, calls: new Map() };
  private usesEnv = false;
  /** The variables the options read here; undefined: not all are in sight. */
  private envNames: Set<string> | undefined = new Set();
  /** The variables the modules it imports read by themselves, by file. */
  private readonly moduleEnv = new Map<string, Set<string>>();
  private readonly envSeen = new Set<ts.Node>();
  private usesTodo = false;
  /** Inside a plugin that is being fixed. */
  private inPlugin = false;
  /** What may be carried as it is written (auth-path.ts). */
  private readonly path_: OptionsPath;
  /** Uses of a plugin that only may change it. */
  private readonly touches = new Set<ts.Node>();
  /** What was left out without closing the file. */
  private readonly open = new Set<ts.Node>();
  private readonly modules = new Set<string>();
  /** The ones a callback loads as it runs. */
  private readonly later = new Set<string>();

  constructor(a: Analysis, fn: FnNode | undefined, sf: ts.SourceFile, files: ReadonlySet<string>, read: (f: string) => string, path: OptionsPath, linked: ReadonlySet<string> = new Set()) {
    this.a = a;
    this.path_ = path;
    this.linked = linked;
    this.fn = fn;
    this.sf = sf;
    this.rel = a.rel(sf.fileName);
    this.name = a.name(sf.fileName);
    this.files = files;
    this.read = read;
    this.e = new Edits(sf.text);
  }

  write(options: ts.ObjectLiteralExpression): AuthConfigResult {
    this.topLevel(options);
    this.lifetime();
    return {
      organization: this.plugins.organization,
      teams: this.plugins.teams,
      plugins: this.plugins.calls,
      roles: this.plugins.roles,
      unknownPlugins: this.plugins.unknown,
      modules: [...this.modules],
      later: [...this.later],
      packages: [...this.need.imports.keys()].filter(sharedPackage),
      copied: [...this.need.decls].filter((d) => ts.isSourceFile(d.parent)),
      dropped: this.dropped,
      review: this.review,
      manual: this.manual,
      replaced: (n) => this.within(n),
      closes: (n) => this.within(n) && !this.within(n, this.open),
      carried: (st) => this.need.decls.has(st),
      written: (files) => this.written(files),
      close: (what, adds) => void this.closed.push({ what, ...(adds ? { adds } : {}) }),
      text: (organization, indexes) => this.render(options, organization, indexes),
    };
  }

  /** One lifetime for both plugins' tokens: never one that lets the tokens of either live longer than they did. */
  private lifetime(): void {
    const jwt = this.jwtTtl;
    if (!jwt) return;
    const convex = this.convexTtl;
    const mine = jwt.text === undefined ? undefined : seconds(jwt.text);
    const theirs = convex?.seconds;
    const same = !convex || (mine === undefined ? theirs === undefined || theirs <= DEFAULT_TTL : theirs === undefined ? mine <= DEFAULT_TTL : mine === theirs);
    if (same) {
      if (jwt.text !== undefined && theirs === undefined) this.ember.push(`jwtTtl: ${JSON.stringify(jwt.text)}`);
      return;
    }
    const of = (n: number | undefined, text?: string) => (n === undefined ? "15 minutes, the default" : Number.isNaN(n) ? "one that is not a number here" : (text ?? `${n} seconds`));
    this.closed.push({ what: `one lifetime for the tokens (${this.name}:${this.a.line(jwt.node)})` });
    this.manual.push({ node: jwt.node, message: `the \`jwt()\` and \`convex()\` plugins give their tokens different lifetimes (${of(mine, jwt.text)}; ${of(theirs)}), and Ember signs both with one, \`ember.jwtTtl\`: choose it in ember/auth.config.ts, where a \`todo(…)\` makes \`ember deploy\` refuse until you do` });
  }

  /** The options themselves, or an object spread into them. */
  private topLevel(o: ts.ObjectLiteralExpression): void {
    for (const p of o.properties) {
      const name = nameOf(p);
      if (ts.isSpreadAssignment(p)) this.spread(p);
      else if (name && Object.hasOwn(OWNED, name)) {
        this.drop(p);
        if (name !== "database") this.dropped.push({ node: p, message: `\`${name}\` left out of ember/auth.config.ts: Ember sets it (${OWNED[name]})` });
      } else if (name === "plugins" && !ts.isMethodDeclaration(p)) this.pluginList(p);
      else if (name === "session" && !ts.isMethodDeclaration(p)) this.session(p);
      else if (!name || !this.fixProperty(p, "")) this.leaveOut(p, `\`${name ?? this.short(p)}\``);
    }
  }
  /** `...base` in the options: the objects it may be are options like the others. */
  private spread(p: ts.SpreadAssignment): void {
    const list = literalsOf(this.a, p.expression, ts.isObjectLiteralExpression);
    const here = list?.every((o) => o.getSourceFile() === this.sf);
    // Of another module: carried whole, so it must hold nothing that is read or changed here.
    const plain = list?.every((o) => o.properties.every((x) => { const n = nameOf(x); return n !== undefined && !READ.has(n) && !Object.hasOwn(OWNED, n); }));
    if (list && here) for (const o of list) this.topLevel(o);
    if (!list || !(here || plain) || !this.keep(p)) this.leaveOut(p, `\`${this.short(p)}\``);
  }
  /** Better Auth's session options, without the cookie cache: Convex's plugin turned it off. */
  private session(p: ts.ObjectLiteralElementLike): void {
    const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
    if (!value) return this.leaveOut(p, "`session`");
    const list = literalsOf(this.a, value, ts.isObjectLiteralExpression);
    const seen = !!list && list.every((o) => o.getSourceFile() === this.sf && o.properties.every((x) => nameOf(x) !== undefined));
    const note = (node: ts.Node) =>
      this.dropped.push({ node, message: "`session.cookieCache` left out of ember/auth.config.ts: Convex's plugin turned it off, so no app has run with it. Ember's own keeps a session it read for at most 5 minutes (`ember.cookieCacheMaxAge`), which is how long a revoked one may still answer; `session: { cookieCache: { enabled: false } }` reads the row every time, as Convex did" });
    if (seen) for (const o of list) for (const x of o.properties) if (nameOf(x) === "cookieCache") {
      this.drop(x);
      note(x);
    }
    if (!this.fixProperty(p, "")) return this.leaveOut(p, "`session`");
    if (seen) return;
    this.e.insert(value.getStart(this.sf), `${ts.isShorthandPropertyAssignment(p) ? "session: " : ""}{ ...(`);
    this.e.insert(value.end, "), cookieCache: undefined }");
    note(p);
  }

  // ------------------------------------------------------------------------------------------------ plugins

  /** The `plugins` option: each plugin of the list, through the constants and spreads it is made of. */
  private pluginList(p: ts.ObjectLiteralElementLike): void {
    const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
    const known = !!value && this.pluginsIn(value);
    const kept = known && this.keep(p);
    // Known, but changed after it is made (`plugins.push(organization())`): what it holds is not.
    if (!kept) {
      this.plugins.unknown.push(p);
      this.leaveOut(p, "`plugins`");
    }
  }
  private pluginsIn(e: ts.Expression, maybe = false): boolean {
    const lists = literalsOf(this.a, e, ts.isArrayLiteralExpression);
    if (!lists) return false;
    maybe ||= !this.isSure(e);
    for (const list of lists) {
      this.lists.add(list);
      for (const el of list.elements) {
        if (ts.isSpreadElement(el)) {
          if (this.pluginsIn(el.expression, maybe)) continue;
          this.plugins.unknown.push(el);
          if (list.getSourceFile() !== this.sf) return false;
          this.leaveOut(el, `\`${this.short(el)}\` of \`plugins\``);
        } else if (!this.plugin(el, list.getSourceFile() === this.sf, list, maybe)) return false;
      }
    }
    return true;
  }
  /** Whether a value is there whatever the conditions. */
  private isSure(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    const init = ts.isIdentifier(x) && depth < 8 ? this.a.constInit(x) : undefined;
    return init ? this.isSure(init, depth + 1) : !ts.isConditionalExpression(x) && !ts.isBinaryExpression(x);
  }
  /** One plugin; `here`: its text is this file's (else the module that has it is carried whole, unless this answers false). */
  private plugin(el: ts.Expression, here: boolean, list: ts.ArrayLiteralExpression, maybe: boolean): boolean {
    const made = this.made(el);
    const call = made?.call;
    const imp = call && this.a.importOf(call.expression);
    if (imp && BETTER_AUTH_PKG.test(imp.module)) {
      if (!here) return true;
      if (imp.name === "convex") this.convexPlugin(el, call!, made!.changes, maybe || !!made!.maybe);
      else if (imp.name === "crossDomain") this.review.push({ node: el, message: `the \`crossDomain()\` plugin left out of ember/auth.config.ts: Ember has none. ${OTHER_ORIGIN}` });
      else this.dropped.push({ node: el, message: `the \`${imp.name}()\` plugin left out of ember/auth.config.ts: Ember signs the JWT of \`ctx.auth\` itself` });
      this.drop(el);
      return true;
    }
    if (imp?.name === "jwt" && PLUGIN_PACKAGE.test(imp.module)) {
      if (!here) return false;
      this.jwtPlugin(el, call!, made!.changes, maybe || !!made!.maybe);
      this.drop(el);
      return true;
    }
    if (!made) {
      this.plugins.unknown.push(el);
      if (here) this.leaveOut(el, `the plugin \`${this.short(el)}\``, "what it makes is not known here (it may be a plugin Ember has already, as `jwt()`)");
      return here;
    }
    // `defineAuth` refuses a plugin that is there twice.
    if (imp && PLUGIN_PACKAGE.test(imp.module) && list.elements.some((x) => x.pos < el.pos && !ts.isSpreadElement(x) && this.sameCall(x, imp))) {
      if (here) this.leaveOut(el, `a second \`${imp.name}()\` plugin`, "Better Auth takes each plugin once, and the options of the two may differ: keep one");
      return here;
    }
    if (imp && PLUGIN_PACKAGE.test(imp.module)) this.plugins.calls.set(imp.name, call!);
    if (imp?.name === "organization" && PLUGIN_PACKAGE.test(imp.module)) {
      this.plugins.organization = true;
      if (this.on(call!, "teams")) this.plugins.teams = true;
      if (this.on(call!, "dynamicAccessControl")) this.plugins.roles = true;
    } else if (!imp || imp.module.startsWith(".")) this.plugins.unknown.push(el); // the app's own code: it may return any plugin
    if (!here) return true;
    this.inPlugin = true;
    const fixed = this.fix(el, "plugins");
    this.inPlugin = false;
    if (!fixed) this.leaveOut(el, `the plugin \`${this.short(el)}\``);
    return true;
  }
  private sameCall(e: ts.Expression, imp: { name: string; module: string }): boolean {
    const call = this.made(e)?.call;
    const other = call && this.a.importOf(call.expression);
    return other?.name === imp.name && PLUGIN_PACKAGE.test(other.module);
  }
  /**
   * What makes a plugin: the call itself, through constants, conditions, spreads and what the functions of the app
   * return (`(() => { const p = jwt(); p.x = …; return p; })()` is `jwt()`, changed); null when that is not known.
   */
  private made(e: ts.Expression, depth = 0): MadePlugin | null {
    const x = skipOuter(e);
    if (depth > 8) return null;
    if (ts.isIdentifier(x)) {
      const imp = this.a.importOf(x);
      const init = this.a.constInit(x);
      if (!init) return imp ? { changes: [] } : null; // an import that is no call: a plugin another module made
      const m = this.made(init, depth + 1);
      const p = this.path_.problem(init.parent as ts.VariableDeclaration);
      if (p?.kind === "touch") this.touches.add(p.node);
      return m && p && p.kind !== "made" ? { ...m, changes: [...m.changes, p.node] } : m;
    }
    if (ts.isConditionalExpression(x)) return this.sometimes(this.oneOf([x.whenTrue, x.whenFalse], depth));
    if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return this.sometimes(this.made(x.right, depth + 1));
    if (ts.isObjectLiteralExpression(x)) {
      // `{ ...organization(), … }` is that plugin, changed; `{ id: "x", … }` is the app's own.
      const id = x.properties.findLast((p) => nameOf(p) === "id");
      const spread = x.properties.findLast(ts.isSpreadAssignment);
      if (id && (!spread || spread.pos < id.pos)) return ts.isPropertyAssignment(id) && ts.isStringLiteralLike(skipOuter(id.initializer)) && (skipOuter(id.initializer) as ts.StringLiteralLike).text !== "jwt" ? { changes: [] } : null;
      const base = spread && this.made(spread.expression, depth + 1);
      return base ? { ...base, changes: [...base.changes, ...x.properties.filter((p) => p !== spread)] } : null;
    }
    if (!ts.isCallExpression(x)) return null;
    const fn = this.a.writtenFn(x.expression);
    if (fn?.body) {
      const m = this.oneOf(returned(fn), depth);
      // What else the function does may change it, through another name too.
      const acts = ts.isBlock(fn.body) ? fn.body.statements.filter((st) => !ts.isReturnStatement(st) && !ts.isFunctionDeclaration(st) && !(ts.isVariableStatement(st) && st.declarationList.declarations.every((d) => !d.initializer || this.path_.pure(d.initializer)))) : [];
      return m && { ...m, changes: [...m.changes.filter((c) => !acts.some((st) => c.getSourceFile() === st.getSourceFile() && c.pos >= st.pos && c.end <= st.end)), ...acts] };
    }
    const imp = this.a.importOf(x.expression);
    return imp ? { ...(imp.module.startsWith(".") ? {} : { call: x }), changes: [] } : null;
  }
  private sometimes(m: MadePlugin | null): MadePlugin | null {
    return m && { ...m, maybe: true };
  }
  /** One of these: the plugin when there is one, else some plugin that is none of Ember's own; null when it may be one. */
  private oneOf(list: readonly ts.Expression[], depth: number): MadePlugin | null {
    if (!list.length) return null;
    const all: MadePlugin[] = [];
    for (const e of list) {
      const m = this.made(e, depth + 1);
      if (!m) return null;
      all.push(m);
    }
    if (all.length === 1) return all[0]!;
    const own = all.some((m) => {
      const imp = m.call && this.a.importOf(m.call.expression);
      return !!imp && (BETTER_AUTH_PKG.test(imp.module) || (imp.name === "jwt" && PLUGIN_PACKAGE.test(imp.module)));
    });
    return own ? null : { changes: all.flatMap((m) => m.changes) };
  }
  /**
   * Better Auth's own `jwt()`: Ember adds it, with settings of its own, and refuses a second one. What the app set in it
   * that Ember does not have is one manual item, and closes the file.
   */
  private jwtPlugin(el: ts.Expression, call: ts.CallExpression, changes: readonly ts.Node[], maybe: boolean): void {
    const left = "the `jwt()` plugin is left out of ember/auth.config.ts, since Ember adds it itself (`/token` and `/jwks`; the payload is `sid`, `email`, `name`, `emailVerified` and `org`, where Better Auth's is the whole user row, and `ember.claims` adds to it; the issuer and the audience are the app's URL)";
    const lost: string[] = [];
    const arg = call.arguments[0] && skipOuter(call.arguments[0]);
    const line = (n: ts.Node) => `line ${this.a.line(n)}`;
    let ttl: { node: ts.Node; text: string } | undefined;
    if (arg && !ts.isObjectLiteralExpression(arg)) lost.push(`its options (${line(arg)})`);
    for (const p of arg && ts.isObjectLiteralExpression(arg) ? arg.properties : []) {
      const name = nameOf(p);
      const inner = (name === "jwt" || name === "jwks") && ts.isPropertyAssignment(p) ? skipOuter(p.initializer) : undefined;
      if (!inner || !ts.isObjectLiteralExpression(inner)) {
        lost.push(`\`${name ?? this.short(p)}\` (${line(p)})`);
        continue;
      }
      for (const x of inner.properties) {
        const key = nameOf(x);
        const value = ts.isPropertyAssignment(x) ? skipOuter(x.initializer) : undefined;
        if (name === "jwt" && key === "expirationTime" && value && ts.isStringLiteralLike(value) && DURATION.test(value.text) && !ttl && !maybe) ttl = { node: value, text: value.text };
        else lost.push(`\`${name}.${key ?? this.short(x)}\` (${line(x)})`);
      }
    }
    for (const c of changes) lost.push(`\`${this.short(c)}\`, which ${this.touches.has(c) ? "may change" : "changes"} it (${line(c)})`);
    this.jwtTtl ??= ttl ?? { node: el };
    if (!lost.length) return void this.review.push({ node: el, message: `${left}. Whatever verifies its tokens outside the app must read only those claims, and Ember's issuer` });
    const what = lost.join(", ");
    this.closed.push({ what: `${what.replaceAll("`", "")} of the jwt() plugin (${this.name}:${this.a.line(el)})` });
    this.manual.push({ node: el, message: `${left}, and what the app set in it goes with it: ${what}. The payload is \`ember.claims\`, the lifetime \`ember.jwtTtl\`, the keys rotate with \`ember keys rotate\`; an issuer, an audience, a subject or a signer of the app's own has no option in Ember. Auth does not load and \`ember deploy\` refuses until you decide each` });
  }
  /** `convex({ authConfig, jwt, ... })`: what Ember has elsewhere of it. */
  private convexPlugin(el: ts.Expression, call: ts.CallExpression, changes: readonly ts.Node[], maybe: boolean): void {
    const left = "the `convex()` plugin is left out of ember/auth.config.ts (Ember signs the JWT of `ctx.auth` itself)";
    const arg = call.arguments[0] && skipOuter(call.arguments[0]);
    const refuse = (n: ts.Node, what: string) => {
      if (!this.ember.some((x) => x.startsWith("claims:"))) this.ember.push(`claims: () => {\n      ${this.todo(`${what} (${this.name}:${this.a.line(n)})`, undefined)};\n    }`);
      this.manual.push({ node: n, message: `${left}, and ${what} with it: return the claims the app reads from \`ember.claims\` of ember/auth.config.ts. Until then a \`todo(…)\` is there: nobody gets a token (a check of a claim that is missing could pass), and \`ember deploy\` refuses` });
    };
    this.convexTtl ??= { node: el };
    for (const c of changes) refuse(c, `\`${this.short(c)}\`, which ${this.touches.has(c) ? "may change" : "changes"} it`);
    if (!arg) return void this.dropped.push({ node: el, message: left });
    if (!ts.isObjectLiteralExpression(arg) || arg.properties.some((p) => nameOf(p) === undefined)) return refuse(el, "options that are not an inline object");
    let ttl: ts.Expression | undefined;
    const lifetime = (p: ts.ObjectLiteralElementLike): void => {
      ttl = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
    };
    for (const p of arg.properties) {
      const name = nameOf(p)!;
      if (name === "jwtExpirationSeconds" && !ttl) lifetime(p);
      if (name !== "jwt") continue;
      const jwt = ts.isPropertyAssignment(p) ? skipOuter(p.initializer) : undefined;
      if (!jwt || !ts.isObjectLiteralExpression(jwt)) refuse(p, "its `jwt`");
      else for (const x of jwt.properties) if (nameOf(x) === "expirationSeconds") lifetime(x);
      else refuse(x, `its \`jwt.${nameOf(x) ?? this.short(x)}\``);
    }
    if (!ttl) return void this.dropped.push({ node: el, message: `${left}. Its tokens lived 15 minutes; Ember's live 5 (\`ember.jwtTtl\`)` });
    const value = skipOuter(ttl);
    this.convexTtl = { node: el, seconds: ts.isNumericLiteral(value) ? Number(value.text) : Number.NaN };
    if (maybe || (!ts.isNumericLiteral(value) && !this.keep(value))) {
      this.closed.push({ what: `the lifetime of its tokens (${this.name}:${this.a.line(ttl)})` });
      this.manual.push({ node: ttl, message: `${left}. The lifetime of its tokens, \`${this.short(ttl)}\`, ${maybe ? "is there only under a condition" : "uses what ember/auth.config.ts does not have"}: set \`ember.jwtTtl\` ("15m") there, where a \`todo(…)\` makes \`ember deploy\` refuse until you do` });
      return;
    }
    this.ember.push(ts.isNumericLiteral(value) ? `jwtTtl: "${value.text}s"` : `jwtTtl: \`\${${this.e.renderWith(value.getStart(this.sf), value.end, [])}}s\``);
    this.dropped.push({ node: el, message: `${left}. The lifetime of its tokens is \`ember.jwtTtl\`` });
  }
  private on(call: ts.CallExpression, option: string): boolean {
    const args = call.arguments[0] && literalsOf(this.a, call.arguments[0], ts.isObjectLiteralExpression);
    return !!args?.length && args.every((arg) => {
      const t = arg.properties.find((p) => nameOf(p) === option);
      const v = t && ts.isPropertyAssignment(t) ? skipOuter(t.initializer) : undefined;
      return !!v && ts.isObjectLiteralExpression(v) && v.properties.some((p) => nameOf(p) === "enabled" && ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.TrueKeyword);
    });
  }
  private short(n: ts.Node): string {
    return quiet(n, 40);
  }

  // ------------------------------------------------------------------------------------------- what is portable

  /** Why `n` cannot move to auth.config.ts (null: it can); collects the imports and constants it needs. */
  private blocked(n: ts.Node, need: Need, seen: Set<ts.Node>): string | null {
    const why = this.names(n, need, seen);
    const odd = why === null ? this.path_.form(n, (x) => this.out.has(x)) : undefined;
    return odd ? this.unproven({ node: odd, kind: "made" }) : why;
  }
  /** What a part of an option is that the codemod does not carry. */
  private unproven(p: Problem): string {
    const at = p.node.getSourceFile() === this.sf ? `line ${this.a.line(p.node)}` : this.a.where(p.node);
    return p.kind === "made" ? `\`${this.short(p.node)}\` (${at}), code whose value is not known here` : `${p.kind === "change" ? "changes after it is made" : `\`${this.short(p.node)}\` may change`} (${at})`;
  }
  private names(n: ts.Node, need: Need, seen: Set<ts.Node>): string | null {
    let why: string | null = null;
    const visit = (x: ts.Node): void => {
      if (why || this.out.has(x)) return;
      if (ts.isMetaProperty(x)) why = `\`${x.getText(this.sf)}\``;
      if (isTypeOnly(x)) return; // types are checked by tsc, and dropped with what holds them
      if (ts.isIdentifier(x) && this.isReference(x)) why = this.refBlocked(x, n, need, seen);
      why ??= this.laterBlocked(x, need);
      ts.forEachChild(x, visit);
    };
    visit(n);
    return why;
  }
  /** Why a module that code loads as it runs (`import("./policy")`, `require(…)`) cannot be loaded from ember/auth.config.ts. */
  private laterBlocked(x: ts.Node, need: Need): string | null {
    const spec = loadedBy(x);
    if (spec === undefined) return null;
    if (spec === null) return `\`${this.short(x)}\`, a module whose name is not written there`;
    if (PROCESS.test(spec.text) || BETTER_AUTH_PKG.test(spec.text) || CONVEX.test(spec.text) || GENERATED.test(spec.text)) return `\`${this.short(x)}\` (${spec.text})`;
    const { local, from } = this.moduleAt(spec);
    if (local !== undefined) {
      const why = this.moduleBlocked(local);
      if (why !== undefined) return `\`${this.short(x)}\` (${spec.text})${why}`;
      for (const d of this.path_.uses(x)) {
        const p = this.path_.problem(d);
        if (p) return `\`${this.short(x)}\` (${spec.text}), of which something ${p.kind === "made" ? `uses ${this.unproven(p)}` : `${this.a.where(p.node)} ${p.kind === "change" ? "changes" : `may change (\`${this.short(p.node)}\`)`}`}`;
      }
    }
    need.imports.set(from, need.imports.get(from) ?? new Set());
    return null;
  }
  /** Where a specifier of the options' file leads: `local`, as this file would name a module of the app; `from`, as ember/auth.config.ts does. */
  private moduleAt(spec: ts.StringLiteralLike): { local: string | undefined; from: string } {
    const m = spec.text;
    // Through an alias of tsconfig.json, a module of the project is one all the same.
    const file = m.startsWith(".") ? undefined : this.a.checker.getSymbolAtLocation(spec)?.declarations?.[0]?.getSourceFile().fileName;
    const path = file === undefined || !this.files.has(this.a.rel(file)) ? undefined : posix.relative(posix.dirname(this.rel), this.a.rel(file));
    const local = m.startsWith(".") ? m : path && (path.startsWith(".") ? path : `./${path}`).replace(/\.\w+$/, "");
    return { local, from: local !== undefined && !(path !== undefined && this.linked.has(this.a.rel(file!))) ? this.fromRoot(local) : m };
  }
  /** Why ember/auth.config.ts cannot load a module of the app (`: it imports …`, or nothing to add). */
  private moduleBlocked(local: string): string | undefined {
    const to = resolveModule(this.files, this.rel, local);
    const reads: ModuleReads = { env: new Map() };
    return to && plainModule(this.files, to, this.read, reads) ? undefined : reads.why ? `: ${reads.why}` : "";
  }
  private isReference(id: ts.Identifier): boolean {
    const p = id.parent;
    if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
    if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isFunctionLike(p)) && (p as ts.NamedDeclaration).name === id) return false;
    if (ts.isBindingElement(p) && (p.name === id || p.propertyName === id)) return false;
    return true;
  }
  private refBlocked(id: ts.Identifier, within: ts.Node, need: Need, seen: Set<ts.Node>): string | null {
    const d = this.a.symbolOf(id)?.declarations?.[0];
    if (!d || d.getSourceFile() !== this.sf) {
      // A global. Of `process`, only its variables have a counterpart.
      if (id.text !== "process") return id.text === "globalThis" || (OF_MODULE.test(id.text) && loadedBy(id.parent) === undefined) ? `\`${this.short(id.parent)}\`` : null;
      const env = this.isEnv(id.parent) ? id.parent : undefined;
      return env ? this.envBlocked(env) : `\`${this.short(id.parent)}\``;
    }
    const env = this.fromEnv(d);
    if (env === true) {
      const r = readOf(id);
      if (!r || convexOnly(r.name)) return `\`${this.short(r?.node ?? id.parent)}\`${r ? CONVEX_SETS : ""}`;
    } else if (env !== undefined && convexOnly(env)) return `\`${id.text}\` (\`process.env.${env}\`)${CONVEX_SETS}`;
    if (d.getStart(this.sf) >= within.getStart(this.sf) && d.end <= within.end) return null; // its own
    if (ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d)) {
      let decl: ts.Node = d;
      while (!ts.isImportDeclaration(decl)) decl = decl.parent;
      const m = (decl.moduleSpecifier as ts.StringLiteral).text;
      if (PROCESS.test(m)) return `\`${id.text}\` (${m})`;
      if (envImport(decl) === id.text) {
        const r = readOf(id);
        if (!r || convexOnly(r.name)) return `\`${this.short(r?.node ?? id.parent)}\``;
        need.imports.set("./_generated/server", new Set([id.text === "env" ? "env" : `env as ${id.text}`]));
        return null;
      }
      if (BETTER_AUTH_PKG.test(m) || CONVEX.test(m) || m.includes("_generated")) return `\`${id.text}\` (${m})`;
      const { local, from: at_ } = this.moduleAt(decl.moduleSpecifier as ts.StringLiteral);
      if (local !== undefined) {
        const why = this.moduleBlocked(local);
        if (why !== undefined) return `\`${id.text}\` (${m})${why}`;
        // (`ns.x` is x; the module as a whole could be anything.)
        const at = ts.isNamespaceImport(d) && ts.isPropertyAccessExpression(id.parent) && id.parent.expression === id ? id.parent.name : id;
        const value = this.a.declOf(at);
        const p = value && this.path_.problem(value);
        if (p) return `\`${id.text}\` (${m}), which ${p.kind === "made" ? `uses ${this.unproven(p)}` : `${this.a.where(p.node)} ${p.kind === "change" ? "changes" : `may change (\`${this.short(p.node)}\`)`}`}`;
      }
      const spec = ts.isImportSpecifier(d) ? (d.propertyName ? `${d.propertyName.text} as ${d.name.text}` : d.name.text) : ts.isNamespaceImport(d) ? `* as ${d.name.text}` : `default as ${id.text}`;
      const from = local === undefined && ts.isImportSpecifier(d) && EMBER_PLUGINS.test(m) ? "@freecorps/ember-auth/plugins" : at_;
      need.imports.set(from, (need.imports.get(from) ?? new Set()).add(spec));
      return null;
    }
    if (ts.isParameter(d) || (ts.isBindingElement(d) && this.isParam(d))) return `\`${id.text}\` (the Convex ctx)`;
    // A constant or a function of the module, or a constant of the options function.
    let st: ts.Node = d;
    while (st.parent && !(ts.isStatement(st) && (ts.isSourceFile(st.parent) || (this.fn?.body !== undefined && st.parent === this.fn.body)))) st = st.parent;
    if (!st.parent || !(ts.isVariableStatement(st) || ts.isFunctionDeclaration(st))) return `\`${id.text}\``;
    const problems = (ts.isVariableStatement(st) ? [...st.declarationList.declarations] : [st]).flatMap((v) => this.path_.problem(ts.isVariableDeclaration(v) && !ts.isIdentifier(v.name) ? d : (v as ts.Declaration)) ?? []);
    const touched = problems.find((p) => p.kind !== "made");
    if (touched) return `\`${id.text}\`, which ${this.unproven(touched)}`;
    if (seen.has(st)) return null;
    seen.add(st);
    const inner = this.names(st, need, seen);
    if (inner) return `\`${id.text}\`, which uses ${inner}`;
    if (problems[0]) return `\`${id.text}\`, which uses ${this.unproven(problems[0])}`;
    need.decls.add(st as ts.Statement);
    return null;
  }
  /** `process.env`. */
  private isEnv(x: ts.Node): x is ts.Expression {
    const name = ts.isPropertyAccessExpression(x) ? x.name.text : ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression) ? x.argumentExpression.text : undefined;
    return name === "env" && ts.isIdentifier((x as ts.PropertyAccessExpression).expression) && ((x as ts.PropertyAccessExpression).expression as ts.Identifier).text === "process";
  }
  /** Why a use of `process.env` cannot move: the names it reads are not all in sight. (Each name: `refBlocked`, `envReads`.) */
  private envBlocked(env: ts.Expression): string | null {
    if (readOf(env)) return null;
    let x: ts.Node = env;
    while (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isNonNullExpression(x.parent)) x = x.parent;
    const p = x.parent;
    if (ts.isVariableDeclaration(p) && p.initializer === x && ts.isVariableDeclarationList(p.parent) && p.parent.flags & ts.NodeFlags.Const && (ts.isIdentifier(p.name) || (ts.isObjectBindingPattern(p.name) && p.name.elements.every((e) => e.dotDotDotToken || (ts.isIdentifier(e.name) && keyOf(e.propertyName ?? e.name) !== undefined))))) return null;
    return `\`${this.short(p)}\`, whose names are not all in sight`;
  }
  /** What a constant has of `process.env`: the name of a variable (`const { NAME } = process.env`), or true for all of it. */
  private fromEnv(d: ts.Node, depth = 0): string | true | undefined {
    if (depth > 8) return undefined;
    const holds = (e: ts.Expression | undefined): boolean => {
      const x = e && skipOuter(e);
      if (!x) return false;
      if (this.isEnv(x)) return true;
      const to = ts.isIdentifier(x) ? this.a.declOf(x) : undefined;
      return !!to && to !== d && this.fromEnv(to, depth + 1) === true;
    };
    if (ts.isVariableDeclaration(d)) return ts.isIdentifier(d.name) && holds(d.initializer) ? true : undefined;
    if (!ts.isBindingElement(d) || !ts.isObjectBindingPattern(d.parent) || !ts.isVariableDeclaration(d.parent.parent) || !holds(d.parent.parent.initializer)) return undefined;
    return d.dotDotDotToken ? true : keyOf(d.propertyName ?? d.name);
  }
  private isParam(d: ts.Node): boolean {
    for (let p: ts.Node | undefined = d; p && !ts.isStatement(p); p = p.parent) if (ts.isParameter(p)) return true;
    return false;
  }
  /** A relative specifier of the options' file, as ember/auth.config.ts (at the root) names it. */
  private fromRoot(m: string): string {
    const p = posix.normalize(posix.join(posix.dirname(this.rel), m));
    return p.startsWith(".") ? p : `./${p}`;
  }

  // -------------------------------------------------------------------------------------------------- edits

  private within(n: ts.Node, out: ReadonlySet<ts.Node> = this.out): boolean {
    for (let p: ts.Node | undefined = n; p; p = p.parent) if (out.has(p)) return true;
    return false;
  }
  /** `n` is not in the output: edits made inside it (a sibling argument that could be fixed) go with it. */
  private forget(n: ts.Node, start: number, end: number): void {
    this.out.add(n);
    for (const x of this.e.list.filter((x) => x.start >= start && x.end <= end)) this.e.list.splice(this.e.list.indexOf(x), 1);
  }
  /** Takes `n` (a property or an element) out with its comma. */
  private drop(n: ts.Node): void {
    if (this.out.has(n)) return;
    this.open.add(n);
    const text = this.sf.text;
    const list = this.list(n);
    let start = n.pos;
    let end = n.end;
    const m = /^(\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*,/.exec(text.slice(end));
    if (m) end += m[0].length;
    this.forget(n, start, end);
    this.e.delete(start, end);
    if (m || !list || list.at(-1) !== n) return;
    // The last one: the comma after the last that stays goes too.
    let first = list.length - 1;
    while (first > 0 && this.out.has(list[first - 1]!) && this.e.list.some((x) => x.text === "" && x.start === list[first - 1]!.pos)) first--;
    start = list[first]!.pos;
    if (first > 0 && text[start - 1] === ",") this.e.delete(start - 1, start);
  }
  private list(n: ts.Node): ts.NodeArray<ts.Node> | undefined {
    const p = n.parent;
    return ts.isArrayLiteralExpression(p) ? p.elements : ts.isObjectLiteralExpression(p) ? p.properties : undefined;
  }
  /** An option (or a plugin) that cannot move: a `todo()` in the function of a hook, or in the place of anything else. */
  private leaveOut(n: ts.Node, what: string, because?: string): void {
    const why = because ? null : this.blocked(n, { imports: new Map(), decls: new Set() }, new Set());
    const name = ts.isObjectLiteralElementLike(n) ? nameOf(n) : undefined;
    const where = `${this.name}:${this.a.line(n)}`;
    const target = "Better Auth runs in the Auth Durable Object, without a Convex ctx: write it there from what `defineAuth((env) => …)` has (bindings, variables, fetch)";
    const needs = because ?? (why ? `it needs ${why}` : "what it holds is not known here");
    if (name !== undefined && HARMLESS.has(name) && n.parent && !this.path(n).includes(".") && this.idle(n)) {
      this.drop(n);
      this.manual.push({ node: n, message: `${what} was left out of ember/auth.config.ts: ${needs}. ${target}` });
      return;
    }
    const label = `${what.replaceAll("`", "")} (${where})`;
    /** An element of the list itself: Better Auth reads each one. */
    const isPlugin = !this.inPlugin && ts.isArrayLiteralExpression(n.parent) && this.lists.has(n.parent);
    const start = n.getStart(this.sf);
    if (ts.isSpreadAssignment(n)) {
      this.drop(n);
      this.open.delete(n);
      this.closed.push({ what: label, adds: "tables" });
    } else {
      this.forget(n, start, n.end);
      const key = ts.isObjectLiteralElementLike(n) && n.name ? `${n.name.getText(this.sf)}: ` : "";
      if (HOOK.test(this.path(n))) this.e.replace(start, n.end, `${key}async ${this.thrower(n, label)}`);
      else this.e.replace(start, n.end, `${key}${this.todo(label, isPlugin ? "plugin" : this.addsTables(n) ? "tables" : undefined)}`);
    }
    this.manual.push({ node: n, message: `${what} did not move to ember/auth.config.ts: ${needs}. ${HOOK.test(this.path(n)) ? "A `todo(…)` throws there, which does not refuse all that it guards (an `after` hook runs once the row is written), so `ember deploy` refuses" : "`todo(…)` is in its place, so auth does not load and `ember deploy` refuses,"} until you port it. ${target}` });
  }
  /** Whether what makes a value does nothing to the app: a call that may do more is a package's, and has nothing of the app's. */
  private idle(n: ts.Node): boolean {
    if (this.path_.pure(n)) return true;
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) return this.a.importOf(n.expression) !== undefined && this.path_.uses(n).length === 0;
    const parts = ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n) || ts.isPropertyAssignment(n) || ts.isSpreadAssignment(n) || ts.isSpreadElement(n) || ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isConditionalExpression(n);
    return parts && !ts.forEachChild(n, (x) => (this.idle(x) ? undefined : true));
  }
  /**
   * `() => { todo(…); }` in place of `n`. Not a plain throw: some callbacks' errors are only logged, or come after what
   * they guard, so the deploy has to refuse it (`authTodosLeft`).
   */
  private thrower(n: ts.Node, what: string): string {
    const at = n.getStart(this.sf);
    const pad = this.sf.text.slice(this.sf.text.lastIndexOf("\n", at - 1) + 1).slice(0, this.indentOf(at));
    return `() => {\n${pad}  ${this.todo(what, undefined)};\n${pad}}`;
  }
  /** Whether what is missing may add tables or fields: in a plugin, or in an option of `TABLES`. */
  private addsTables(n: ts.Node): boolean {
    if (this.inPlugin) return true;
    for (let p: ts.Node | undefined = n; p; p = p.parent) {
      const name = ts.isObjectLiteralElementLike(p) ? nameOf(p) : undefined;
      if (name !== undefined && TABLES.has(name)) return true;
    }
    return false;
  }
  /** `todo`, as the file imports it. */
  private get todoName(): string {
    return /\btodo\b/.test(this.sf.text) ? "emberTodo" : "todo";
  }
  private todo(what: string, adds: AuthTodoAdds | undefined): string {
    this.usesTodo = true;
    return `${this.todoName}(${JSON.stringify(what)}${adds ? `, ${JSON.stringify(adds)}` : ""})`;
  }
  /** The option a property is (`databaseHooks.user.create.before`), from the object literals around it. */
  private path(n: ts.Node): string {
    const names: string[] = [];
    for (let p: ts.Node | undefined = n; p && (ts.isObjectLiteralExpression(p) || ts.isObjectLiteralElementLike(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isParenthesizedExpression(p)); p = p.parent) {
      if (ts.isObjectLiteralElementLike(p)) names.unshift(nameOf(p) ?? "?");
    }
    return names.join(".");
  }
  private fixProperty(p: ts.ObjectLiteralElementLike, path: string): boolean {
    const name = nameOf(p);
    const at = name ? (path ? `${path}.${name}` : name) : path;
    if (ts.isPropertyAssignment(p)) return this.fix(p.initializer, at);
    if (ts.isMethodDeclaration(p)) {
      if (this.keep(p)) return true;
      this.stub(p, at, `${p.name.getText(this.sf)}: `);
      return true;
    }
    return this.keep(p);
  }
  /** Keeps `n` when it can move, with what it needs. */
  private keep(n: ts.Node): boolean {
    const need: Need = { imports: new Map(), decls: new Set() };
    if (this.blocked(n, need, new Set())) return false;
    for (const [m, specs] of need.imports) {
      const file = m.startsWith(".") ? resolveModule(this.files, "auth.config.ts", m) : undefined;
      if (!file) continue;
      (specs.size ? this.modules : this.later).add(file);
      const reads: ModuleReads = { env: new Map() };
      plainModule(this.files, file, this.read, reads);
      for (const [f, names] of reads.env) {
        if (this.moduleEnv.has(f)) continue;
        this.moduleEnv.set(f, names);
        this.dropped.push({ node: n, message: `ember/auth.config.ts imports ${f}, which reads ${[...names].sort().map((x) => `\`${x}\``).join(", ")} of the environment by itself: the Auth Durable Object has the Worker's variables there too. Set each one (\`ember env set\`)` });
      }
    }
    for (const [m, specs] of need.imports) this.need.imports.set(m, new Set([...(this.need.imports.get(m) ?? []), ...specs]));
    for (const d of need.decls) {
      this.need.decls.add(d);
      this.envReads(d);
      this.specifiers(d);
    }
    this.envReads(n);
    this.specifiers(n);
    return true;
  }
  /** Keeps `n`, or what of it can move: callbacks that cannot become stubs, options that cannot are left out. */
  private fix(n: ts.Expression, path: string): boolean {
    if (this.keep(n)) return true;
    const x = skipOuter(n);
    if (isFnNode(x)) {
      this.stub(x, path, "");
      return true;
    }
    if (ts.isObjectLiteralExpression(x)) {
      for (const p of x.properties) if (!this.fixProperty(p, path)) this.leaveOut(p, `\`${[path, nameOf(p) ?? this.short(p)].filter(Boolean).join(".")}\``);
      return true;
    }
    if (ts.isArrayLiteralExpression(x)) {
      for (const el of x.elements) if (!this.fix(el, path)) this.leaveOut(el, `\`${this.short(el)}\` of \`${path}\``);
      return true;
    }
    if (ts.isCallExpression(x) && this.path_.ofBetterAuth(x) && !this.blocked(x.expression, { imports: new Map(), decls: new Set() }, new Set())) {
      const callee = this.short(x.expression);
      return x.arguments.every((arg) => this.fix(arg, callee)) && this.keep(x.expression);
    }
    return false;
  }
  private stub(fn: FnNode, path: string, prefix: string): void {
    const why = this.blocked(fn, { imports: new Map(), decls: new Set() }, new Set());
    const from = `${this.name}:${this.a.line(fn)}`;
    this.forget(fn, fn.getStart(this.sf), fn.end);
    // Never `async`: Better Auth only logs what a sender's promise rejects with, and answers that the email went out (#1037). What it
    // throws as it is called goes to the client as an error.
    this.e.replace(fn.getStart(this.sf), fn.end, `${prefix}${this.thrower(fn, `${path} (${from})`)}`);
    this.manual.push({ node: fn, message: `the callback \`${path}\` uses ${why ?? "the Convex ctx"}, which ember/auth.config.ts does not have (Better Auth runs in the Auth Durable Object): a \`todo(…)\` is there, which throws when Better Auth calls it, and \`ember deploy\` refuses until you port it. Use what \`defineAuth((env) => …)\` has: a provider's HTTP API through fetch, a binding of \`env\`, or a function of the app with \`onShard(env, shard)\` of @freecorps/ember-auth` });
  }
  /** The object the variables are read from. */
  private get vars(): string {
    return ["vars", "envVars", "emberVars"].find((x) => !new RegExp(`\\b${x}\\b`).test(this.sf.text)) ?? "vars_";
  }
  /** The text is written in ember/auth.config.ts, at the root: a relative module it loads as it runs, or whose type it names, is named from there. */
  private specifiers(n: ts.Node): void {
    const visit = (x: ts.Node): void => {
      if (this.out.has(x) || this.envSeen.has(x)) return;
      const spec = ts.isImportTypeNode(x) && ts.isLiteralTypeNode(x.argument) && ts.isStringLiteral(x.argument.literal) ? x.argument.literal : loadedBy(x);
      if (spec) {
        this.envSeen.add(x);
        const { from } = this.moduleAt(spec);
        if (from !== spec.text) this.e.replace(spec.getStart(this.sf), spec.end, JSON.stringify(from));
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
  }
  /**
   * A variable that the options read and the app writes, wherever it does: `defineAuth` is given the variables as they were
   * deployed, and the Auth Durable Object does not run what the app does as it loads.
   */
  private written(files: Iterable<ts.SourceFile>): void {
    const own = this.need.imports.has("./_generated/server") ? undefined : this.envNames;
    const names = own && new Set([...own, ...[...this.moduleEnv.values()].flatMap((x) => [...x])]);
    if (names && !names.size) return;
    for (const sf of files) {
      for (const { node, name } of envWrites(this.a, sf)) {
        if (names && name !== undefined && !names.has(name)) continue;
        const what = name === undefined ? "variables of the environment" : `\`${name}\``;
        this.closed.push({ what: `${what.replaceAll("`", "")}, which ${this.a.where(node)} writes`, adds: "tables" });
        this.a.find(node, "manual", "auth-config", `\`${quiet(node)}\` writes ${what}, and Better Auth's options read ${name === undefined ? "the environment" : "it"}: they run in the Auth Durable Object, which is given the variables as they are deployed and never runs this. Write the value the options had in ember/auth.config.ts, or set the variable to it (\`ember env set\`). A \`todo(…)\` there makes \`ember deploy\` refuse until you do`);
      }
    }
  }
  /** `process.env` → `vars`, one typed object, so a test of it narrows it as it did (`vars.X ? { id: vars.X } : {}`). */
  private envReads(n: ts.Node): void {
    const visit = (x: ts.Node): void => {
      if (this.out.has(x) || this.envSeen.has(x)) return;
      if (this.isEnv(x)) {
        const r = readOf(x);
        const p = r?.node ?? x.parent;
        const name = r?.name;
        this.envSeen.add(x);
        if (name !== undefined && convexOnly(name)) {
          this.forget(p, p.getStart(this.sf), p.end);
          this.e.replace(p.getStart(this.sf), p.end, this.todo(`process.env.${name} (${this.name}:${this.a.line(p)})`, this.addsTables(p) ? "tables" : undefined));
          this.manual.push({ node: p, message: `\`process.env.${name}\` is set by Convex on every deployment, and Ember has no such variable, so an option that depends on it would change silently: write its value in ember/auth.config.ts, or read a variable of your own (\`ember env set\`). A \`todo(…)\` is in its place, and \`ember deploy\` refuses until you do` });
          return;
        }
        this.usesEnv = true;
        const names = name !== undefined ? [name] : namesIn(x);
        if (names) for (const v of names) this.envNames?.add(v);
        else this.envNames = undefined;
        this.e.replace(x.getStart(this.sf), x.end, this.vars);
        if (name === undefined) this.dropped.push({ node: x, message: `\`${this.short(p)}\`: the variables are read from the \`env\` of \`defineAuth((env) => …)\` now; set each one it reads (\`ember env set\`), since their names are not all in sight` });
        return;
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
  }

  // ------------------------------------------------------------------------------------------------- render

  private render(options: ts.ObjectLiteralExpression, organization: boolean, indexes: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>): string {
    const out: string[] = [
      `// Better Auth's options for this project's Auth Durable Object, from ${this.name} (\`ember migrate convex\`). Ember adds the`,
      "// database, the secret, the URL and the JWT.",
      `import { defineAuth${this.usesTodo || this.closed.length ? `, ${this.todoName === "todo" ? "todo" : `todo as ${this.todoName}`}` : ""} } from "@freecorps/ember-auth";`,
    ];
    for (const [m, specs] of [...this.need.imports].sort(([x], [y]) => (x < y ? -1 : 1))) {
      const all = [...specs].sort();
      for (const s of all.filter((x) => x.startsWith("* as "))) out.push(`import ${s} from ${JSON.stringify(m)};`);
      const named = all.filter((x) => !x.startsWith("* as "));
      if (named.length) out.push(`import { ${named.join(", ")} } from ${JSON.stringify(m)};`);
    }
    out.push("");
    const decls = [...this.need.decls].sort((x, y) => x.pos - y.pos).map((d) => this.dedent(this.e.renderWith(d.getStart(this.sf), d.end, []).replace(/^export /, ""), this.indentOf(d.getStart(this.sf))));
    const closed = this.closed.map((c) => `void ${this.todo(c.what, c.adds)};`);
    const moduleEnv = this.moduleEnv.size > 0 || this.need.imports.has("./_generated/server");
    const factory = this.usesEnv || moduleEnv || decls.length > 0 || closed.length > 0;
    let body = this.dedent(this.e.renderWith(options.getStart(this.sf), options.end, []), this.indentOf(options.end - 1));
    const settings = [...(organization ? [`replicate: { ${this.replicate(indexes)} }`] : []), ...this.ember];
    const note = organization ? "  // Better Auth's organization tables, copied read-only into each organization's shard (`auth:member`, …).\n" : "";
    const extra = settings.length ? `${note}  ember: { ${settings.join(", ")} },\n` : "";
    body = `${withLastComma(body).slice(0, -1).trimEnd()}\n${extra}}`;
    if (!factory) out.push(`export default defineAuth(${body});`);
    else {
      const env = [...decls, body].some((t) => /(^|[^.\w$])env(?![\w$:])/.test(t)) ? "authEnv" : "env";
      const pad = (s: string) => reindent(s, 2);
      out.push(`export default defineAuth((${this.usesEnv || moduleEnv ? env : ""}) => {`, ...(moduleEnv ? this.populated(env) : []), ...(this.usesEnv ? [`  const ${this.vars} = ${env} as Record<string, string | undefined>;`] : []), ...decls.map((d) => `  ${pad(d)}`), ...closed.map((c) => `  ${c}`), `  return ${pad(body)};`, "});");
    }
    return `${out.join("\n")}\n`;
  }
  /** Throws in a Worker where the variables that modules read by themselves are missing: an option would change silently. */
  private populated(env: string): string[] {
    const files = [...this.moduleEnv.keys()].sort();
    return [
      `  // ${files.length ? `${files.join(", ")} ${files.length > 1 ? "read" : "reads"}` : "The options read"} the environment outside this function, which a Worker has from compatibility date 2025-04-01.`,
      `  if (${env}.EMBER_PROJECT !== undefined && process.env.EMBER_PROJECT === undefined) {`,
      '    throw new Error("ember/auth.config.ts needs \\"compatibilityDate\\" 2025-04-01 or later in ember.json: before it, a module reads no variable as it loads");',
      "  }",
    ];
  }
  private replicate(indexes: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>): string {
    const of = (m: string) => {
      const list = [...(indexes.get(m) ?? [])].sort(([x], [y]) => (x < y ? -1 : 1));
      return list.length ? `{ indexes: { ${list.map(([n, f]) => `${n}: [${f.map((x) => JSON.stringify(x)).join(", ")}]`).join(", ")} } }` : undefined;
    };
    const rest = [...indexes.keys()].filter((m) => m !== "organization").sort();
    return [`organization: ${of("organization") ?? "true"}`, ...rest.flatMap((m) => (of(m) ? [`${m}: ${of(m)!}`] : []))].join(", ");
  }
  private indentOf(pos: number): number {
    const text = this.sf.text;
    const line = text.lastIndexOf("\n", pos - 1) + 1;
    return /^[ \t]*/.exec(text.slice(line))![0].length;
  }
  private dedent(text: string, by: number): string {
    return reindent(text, -by);
  }
}
