// The tests of the functions (`convex-test`), for `ember migrate convex` (those in the functions folder) and
// `ember migrate convex-client` (those beside it). A test is no code of the app: only what it imports changes, the globs that
// load the functions, and how a component is installed (`t.registerComponent(...)` → `register(t)`). Its functions stay as
// they are: `@freecorps/ember-testing/convex-test` runs what they do in `t.run`, awaits included.

import ts from "typescript";
import { keyOf, type Finding } from "./analyze.ts";
import { EMBER_SERVER, EMBER_VALUES, RENAME_NOTES, RENAMED, SAME_NAME, VALUES_ONLY } from "./apis.ts";
import { type ComponentEntry, entryOf, installOf, nameIn } from "./component-calls.ts";
import { COMPONENT_ENTRIES } from "./component-entries.ts";
import { findLocalComponents, type LocalComponent } from "./components.ts";
import { readConvexAppConfig } from "./env.ts";
import { syncCalls } from "./test-sync.ts";

/** What gives `components.<Better Auth>` its type in a test. No module of functions: its name has two dots. */
export const TEST_COMPONENTS = "test.components";
const TESTING = "@freecorps/ember-testing";
const AUTH = "@freecorps/ember-auth";
const BETTER_AUTH = "@convex-dev/better-auth";
/** What the `/test` module of a component exports, Convex's and Ember's. */
const TEST_NAMES = new Set(["default", "register", "schema", "modules"]);
/** What `convex-test` exports, and Ember's module too. */
const HARNESS_NAMES = new Set(["convexTest", "defineTestApp", "TestConvex", "TestConvexForDataModel", "TestConvexForDataModelAndIdentity", "TestConvexRoot", "ComponentRegistration", "TestIdentity"]);
/** The types that `convex-test` has for what Ember's harness refuses, with an error that says what to do. */
const OF_REFUSED: Readonly<Record<string, string>> = { TestApp: "defineTestApp", TestAppDefinition: "defineTestApp", DeploymentJwk: "t.jwks", DeploymentJwks: "t.jwks" };
/** Names that move from the module of `_generated` that Convex has them in to `_generated/server`. */
const TO_SERVER: Readonly<Record<string, string>> = { "_generated/api": "components", "_generated/dataModel": "DataModel" };

/** The Ember package whose `/test` stands for that of a Convex component. */
export const testPackage = (from: string): string | undefined => (from === BETTER_AUTH ? AUTH : Object.hasOwn(COMPONENT_ENTRIES, from) ? COMPONENT_ENTRIES[from]!.to : undefined);

const CODE = /\.([cm]?ts|tsx|[cm]?js|jsx)$/;
/** More than one dot in its name: `test.setup.ts`. Convex deploys none. */
const hasDots = (f: string): boolean => f.slice(f.lastIndexOf("/") + 1).replace(CODE, "").includes(".");
const NAMED = /\.(test|spec)\.[a-z]+$/;
const RUNNER = /^(convex-test|vitest|bun:test|node:test|@jest\/globals)(\/|$)/;
const COMPONENT_TEST = /^@convex-dev\/[^/]+\/test$/;

/**
 * The files of the functions folder that only tests use. One that a deployed module imports is the app's, whatever its name.
 * Convex deploys a file with one dot in its name, so one that may register a function is the app's too, whatever it
 * imports: nothing need import it, and as a test its functions would stay as they are without a word. (A component's
 * `/test` runs in Convex as well, and makes no test of such a file.)
 * `resolve`: the file of the folder that an import means.
 */
export function testFiles(files: readonly string[], textOf: (f: string) => string, resolve: (from: string, specifier: string) => string | undefined): Set<string> {
  const importsOf = new Map(files.map((f) => [f, ts.preProcessFile(textOf(f), true, true).importedFiles.map((i) => i.fileName)]));
  const isTest = (f: string): boolean => {
    if (NAMED.test(f) || (hasDots(f) && importsOf.get(f)!.some((m) => RUNNER.test(m) || COMPONENT_TEST.test(m)))) return true;
    const runs = importsOf.get(f)!.some((m) => RUNNER.test(m));
    if (!runs && !/\bimport\.meta\b/.test(textOf(f))) return false;
    const sf = ts.createSourceFile(f, textOf(f), ts.ScriptTarget.Latest, true);
    return (runs || hasGlob(sf)) && (hasDots(f) || !mayRegister(sf));
  };
  const own = new Set(files.filter(isTest));
  if (!own.size) return own;
  const candidates = new Set(files.filter((f) => own.has(f) || hasDots(f)));
  const reach = (from: Iterable<string>, into: ReadonlySet<string>): Set<string> => {
    const all = new Set(from);
    for (const f of all) for (const m of importsOf.get(f)!) {
      const to = resolve(f, m);
      if (to !== undefined && into.has(to)) all.add(to);
    }
    return all;
  };
  const deployed = reach(files.filter((f) => !candidates.has(f)), new Set(files));
  const left = new Set([...candidates].filter((f) => !deployed.has(f)));
  return new Set([...reach([...own].filter((f) => left.has(f)), left)].sort());
}

const hasGlob = (n: ts.Node): boolean => !!globAt(n) || !!ts.forEachChild(n, hasGlob);
const BUILDER = /^(internal)?(query|mutation|action)$|^httpAction$/i;

