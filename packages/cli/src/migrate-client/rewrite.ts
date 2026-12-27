// One client file: which of its imports are Convex's, what they become, and what is left to a person. Only the text of
// a module's name is ever replaced.

import ts from "typescript";
import { idPatterns } from "../migrate/id-patterns.ts";
import { compatModule, type Native, nativeOf } from "./native.ts";
import { moduleOf, type Resolver, type Through } from "./find.ts";
import { BACKEND, CLIENT_MODULES, GUARD, GUARD_MODULE, isConvex, isHarness, LEFT, MODULES, NAME_HINTS, packageOf, START } from "./names.ts";

export type Severity = "manual" | "review";
export interface Finding {
  /** Relative to the current directory. */
  file: string;
  line: number;
  severity: Severity;
  code: string;
  message: string;
}
export interface Edit {
  start: number;
  end: number;
  text: string;
}
export interface FileResult {
  edits: Edit[];
  findings: Omit<Finding, "file">[];
  /** Modules of Convex's that the file imports from Ember now, and those whose code it goes on using. */
  moved: Set<string>;
  stayed: Set<string>;
  /** It uses the functions folder that was converted. */
  ours: boolean;
  needs: Set<string>;
  /** Imports that go on as they are: what they go through has to change. */
  through: (Through & { types: boolean })[];
  /** The app's own files that it imports. */
  imports: string[];
  /** It runs the functions with `convex-test`, itself or by a module of the functions folder. */
  harness: boolean;
  /** It imports a client of Convex's. */
  client: boolean;
  /** The lines with an import of `_generated` that resolves to no file: whose it is, only its name says. */
  nowhere: Set<number>;
  /** The line that imports `convexBetterAuthReactStart`, Convex's or the compat package's. */
  start?: number;
  /** It uses `keepTokenPrivate`, no test does. Where it uses it is not looked at (`src/start.ts`, the first middleware). */
  guards: boolean;
  /** The first line that imports from Convex or from the functions. */
  line: number;
  /** Packages that work with Convex's own client, with the line that imports each. */
  wrappers: Map<string, number>;
  /** `--native`: what the file takes of the compat package, before and after. Its needs are not in `needs`. */
  native?: Native;
}

/** What the modules of `_generated` give a client on Ember. */
const GENERATED: Readonly<Record<string, ReadonlySet<string>>> = { "_generated/api": new Set(["api", "internal"]), "_generated/dataModel": new Set(["Doc", "Id", "TableNames"]) };

/** A place that names a module. `names`: what it takes of it. */
interface Use {
  node: ts.StringLiteralLike;
  names: string[];
  /** Not everything that it takes can be read. */
  open?: boolean;
  /** `vi.mock`: what it gives in place of the module. */
  mock?: boolean;
  /** Has to stay: why. */
  stays?: string;
  /** Gone at run time. */
  types?: boolean;
}

const text = (n: ts.Node | undefined): string | undefined => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : undefined);
const unwrap = (n: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isAwaitExpression(n) ? unwrap(n.expression) : n);

/** `vi.mock`, `jest.requireActual`...: the functions of a test runner that take a module's name. */
const RUNNERS = new Set(["vi", "vitest", "jest", "mock"]);
const MOCKS = new Set(["mock", "doMock", "setMock", "unstable_mockModule", "module"]);
const TAKES_MODULE = new Set([...MOCKS, "unmock", "doUnmock", "dontMock", "deepUnmock", "importActual", "importMock", "requireActual", "requireMock", "createMockFromModule"]);

/** The names of an object pattern; undefined: it takes the rest too. */
function patternNames(p: ts.BindingName): string[] | undefined {
  if (!ts.isObjectBindingPattern(p)) return undefined;
  const names = p.elements.map((e) => (e.dotDotDotToken ? undefined : text(e.propertyName ?? e.name)));
  return names.every((n) => n !== undefined) ? names : undefined;
}

