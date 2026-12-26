// `ember migrate convex-client`: moves the imports of a Convex app's clients to Ember (`@freecorps/ember-convex-compat`,
// the Ember functions folder). It runs after `ember migrate convex` and `ember codegen`, edits files in place, and lists
// what it does not know. Only names of modules are changed; the tests of the functions (`convex-test`) are converted as
// `ember migrate convex` converts those in the functions folder (../migrate/test-files.ts).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { CLI_ROOT } from "../source.ts";
import { editText, exportsOf, missingExport, rewriteTest, TEST_COMPONENTS, testComponents, testComponentsFile, type TestPlace, type TestResult } from "../migrate/test-files.ts";
import { type Left, readConfig } from "./config.ts";
import { type ClientOptions, findLayout, inside, type Layout, moduleOf, posix, readJson, Resolver, type Through } from "./find.ts";
import { GUARD, MODULES } from "./names.ts";
import { type Counted, type Holds, planNative } from "./native.ts";
import { renderReport } from "./report.ts";
import { applyEdits, type Context, type Edit, type FileResult, type Finding, rewriteFile } from "./rewrite.ts";

export type { ClientOptions } from "./find.ts";
export type { Finding } from "./rewrite.ts";

export interface ClientResult {
  /** The files that change (or would), with what each import became. Paths are relative to `cwd`. */
  files: { file: string; imports: number }[];
  /** `package.json` files that get a dependency. */
  packages: { file: string; added: string[] }[];
  findings: Finding[];
  /** Packages with imports that moved and imports that did not, for the same client. */
  mixed: { package: string; stays: string[] }[];
  /** Files read. */
  read: number;
  /** Functions folders that were left alone. */
  foreign: string[];
  /** Absolute paths of the files written. */
  written: string[];
  convexDir: string;
  emberDir: string;
  dryRun: boolean;
  /** `--native`: what holds the app on the compat package. */
  holds?: Holds;
  /** `--native`: the names that come from Ember's own packages by this run. */
  moved?: Counted;
  report: string;
}

