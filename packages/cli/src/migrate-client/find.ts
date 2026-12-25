// Where the client code is, and what its imports resolve to.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { isConvex, isHarness, packageOf } from "./names.ts";
import { viteAliases } from "./vite-alias.ts";

export interface ClientOptions {
  /** Default: the current directory. */
  cwd?: string;
  /** Folders (or files) of the client. Default: everything below `cwd` but the functions folders. */
  src?: string[];
  /** The Convex functions folder. Default: `convex.json`'s, or `convex`. It may be gone already. */
  convex?: string;
  /** The Ember functions folder. Default: `ember.json`'s, or `ember` next to the Convex one. */
  ember?: string;
  /** Computes everything and writes nothing. */
  dryRun?: boolean;
  /** Edits files with uncommitted changes too, and files that git does not know. */
  force?: boolean;
  /** Moves the names that Ember's own packages have the same there, in place of the compat package. */
  native?: boolean;
}

export interface Layout {
  cwd: string;
  convexDir: string;
  emberDir: string;
  /** TypeScript and JavaScript of the client. */
  code: string[];
  /** Files with code inside that is not edited (`.vue`, `.svelte`, `.astro`, `.mdx`). */
  other: string[];
  /** `tsconfig.json`, `babel.config.json` and the like. */
  json: string[];
  /** Functions folders that are not `convexDir`: another Convex app, or a component. */
  foreign: string[];
}

const CODE = /\.[cm]?[jt]sx?$/;
const OTHER = /\.(vue|svelte|astro|mdx)$/;
const JSON_CONFIG = /(^|\/)([tj]sconfig[^/]*\.json|\.babelrc(\.json)?|babel\.config\.json)$/;
const SERVER = /^(\..*)\/_generated\/server(\.\w+)?$/;
const SKIPPED = new Set(["node_modules", "dist", "build", "out", "coverage"]);

/** With no link in it, also when the end of it does not exist. */
const real = (path: string): string => (existsSync(path) ? realpathSync(path) : join(real(dirname(path)), basename(path)));
export const inside = (dir: string, file: string): boolean => file === dir || file.startsWith(dir.endsWith(sep) ? dir : dir + sep);
export const posix = (path: string): string => (sep === "/" ? path : path.split(sep).join("/"));
export const readJson = (file: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

/** The files below `dir` that git knows or would add; without git, all but the usual output folders. */
function filesBelow(dir: string): string[] {
  if (!existsSync(dir)) throw new Error(`${dir} does not exist`);
  if (statSync(dir).isFile()) return [dir];
  try {
    const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: dir, encoding: "utf8", maxBuffer: 2 ** 30, stdio: ["ignore", "pipe", "ignore"] });
    // (A file deleted and not committed is still listed.)
    return out.split("\0").flatMap((f) => (f && existsSync(join(dir, f)) ? [join(dir, f)] : []));
  } catch {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (e.isDirectory()) return SKIPPED.has(e.name) || e.name.startsWith(".") ? [] : filesBelow(join(dir, e.name));
      return e.isFile() ? [join(dir, e.name)] : [];
    });
  }
}

export function findLayout(options: ClientOptions): Layout {
  const cwd = real(resolve(options.cwd ?? process.cwd()));
  const at = (path: string) => real(resolve(cwd, path));
  const named = (file: string, key: string) => {
    const value = readJson(join(cwd, file))?.[key];
    return typeof value === "string" ? value : undefined;
  };
  const convexDir = at(options.convex ?? named("convex.json", "functions") ?? "convex");
  const emberDir = options.ember !== undefined ? at(options.ember) : existsSync(join(cwd, "ember.json")) ? at(named("ember.json", "functionsDir") ?? "ember") : join(dirname(convexDir), "ember");
  if (!existsSync(convexDir) && !existsSync(emberDir))
    throw new Error(`no functions folder: neither ${relative(cwd, convexDir) || "."} nor ${relative(cwd, emberDir) || "."} is here. Run this where convex.json is, or say where they are with --convex and --ember`);

  const functions = new Map<string, boolean>();
  /** The functions folder that `dir` is in: one has `_generated/server`. */
  const functionsAbove = (dir: string): string | undefined => {
    for (let d = dir; inside(cwd, d) || d === dir; d = dirname(d)) {
      let is = functions.get(d);
      if (is === undefined) functions.set(d, (is = imported.has(d) || ["server.js", "server.d.ts", "server.ts"].some((f) => existsSync(join(d, "_generated", f)))));
      if (is) return d;
      if (d === dirname(d)) break;
    }
    return undefined;
  };
  /** The code that says where `_generated/server` is: it may be in no commit. */
  const imported = new Set<string>();
  const files = [...new Set((options.src?.length ? options.src : ["."]).flatMap((s) => filesBelow(at(s))))].sort();
  for (const f of files) {
    const source = CODE.test(f) && !f.split(sep).includes("node_modules") ? readFileSync(f, "utf8") : "";
    // (A text may hold such an import too, and is none.)
    if (source.includes("_generated/server")) for (const i of ts.preProcessFile(source, true, true).importedFiles) if (SERVER.test(i.fileName)) imported.add(resolve(dirname(f), SERVER.exec(i.fileName)![1]!));
  }
  const foreign = new Set<string>();
  const client = files.filter((f) => {
    if (inside(convexDir, f) || inside(emberDir, f) || f.split(sep).includes("node_modules")) return false;
    const dir = functionsAbove(dirname(f));
    if (dir) foreign.add(dir);
    return !dir;
  });
  return { cwd, convexDir, emberDir, code: client.filter((f) => CODE.test(f)), other: client.filter((f) => OTHER.test(f)), json: client.filter((f) => JSON_CONFIG.test(posix(f))), foreign: [...foreign] };
}

