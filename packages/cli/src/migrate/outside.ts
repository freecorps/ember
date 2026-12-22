// Server modules outside the functions folder (#238). An app may keep server code beside `convex/` (`../backend/auth.ts`),
// which its functions import and which imports Convex back. Such a module is converted like the folder's own, into a copy
// under `ember/_server/<its path in the project>`: `ember codegen` skips every name that starts with `_`, so nothing in it
// is registered. The original stays as it is, since a front end may import it too.
//
// This runs before the TypeScript program is made. The copies are given to it as files that are already in the folder,
// with their import specifiers rewritten and nothing else (never a line break, so a line number is the original's): every
// rule of the codemod sees them as modules of the app, and none knows where they came from but by `Analysis.name`.

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import type { Finding } from "./analyze.ts";

const CODE = /\.([cm]?ts|tsx|[cm]?js|jsx)$/;
const posix = (p: string) => p.split(sep).join("/");
const within = (dir: string, file: string) => file === dir || file.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
/** Convex's server APIs (`convex/server`, `@convex-dev/better-auth`...), not the clients a front end imports. */
const isConvex = (m: string) => /^(convex|convex-helpers|@convex-dev\/[^/]+)(\/|$)/.test(m) && !/^(convex|convex-helpers|@convex-dev\/[^/]+)\/(react|browser|nextjs|client)/.test(m);
/** A package of Convex's own, also where it is a link into the workspace (its own examples): nothing of it is to be found out. */
const OF_CONVEX = /^(convex|convex-helpers|@convex-dev\/[^/]+)(\/|$)/;
/** Files of the folder that are not the app's code unless a function imports them: what only they import is not copied. */
const NOT_ROOT = /\.(test|spec|config)\.[a-z]+$/;

interface Import {
  /** The specifier's literal; undefined: `import(expression)`. */
  literal: ts.StringLiteralLike | undefined;
  node: ts.Node;
  /** `import()` or `require()`. */
  dynamic: boolean;
}
/** What a specifier names. `path` is the file, or the module without an extension for `_generated`. */
type Target = { kind: "module" | "generated" | "asset"; path: string; alias: boolean; /** By the name of its package, which stays. */ linked?: true } | { kind: "package" } | { kind: "unknown" };
interface Module {
  file: string;
  sf: ts.SourceFile;
  imports: Array<Import & { to: Target }>;
}

export interface OutsideModules {
  /** Each copy's path in the output (`_server/backend/auth.ts`) → the original's, relative to the folder (`../backend/auth.ts`). */
  copies: ReadonlyMap<string, string>;
  /** The text the conversion starts from, where a specifier changed (and of every copy), by path in the output. (`plain` ones too, whose aliases read as relative imports: they are only read.) */
  texts: ReadonlyMap<string, string>;
  /** Plain modules outside the folder that the functions import, relative to it: they stay where they are. */
  plain: readonly string[];
  /** Those of `plain` the app imports by the name of a package of its workspace. */
  linked: ReadonlySet<string>;
  /** Options the folder's files resolve `paths` with. */
  options: ts.CompilerOptions;
  findings: Finding[];
  /** What is said of a copy (by its path in the output) once it is known whether anything of it is left. */
  review: (copy: string, state: "imported" | "unused" | "empty") => Finding;
}

function importsOf(sf: ts.SourceFile): Import[] {
  const out: Import[] = [];
  const add = (node: ts.Node, e: ts.Node | undefined, dynamic = false) => {
    if (e) out.push({ literal: ts.isStringLiteralLike(e) ? e : undefined, node, dynamic });
  };
  // Below the top level only these can name a module: most files have none.
  const deep = /\b(import|require)\s*\(/.test(sf.text);
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return add(n, n.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) return add(n, n.moduleReference.expression);
    if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) add(n, n.argument.literal);
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) add(n, n.arguments[0], true);
    if (deep) ts.forEachChild(n, visit);
  };
  sf.statements.forEach(visit);
  return out;
}

/** The nearest folder above the functions folder with a package.json (the one above it, when no folder has). */
function projectRoot(src: string): string {
  for (let dir = dirname(src), up = ""; dir !== up; up = dir, dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (existsSync(join(dir, ".git"))) break;
  }
  return dirname(src);
}