/**
 * Whether a module may export a function of Convex's: it imports a builder of `_generated/server`, or exports what a call
 * gives, or what a package has. Not so: `import.meta.glob(...)`, and calls of a test runner, of `convex-test`, of a
 * component's `/test` and of globals. (`authedQuery({ ... })`, `crud(schema, "books")` and `newUser("Ana")` look the same.)
 */
function mayRegister(sf: ts.SourceFile): boolean {
  const ofTests = (m: string) => RUNNER.test(m) || COMPONENT_TEST.test(m);
  /** Name → the module that it is of, or what it is declared as here. */
  const names = new Map<string, string | ts.Node>();
  const bind = (n: ts.BindingName, to: ts.Node): void => {
    if (ts.isIdentifier(n)) names.set(n.text, to);
    else for (const e of n.elements) if (ts.isBindingElement(e)) bind(e.name, to);
  };
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const from = (st.moduleSpecifier as ts.StringLiteral).text;
      const c = st.importClause;
      const b = c?.namedBindings;
      if (c?.name) names.set(c.name.text, from);
      if (b && ts.isNamespaceImport(b)) names.set(b.name.text, from);
      else if (b) for (const s of b.elements) {
        names.set(s.name.text, from);
        if (!c.isTypeOnly && !s.isTypeOnly && /(^|\/)_generated\/server(\.js)?$/.test(from) && BUILDER.test((s.propertyName ?? s.name).text)) return true;
      }
    } else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) bind(d.name, d.initializer ?? d);
    else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) names.set(st.name.text, st);
  }
  /** Whose what is called is, or the object that it is a member of: the test runner's, a global or a literal (`own`), or not known. Followed through the constants of the file. */
  const calledOf = (n: ts.Expression, steps = 0): "tests" | "own" | undefined => {
    let root = unwrap(n);
    while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root) || ts.isCallExpression(root) || ts.isNewExpression(root) || ts.isAwaitExpression(root)) root = unwrap(root.expression);
    if (ts.isMetaProperty(root) || ts.isLiteralExpression(root) || ts.isArrayLiteralExpression(root)) return "own";
    if (!ts.isIdentifier(root)) return undefined;
    const to = names.get(root.text);
    if (to === undefined) return "own";
    if (typeof to === "string") return ofTests(to) ? "tests" : undefined;
    return steps < 20 && ts.isExpression(to) ? calledOf(to, steps + 1) : undefined;
  };
  const seen = [new Set<ts.Node>(), new Set<ts.Node>()];
  /** Whether a function may be in what an expression gives. `given`: to a call, which may call what it is given (`names.map(authedQuery)`). */
  const may = (n: ts.Node, given = false): boolean => {
    if (seen[+given]!.has(n) || ts.isTypeNode(n)) return false;
    seen[+given]!.add(n);
    // (What a function does when it is called makes no export of the module.)
    if ((ts.isFunctionLike(n) && !given) || ts.isClassLike(n)) return false;
    if (globAt(n)) return false;
    if (ts.isIdentifier(n)) return isUse(n) && ofName(n.text, given);
    if (!ts.isCallExpression(n)) return !!ts.forEachChild(n, (c) => may(c, given));
    const whose = calledOf(n.expression);
    return !whose || may(n.expression, given) || n.arguments.some((a) => may(a, whose === "own"));
  };
  const ofName = (name: string, given = false): boolean => {
    const to = names.get(name);
    // (A name of the app's own modules, handed on: the module that has it is converted.)
    return typeof to === "string" ? (given || !/^\.\.?(\/|$)/.test(to)) && !ofTests(to) : !!to && may(to, given);
  };
  return sf.statements.some((st) => {
    if (ts.isExportAssignment(st)) return may(st.expression);
    if (ts.isExportDeclaration(st)) {
      if (st.isTypeOnly) return false;
      const from = textOf(st.moduleSpecifier);
      if (from !== undefined) return !/^\.\.?(\/|$)/.test(from) && !ofTests(from);
      return !!st.exportClause && ts.isNamedExports(st.exportClause) && st.exportClause.elements.some((e) => !e.isTypeOnly && ofName((e.propertyName ?? e.name).text));
    }
    return ts.isVariableStatement(st) && !!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) && st.declarationList.declarations.some((d) => !!d.initializer && may(d.initializer));
  });
}

export interface TestEdit {
  start: number;
  end: number;
  text: string;
}
export type TestFinding = Omit<Finding, "file" | "severity"> & { severity: "manual" | "review" };
export interface TestResult {
  edits: TestEdit[];
  findings: TestFinding[];
  /** The packages that it imports from now on. */
  needs: Set<string>;
  /** Change → how many. */
  counts: Map<string, number>;
  /** It has `components` from `test.components`, which has to be there. */
  components: boolean;
  /** What it takes of modules of the app, to be compared with what they export now. */
  taken: Array<{ module: string; name: string; specifier: string; line: number }>;
}
/** Where a test is, and what the app around it has. */
export interface TestPlace {
  /** The module of the functions folder that a specifier means (`_generated/api`, `lib/seats`). */
  moduleOf(specifier: string): string | undefined;
  /** The same module's specifier once the app is converted; undefined: there is none. */
  moved(specifier: string): string | undefined;
  /** A pattern of `import.meta.glob`, for the converted folder; undefined: it is not known what it means there. */
  glob(pattern: string): string | undefined;
  /** The text of a module that the conversion changes, before and after, as far as they are known; undefined for one that only tests have. */
  sources?(module: string): { was?: string; now?: string } | undefined;
  components: TestComponents;
}
export interface TestComponents {
  /** The names that the app has Better Auth's component by. */
  auth: ReadonlySet<string>;
  /** The folders of the app's own components, which are not converted; Better Auth's is one of them when it is a folder. */
  local: ReadonlyArray<Pick<LocalComponent, "dir" | "name">>;
  /** The components of packages that Ember has, by the name that the app has each by. */
  entries: ReadonlyMap<string, ComponentEntry>;
  /** Modules with the functions of `triggersApi()`. */
  triggers: ReadonlySet<string>;
}

