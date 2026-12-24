// Where the client code is, and what its imports resolve to.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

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

const noExt = (path: string): string => path.replace(/(\.d)?\.[cm]?[jt]sx?$/, "");
/** Without its extension, and without `/index`. */
export const moduleOf = (path: string): string => noExt(path).replace(/[/\\]index$/, "");

/** Resolves imports as the app's own bundler and `tsc` do, by the nearest `tsconfig.json` of each file. */
export class Resolver {
  private readonly configs = new Map<string, ts.CompilerOptions[]>();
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
  private options(dir: string): ts.CompilerOptions[] {
    let found = this.configs.get(dir);
    if (found) return found;
    const file = ["tsconfig.json", "jsconfig.json"].map((n) => join(dir, n)).find((f) => existsSync(f));
    if (!file) found = dir === dirname(dir) ? [{}] : this.options(dirname(dir));
    else {
      const read = (path: string) =>
        // (Which files a config has is not asked: only its options.)
        ts.parseJsonConfigFileContent(ts.readConfigFile(path, (f) => ts.sys.readFile(f)).config ?? {}, { ...ts.sys, readDirectory: () => [] }, dirname(path), undefined, path);
      const own = read(file);
      const referenced = (own.projectReferences ?? []).map((r) => ts.resolveProjectReferencePath(r)).filter((f) => existsSync(f));
      found = [own, ...referenced.map(read)].map((c) => c.options);
    }
    this.configs.set(dir, found);
    return found;
  }

  /** The config that `file` is checked with, if it says that packages are looked up without their `exports`. */
  ignoresExports(file: string): string | undefined {
    const set = this.options(dirname(file)).flatMap((o) => (o.moduleResolution === undefined ? [] : [o.moduleResolution]));
    if (!set.length || !set.every((k) => k === ts.ModuleResolutionKind.Node10 || k === ts.ModuleResolutionKind.Classic)) return undefined;
    for (let d = dirname(file); ; d = dirname(d)) for (const n of ["tsconfig.json", "jsconfig.json"]) if (existsSync(join(d, n))) return join(d, n);
  }

  /** The file that `specifier` means in `file`. */
  resolve(specifier: string, file: string): string | undefined {
    for (const o of this.options(dirname(file))) {
      const options: ts.CompilerOptions = { ...o, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, resolveJsonModule: true };
      const hit = ts.resolveModuleName(specifier, file, options, this.host).resolvedModule;
      if (hit) return hit.resolvedFileName;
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