/** The line of a JSON file that has the key `key`. */
const lineOf = (text: string, key: string): number => Math.max(text.split("\n").findIndex((l) => l.includes(`${JSON.stringify(key)}`)), 0) + 1;
const noExt = (path: string): string => path.replace(/(\.d)?\.[cm]?[jt]sx?$/, "");
/** Without its extension, and without `/index`. */
export const moduleOf = (path: string): string => noExt(path).replace(/[/\\]index$/, "");

/** What an import goes through on its way to the Convex folder, and would lead to the Ember one if it were changed. */
export interface Through {
  /** Where it is said: a `tsconfig.json`, a `package.json`. */
  file: string;
  line: number;
  /** The alias (`@server/*`), or the package. */
  name: string;
  package: boolean;
}

/** Resolves imports as the app's own bundler and `tsc` do: by the nearest `tsconfig.json` of each file, then by the aliases of Vitest and Vite. */
export class Resolver {
  private readonly configs = new Map<string, { options: ts.CompilerOptions; files: string[] }[]>();
  private readonly aliases = new Map<string, Record<string, string[]>[]>();
  private readonly resolved = new Map<string, string | undefined>();
  private readonly packages = new Map<string, string | undefined>();
  private readonly host: ts.ModuleResolutionHost;
  private readonly layout: Layout;

  constructor(layout: Layout) {
    this.layout = layout;
    const { convexDir, emberDir } = layout;
    const generated = new Set([convexDir, emberDir].flatMap((d) => ["api", "dataModel", "server"].map((m) => join(d, "_generated", `${m}.d.ts`))));
    // `_generated` may be in no commit; and the folder that is not there (Convex's removed already, or Ember's not made
    // yet) has the modules of the one that is.
    const [there, missing] = !existsSync(emberDir) ? [convexDir, emberDir] : [emberDir, existsSync(convexDir) ? undefined : convexDir];
    const actual = (path: string) => (missing && inside(missing, path) ? join(there, relative(missing, path)) : path);
    this.host = {
      fileExists: (f) => generated.has(f) || ts.sys.fileExists(actual(f)),
      readFile: (f) => ts.sys.readFile(actual(f)),
      directoryExists: (d) => d === join(convexDir, "_generated") || d === join(emberDir, "_generated") || ts.sys.directoryExists(actual(d)),
      realpath: (f) => (existsSync(f) ? realpathSync(f) : f),
      // (`paths` with no config of their own, `viteAliases`: theirs are absolute.)
      getCurrentDirectory: () => layout.cwd,
    };
  }

  /** The nearest `package.json` above `file`. */
  packageJson(file: string): string | undefined {
    const dir = dirname(file);
    if (!this.packages.has(dir)) {
      const here = join(dir, "package.json");
      this.packages.set(dir, existsSync(here) ? here : dir === dirname(dir) ? undefined : this.packageJson(dir));
    }
    return this.packages.get(dir);
  }

  /** The options of the nearest config, and those of the configs it references (Vite's `tsconfig.app.json`). */
  private options(dir: string): { options: ts.CompilerOptions; files: string[] }[] {
    let found = this.configs.get(dir);
    if (found) return found;
    const file = ["tsconfig.json", "jsconfig.json"].map((n) => join(dir, n)).find((f) => existsSync(f));
    if (!file) found = dir === dirname(dir) ? [{ options: {}, files: [] }] : this.options(dirname(dir));
    else {
      const read = (path: string) => {
        const source = ts.readJsonConfigFile(path, (f) => ts.sys.readFile(f));
        // (Which files a config has is not asked: only its options, and which configs say them.)
        const { options, projectReferences } = ts.parseJsonSourceFileConfigFileContent(source, { ...ts.sys, readDirectory: () => [] }, dirname(path), undefined, path);
        return { options, projectReferences, files: [path, ...(source.extendedSourceFiles ?? [])] };
      };
      const own = read(file);
      const referenced = (own.projectReferences ?? []).map((r) => ts.resolveProjectReferencePath(r)).filter((f) => existsSync(f));
      found = [own, ...referenced.map(read)];
    }
    this.configs.set(dir, found);
    return found;
  }