/** What the tests of an app may install, from its functions folder. `files`: relative to it. */
export function testComponents(src: string, files: string[], textOf: (f: string) => string): TestComponents {
  const local = findLocalComponents(src, files);
  const auth = new Set(local.filter((c) => c.files.some((f) => CODE.test(f) && textOf(f).includes(BETTER_AUTH))).map((c) => c.name));
  const config = files.find((f) => /^convex\.config\.(ts|js)$/.test(f));
  const entries = new Map<string, ComponentEntry>();
  for (const c of config ? readConvexAppConfig(config, textOf(config)).installed : []) {
    const entry = installOf(c.module);
    if (c.name !== null && c.module.startsWith(`${BETTER_AUTH}/`)) auth.add(c.name || "betterAuth");
    if (c.name !== null && entry) entries.set(c.name || entry.component.name, entry);
  }
  const triggers = files.filter((f) => CODE.test(f) && /\.\s*triggersApi\s*\(/.test(textOf(f))).map((f) => f.replace(CODE, ""));
  return { auth, local, entries, triggers: new Set(triggers) };
}

interface Spec {
  imported: string;
  local: string;
  type: boolean;
  node: ts.Node;
}
const textOf = (n: ts.Node | undefined): string | undefined => (n && (ts.isStringLiteralLike(n) || ts.isIdentifier(n)) ? n.text : undefined);
/** `import.meta.glob(...)` */
const globAt = (n: ts.Node | undefined): ts.CallExpression | undefined =>
  n && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "glob" && ts.isMetaProperty(n.expression.expression) ? n : undefined;
const unwrap = (n: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) ? unwrap(n.expression) : n);
/** The strings of a pattern, or of a list of them. */
const patternsOf = (n: ts.Expression | undefined): ts.StringLiteralLike[] => (!n ? [] : ts.isStringLiteralLike(n) ? [n] : ts.isArrayLiteralExpression(n) ? n.elements.filter(ts.isStringLiteralLike) : []);
/** A pattern that leaves out names with two dots, as Convex's documentation had it: `./**\/!(*.*.*)*.*s`. */
const NO_DOTS = /!\(\*\.\*\.\*\)/;
/** `auth.config.ts`, `{auth,convex}.config.ts`, `{auth.config,convex.config}.ts`: the configs of the functions folder and nothing else. */
const CONFIGS = /^(?:(?:auth|convex|ember)\.config|\{(?:auth|convex|ember)(?:,(?:auth|convex|ember))*\}\.config|\{(?:auth|convex|ember)\.config(?:,(?:auth|convex|ember)\.config)*\})\.[^/]+$/;

