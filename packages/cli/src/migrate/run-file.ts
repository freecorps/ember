// The file that runs for an import (`ember migrate convex`, #240). TypeScript reads a package by its types, and Convex's bundler (esbuild,
// with the conditions `convex` and `module`) by its code: for `{ "types": "./index.ts", "default": "./dist/index.js" }` these are two
// files, and what the one says of a constant may not be so in the other.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

/** The conditions that hold for an `import` in Convex's own runtime, where triggers run. */
const CONDITIONS = new Set(["convex", "module", "browser", "import", "default"]);
type Json = string | null | readonly Json[] | { readonly [key: string]: Json };
interface Manifest {
  name?: string;
  exports?: Json;
  imports?: Json;
  browser?: Json;
  module?: string;
  main?: string;
  typesVersions?: Json;
}
const isMap = (x: Json | undefined): x is { readonly [key: string]: Json } => !!x && typeof x === "object" && !Array.isArray(x);

export class RunFiles {
  private readonly paths: readonly string[];
  private readonly manifests = new Map<string, Manifest | undefined>();
  constructor(options: ts.CompilerOptions) {
    this.paths = Object.keys(options.paths ?? {}).filter((p) => p !== "*");
  }

  /** What runs for `import … from "<spec>"` in the file `from`, when that is not `read`, the file that TypeScript has for it. */
  other(from: string, spec: string, read: string): string | undefined {
    if (/^\.{1,2}(\/|$)/.test(spec)) {
      // (`./lists.js`, beside `lists.ts`: esbuild takes the one that is named.)
      const at = resolve(dirname(from), spec);
      return /\.[cm]?[jt]sx?$/.test(spec) && existsSync(at) && !same(at, read) ? at : undefined;
    }
    // (`paths` of a tsconfig.json: the bundler reads them too.)
    if (this.paths.some((p) => (p.includes("*") ? spec.startsWith(p.slice(0, p.indexOf("*"))) && spec.endsWith(p.slice(p.indexOf("*") + 1)) : p === spec))) return undefined;
    if (spec.startsWith("#")) {
      const own = this.above(from);
      return own ? this.told(own.dir, own.is.imports, spec, read) : spec;
    }
    const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
    const pack = this.installed(from, name) ?? this.above(read, name);
    if (!pack) return undefined;
    const { dir, is } = pack;
    const sub = `.${spec.slice(name.length)}`;
    if (is.exports !== undefined && is.exports !== null) {
      const { exports } = is;
      return this.told(dir, isMap(exports) && Object.keys(exports).some((k) => k.startsWith(".")) ? exports : { ".": exports }, sub, read);
    }
    if (is.typesVersions !== undefined || isMap(is.browser)) return join(dir, "package.json");
    const main = sub === "." ? (typeof is.browser === "string" ? is.browser : (is.module ?? is.main ?? "index")) : sub;
    return isFor(join(dir, main), read) ? undefined : join(dir, main);
  }
  /** By `exports`, or `imports`. */
  private told(dir: string, map: Json | undefined, key: string, read: string): string | undefined {
    if (!isMap(map)) return join(dir, "package.json");
    let to = Object.hasOwn(map, key) && !key.includes("*") ? pick(map[key]) : undefined;
    if (!Object.hasOwn(map, key)) {
      const [by] = Object.keys(map).filter((k) => k.includes("*") && key.startsWith(k.slice(0, k.indexOf("*"))) && key.endsWith(k.slice(k.indexOf("*") + 1)) && key.length >= k.length).sort((x, y) => y.indexOf("*") - x.indexOf("*") || y.length - x.length);
      if (by) to = pick(map[by])?.replaceAll("*", key.slice(by.indexOf("*"), key.length - (by.length - by.indexOf("*") - 1)));
    }
    if (!to?.startsWith("./")) return to ?? join(dir, "package.json");
    return isFor(join(dir, to), read) ? undefined : join(dir, to);
  }
  private installed(from: string, name: string): { dir: string; is: Manifest } | undefined {
    for (let dir = dirname(from), up = ""; dir !== up; up = dir, dir = dirname(dir)) {
      const at = join(dir, "node_modules", name);
      const is = this.manifest(at);
      if (is) return { dir: at, is };
    }
    return undefined;
  }
  /** The package that a file is of; or the one of that name. */
  private above(file: string, name?: string): { dir: string; is: Manifest } | undefined {
    for (let dir = dirname(file), up = ""; dir !== up; up = dir, dir = dirname(dir)) {
      const is = this.manifest(dir);
      if (is?.name !== undefined || (is && name === undefined)) return name === undefined || is.name === name ? { dir, is } : undefined;
    }
    return undefined;
  }
  private manifest(dir: string): Manifest | undefined {
    if (this.manifests.has(dir)) return this.manifests.get(dir);
    let is: Manifest | undefined;
    try {
      is = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
    } catch {
      is = undefined;
    }
    this.manifests.set(dir, is);
    return is;
  }
}

/** The first that holds, as Node and esbuild take it. */
function pick(x: Json | undefined): string | undefined {
  if (typeof x === "string") return x;
  if (Array.isArray(x)) return (x as readonly Json[]).map(pick).find((y) => y !== undefined);
  if (isMap(x)) for (const [k, to] of Object.entries(x)) if (CONDITIONS.has(k)) {
    const is = pick(to);
    if (is !== undefined || to === null) return is;
  }
  return undefined;
}
const real = (f: string): string => (ts.sys.realpath?.(f) ?? f).replaceAll("\\", "/");
const same = (x: string, y: string): boolean => real(x) === real(y);
/** Whether `read` is what `at` names: itself, `./src/index` for `index.ts`, or `./index.js` where only `index.ts` is there. */
function isFor(at: string, read: string): boolean {
  if (existsSync(at) && ts.sys.fileExists(at)) return same(at, read);
  const ends = [".tsx", ".ts", ".jsx", ".js", ".mts", ".mjs"];
  const found = [...ends.map((e) => at + e), ...ends.map((e) => join(at, `index${e}`)), ...[".ts", ".tsx"].map((e) => at.replace(/\.jsx?$/, e)), at.replace(/\.mjs$/, ".mts")].find((f) => ts.sys.fileExists(f));
  return !!found && same(found, read);
}