  /** The aliases of the `vitest.config.*` and the `vite.config.*` above a folder, the nearest first. */
  private viteAliases(dir: string): Record<string, string[]>[] {
    let found = this.aliases.get(dir);
    if (found) return found;
    const own = ["vitest.config", "vite.config"].flatMap((n) => {
      const file = ["ts", "mts", "cts", "js", "mjs", "cjs"].map((e) => join(dir, `${n}.${e}`)).find((f) => existsSync(f));
      const paths = file && viteAliases(file);
      return paths && Object.keys(paths).length ? [paths] : [];
    });
    this.aliases.set(dir, (found = [...own, ...(dir === dirname(dir) || !inside(this.layout.cwd, dirname(dir)) ? [] : this.viteAliases(dirname(dir)))]));
    return found;
  }

  /** The config that `file` is checked with, if it says that packages are looked up without their `exports`. */
  ignoresExports(file: string): string | undefined {
    const set = this.options(dirname(file)).flatMap(({ options: o }) => (o.moduleResolution === undefined ? [] : [o.moduleResolution]));
    if (!set.length || !set.every((k) => k === ts.ModuleResolutionKind.Node10 || k === ts.ModuleResolutionKind.Classic)) return undefined;
    for (let d = dirname(file); ; d = dirname(d)) for (const n of ["tsconfig.json", "jsconfig.json"]) if (existsSync(join(d, n))) return join(d, n);
  }

  /** The file that `specifier` means in `file`. */
  resolve(specifier: string, file: string): string | undefined {
    const key = `${dirname(file)}\0${specifier}`;
    if (!this.resolved.has(key)) this.resolved.set(key, this.find(specifier, file));
    return this.resolved.get(key);
  }