/** What makes a package talk to Convex, or need its provider, when it stays. */
const TALKS = /^convex\/|^@convex-dev\/|^convex-helpers\/react/;
/** What checks the code, and is no part of the app. */
const LINT_CONFIG = /(^|\/)\.?(eslint|prettier|stylelint|knip|commitlint|lint-staged)[\w.-]*$/;
const JS_CONFIG = /(^|\/)[\w.-]+\.config\.[cm]?[jt]sx?$/;
const TESTS_DIR = /[/\\](tests?|__tests__|specs?|e2e)$/;
const OTHER_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])((?:convex|@convex-dev\/[^"'/]+|convex-helpers)(?:\/[^"']*)?|[^"']*\bconvex\/[^"']*)\1/;

export function migrateClient(options: ClientOptions = {}): ClientResult {
  const layout = findLayout(options);
  const { cwd, convexDir, emberDir } = layout;
  if (!options.dryRun && !existsSync(join(emberDir, "_generated")))
    throw new Error(`${posix(relative(cwd, join(emberDir, "_generated")))} is not there. The clients import from it: run \`ember migrate convex\` and \`ember codegen\` first (--dry-run and --check work without it)`);
  const resolver = new Resolver(layout);
  const cx: Context = { resolver, uploads: uploadFunctions(layout), harnesses: resolver.harnesses(), ...(options.native && { native: true }) };
  const name = (path: string) => posix(relative(cwd, path));

  const findings: Finding[] = [];
  const out: { path: string; text: string }[] = [];
  const files: ClientResult["files"] = [];
  /** By `package.json`. */
  const packages = new Map<string, { needs: Set<string>; moved: Set<string>; stays: Set<string>; wrappers: Set<string> }>();
  const packageOf = (path: string) => {
    const at = resolver.packageJson(path) ?? "";
    let p = packages.get(at);
    if (!p) packages.set(at, (p = { needs: new Set(), moved: new Set(), stays: new Set(), wrappers: new Set() }));
    return p;
  };

  const read = layout.code.map((path) => {
    const source = readFileSync(path, "utf8");
    return { path, source, r: rewriteFile(path, source, cx) };
  });
  // A package with functions of its own that uses none of ours is another app: its hooks belong to its own backend.
  const others = new Map(layout.foreign.map((dir) => [resolver.packageJson(join(dir, "x")), dir]));
  for (const at of [undefined, resolver.packageJson(join(convexDir, "x")), resolver.packageJson(join(emberDir, "x")), ...read.flatMap(({ path, r }) => (r.ours ? [resolver.packageJson(path)] : []))]) others.delete(at);
  for (const [at, dir] of others) findings.push({ file: name(at!), line: 1, severity: "review", code: "other-app", message: `another app, with its own functions in \`${name(dir)}\`: left as it is. Convert it on its own, with \`--convex\`` });
  const otherApp = (path: string) => others.has(resolver.packageJson(path));

  const tests = testsOfFunctions(cwd, read);
  const guarded = guardedIn(read.map(({ path, r }) => ({ at: resolver.packageJson(path) ?? "", guards: r.guards })));
  const native = options.native ? planNative(read.filter(({ path, r }) => r.native && !otherApp(path) && !tests.has(path)), name) : undefined;
  /** What imports go through on their way to the Convex folder, with how many do. */
  const through = new Map<string, Through & { imports: number; files: Set<string> }>();
  const led = (path: string, { file, line, name, package: isPackage }: Through) => {
    const key = `${file}\0${name}`;
    let all = through.get(key);
    if (!all) through.set(key, (all = { file, line, name, package: isPackage, imports: 0, files: new Set() }));
    all.imports++;
    all.files.add(path);
  };
  let installs: TestPlace["components"] | undefined;
  /** A test imports `components` from the module that has Better Auth's too. */
  let withComponents = false;
  const fileOf = (dir: string, module: string) => [".ts", ".tsx", ".js", ".mjs"].map((e) => join(dir, module + e)).find((f) => existsSync(f));
  const texts = new Map<string, { was?: string; now?: string } | undefined>();
  const sources = (module: string) => {
    if (texts.has(module)) return texts.get(module);
    const [was, now] = [layout.convexDir, emberDir].map((dir) => fileOf(dir, module)).map((f) => (f === undefined ? undefined : readFileSync(f, "utf8")));
    // (A helper of the tests in the functions folder: nothing of it became synchronous.)
    const ofTests = module.slice(module.lastIndexOf("/") + 1).includes(".") || /["'](vitest|bun:test|node:test|convex-test|@freecorps\/ember-testing(\/[^"']*)?)["']/.test(now ?? was ?? "");
    const text = ofTests || (was ?? now) === undefined ? undefined : { ...(was === undefined ? {} : { was }), ...(now === undefined ? {} : { now }) };
    texts.set(module, text);
    return text;
  };
  const placeOf = (path: string): TestPlace => ({
    moduleOf: (specifier) => {
      const to = resolver.resolve(specifier, path);
      return to === undefined ? undefined : resolver.functionsModule(to);
    },
    moved: (specifier) => {
      const to = resolver.resolve(specifier, path)!;
      return resolver.inEmber(specifier, path, to) ?? (resolver.through(specifier, path, to) ? specifier : undefined);
    },
    glob: (pattern) => globInEmber(layout, path, pattern),
    sources,
    components: (installs ??= installsOf(layout)),
  });
  /** What a test takes of a module that has it no more. */
  const lacking = ({ taken }: TestResult) =>
    taken.flatMap((t) => {
      const file = fileOf(emberDir, t.module);
      const names = !existsSync(emberDir) ? undefined : file ? exportsOf(readFileSync(file, "utf8")) : new Set<string>();
      return names && !names.has(t.name) ? [missingExport(t)] : [];
    });
  const olds = new Set<string>();
  const configs: { path: string; source: string; edits: Edit[]; imports: number }[] = [];
  /** The imports of every file, as this run leaves them. */
  const importsLeft = (): Left[] => {
    const now = new Map(out.map((o) => [o.path, o.text]));
    const of = (path: string, source: string, all: { fileName: string; pos: number }[]) => all.map((i) => ({ specifier: i.fileName, at: `${name(path)}:${source.slice(0, i.pos).split("\n").length}` }));
    return [
      ...read.flatMap(({ path, source }) => (otherApp(path) ? [] : of(path, now.get(path) ?? source, ts.preProcessFile(now.get(path) ?? source, true, true).importedFiles))),
      ...layout.other.flatMap((path) => {
        const source = readFileSync(path, "utf8");
        return otherApp(path) ? [] : of(path, source, [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])([^"'\n]+)\1/g)].map((m) => ({ fileName: m[2]!, pos: m.index })));
      }),
    ];
  };
  for (const { path, source, r } of read) {
    if (otherApp(path)) continue;
    if (tests.has(path)) {
      const t = rewriteTest(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true), placeOf(path));
      for (const x of r.through) led(path, x);
      const nowhere = r.findings.filter((f) => f.code === "unresolved" && r.nowhere.has(f.line));
      findings.push(...[...t.findings, ...lacking(t), ...nowhere].sort((a, b) => a.line - b.line).map((f) => ({ file: name(path), ...f })));
      for (const n of t.needs) packageOf(path).needs.add(n);
      if (t.needs.has("@freecorps/ember-auth")) packageOf(path).needs.add("@freecorps/ember-runtime");
      if (t.components) withComponents = true;
      if (!t.edits.length) continue;
      files.push({ file: name(path), imports: [...t.counts.values()].reduce((a, b) => a + b, 0) });
      out.push({ path, text: editText(source, t.edits) });
      continue;
    }
    if (r.start !== undefined && !guarded(resolver.packageJson(path)))
      r.findings.push({ line: r.start, severity: "manual", code: "start", message: `in \`src/start.ts\` (of every app that uses this package, if it is a shared one), add \`createMiddleware().server(${GUARD})\`, of \`@freecorps/ember-auth/react-start\`, as the first of \`requestMiddleware\`: without it a call for a signed-in visitor fails in development, and a page with a token may be cached in production. After it there has to be \`createCsrfMiddleware({ filter: (c) => c.handlerType === "serverFn" })\`, whether you make the file for this or have it already: Start's own check of who calls a server function is only there while the app has no \`src/start.ts\`. README of the compat package, "Better Auth"` });
    const p = packageOf(path);
    for (const t of r.through) {
      led(path, t);
      // (Its hooks are Ember's, and the `api` it gives them is Convex's until the alias is changed.)
      if (!t.types) p.stays.add(t.name);
    }
    const config = JS_CONFIG.test(posix(path));
    const { edits, needs, imports } = native?.plans.get(path) ?? { ...r, imports: r.edits.length };
    for (const n of needs) p.needs.add(n);
    for (const m of r.moved) p.moved.add(m);
    if (!config) for (const m of r.stayed) if (TALKS.test(m)) p.stays.add(m);
    for (const [w, line] of r.wrappers) {
      if (!p.wrappers.has(w)) r.findings.push({ line, severity: "manual", code: "wrapper", message: `\`${w}\` works with Convex's own client (it depends on \`convex\`): it does not see Ember's` });
      p.wrappers.add(w);
      p.stays.add(w);
    }
    const old = needs.size ? resolver.ignoresExports(path) : undefined;
    if (old && !olds.has(old)) findings.push({ file: name(old), line: 1, severity: "manual", code: "config", message: "its `moduleResolution` does not read the `exports` of a package, and `tsc` finds no module of Ember's: set it to `bundler`" });
    if (old) olds.add(old);
    findings.push(...r.findings.sort((a, b) => a.line - b.line).map((f) => ({ file: name(path), ...f })));
    if (config) {
      configs.push({ path, source, edits, imports });
      continue;
    }
    if (!edits.length) continue;
    files.push({ file: name(path), imports });
    out.push({ path, text: applyEdits(source, edits) });
  }
  // After the rest: an alias can lead to Ember's folder when nothing that is left needs the old one.
  let left: Left[] | undefined;
  for (const { path, source, edits, imports } of configs) {
    const c = readConfig(path, source, { layout, resolver, severity: LINT_CONFIG.test(posix(path)) ? "review" : "manual", left: () => (left ??= importsLeft()) });
    findings.push(...c.findings.map((f) => ({ file: name(path), ...f })));
    if (!edits.length && !c.edits.length) continue;
    files.push({ file: name(path), imports: imports + c.edits.length });
    out.push({ path, text: applyEdits(source, [...edits, ...c.edits]) });
  }
  for (const path of layout.other) {
    if (otherApp(path)) continue;
    // (Code that a page shows, and does not run.)
    const source = readFileSync(path, "utf8").replace(path.endsWith(".mdx") ? /^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\2/gm : /$^/, (m) => m.replace(/[^\n]/g, ""));
    const line = source.split("\n").findIndex((l) => OTHER_IMPORT.test(l));
    if (line < 0) continue;
    findings.push({ file: name(path), line: line + 1, severity: "manual", code: "not-edited", message: "imports from Convex: this command does not edit such files, move its imports by hand" });
    packageOf(path).stays.add(name(path));
  }
  for (const t of through.values()) {
    const to = posix(relative(dirname(t.file), emberDir)) || ".";
    const what = t.package ? `\`${t.name}\` leads to the Convex folder. Make it lead to the same modules in \`${to}\`` : `the alias \`${t.name}\` leads to the Convex folder. Point it at the same place in \`${to}\`, here and in the config of the bundler and of the tests if they have it`;
    findings.push({ file: name(t.file), line: t.line, severity: "manual", code: "alias", message: `${what}: ${t.imports} import${t.imports === 1 ? "" : "s"} in ${t.files.size} file${t.files.size === 1 ? "" : "s"} go${t.imports === 1 ? "es" : ""} through it, and need${t.imports === 1 ? "s" : ""} no edit` });
  }
  for (const path of layout.json) if (!otherApp(path)) findings.push(...inJson(path, layout, resolver).flatMap(({ alias, ...f }) => (alias !== undefined && through.has(`${path}\0${alias}`) ? [] : [{ file: name(path), ...f }])));

  const components = join(emberDir, `${TEST_COMPONENTS}.ts`);
  if (withComponents && !existsSync(components)) {
    files.push({ file: name(components), imports: 0 });
    out.push({ path: components, text: testComponentsFile([...installs!.auth][0]!) });
  }

  const added: ClientResult["packages"] = [];
  for (const [path, p] of packages) {
    if (!path || !p.needs.size) continue;
    const source = readFileSync(path, "utf8");
    const now = addDependencies(source, [...p.needs]);
    if (!now.added.length) continue;
    added.push({ file: name(path), added: now.added });
    out.push({ path, text: now.text });
  }
  const clients = new Set(Object.keys(MODULES).filter((m) => m !== "convex/server" && m !== "convex/values"));
  const mixed = [...packages].flatMap(([path, p]) => (p.stays.size && [...p.moved].some((m) => clients.has(m)) ? [{ package: path ? name(dirname(path)) || "." : ".", stays: [...p.stays].sort() }] : []));

  if (!options.dryRun && out.length) {
    if (!options.force) refuseUncommitted(cwd, out.map((o) => o.path));
    for (const o of out) writeFileSync(o.path, o.text);
  }
  const result = {
    files,
    packages: added,
    findings,
    mixed,
    read: layout.code.length + layout.other.length + layout.json.length,
    foreign: layout.foreign.map(name),
    written: options.dryRun ? [] : out.map((o) => o.path),
    convexDir: name(convexDir) || ".",
    emberDir: name(emberDir) || ".",
    dryRun: !!options.dryRun,
    ...(native && { holds: native.holds, moved: native.moved }),
  };
  return { ...result, report: renderReport(result) };
}

/** What the app's tests may install. With the Convex folder gone, only that Better Auth is there is known. */
function installsOf({ convexDir, emberDir }: Layout): TestPlace["components"] {
  if (!existsSync(convexDir)) return { auth: new Set(existsSync(join(emberDir, "auth.config.ts")) ? ["betterAuth"] : []), local: [], entries: new Map(), triggers: new Set() };
  const files = ts.sys.readDirectory(convexDir, [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"], ["**/node_modules", "**/_generated"]).map((f) => posix(relative(convexDir, f)));
  return testComponents(convexDir, files, (f) => readFileSync(join(convexDir, f), "utf8"));
}

/** A pattern of `import.meta.glob` in `file` that is of the Convex folder, for the same files of the Ember one. */
function globInEmber({ cwd, convexDir, emberDir }: Layout, file: string, pattern: string): string | undefined {
  const [, not, path] = /^(!?)(.*)$/s.exec(pattern)!;
  // (Up to the first name that is a pattern. `/convex/**`: from the root of the project, which is taken to be here.)
  const fixed = path!.slice(0, path!.search(/[*?{[(!]|$/)).replace(/[^/]*$/, "");
  const from = path!.startsWith("/") ? cwd : /^\.\.?\//.test(path!) ? dirname(file) : undefined;
  if (from === undefined) return undefined;
  const dir = join(from, fixed);
  const convex = `${convexDir}/`;
  if (!dir.startsWith(convex)) {
    // (`../src/**`: not of the functions. `../**` has them, and more.)
    return convex.startsWith(dir) ? undefined : pattern;
  }
  const to = join(emberDir, dir.slice(convex.length));
  const now = path!.startsWith("/") ? `/${posix(relative(cwd, to))}` : posix(relative(dirname(file), to));
  return `${not}${/^[./]/.test(now) ? now : `./${now}`}${now.endsWith("/") ? "" : "/"}${path!.slice(fixed.length)}`;
}

/** The edits are in place: git has to have what was there. */
function refuseUncommitted(cwd: string, paths: string[]): void {
  let status: string;
  try {
    status = execFileSync("git", ["status", "--porcelain", "--ignored", "-z", "--", ...paths], { cwd, encoding: "utf8", maxBuffer: 2 ** 30, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new Error("this is no git repository, and the files are edited in place: nothing would have what was there. Pass --force to go on");
  }
  // (`XY path`, and after a rename the old path in an entry of its own, which has no state.)
  const dirty = status.split("\0").flatMap((l) => (/^.. ./.test(l) ? [l.slice(3)] : []));
  if (dirty.length) throw new Error(`${dirty.length} of the files to edit ${dirty.length === 1 ? "has" : "have"} uncommitted changes: commit them, or pass --force.\n${dirty.slice(0, 20).map((f) => `  ${f}`).join("\n")}${dirty.length > 20 ? `\n  … ${dirty.length - 20} more` : ""}`);
}

/**
 * Whether the pages of a package have the guard: its own code uses it, or that of every Start app of the workspace that
 * depends on it (a shared package has no `src/start.ts`). Another app that is guarded says nothing.
 */
function guardedIn(files: readonly { at: string; guards: boolean }[]): (at: string | undefined) => boolean {
  const own = new Set(files.flatMap((f) => (f.guards ? [f.at] : [])));
  const all = [...new Set(files.map((f) => f.at))].map((at) => {
    const json = readJson(at) ?? {};
    const needs = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((k) => Object.keys((json[k] as object | undefined) ?? {}));
    return { at, name: json.name, needs: new Set(needs) };
  });
  const usersOf = (name: unknown) => (typeof name === "string" ? all.filter((p) => p.needs.has(name)) : []);
  return (at = "") => {
    if (own.has(at)) return true;
    const reached = new Set(all.filter((p) => p.at === at));
    for (const p of reached) for (const user of usersOf(p.name)) reached.add(user);
    // (An app is what nothing depends on. One without Start, a mobile one, has no pages to guard.)
    const apps = [...reached].filter((p) => p.at !== at && p.needs.has("@tanstack/react-start") && !usersOf(p.name).length);
    return apps.length > 0 && apps.every((p) => own.has(p.at));
  };
}

/**
 * The files that test the functions with `convex-test`, themselves or by a file that does, and their helpers: files
 * next to them, or below, or anywhere in a folder for tests that they are in (`tests/helpers` of `tests/functions`), that
 * nothing else imports. They are the backend's, and one half moved runs on neither side.
 */
function testsOfFunctions(cwd: string, read: readonly { path: string; r: FileResult }[]): Map<string, "test" | "helper"> {
  const files = new Map(read.map((f) => [f.path, f.r]));
  const importers = new Map<string, string[]>();
  for (const { path, r } of read) for (const i of r.imports) if (i !== path) importers.set(i, [...(importers.get(i) ?? []), path]);
  const found = new Map<string, "test" | "helper">();
  const tests = read.flatMap((f) => (f.r.harness ? [f.path] : []));
  for (const t of tests) {
    if (found.has(t)) continue;
    found.set(t, "test");
    tests.push(...(importers.get(t) ?? []));
  }
  const dirs = new Set([...found.keys()].map((t) => dirname(t)));
  for (const d of dirs) if (d !== cwd && inside(cwd, d)) for (let up = d; up !== cwd; up = dirname(up)) if (TESTS_DIR.test(up)) dirs.add(up);
  const reached = [...found.keys()];
  for (const f of reached) {
    for (const i of files.get(f)!.imports) {
      if (found.has(i) || !files.has(i) || files.get(i)!.client || ![...dirs].some((d) => inside(d, i))) continue;
      found.set(i, "helper");
      reached.push(i);
    }
  }
  // What the app imports too is the app's, and so is what that imports.
  for (let changed = true; changed; ) {
    changed = false;
    for (const [f, kind] of found) if (kind === "helper" && importers.get(f)!.some((i) => !found.has(i))) changed = found.delete(f);
  }
  return found;
}

/** The functions that hand out an upload's address, in either functions folder. */
function uploadFunctions({ convexDir, emberDir }: Layout): Set<string> {
  const found = new Set<string>();
  for (const dir of new Set([convexDir, emberDir])) {
    if (!existsSync(dir)) continue;
    for (const path of ts.sys.readDirectory(dir, [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"], ["**/node_modules", "**/_generated"])) {
      const source = readFileSync(path, "utf8");
      if (!source.includes("generateUploadUrl")) continue;
      for (const s of ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true).statements) {
        if (!ts.isVariableStatement(s)) continue;
        for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer?.getText().includes("generateUploadUrl")) found.add(`${posix(relative(dir, moduleOf(path)))}:${d.name.text}`);
      }
    }
  }
  return found;
}

function inJson(path: string, layout: Layout, resolver: Resolver): (Omit<Finding, "file"> & { alias?: string })[] {
  const source = readFileSync(path, "utf8");
  if (!/[tj]sconfig[^/\\]*\.json$/.test(path)) return readConfig(path, source, { layout, resolver, severity: "manual", left: () => [] }).findings;
  const lines = source.split("\n");
  const paths = (ts.readConfigFile(path, () => source).config as { compilerOptions?: { paths?: Record<string, unknown> } } | undefined)?.compilerOptions?.paths ?? {};
  // (An alias of the Convex folder: nothing uses it once the imports moved. Pointed at Ember's folder, it can stay.)
  return Object.entries(paths).flatMap(([alias, to]) => {
    if (layout.convexDir === layout.emberDir || !Array.isArray(to) || !to.some((t) => typeof t === "string" && /(^|\/)convex(\/|$)/.test(t))) return [];
    const line = lines.findIndex((l) => l.includes(JSON.stringify(alias))) + 1;
    return [{ alias, line: Math.max(line, 1), severity: "review" as const, code: "alias", message: `the alias \`${alias}\` leads to the Convex folder: point it at \`${posix(relative(dirname(path), layout.emberDir))}\`, or remove it` }];
  });
}

const SECTIONS = ["dependencies", "devDependencies", "peerDependencies"];
let version: string | undefined;
/** Ember's packages are released together. */
const range = (): string => `^${(version ??= (readJson(join(CLI_ROOT, "package.json")) as { version: string }).version)}`;

/** `needs` next to `convex` (or in `dependencies`), in the file's own order and formatting. */
function addDependencies(source: string, needs: string[]): { text: string; added: string[] } {
  const file = ts.parseJsonText("package.json", source);
  const root = file.statements[0]?.expression;
  if (!root || !ts.isObjectLiteralExpression(root)) return { text: source, added: [] };
  const key = (p: ts.ObjectLiteralElementLike) => (p.name && ts.isStringLiteral(p.name) ? p.name.text : "");
  const sections = root.properties.flatMap((p) => (SECTIONS.includes(key(p)) && ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer) ? [{ name: key(p), object: p.initializer }] : []));
  const has = (name: string) => sections.some((s) => s.object.properties.some((p) => key(p) === name));
  const added = needs.filter((n) => !has(n)).sort();
  if (!added.length) return { text: source, added };
  const ember = sections.flatMap((s) => [...s.object.properties]).find((p) => key(p).startsWith("@freecorps/ember-") && ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer));
  const at = ember ? ((ember as ts.PropertyAssignment).initializer as ts.StringLiteral).text : range();
  const section = sections.find((s) => s.object.properties.some((p) => key(p) === "convex")) ?? sections.find((s) => s.name === "dependencies");
  const indent = /\n([ \t]+)"/.exec(source)?.[1] ?? "  ";
  const line = (n: string) => `${JSON.stringify(n)}: ${JSON.stringify(at)}`;
  const edits: Edit[] = [];
  if (!section) {
    const last = root.properties.at(-1);
    const text = `"dependencies": {\n${added.map((n) => indent + indent + line(n)).join(",\n")}\n${indent}}`;
    if (last) edits.push({ start: last.getEnd(), end: last.getEnd(), text: `,\n${indent}${text}` });
  } else if (!section.object.properties.length) edits.push({ start: section.object.getStart(file), end: section.object.getEnd(), text: `{\n${added.map((n) => indent + indent + line(n)).join(",\n")}\n${indent}}` });
  else {
    const props = section.object.properties;
    const before = new Map<number, string>();
    for (const n of added) {
      const next = props.find((p) => key(p) > n);
      const pos = next ? next.getStart(file) : props.at(-1)!.getEnd();
      before.set(pos, (before.get(pos) ?? "") + (next ? `${line(n)},\n${indent}${indent}` : `,\n${indent}${indent}${line(n)}`));
    }
    for (const [pos, text] of before) edits.push({ start: pos, end: pos, text });
  }
  return { text: applyEdits(source, edits), added };
}