/** What is taken of the module that `call` (an `import()`, a `require()`) gives; undefined: not known. */
function takenOf(call: ts.Node): string[] | undefined {
  let n = call;
  while (ts.isAwaitExpression(n.parent) || ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent)) n = n.parent;
  const up = n.parent;
  if (ts.isExpressionStatement(up)) return [];
  // (`const later = import("m")`: a Promise, whose uses are not followed.)
  const later = n === call && ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword;
  if (ts.isVariableDeclaration(up) && up.initializer === n) return later ? undefined : (patternNames(up.name) ?? (ts.isIdentifier(up.name) ? namespaceNames(up.name) : undefined));
  if (ts.isPropertyAccessExpression(up) && up.expression === n) {
    if (later) {
      const then = up.name.text === "then" && ts.isCallExpression(up.parent) ? up.parent.arguments[0] : undefined;
      const p = then && (ts.isArrowFunction(then) || ts.isFunctionExpression(then)) ? then.parameters[0] : undefined;
      return p && (patternNames(p.name) ?? (ts.isIdentifier(p.name) ? namespaceNames(p.name) : undefined));
    }
    return [up.name.text];
  }
  return undefined;
}

/** The members taken of a module that `name` holds whole; undefined: it goes somewhere else as a whole. */
function namespaceNames(name: ts.Identifier): string[] | undefined {
  const names = new Set<string>();
  let whole = false;
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n.text === name.text && n !== name) {
      const up = n.parent;
      if (ts.isPropertyAccessExpression(up) && up.expression === n) names.add(up.name.text);
      else if (ts.isQualifiedName(up) && up.left === n) names.add(up.right.text);
      else if (ts.isElementAccessExpression(up) && up.expression === n && text(up.argumentExpression) !== undefined) names.add(text(up.argumentExpression)!);
      // (Another thing's member or property of the same name.)
      else if (!((ts.isPropertyAccessExpression(up) || ts.isPropertyAssignment(up) || ts.isJsxAttribute(up)) && up.name === n) && !(ts.isQualifiedName(up) && up.right === n)) whole = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(name.getSourceFile());
  return whole ? undefined : [...names];
}

/** What the factory of `vi.mock` gives; undefined: not known. */
function factoryNames(factory: ts.Expression | undefined): string[] | undefined {
  if (!factory || !(ts.isArrowFunction(factory) || ts.isFunctionExpression(factory))) return undefined;
  const body = factory.body;
  let given: ts.Expression | undefined = ts.isBlock(body) ? undefined : body;
  if (ts.isBlock(body)) {
    const returns: ts.ReturnStatement[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isReturnStatement(n)) returns.push(n);
      else if (!ts.isFunctionLike(n)) ts.forEachChild(n, visit);
    };
    visit(body);
    if (returns.length === 1) given = returns[0]!.expression;
  }
  given = given && unwrap(given);
  if (!given || !ts.isObjectLiteralExpression(given)) return undefined;
  const names: string[] = [];
  for (const p of given.properties) {
    // (`...actual`: the module's own, whichever it is.)
    if (ts.isSpreadAssignment(p)) {
      if (!/\b(importOriginal|importActual|requireActual)\b/.test(factory.getText()) || !/^(await\b|\(?await\b|actual|original|\w+\.(importActual|requireActual))/i.test(p.expression.getText())) return undefined;
      continue;
    }
    const name = text(p.name);
    if (name === undefined) return undefined;
    if (name !== "__esModule") names.push(name);
  }
  return names;
}