class Project {
  readonly root: string;
  readonly src: string;
  private readonly modules = new Map<string, Module>();
  private readonly configs = new Map<string, { options: ts.CompilerOptions; cache: ts.ModuleResolutionCache }>();
  private readonly packages = new Map<string, boolean>();
  private readonly host: ts.ModuleResolutionHost;
  private readonly real: string;
  private readonly workspace = new Map<string, boolean>();

  constructor(src: string) {
    this.src = src;
    this.root = projectRoot(src);
    // Convex's generated files may not be there (they are often not committed): an alias to one is read all the same.
    const generated = new RegExp(`^${posix(src).replace(/[^\w/]/g, "\\$&")}/_generated/(api|server|dataModel)\\.d\\.ts$`);
    this.host = { fileExists: (f) => generated.test(f) || ts.sys.fileExists(f), readFile: ts.sys.readFile, directoryExists: (d) => d === `${posix(src)}/_generated` || ts.sys.directoryExists(d), realpath: (f) => this.here(ts.sys.realpath?.(f) ?? f) };
    this.real = posix(ts.sys.realpath?.(this.root) ?? this.root);
  }

  /** A real path as the project names it, when its own folder is reached through a link. */
  private here(file: string): string {
    return within(this.real, posix(file)) ? `${posix(this.root)}${posix(file).slice(this.real.length)}` : file;
  }
  /** How the files of a folder resolve an import: `paths` and `baseUrl` of the nearest tsconfig.json, as Convex's bundler does. */
  config(dir: string): { options: ts.CompilerOptions; cache: ts.ModuleResolutionCache } {
    const known = this.configs.get(dir);
    if (known) return known;
    const file = join(dir, "tsconfig.json");
    let made: ReturnType<Project["config"]>;
    if (existsSync(file) || dir === this.root || dirname(dir) === dir) {
      const read = existsSync(file) ? ts.readConfigFile(file, ts.sys.readFile) : undefined;
      // (No file list: only the options are read.)
      const parsed = read?.config && ts.parseJsonConfigFileContent(read.config, { ...ts.sys, readDirectory: () => [] }, dir).options;
      const { paths, baseUrl, pathsBasePath } = (parsed ?? {}) as ts.CompilerOptions;
      const options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, resolveJsonModule: true, allowImportingTsExtensions: true, ...(paths ? { paths, pathsBasePath } : {}), ...(baseUrl ? { baseUrl } : {}) };
      made = { options, cache: ts.createModuleResolutionCache(dir, (x) => x, options) };
    } else made = this.config(dirname(dir));
    this.configs.set(dir, made);
    return made;
  }

  /** A file of this project: below its root, and not of a package inside it. */
  own(file: string): boolean {
    if (!within(this.root, file) || /\/node_modules\//.test(file)) return false;
    const mine = (dir: string): boolean => {
      if (dir === this.root) return true;
      let known = this.packages.get(dir);
      if (known === undefined) this.packages.set(dir, (known = !existsSync(join(dir, "package.json")) && mine(dirname(dir))));
      return known;
    };
    return mine(dirname(file));
  }

  module(file: string): Module {
    let m = this.modules.get(file);
    if (!m) {
      const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
      m = { file, sf, imports: importsOf(sf).map((i) => ({ ...i, to: i.literal ? this.resolve(file, i.literal.text) : { kind: "unknown" } })) };
      this.modules.set(file, m);
    }
    return m;
  }

  /** The nearest package.json above a file, but for the `scope` of a name in `node_modules`. */
  private packageOf(file: string): { dir: string; deps: Record<string, string> } | undefined {
    for (let dir = dirname(file), up = ""; dir !== up; up = dir, dir = dirname(dir)) {
      const at = join(dir, "package.json");
      if (!existsSync(at)) continue;
      try {
        const p = JSON.parse(readFileSync(at, "utf8")) as Record<string, Record<string, string> | undefined>;
        return { dir, deps: { ...p.devDependencies, ...p.optionalDependencies, ...p.peerDependencies, ...p.dependencies } };
      } catch {
        return { dir, deps: {} };
      }
    }
    return undefined;
  }
  /** A package that is not one from npm: a link out of `node_modules`, or not installed and local by its version. */
  private isWorkspace(from: string, spec: string): boolean {
    if (OF_CONVEX.test(spec)) return false;
    const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
    const key = `${dirname(from)}\0${name}`;
    let known = this.workspace.get(key);
    if (known !== undefined) return known;
    known = false;
    for (let dir = dirname(from), up = ""; dir !== up; up = dir, dir = dirname(dir)) {
      const at = join(dir, "node_modules", name);
      if (!existsSync(at)) continue;
      this.workspace.set(key, (known = !/\/node_modules\//.test(posix(ts.sys.realpath?.(at) ?? at))));
      return known;
    }
    this.workspace.set(key, (known = this.isLocal(from, spec)));
    return known;
  }
  /** A package of the workspace that is not installed. */
  private isLocal(from: string, spec: string): boolean {
    if (OF_CONVEX.test(spec)) return false;
    const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
    return /^(workspace|file|link|portal):/.test(this.packageOf(from)?.deps[name] ?? "");
  }
  /** What of Convex a package depends on: for one read only as its types, whose code is not there. */
  convexOf(file: string): string | undefined {
    return Object.keys(this.packageOf(file)?.deps ?? {}).find((d) => isConvex(d));
  }

  private resolve(from: string, spec: string): Target {
    const relativeTo = /^\.{1,2}(\/|$)/.test(spec);
    const { options, cache } = this.config(dirname(from));
    const mapped = Object.keys(options.paths ?? {}).some((p) => p !== "*" && (p.includes("*") ? spec.startsWith(p.slice(0, p.indexOf("*"))) && spec.endsWith(p.slice(p.indexOf("*") + 1)) : p === spec));
    const alias = !relativeTo && (mapped || spec.startsWith("#"));
    if (!relativeTo && !alias && !options.baseUrl && !this.isWorkspace(from, spec)) return { kind: "package" };
    if (relativeTo) {
      const path = posix(resolve(dirname(from), spec));
      if (/\/_generated(\/|$)/.test(path)) return { kind: "generated", path: path.replace(/(\.d)?\.[jt]s$/, ""), alias: false };
    }
    const found = ts.resolveModuleName(spec, from, options, this.host, cache).resolvedModule;
    const path = found?.resolvedFileName;
    if (path && !path.includes("/node_modules/")) {
      if (within(`${posix(this.src)}/_generated`, path)) return { kind: "generated", path: path.replace(/(\.d)?\.[jt]s$/, ""), alias: true };
      // Another package of the workspace, by its name or an alias: read to know whether it reaches Convex, and left as it is.
      if (!relativeTo && !this.own(path) && !within(posix(this.src), path)) return { kind: "module", path, alias: false, linked: true };
      return { kind: CODE.test(path) && !/\.d\.[a-z]+$/.test(path) ? "module" : "asset", path, alias: !relativeTo };
    }
    if (path || (!relativeTo && !alias)) return { kind: !path && this.isLocal(from, spec) ? "unknown" : "package" };
    const plain = resolve(dirname(from), spec.replace(/\?[^/]*$/, ""));
    return relativeTo && existsSync(plain) && statSync(plain).isFile() ? { kind: "asset", path: posix(plain), alias: false } : { kind: "unknown" };
  }
}

/**
 * The server modules that `files` (the folder's own, relative to `src`) import from outside it. `taken` are the folder's
 * paths, none of which a copy may have; `sibling`: the output is next to the folder, where its aliases mean the same.
 */
export function outsideModules(srcDir: string, files: readonly string[], taken: readonly string[] = files, sibling = true): OutsideModules {
  const src = posix(srcDir);
  const project = new Project(srcDir);
  const inside = (file: string) => within(src, file);
  const name = (file: string) => posix(relative(srcDir, file));
  const roots = files.filter((f) => !NOT_ROOT.test(basename(f))).map((f) => project.module(`${src}/${f}`));
  const left = new Set(files.filter((f) => NOT_ROOT.test(basename(f))).map((f) => `${src}/${f}`));
  for (const m of roots) for (const { to } of m.imports) if (to.kind === "module" && left.delete(to.path)) roots.push(project.module(to.path));

  // Every module outside the folder the functions load, then those that reach Convex or the folder through static imports
  // (a type is one: it would name the old folder's) or `import()`.
  const seen = new Map<string, Module>();
  const queue = [...roots];
  const outsideOf = (m: Module) => m.imports.flatMap((i) => (i.to.kind === "module" && !inside(i.to.path) ? [{ ...i, path: i.to.path }] : []));
  for (let m = queue.pop(); m; m = queue.pop()) {
    for (const { path } of outsideOf(m)) {
      if (seen.has(path)) continue;
      const next = project.module(path);
      seen.set(path, next);
      queue.push(next);
    }
  }
  /** Why each module reaches Convex: the import that does. */
  const reaches = new Map<string, string>();
  for (const m of seen.values()) {
    const direct = m.imports.find((i) => i.to.kind === "generated" || (i.to.kind === "module" && inside(i.to.path)) || (i.to.kind === "package" && i.literal && isConvex(i.literal.text)));
    const types = direct || !/\.d\.[cm]?ts$/.test(m.file) ? undefined : project.convexOf(m.file);
    if (direct || types) reaches.set(m.file, direct?.literal?.text ?? types!);
  }
  for (let size = -1; size !== reaches.size; ) {
    size = reaches.size;
    for (const m of seen.values()) {
      const via = reaches.has(m.file) ? undefined : outsideOf(m).find((i) => reaches.has(i.path));
      if (via) reaches.set(m.file, via.literal!.text);
    }
  }
  const copied = new Map<string, Module>();
  const walk = [...roots];
  for (let m = walk.pop(); m; m = walk.pop()) {
    for (const i of outsideOf(m)) {
      if (i.dynamic || copied.has(i.path) || !reaches.has(i.path) || !project.own(i.path)) continue;
      copied.set(i.path, seen.get(i.path)!);
      walk.push(seen.get(i.path)!);
    }
  }

  const free = (dir: string): string => (taken.some((f) => f === dir || f.startsWith(`${dir}/`)) ? free(`_ember${dir[1]!.toUpperCase()}${dir.slice(2)}`) : dir);
  const place = `${src}/${free("_server")}`;
  const moved = (path: string) => `${place}/${posix(relative(project.root, path))}`;
  const texts = new Map<string, string>();
  const rewrite = (m: Module): void => {
    const copy = copied.has(m.file);
    const at = dirname(copy ? moved(m.file) : m.file);
    const e: Array<{ start: number; end: number; text: string }> = [];
    for (const { literal, to } of m.imports) {
      if (!literal || to.kind === "package" || (to.kind === "module" && to.linked)) continue;
      let path: string;
      if (to.kind !== "unknown" && to.alias) {
        // An alias to plain code means the same from the output, unless that is somewhere else.
        if (inside(m.file) && sibling && to.kind !== "generated" && !inside(to.path) && !copied.has(to.path)) continue;
        path = to.kind === "asset" ? to.path.replace(/\.d\.[mc]?ts$/, "") : to.path.replace(CODE, "") + (CODE.exec(literal.text)?.[0] ?? "");
      } else if (literal.text.startsWith(".")) path = posix(resolve(dirname(m.file), literal.text));
      else continue;
      const there = to.kind === "module" && copied.has(to.path) ? moved(path) : path;
      if (!copy && there === path && !(to.kind !== "unknown" && to.alias)) continue;
      const spec = posix(relative(at, there)) || ".";
      const text = spec.startsWith(".") ? spec : `./${spec}`;
      if (text !== literal.text) e.push({ start: literal.getStart(m.sf) + 1, end: literal.end - 1, text });
    }
    if (!e.length && !copy) return;
    texts.set(name(copy ? moved(m.file) : m.file), e.reduceRight((text, x) => text.slice(0, x.start) + x.text + text.slice(x.end), m.sf.text));
  };
  for (const f of files) rewrite(project.module(`${src}/${f}`));
  for (const m of seen.values()) rewrite(m);

  const findings: Finding[] = [];
  const at = (m: Module, n: ts.Node) => ({ file: name(m.file), line: m.sf.getLineAndCharacterOfPosition(n.getStart(m.sf)).line + 1 });
  const short = (n: ts.Node, sf: ts.SourceFile) => n.getText(sf).replace(/\s+/g, " ").slice(0, 80);
  for (const m of [...roots, ...seen.values()]) {
    const converted = inside(m.file) || copied.has(m.file);
    for (const i of m.imports) {
      // Of code that stays where it is, only what leaves unknown whether it could.
      if (!converted && (reaches.has(m.file) || !project.own(m.file) || i.dynamic || i.to.kind !== "unknown")) continue;
      const what = `\`${short(i.node, m.sf)}\``;
      const say = (message: string) => findings.push({ ...at(m, i.node), severity: "manual", code: "outside-import", message });
      if (!i.literal) say(`${what} loads a module whose name is not written out, so whether it is one of Convex's or of the old functions folder is not known here. Import it by its name`);
      else if (i.to.kind === "unknown") say(`${what}: no file has that name, so whether it reaches Convex is not known, and the import was left as it was. Fix it and run the codemod again`);
      else if (i.to.kind === "module" && !inside(i.to.path) && reaches.has(i.to.path) && !copied.has(i.to.path)) {
        if (project.own(i.to.path)) say(`${what} loads ${name(i.to.path)} while it runs, and that module is outside the functions folder and reaches Convex (\`${reaches.get(i.to.path)}\`): it was not converted, so the import still loads the old code. Import it at the top of the file and run the codemod again, or port it by hand`);
        else say(`${what}: ${name(i.to.path)} belongs to another package or project and reaches Convex (\`${reaches.get(i.to.path)}\`): it was not converted, so the import still loads the old code. Port it there, or move it into this project and run the codemod again`);
      }
    }
  }
  return {
    copies: new Map([...copied.keys()].map((f) => [name(moved(f)), name(f)])),
    texts,
    plain: [...seen.keys()].filter((f) => !reaches.has(f)).map(name),
    linked: new Set([...roots, ...seen.values()].flatMap((m) => m.imports.flatMap((i) => (i.to.kind === "module" && i.to.linked ? [name(i.to.path)] : [])))),
    options: project.config(srcDir).options,
    findings,
    review: (copy, state) => {
      const file = [...copied.keys()].find((f) => name(moved(f)) === copy)!;
      const what = state === "empty" ? "all it has is in ember/auth.config.ts now, so the converted functions do not import it" : `it was converted into a copy, ${copy}, which ${state === "imported" ? "the converted functions import" : "nothing in the converted app imports: what used it is in ember/auth.config.ts, or gone"}`;
      return { file: name(file), line: 1, severity: "review", code: "outside-module", message: `this module is outside the functions folder and reaches Convex (\`${reaches.get(file)}\`): ${what}. The original was not changed, since other code may import it, so there are two copies of what it says from now on. If only the functions use it, delete it` };
    },
  };
}

/** The modules a file loads by a relative path, as it is written (a type loads none). */
export function loadsOf(text: string, file: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  return importsOf(sf).flatMap(({ literal, node }) => {
    const type = ts.isImportTypeNode(node) || (ts.isImportDeclaration(node) && !!node.importClause?.isTypeOnly) || (ts.isExportDeclaration(node) && node.isTypeOnly);
    return literal?.text.startsWith(".") && !type ? [literal.text] : [];
  });
}

/** `text` (the module `file` of the folder) with the relative imports that leave the folder as `outDir` has to write them. */
export function rebased(text: string, file: string, src: string, outDir: string): string {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  let out = text;
  for (const { literal } of importsOf(sf).reverse()) {
    if (!literal?.text.startsWith(".")) continue;
    const path = resolve(dirname(join(src, file)), literal.text);
    if (within(posix(src), posix(path))) continue;
    out = `${out.slice(0, literal.getStart(sf) + 1)}${posix(relative(dirname(join(outDir, file)), path))}${out.slice(literal.end - 1)}`;
  }
  return out;
}