  private find(specifier: string, file: string): string | undefined {
    const find = (o: ts.CompilerOptions) => ts.resolveModuleName(specifier, file, { ...o, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, resolveJsonModule: true }, this.host).resolvedModule?.resolvedFileName;
    for (const { options } of this.options(dirname(file))) {
      const hit = find(options);
      if (hit) return hit;
    }
    if (/^(\.\.?)?\//.test(specifier)) return undefined;
    for (const paths of this.viteAliases(dirname(file))) {
      const hit = find({ paths });
      // (`convex/react` as the tests' stand-in for the package: an import of it is of Convex still.)
      if (hit && (!isConvex(specifier) || this.functionsModule(hit) !== undefined || this.ofEmber(hit))) return hit;
    }
    return undefined;
  }

  /** The module of the Convex functions folder that `resolved` is: `_generated/api`, `lib/format`. */
  functionsModule(resolved: string): string | undefined {
    const { convexDir, emberDir } = this.layout;
    return convexDir !== emberDir && inside(convexDir, resolved) ? posix(relative(convexDir, moduleOf(resolved))) : undefined;
  }

  ofEmber(resolved: string): boolean {
    return inside(this.layout.emberDir, resolved);
  }

  /**
   * What an import of a module of the Convex folder is, for the same module of the Ember folder: written as it was
   * (relative, an alias, a package), and only if it resolves there.
   */
  inEmber(specifier: string, file: string, resolved: string): string | undefined {
    const { convexDir, emberDir } = this.layout;
    const wanted = moduleOf(join(emberDir, relative(convexDir, resolved)));
    const from = (path: string) => {
      const r = posix(relative(dirname(file), path));
      return r.startsWith(".") ? r : `./${r}`;
    };
    const candidates: string[] = [];
    // (With the extension, or the `/index`, that it was written with.)
    if (/^\.\.?(\/|$)/.test(specifier)) candidates.push(from(join(emberDir, relative(convexDir, resolve(dirname(file), specifier)))));
    else {
      const [was, is] = [basename(convexDir), basename(emberDir)];
      const parts = specifier.split("/");
      for (let i = parts.length; i--; ) {
        const m = /^([@#~]?)(.*)$/.exec(parts[i]!)!;
        if (m[2] === was) candidates.push([...parts.slice(0, i), m[1]! + is, ...parts.slice(i + 1)].join("/"));
      }
      // An alias that only reaches the Convex folder: a relative path, unless that leaves the package.
      const home = this.packageJson(file);
      if (home && home === this.packageJson(join(emberDir, "x"))) candidates.push(from(noExt(join(emberDir, relative(convexDir, resolved))).replace(/\/index$/, "")) + (extname(specifier) === ".js" ? ".js" : ""));
    }
    return candidates.find((c) => {
      const hit = this.resolve(c, file);
      return hit !== undefined && moduleOf(hit) === wanted;
    });
  }

  /** The name that a module of the functions has in the Ember folder. */
  emberName(module: string): string {
    return posix(relative(this.layout.cwd, join(this.layout.emberDir, module)));
  }

  /**
   * The alias or the package that takes `specifier` to the Convex folder, when the Ember folder has that module too:
   * then it is the alias that has to change, once, and not the import.
   */
  through(specifier: string, file: string, resolved: string): Through | undefined {
    const module = this.functionsModule(resolved);
    const wanted = module !== undefined && moduleOf(join(this.layout.emberDir, module));
    const there = wanted && this.resolve(wanted, file);
    if (!there || moduleOf(there) !== wanted || /^\.\.?(\/|$)/.test(specifier)) return undefined;
    for (const { options, files } of this.options(dirname(file))) {
      // (As TypeScript takes one: the name itself, else the longest text before the `*`.)
      const alias = Object.keys(options.paths ?? {})
        .filter((p) => {
          const [before, after] = p.split("*");
          return after === undefined ? p === specifier : specifier.length >= p.length - 1 && specifier.startsWith(before!) && specifier.endsWith(after);
        })
        .sort((a, b) => Number(a.includes("*")) - Number(b.includes("*")) || b.indexOf("*") - a.indexOf("*"))[0];
      if (alias === undefined) continue;
      const [before, after] = alias.split("*");
      const star = after === undefined ? "" : specifier.slice(before!.length, specifier.length - after.length);
      for (const f of files) {
        const text = readFileSync(f, "utf8");
        const own = (ts.parseConfigFileTextToJson(f, text).config as { compilerOptions?: { paths?: Record<string, unknown> } } | undefined)?.compilerOptions?.paths?.[alias];
        if (!Array.isArray(own)) continue;
        const leads = own.some((to) => {
          const hit = typeof to === "string" && this.resolve(resolve(options.baseUrl ?? dirname(f), to.replace("*", () => star)), file);
          return hit && this.functionsModule(real(hit)) === module;
        });
        if (leads) return { file: f, line: lineOf(text, alias), name: alias, package: false };
        break;
      }
    }
    for (let own = this.packageJson(resolved); own; own = this.packageJson(dirname(own))) {
      const json = readJson(own);
      if (json?.name === packageOf(specifier)) return { file: own, line: lineOf(readFileSync(own, "utf8"), json.exports ? "exports" : json.main ? "main" : "name"), name: json.name as string, package: true };
    }
    return undefined;
  }

  /** The modules of the Convex folder that the tests of its functions run on: `convex-test`, or a module over it. */
  harnesses(): ReadonlySet<string> {
    const { convexDir } = this.layout;
    const found = new Set<string>();
    if (!existsSync(convexDir)) return found;
    const files = ts.sys.readDirectory(convexDir, [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"], ["**/node_modules", "**/_generated"]).map((path) => ({ path, source: readFileSync(path, "utf8") }));
    const imports = (path: string, source: string) => ts.preProcessFile(source, true, true).importedFiles.map((i) => (isHarness(i.fileName) ? i.fileName : this.resolve(i.fileName, path)));
    for (let names = ["convex-test"]; names.length; ) {
      const next: string[] = [];
      for (const { path, source } of files) {
        if (found.has(moduleOf(path)) || !names.some((n) => source.includes(n)) || !imports(path, source).some((i) => i !== undefined && (isHarness(i) || found.has(moduleOf(i))))) continue;
        found.add(moduleOf(path));
        next.push(basename(moduleOf(path)));
      }
      names = next;
    }
    return found;
  }

  /** Whether the installed package `name` works with Convex's own client: `convex` is among what it depends on. */
  dependsOnConvex(name: string, file: string): boolean {
    for (let d = dirname(file); ; d = dirname(d)) {
      const path = join(d, "node_modules", name, "package.json");
      if (existsSync(path)) {
        // (A package of the workspace is read as the app's own code.)
        if (!realpathSync(path).split(sep).includes("node_modules")) return false;
        const p = readJson(path) as Record<string, Record<string, unknown> | undefined> | undefined;
        return !!(p?.dependencies?.convex ?? p?.peerDependencies?.convex);
      }
      if (d === dirname(d)) return false;
    }
  }
}