function usesOf(sf: ts.SourceFile): { uses: Use[]; computed: ts.Node[] } {
  const uses: Use[] = [];
  const computed: ts.Node[] = [];
  const add = (node: ts.Node | undefined, names: string[] | undefined, more: Partial<Use> = {}) => {
    if (node && ts.isStringLiteralLike(node)) uses.push({ node, names: names ?? [], ...(!names && { open: true }), ...more });
    else if (node && /convex/i.test(node.getText(sf))) computed.push(node);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) {
      const c = n.importClause;
      const b = c?.namedBindings;
      const named = b && ts.isNamedImports(b) ? b.elements.map((e) => (e.propertyName ?? e.name).text) : [];
      const whole = b && ts.isNamespaceImport(b) ? namespaceNames(b.name) : [];
      const types = !!c?.isTypeOnly || (!c?.name && !!b && ts.isNamedImports(b) && b.elements.length > 0 && b.elements.every((e) => e.isTypeOnly));
      add(n.moduleSpecifier, whole && [...(c?.name ? ["default"] : []), ...named, ...whole], { types });
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier) {
      const c = n.exportClause;
      add(n.moduleSpecifier, c && ts.isNamedExports(c) ? c.elements.map((e) => (e.propertyName ?? e.name).text) : undefined, { types: n.isTypeOnly });
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) add(n.moduleReference.expression, namespaceNames(n.name));
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) {
      let q = n.qualifier;
      while (q && ts.isQualifiedName(q)) q = q.left;
      add(n.argument.literal, q ? [q.text] : [], { types: true });
    } else if (ts.isModuleDeclaration(n) && ts.isStringLiteral(n.name)) add(n.name, [], { stays: "it declares types into the module: declare them into the one that takes its place" });
    else if (ts.isCallExpression(n)) {
      const f = n.expression;
      const arg = n.arguments[0];
      if (f.kind === ts.SyntaxKind.ImportKeyword) add(arg, takenOf(n));
      else if (ts.isIdentifier(f) && f.text === "require") add(arg, takenOf(n));
      else if (ts.isPropertyAccessExpression(f) && ts.isIdentifier(f.expression) && RUNNERS.has(f.expression.text) && TAKES_MODULE.has(f.name.text) && arg) {
        const mock = MOCKS.has(f.name.text);
        const factory = mock ? n.arguments[1] : undefined;
        // (`vi.mock(import("m"), …)`: the `import()` is visited below, and says no more than the name.)
        const literal = ts.isCallExpression(arg) && arg.expression.kind === ts.SyntaxKind.ImportKeyword ? arg.arguments[0] : arg;
        const names = factory && !ts.isObjectLiteralExpression(factory) ? factoryNames(factory) : mock ? [] : (takenOf(n) ?? []);
        add(literal, names, { ...(mock && { mock }) });
        n.arguments.forEach((a) => (a === arg ? undefined : visit(a)));
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { uses, computed };
}

/** Whether `keepTokenPrivate` is imported, from Ember's module or one of the app's that hands it on, and then used. */
function usesGuard(sf: ts.SourceFile): boolean {
  const locals = new Set<string>();
  let used = false;
  for (const n of sf.statements) {
    const c = ts.isImportDeclaration(n) && !n.importClause?.isTypeOnly ? n.importClause?.namedBindings : undefined;
    if (!c) continue;
    if (ts.isNamedImports(c)) for (const e of c.elements) if (!e.isTypeOnly && (e.propertyName ?? e.name).text === GUARD) locals.add(e.name.text);
    // (Taken whole and handed on, `guardOf(start)`: it may be.)
    if (ts.isNamespaceImport(c) && (n as ts.ImportDeclaration).moduleSpecifier.getText(sf).slice(1, -1) === GUARD_MODULE) used ||= namespaceNames(c.name)?.includes(GUARD) ?? true;
  }
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isTypeNode(n)) return;
    if (ts.isIdentifier(n) && locals.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) used = true;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return used;
}

export interface Context {
  resolver: Resolver;
  /** `module:function` (`files:generateUploadUrl`) of the functions that give an upload's address. */
  uploads: ReadonlySet<string>;
  /** Modules of the functions folder that work over `convex-test`. */
  harnesses: ReadonlySet<string>;
  native?: boolean;
}

const TEXTS: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/\.convex\.(cloud|site)\b/, "address", "an address of a Convex deployment: the address of the Ember app takes its place"],
  [/^ConvexError$|\[CONVEX\b|Uncaught (Convex)?Error|Server Error Called by client/, "error-text", "reads a Convex error by its text. On Ember `e.name` is `\"EmberError\"` and the messages are Ember's: use `e instanceof ConvexError` and `e.data`"],
];
const CLIENTS = new Set(["ConvexReactClient", "ConvexHttpClient", "ConvexClient", "BaseConvexClient", "ConvexQueryClient"]);