export function rewriteTest(sf: ts.SourceFile, place: TestPlace): TestResult {
  const r: TestResult = { edits: [], findings: [], needs: new Set(), counts: new Map(), components: false, taken: [] };
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const find = (n: ts.Node, severity: TestFinding["severity"], code: string, message: string) => void r.findings.push({ line: lineOf(n), severity, code, message });
  const count = (what: string) => void r.counts.set(what, (r.counts.get(what) ?? 0) + 1);
  const replace = (n: ts.Node, text: string) => void r.edits.push({ start: n.getStart(sf), end: n.end, text });
  const { auth, local, entries, triggers } = place.components;
  const folderOf = (module: string | undefined) => (module === undefined ? undefined : local.find((c) => module === c.dir || module.startsWith(`${c.dir}/`)));

  const uses = new Map<string, ts.Identifier[]>();
  const calls: ts.CallExpression[] = [];
  const loops: ts.ForOfStatement[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) return;
    if (ts.isIdentifier(n) && isUse(n)) uses.set(n.text, [...(uses.get(n.text) ?? []), n]);
    if (ts.isCallExpression(n)) calls.push(n);
    if (ts.isForOfStatement(n) && n.awaitModifier) loops.push(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);

  const imports = sf.statements.filter(ts.isImportDeclaration).map((d) => {
    const c = d.importClause;
    const specs: Spec[] = [];
    if (c?.name) specs.push({ imported: "default", local: c.name.text, type: c.isTypeOnly, node: c.name });
    const b = c?.namedBindings;
    if (b && ts.isNamespaceImport(b)) specs.push({ imported: "*", local: b.name.text, type: c.isTypeOnly, node: b });
    else if (b) for (const s of b.elements) specs.push({ imported: (s.propertyName ?? s.name).text, local: s.name.text, type: c.isTypeOnly || s.isTypeOnly, node: s });
    const from = (d.moduleSpecifier as ts.StringLiteral).text;
    return { d, from, specs, module: place.moduleOf(from) };
  });
  const importOf = (name: string) => imports.find((i) => i.specs.some((s) => s.local === name));

  // `t.registerComponent(name, schema, glob)`
  const gone = new Set<ts.Identifier>();
  const taken = new Set(uses.keys());
  for (const i of imports) for (const s of i.specs) taken.add(s.local);
  const registers = new Map<string, string>();
  /** The package's `register`, under a name that the file does not have. */
  const registerOf = (pkg: string): string => {
    let name = registers.get(pkg);
    if (!name) {
      const base = `register${pkg.replace(/^@freecorps\/ember-/, "").replace(/(^|-)(\w)/g, (_, __, c: string) => c.toUpperCase())}`;
      for (name = base; taken.has(name); ) name += "_";
      taken.add(name);
      registers.set(pkg, name);
      r.needs.add(pkg);
    }
    return name;
  };
  /** The call of `import.meta.glob` that an argument is, or a constant of the file holds. */
  const globOf = (e: ts.Expression | undefined): { call: ts.CallExpression; held?: ts.VariableStatement } | undefined => {
    const x = e && unwrap(e);
    const direct = globAt(x);
    if (direct) return { call: direct };
    if (!x || !ts.isIdentifier(x)) return undefined;
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st) || st.declarationList.declarations.length !== 1) continue;
      const [d] = st.declarationList.declarations;
      const init = globAt(d!.initializer && unwrap(d!.initializer));
      if (init && textOf(d!.name) === x.text) return { call: init, held: st };
    }
    return undefined;
  };
  const removed = new Set<ts.Node>();
  for (const call of calls) {
    if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== "registerComponent" || call.arguments.length < 2) continue;
    const [name, schema, glob] = call.arguments;
    const called = textOf(ts.isStringLiteralLike(name!) ? name : undefined);
    const by = schema && ts.isIdentifier(unwrap(schema)) ? importOf((unwrap(schema) as ts.Identifier).text) : undefined;
    const held = globOf(glob);
    const patterns = held ? patternsOf(held.call.arguments[0]).map((p) => p.text) : [];
    const folder = folderOf(by?.module);
    const isAuth = (called !== undefined && auth.has(called)) || (!!folder && auth.has(folder.name));
    const npm = [by?.from ?? "", ...patterns].flatMap((s) => /(?:^|\/)(@convex-dev\/[^/]+)\//.exec(s)?.[1] ?? [])[0];
    // (`workpool.schema`, of a `/test` module: Ember's has the same.)
    if (!isAuth && by && npm && testPackage(npm) && by.from === `${npm}/test`) continue;
    const pkg = isAuth ? AUTH : npm && testPackage(npm);
    if (!pkg) {
      const what = folder ? `the app's own component \`${folder.name}\` (${folder.dir}/) is not converted` : npm ? `${npm} has no counterpart with a \`/test\` module` : undefined;
      if (what) find(call, "manual", folder ? "local-component" : "convex-component", `${what}, so this install has nothing to install: \`t.registerComponent\` takes an Ember component, one that a module of the glob makes with \`defineComponent({ schema })\``);
      continue;
    }
    if (called?.includes("/")) {
      find(call, "manual", "convex-component", `\`${called}\`: a component inside another comes with it on Ember. Remove this call, and register \`${called.split("/")[0]}\``);
      continue;
    }
    const usual = pkg === AUTH ? "betterAuth" : Object.values(COMPONENT_ENTRIES).find((e) => e.to === pkg)!.component.name;
    replace(call, `${registerOf(pkg)}(${call.expression.expression.getText(sf)}${called === usual ? "" : `, ${name!.getText(sf)}`})`);
    count("t.registerComponent → register(t)");
    for (const a of [schema, glob]) {
      const visitGone = (n: ts.Node): void => {
        if (ts.isIdentifier(n)) gone.add(n);
        ts.forEachChild(n, visitGone);
      };
      if (a) visitGone(a);
    }
    if (held?.held && !held.held.modifiers?.length && uses.get(textOf(held.held.declarationList.declarations[0]!.name)!)!.every((u) => gone.has(u))) {
      const st = held.held;
      if (!removed.has(st)) r.edits.push(wholeLine(sf, st));
      removed.add(st);
    } else if (held && !held.held) removed.add(held.call);
  }
  // `await t.mutation(internal.authTriggers.onCreate, ...)`: before the imports, which may lose the last use of a name by it.
  const isTrigger = (n: ts.Node): boolean => {
    if (!triggers.size || !ts.isPropertyAccessExpression(n) || !/^on(Create|Update|Delete)$/.test(n.name.text)) return false;
    const [root, ...path] = n.expression.getText(sf).split(".");
    return path.length > 0 && triggers.has(path.join("/")) && !!importOf(root!)?.specs.some((s) => s.local === root && (s.imported === "internal" || s.imported === "api"));
  };
  const works = (n: ts.Node): boolean => ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isAwaitExpression(n) || ts.isYieldExpression(n) || ts.isTaggedTemplateExpression(n) || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) || !!ts.forEachChild(n, works);
  for (const call of calls) {
    const [fn, ...rest] = call.arguments;
    if (!fn || !isTrigger(fn) || rest.some(works) || !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== "mutation") continue;
    // `t`, or `t.withIdentity({ ... })`.
    let on = call.expression.expression;
    while (ts.isCallExpression(on) && ts.isPropertyAccessExpression(on.expression) && on.expression.name.text === "withIdentity" && !on.arguments.some(works)) on = on.expression.expression;
    const st = (ts.isAwaitExpression(call.parent) ? call.parent : call).parent;
    if (!ts.isIdentifier(on) || !ts.isExpressionStatement(st) || !(ts.isBlock(st.parent) || ts.isSourceFile(st.parent) || ts.isCaseOrDefaultClause(st.parent))) continue;
    r.edits.push(wholeLine(sf, st));
    removed.add(st);
    const visitGone = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) gone.add(n);
      ts.forEachChild(n, visitGone);
    };
    visitGone(st);
    count("calls of Better Auth's triggers by hand, removed");
    find(st, "review", "auth-trigger", `\`${fn.getText(sf)}\` was called by hand here, and the call is removed: Ember has no such function, and runs the app's triggers itself on each row that the test writes with \`adapter.*\`. If the test writes no such row, make it do so`);
  }
  const isRemoved = (n: ts.Node): boolean => {
    for (let x: ts.Node | undefined = n; x; x = x.parent) if (removed.has(x)) return true;
    return false;
  };
  const isLeft = (name: string) => (uses.get(name) ?? []).some((u) => !gone.has(u));
  /** A name that nothing uses once the installs are gone. */
  const isEmptied = (name: string) => (uses.get(name)?.length ?? 0) > 0 && !isLeft(name);

  /** `components.agent.threads.getThread`, of a function that Ember's component does not have. */
  const notInEntry = (components: ts.Expression): void => {
    const path: string[] = [];
    let e = components;
    for (; path.length < 3 && ts.isPropertyAccessExpression(e.parent) && e.parent.expression === e; e = e.parent) path.push(e.parent.name.text);
    const [name, module, fn] = path;
    const entry = name === undefined ? undefined : entries.get(name);
    if (!entry || module === undefined || fn === undefined) return;
    const functions = Object.hasOwn(entry.component.functions, module) ? entry.component.functions[module]! : {};
    if (!Object.hasOwn(functions, fn)) find(e, "manual", "convex-component", `\`${e.getText(sf)}\`: the component of ${entry.to}/convex has no such function, or one with other arguments or another result. "Coming from Convex" in its README says what there is`);
  };

  // Imports.
  const more = [...registers].map(([pkg, name]) => `import { register as ${name} } from "${pkg}/test";`);
  let last: ts.ImportDeclaration | undefined;
  for (const { d, from, specs: all, module } of imports) {
    const specs = all.filter((s) => !isEmptied(s.local));
    if (all.length && !specs.length) {
      r.edits.push(wholeLine(sf, d));
      continue;
    }
    last = d;
    /** By the module that has them now. */
    const to = new Map<string, Spec[]>();
    const put = (m: string, s: Spec, imported = s.imported) => void to.set(m, [...(to.get(m) ?? []), { ...s, imported }]);
    /** `import "module"`, for what it does. */
    const bare = (m: string) => void (all.length || to.set(m, [{ imported: "", local: "", type: false, node: d }]));
    let what = "imports";
    const pkg = /^(@convex-dev\/[^/]+)\/test$/.exec(from)?.[1];
    const entry = pkg ? undefined : entryOf(from);
    if (module !== undefined) {
      const folder = folderOf(module);
      if (folder) {
        find(d, "manual", auth.has(folder.name) ? "auth-import" : "component-import", `${specs.map((s) => `\`${s.local}\``).join(", ") || "the module"} (${from}): the folder ${folder.dir}/ is not in the converted app, and this import fails until it is gone${auth.has(folder.name) ? ". The tables are those of ember/auth.config.ts, and a row's type is `AuthDoc` of @freecorps/ember-auth/test" : ""}`);
        continue;
      }
      const now = place.moved(from);
      if (now === undefined) {
        find(d, "manual", "unresolved", `\`${from}\` stays: the converted folder has no such module, or no import of it resolves from here`);
        continue;
      }
      const beside = (m: string) => now.replace(/_generated\/\w+(?=(\.\w+)?$)/, m);
      for (const s of specs) {
        if (TO_SERVER[module] === s.imported) {
          const mine = s.imported === "components" && namesOfAuth(uses.get(s.local) ?? [], auth);
          if (mine) r.components = true;
          if (s.imported === "components") for (const u of uses.get(s.local) ?? []) notInEntry(u);
          put(mine ? beside(TEST_COMPONENTS) : beside("_generated/server"), s);
        } else {
          put(now, s);
          if (!module.startsWith("_generated/") && s.imported !== "*") r.taken.push({ module, name: s.imported, specifier: from, line: lineOf(s.node) });
        }
        if (TO_SERVER[module] && s.imported === "*" && (uses.get(s.local) ?? []).some((u) => ts.isPropertyAccessExpression(u.parent) && u.parent.name.text === TO_SERVER[module])) find(s.node, "manual", "generated-import", `\`${s.local}.${TO_SERVER[module]}\` is in \`_generated/server\` on Ember`);
      }
      bare(now);
      if (now === from && to.size === 1 && to.has(from)) continue;
      what = "imports of the functions folder";
    } else if (from === "convex-test") {
      const other = specs.filter((s) => s.imported !== "*" && !HARNESS_NAMES.has(s.imported));
      for (const s of other) find(s.node, "manual", "convex-test", `\`${s.imported}\` of convex-test: ${TESTING}/convex-test does not have it${Object.hasOwn(OF_REFUSED, s.imported) ? `, since it does not support \`${OF_REFUSED[s.imported]}\`` : ""}`);
      for (const s of specs) put(other.includes(s) ? from : `${TESTING}/convex-test`, s);
      bare(`${TESTING}/convex-test`);
      r.needs.add(TESTING);
      find(d, "review", "convex-test", `convex-test → ${TESTING}/convex-test (PLAN §22 L8). Add ${TESTING} to package.json; "Porting a convex-test suite" in its README says what differs`);
      what = "imports of convex-test";
    } else if (pkg) {
      const now = testPackage(pkg);
      if (!now) {
        find(d, "manual", "convex-component", `${from}: no package of Ember's takes its place, so there is nothing to register`);
        continue;
      }
      const other = specs.filter((s) => s.imported !== "*" && !TEST_NAMES.has(s.imported));
      for (const s of other) find(s.node, "manual", "convex-component", `\`${s.imported}\` of ${from}: ${now}/test does not have it`);
      for (const s of specs) put(other.includes(s) ? from : `${now}/test`, s);
      bare(`${now}/test`);
      r.needs.add(now);
      what = "imports of components' /test";
    } else if (entry) {
      const other = specs.filter((s) => s.imported !== "*" && !nameIn(entry, s.imported));
      for (const s of other) find(s.node, "manual", "convex-component", `\`${s.imported}\` of ${from}: ${entry.module} does not have it`);
      for (const s of specs) put(other.includes(s) ? from : entry.module, s);
      bare(entry.module);
      r.needs.add(entry.entry.to);
      what = "imports of components → their /convex entry";
    } else if (from === "convex/server" || from === "convex/values") {
      for (const s of specs) {
        const now = RENAMED[s.imported];
        if (s.imported === "ConvexError") put(EMBER_SERVER, s, "AppError");
        else if (s.imported === "*") {
          put(EMBER_SERVER, s);
          find(s.node, "review", "namespace-import", `\`${s.local}\`: now all of ${EMBER_SERVER}; check the names it uses`);
        } else if (SAME_NAME.has(s.imported)) put(EMBER_SERVER, s);
        else if (now) {
          put(VALUES_ONLY.has(now) && now !== "JSONValue" ? EMBER_VALUES : EMBER_SERVER, s, now);
          const note = RENAME_NOTES[s.imported];
          if (note) find(s.node, "review", "renamed-type", `${s.imported} → ${now}: ${note}`);
        } else if (VALUES_ONLY.has(s.imported)) put(EMBER_VALUES, s);
        else {
          put(from, s);
          find(s.node, "manual", "unsupported-api", `\`${s.imported}\` from ${from} has no Ember equivalent: rewrite its uses`);
        }
      }
      bare(EMBER_SERVER);
      for (const m of to.keys()) if (m !== from) r.needs.add(m);
      what = "imports convex/* → @freecorps/ember-server";
    } else {
      if (/^(convex|convex-helpers)(\/|$)/.test(from)) find(d, "manual", from.startsWith("convex-helpers") ? "convex-helpers" : "unsupported-api", `the test still imports ${from}: it works while the package is installed, on Convex's types and errors. Replace it, or keep the package for the tests`);
      else if (from.startsWith("@convex-dev/")) find(d, "manual", from.startsWith(BETTER_AUTH) ? "auth-import" : "convex-component", `the test still imports ${from}, which works with Convex's own runtime: there is no automatic port`);
      if (specs.length < all.length) replace(d, render(from, specs));
      continue;
    }
    const [only] = to;
    const plain = to.size === 1 && specs.length === all.length && only![1].every((s, i) => s.imported === specs[i]?.imported || s.imported === "");
    if (plain) replace(d.moduleSpecifier, quoted(d.moduleSpecifier.getText(sf), only![0]));
    else replace(d, [...to].flatMap(([m, s]) => renderAll(m, s)).join("\n"));
    count(what);
  }
  if (more.length) {
    const at = last ?? imports.at(-1)?.d;
    if (at) r.edits.push({ start: at.end, end: at.end, text: `\n${more.join("\n")}` });
    else r.edits.push({ start: sf.getStart(), end: sf.getStart(), text: `${more.join("\n")}\n` });
    if (registers.has(AUTH)) find(at ?? sf, "review", "auth-test", `the test's Better Auth is \`register\` of ${AUTH}/test, with the tables of ember/auth.config.ts. It needs @freecorps/ember-runtime in package.json. Ember runs the app's triggers on what the test writes: where the test also calls such a function by hand, it runs twice, so remove that call ("Testing: a suite that comes from Convex" in the README of ${AUTH})`);
  }

  // The other places that name a module, the globs, and calls of what Better Auth's triggers were.
  const inCall = (call: ts.CallExpression): void => {
    const arg = call.arguments[0];
    if (globAt(call)) return globs(call);
    const isImport = call.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isMock = ts.isPropertyAccessExpression(call.expression) && /^(vi|vitest|jest|mock)$/.test(textOf(call.expression.expression) ?? "") && /^(do|un|dont|importA|importM|requireA|requireM|m)\w*$/.test(call.expression.name.text);
    if (!arg || !ts.isStringLiteralLike(arg) || !(isImport || isMock || textOf(call.expression) === "require")) return;
    const module = place.moduleOf(arg.text);
    if (module === undefined) {
      if (/^(convex|convex-test|convex-helpers|@convex-dev\/[^/]+)(\/|$)/.test(arg.text)) find(call, "manual", "module-name", `\`${arg.text}\` is named in a call here, which stays as it is: name the module that the converted code imports`);
      return;
    }
    if (folderOf(module)) return find(call, "manual", "component-import", `\`${arg.text}\`: its folder is not in the converted app`);
    if (TO_SERVER[module] && /\b(components|DataModel)\b/.test(call.parent.parent?.getText(sf) ?? "")) find(call, "manual", "generated-import", `\`${TO_SERVER[module]}\` is in \`_generated/server\` on Ember`);
    const now = place.moved(arg.text);
    if (now === undefined) return find(arg, "manual", "unresolved", `\`${arg.text}\` stays: the converted folder has no such module, or no name of it resolves from here`);
    if (now === arg.text) return;
    replace(arg, quoted(arg.getText(sf), now));
    count("imports of the functions folder");
  };
  const globs = (call: ts.CallExpression): void => {
    if (removed.has(call)) return;
    for (let n: ts.Node = call; n; n = n.parent) if (removed.has(n)) return;
    const [arg] = call.arguments;
    const all = patternsOf(arg);
    if (!arg || !all.length || (ts.isArrayLiteralExpression(arg) && all.length !== arg.elements.length)) return find(call, "manual", "glob", "which files this loads cannot be read here: make it load those of the converted folder");
    // What Convex's harness could not load, and Ember's reads: the components with their config, and Better Auth's tables.
    const isConfig = ({ text }: { text: string }) => {
      const [, dir, name] = /^!(.*)\/([^/]+)$/s.exec(text) ?? [];
      return dir !== undefined && CONFIGS.test(name!) && place.moduleOf(`${dir.replace(/\/\*\*$/, "")}/_generated/api`) === "_generated/api";
    };
    const patterns = all.length > 1 ? all.filter((p) => !isConfig(p)) : all;
    const now = patterns.map((p) => (/^!?(\.|\/|@|~|#)/.test(p.text) ? place.glob(p.text) : p.text));
    for (const [i, p] of patterns.entries()) if (now[i] === undefined) find(p, "manual", "glob", `\`${p.text}\` loads more than the functions folder, or by a name that is not followed here: make it load the converted one`);
    const known = now.map((x, i) => x ?? patterns[i]!.text);
    // (What the app is configured by has two dots, which Convex's own pattern leaves out.)
    const whole = known.find((x) => !x.startsWith("!") && NO_DOTS.test(x) && x.includes("**"));
    const without = patterns.find((p) => p.text.startsWith("!") && /\*\.(\*|config)\.[^/]*$/.test(p.text));
    if (without) find(without, "manual", "glob", `\`${without.text}\` leaves out ember.config.ts and auth.config.ts, which the harness reads (the components with their config, and Better Auth's tables): name what it is to leave out, as \`!./**/*.test.ts\``);
    const add = whole && [`${whole.slice(0, whole.search(/[*!({[]/))}{ember,auth}.config.*`];
    if (add || patterns.length < all.length) {
      const q = all[0]!.getText(sf)[0]!;
      const list = [...known, ...(add ?? [])].map((x) => `${q}${x}${q}`).join(", ");
      replace(arg, `[${list}]`);
    } else for (const [i, p] of patterns.entries()) if (known[i] !== p.text) replace(p, quoted(p.getText(sf), known[i]!));
    if (add || patterns.length < all.length || known.some((x, i) => x !== patterns[i]!.text)) count("import.meta.glob");
  };
  for (const c of calls) inCall(c);
  for (const n of loops) {
    // `for await (const c of ctx.db.query("classes"))`: a query of Convex's gives its documents one by one, and Ember's has none.
    const end = unwrap(n.expression);
    let chain: ts.Expression = end;
    let last: string | undefined;
    while (ts.isCallExpression(chain) && ts.isPropertyAccessExpression(chain.expression)) {
      const { name, expression } = chain.expression;
      last ??= name.text;
      if (name.text === "query" && /(^|\.)db(\.system)?$/.test(expression.getText(sf))) {
        if (!/^(collect|take|paginate)$/.test(last)) {
          r.edits.push({ start: n.expression.end, end: n.expression.end, text: ".collect()" });
          count("for await over a query → .collect()");
        }
        break;
      }
      chain = expression;
    }
  }
  const byHand = (n: ts.Node): void => {
    if (removed.has(n)) return;
    if (isTrigger(n)) return find(n, "manual", "auth-trigger", `\`${n.getText(sf)}\` is a trigger of Convex's Better Auth component, called by hand: Ember has no such function, and runs the app's triggers itself on each row that the test writes with \`adapter.*\`. Remove the call`);
    ts.forEachChild(n, byHand);
  };
  if (triggers.size) byHand(sf);
  const { sources } = place;
  const moved: Moved[] = [];
  if (sources)
    syncCalls(
      sf,
      { moduleOf: (specifier) => { const m = place.moduleOf(specifier); return m === undefined || folderOf(m) || (!m.startsWith("_generated/") && !sources(m)) ? undefined : m; }, sources },
      { edit: (start, end, text) => void r.edits.push({ start, end, text }), move: (nodes, names, at, before, after) => void moved.push({ nodes: nodes.map((n) => ({ start: n.getStart(sf), end: n.end })), names, at, before, after }), find, count },
      isRemoved,
    );
  for (const m of moved) {
    const texts = m.nodes.map(({ start, end }, i) => {
      const mine = (e: TestEdit) => e.start >= start && e.end <= end;
      const text = editText(sf.text.slice(start, end), r.edits.filter(mine).map((e) => ({ ...e, start: e.start - start, end: e.end - start })));
      r.edits = [...r.edits.filter((e) => !mine(e)), { start, end, text: m.names[i]! }];
      return text;
    });
    r.edits.push({ start: m.at, end: m.at, text: `${m.before}${texts.join(", ")}${m.after}` });
  }
  r.findings.sort((a, b) => a.line - b.line);
  return r;
}

/** What goes out of an expression to a place behind it, with the names that stand for it. */
interface Moved {
  nodes: Array<{ start: number; end: number }>;
  names: readonly string[];
  at: number;
  before: string;
  after: string;
}

/** An identifier that reads a variable (or a type), and does not name a member or a declaration. */
function isUse(id: ts.Identifier): boolean {
  const p = id.parent;
  if (ts.isPropertyAccessExpression(p)) return p.expression === id;
  if (ts.isQualifiedName(p)) return p.left === id;
  if (ts.isBindingElement(p)) return p.initializer === id;
  if (ts.isShorthandPropertyAssignment(p) || ts.isExportSpecifier(p)) return true;
  return (p as { name?: ts.Node }).name !== id;
}

/** Whether one of the uses of `components` is Better Auth's: `components.betterAuth`, `const { betterAuth } = components`. */
function namesOfAuth(uses: readonly ts.Identifier[], auth: ReadonlySet<string>): boolean {
  return uses.some(({ parent: p }) => {
    if (ts.isPropertyAccessExpression(p)) return auth.has(p.name.text);
    if (ts.isElementAccessExpression(p)) return auth.has(textOf(p.argumentExpression) ?? "");
    return ts.isVariableDeclaration(p) && ts.isObjectBindingPattern(p.name) && p.name.elements.some((e) => auth.has(keyOf(e.propertyName ?? (ts.isIdentifier(e.name) ? e.name : undefined)) ?? ""));
  });
}

const quoted = (was: string, text: string): string => `${was[0]}${text}${was[0]}`;
function render(module: string, specs: readonly Spec[]): string {
  return renderAll(module, specs).join("\n");
}
/** One import, or two where there is a namespace beside names. */
function renderAll(module: string, specs: readonly Spec[]): string[] {
  const names = specs.filter((s) => s.imported !== "default" && s.imported !== "*" && s.imported !== "");
  const whole = specs.find((s) => s.imported === "*");
  const own = specs.find((s) => s.imported === "default");
  const isType = specs.length > 0 && specs.every((s) => s.type);
  // (`import type a, { b }` is no TypeScript.)
  if (isType && own && names.length) return [...renderAll(module, [own]), ...renderAll(module, names)];
  const list = names.map((s) => `${s.type && !isType ? "type " : ""}${s.imported === s.local ? s.local : `${s.imported} as ${s.local}`}`).join(", ");
  const parts = [...(own ? [own.local] : []), ...(whole ? [`* as ${whole.local}`] : []), ...(names.length ? [`{ ${list} }`] : [])];
  return [`import ${isType ? "type " : ""}${parts.length ? `${parts.join(", ")} from ` : ""}${JSON.stringify(module)};`];
}
/** A statement with its line, when it is alone there. */
function wholeLine(sf: ts.SourceFile, n: ts.Node): TestEdit {
  const at = n.getStart(sf);
  const start = sf.text.lastIndexOf("\n", at - 1) + 1;
  const end = /^[ \t]*\r?\n/.exec(sf.text.slice(n.end))?.[0].length;
  return end === undefined || sf.text.slice(start, at).trim() ? { start: at, end: n.end, text: "" } : { start, end: n.end + end, text: "" };
}

export const editText = (source: string, edits: readonly TestEdit[]): string => [...edits].sort((a, b) => b.start - a.start || b.end - a.end).reduce((s, e) => s.slice(0, e.start) + e.text + s.slice(e.end), source);

/** `ember/test.components.ts`: the components of the app, with Better Auth's as a test has it. (Convex's answers `any`: the suite was written for that.) */
export const testComponentsFile = (name: string): string => `// For the tests, from \`ember migrate convex\`: \`components\` with Better Auth's, which is no component of the app on Ember.
// A test has it by \`register(t)\` of @freecorps/ember-auth/test, and its rows are \`any\`, as Convex's.
// The app's functions have \`ctx.authCommands\` and \`ctx.authAdmin\`.
import type { BetterAuthTestApi } from "@freecorps/ember-auth/test";
import { components as installed } from "./_generated/server";

export const components = installed as typeof installed & { ${/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)}: BetterAuthTestApi<any> };
`;

/** The names that a module exports; undefined: it hands on all of another. */
export function exportsOf(text: string): Set<string> | undefined {
  const sf = ts.createSourceFile("m.tsx", text, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const bind = (n: ts.BindingName): void => {
    if (ts.isIdentifier(n)) names.add(n.text);
    else for (const e of n.elements) if (ts.isBindingElement(e)) bind(e.name);
  };
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st)) names.add("default");
    else if (ts.isExportDeclaration(st)) {
      if (!st.exportClause) return undefined;
      if (ts.isNamespaceExport(st.exportClause)) names.add(st.exportClause.name.text);
      else for (const s of st.exportClause.elements) names.add(s.name.text);
    } else if (ts.canHaveModifiers(st) && ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.getModifiers(st)!.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) names.add("default");
      if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) bind(d.name);
      else {
        const name = (st as ts.DeclarationStatement).name;
        if (name) names.add(name.text);
      }
    }
  }
  return names;
}
export const missingExport = (t: TestResult["taken"][number]): TestFinding => ({
  line: t.line,
  severity: "manual",
  code: "test-import",
  message: `\`${t.name}\` of ${t.specifier}: the converted module does not export it, so what the test does with it has to change too`,
});