export function rewriteFile(file: string, source: string, cx: Context): FileResult {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /\.[cm]?tsx?$/.test(file) ? (file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS) : ts.ScriptKind.JSX);
  const r: FileResult = { edits: [], findings: [], moved: new Set(), stayed: new Set(), ours: false, needs: new Set(), through: [], imports: [], harness: false, client: false, guards: false, nowhere: new Set(), line: 1, wrappers: new Map() };
  const find = (n: ts.Node, severity: Severity, code: string, message: string) => {
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    if (!r.findings.some((f) => f.line === line && f.code === code && f.message === message)) r.findings.push({ line, severity, code, message });
  };
  const { uses, computed } = usesOf(sf);
  const known = uses.map((u) => {
    const specifier = u.node.text;
    const resolved = cx.resolver.resolve(specifier, file);
    const module = resolved === undefined ? undefined : cx.resolver.functionsModule(resolved);
    // By the file it means: an alias `convex/*` may be the app's own folder.
    const theirs = module === undefined && isConvex(specifier) && (resolved === undefined || /[/\\]node_modules[/\\]/.test(resolved));
    return { ...u, specifier, resolved, module, theirs };
  });

  r.ours = known.some((u) => u.module !== undefined || (u.resolved !== undefined && cx.resolver.ofEmber(u.resolved)));
  r.imports = known.flatMap((u) => (u.resolved !== undefined && u.module === undefined && !/[/\\]node_modules[/\\]/.test(u.resolved) ? [u.resolved] : []));
  r.harness = known.some((u) => isHarness(u.specifier) || (u.module !== undefined && cx.harnesses.has(moduleOf(u.resolved!))));
  r.client = known.some((u) => u.theirs && CLIENT_MODULES.has(u.specifier));
  const reactStart = "@convex-dev/better-auth/react-start";
  // (`open`: taken whole, as `make(start)` or `export *`. The name may be among what is used.)
  const start = known.find((u) => !u.mock && (u.names.includes(START) ? u.theirs || u.specifier === MODULES[reactStart]!.to : !!u.open && ((u.theirs && u.specifier === reactStart) || u.specifier === MODULES[reactStart]!.to)));
  if (start) r.start = sf.getLineAndCharacterOfPosition(start.node.getStart(sf)).line + 1;
  r.guards = !/\.(test|spec)\.\w+$|[/\\]__tests__[/\\]/.test(file) && usesGuard(sf);
  const first = known.find((u) => u.theirs || u.module !== undefined || isHarness(u.specifier));
  if (first) r.line = sf.getLineAndCharacterOfPosition(first.node.getStart(sf)).line + 1;
  /** Goes on using it: its types and its stylesheets hold no client. */
  const stay = (u: (typeof known)[number]) => {
    if (!u.types && !/\.(css|scss|less|svg|png|json)$/.test(u.specifier)) r.stayed.add(u.specifier);
  };

  const backend = known.filter((u) => u.module === "_generated/server" || (u.theirs && u.specifier === "convex/server" && u.names.some((n) => BACKEND.has(n))));
  if (backend.length && !r.client) {
    find(backend[0]!.node, "review", "backend", "backend code outside the functions folder: `ember migrate convex` converts such code, this command leaves the file as it is");
    return r;
  }

  const move = (u: (typeof known)[number], to: string) => {
    r.edits.push({ start: u.node.getStart(sf) + 1, end: u.node.getEnd() - 1, text: to });
  };
  const missing = (u: (typeof known)[number], names: ReadonlySet<string>, to: string) => {
    for (const n of new Set(u.names)) {
      if (names.has(n)) continue;
      const hint = NAME_HINTS[n];
      find(u.node, "manual", "name", `\`${n}\` of \`${u.specifier}\` is not in \`${to}\`: the import fails until it is replaced${hint ? ` (${hint})` : ""}`);
    }
  };
  const whole = (u: (typeof known)[number], to: string) => find(u.node, "review", "whole-module", `takes \`${u.specifier}\` as a whole: a name that \`${to}\` does not have is missing without a word if nothing type-checks it`);
  const compat: Parameters<typeof nativeOf>[1][number][] = [];
  for (const u of known) {
    const from = cx.native && u.module === undefined && !u.stays && (u.theirs || !isConvex(u.specifier)) ? compatModule(u.specifier) : undefined;
    if (from) compat.push({ node: u.node, from, names: u.open ? undefined : u.names, mock: !!u.mock, fromConvex: u.theirs });
    if (u.module !== undefined || u.theirs) {
      const lib = u.theirs ? MODULES[u.specifier] : undefined;
      const names = lib?.names ?? (u.module === undefined ? undefined : GENERATED[u.module]);
      const to = lib?.to ?? (u.module === undefined || u.module === "_generated/server" ? undefined : cx.resolver.inEmber(u.specifier, file, u.resolved!));
      if (u.stays) {
        find(u.node, "manual", "declare", `\`${u.specifier}\` stays: ${u.stays}`);
        continue;
      }
      if (u.module === "_generated/server") {
        find(u.node, "manual", "backend", `\`${u.specifier}\` is for backend code, and stays`);
        stay(u);
        continue;
      }
      const through = !to && u.module !== undefined ? cx.resolver.through(u.specifier, file, u.resolved!) : undefined;
      if (through) {
        r.through.push({ ...through, types: !!u.types });
        // What the module lacks is missing then too. (A mock follows the name: it is one of the module either way.)
        if (names && !u.mock) {
          const there = cx.resolver.emberName(u.module!);
          missing(u, names, there);
          if (u.open) whole(u, there);
        }
        continue;
      }
      if (!to) {
        if (u.theirs) {
          const why = LEFT.find(([m]) => m.test(u.specifier))?.[1];
          find(u.node, "manual", "module", `\`${u.specifier}\` stays: ${why ?? "nothing of Ember's takes its place by name"}`);
          if (u.specifier !== "convex") stay(u);
        } else find(u.node, "manual", "unresolved", `\`${u.specifier}\` stays: no import of \`${u.module}\` in the Ember functions folder resolves from here. If an alias or a package's \`exports\` leads to the Convex folder, make one that leads to Ember's`);
        continue;
      }
      if (u.mock && (u.open || (names && u.names.some((n) => !names.has(n))))) {
        const other = names ? u.names.filter((n) => !names.has(n)) : [];
        find(u.node, "manual", "mock", `the mock of \`${u.specifier}\` stays, and mocks nothing: the app imports \`${to}\` now. ${other.length ? `It gives ${other.map((n) => `\`${n}\``).join(", ")}, which is not there` : "What it gives cannot be read here"}`);
        continue;
      }
      move(u, to);
      if (names) missing(u, names, to);
      if (u.open && names) whole(u, to);
      if (lib) {
        r.moved.add(u.specifier);
        if (!from) for (const n of lib.needs) r.needs.add(n);
      }
    } else if (u.resolved === undefined && /(^|\/)_generated\/(api|dataModel|server)(\.js)?$/.test(u.specifier)) {
      r.nowhere.add(sf.getLineAndCharacterOfPosition(u.node.getStart(sf)).line + 1);
      find(u.node, "manual", "unresolved", `\`${u.specifier}\` stays: it resolves to no file. Install the dependencies first, and give \`tsconfig.json\` the aliases of the bundler and of the tests (of their own configs only those are read that are a plain path, \`fileURLToPath(new URL(…))\` or \`path.resolve(__dirname, …)\`)`);
    } else if (u.resolved !== undefined && /[/\\]_generated[/\\](api|dataModel|server)\.[a-z.]+$/.test(u.resolved) && !cx.resolver.ofEmber(u.resolved)) {
      find(u.node, "manual", "other-app", `\`${u.specifier}\` stays: it is of another functions folder than the one that was converted`);
      stay(u);
    } else if (/^(@[^/]+\/)?[a-z0-9]/i.test(u.specifier) && !u.specifier.startsWith("@freecorps/")) {
      const name = packageOf(u.specifier);
      if (!r.wrappers.has(name) && cx.resolver.dependsOnConvex(name, file)) r.wrappers.set(name, sf.getLineAndCharacterOfPosition(u.node.getStart(sf)).line + 1);
    }
  }
  if (cx.native) r.native = nativeOf(sf, compat);
  for (const n of computed) find(n, "manual", "computed", "the name of a module of Convex's is put together at run time: it stays");
  for (const d of sf.typeReferenceDirectives) if (isConvex(d.fileName)) r.findings.push({ line: sf.getLineAndCharacterOfPosition(d.pos).line + 1, severity: "manual", code: "module", message: `\`/// <reference types="${d.fileName}" />\` stays` });

  /** Constructors of Convex's clients, by the name they have here. */
  const clients = new Set<string>();
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || !s.importClause?.namedBindings || !ts.isNamedImports(s.importClause.namedBindings) || !isConvex(text(s.moduleSpecifier) ?? "")) continue;
    for (const e of s.importClause.namedBindings.elements) if (CLIENTS.has((e.propertyName ?? e.name).text)) clients.add(e.name.text);
  }
  const chain = (n: ts.Expression): string[] | undefined => {
    if (ts.isIdentifier(n)) return [n.text];
    const name = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isElementAccessExpression(n) ? text(n.argumentExpression) : undefined;
    const before = name !== undefined && (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) ? chain(n.expression) : undefined;
    return before && [...before, name!];
  };
  /** `VITE_CONVEX_URL`: by its own name, or by where it is read. */
  const setting = (n: ts.Node, name: string | undefined, from: readonly string[] | undefined) => {
    if (name === undefined || !/CONVEX/.test(name)) return;
    if (/CONVEX\w*_(URL|SITE|ORIGIN|HOST|ADDRESS|ENDPOINT)(_|$)/.test(name)) find(n, "review", "env", `\`${name}\` has to hold the address of the Ember app wherever this runs`);
    else if (from?.some((p) => /^env$/i.test(p))) find(n, "review", "env", `\`${name}\` is a setting of Convex's: see what reads it`);
  };
  const visit = (n: ts.Node): void => {
    const literal = ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isRegularExpressionLiteral(n) || ts.isJsxText(n) ? n.text : undefined;
    if (literal !== undefined) for (const [re, code, message] of TEXTS) if (re.test(ts.isRegularExpressionLiteral(n) ? literal.replace(/\\/g, "") : literal)) find(n, "manual", code, message);
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
      const path = chain(n);
      setting(n, ts.isPropertyAccessExpression(n) ? n.name.text : text(n.argumentExpression), n.expression.getText(sf).split("."));
      if (path && cx.uploads.has(`${path.slice(1, -1).join("/")}:${path.at(-1)}`)) {
        find(n, "manual", "upload", `\`${path.join(".")}\` gives an upload ticket on Ember, not a URL to POST to: \`convex.ember.files.upload(file, { mutation: ${path.join(".")} })\` does the whole upload`);
        return;
      }
    }
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const of = n.parent.parent;
      setting(n, text(n.propertyName ?? n.name), ts.isVariableDeclaration(of) ? of.initializer?.getText(sf).split(".") : undefined);
    }
    ts.forEachChild(n, visit);
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && clients.has(n.expression.text) && n.arguments?.[0]) {
      const a = n.arguments[0];
      const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
      const [from, to] = [line(a.getStart(sf)), line(a.getEnd())];
      const said = r.findings.some((f) => (f.code === "env" || f.code === "address") && f.line >= from && f.line <= to) || (n.expression.text === "ConvexQueryClient" && !ts.isStringLiteralLike(a));
      if (!said) find(a, "review", "address", `\`${a.getText(sf).slice(0, 60)}\` has to be the address of the Ember app`);
    }
  };
  visit(sf);
  for (const { node, message } of idPatterns(sf)) find(node, "review", "id-pattern", message);
  r.findings.sort((a, b) => a.line - b.line);
  return r;
}

export const applyEdits = (source: string, edits: readonly Edit[]): string => [...edits].sort((a, b) => b.start - a.start).reduce((s, e) => s.slice(0, e.start) + e.text + s.slice(e.end), source);
