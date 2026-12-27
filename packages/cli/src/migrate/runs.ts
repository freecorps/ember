// The file that runs for an import (`ember migrate convex`, #240). TypeScript reads a package by its types, and Convex's bundler by its
// code: for `{ "types": "./index.ts", "default": "./dist/index.js" }` these are two files, and what the one says of a constant may not be so
// in the other. So the bundler is asked: esbuild bundles the app's files with the settings of Convex's CLI (src/bundler/debugBundle.ts), for
// the runtime that triggers run in. It writes nothing, runs no code of the app, and has no plugin: only the list of what loads what is used.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, resolve } from "node:path";
import * as esbuild from "esbuild";
import ts from "typescript";
import type { Analysis } from "./analyze.ts";
import { Loads } from "./loads.ts";
import { isOwn, isTest } from "./references.ts";

/** What is not there yet, or is not of the app: these are left as they are. */
const GENERATED = ["server", "server.js", "api", "api.js", "dataModel", "dataModel.js"].map((f) => `*/_generated/${f}`);
const OF_CONVEX = ["server-only", "node:*"];

interface Import {
  spec: string;
  /** The file that runs. (None: esbuild finds none.) */
  to: string | undefined;
  isRequire: boolean;
  /** `import()`. */
  isCall: boolean;
}
interface Other {
  read: ts.SourceFile;
  runs: string | undefined;
  why: string;
}
type Graph = ReadonlyMap<string, readonly Import[]>;

export class Runs {
  private readonly a: Analysis;
  private readonly loads: Loads;
  /** The files that the analysis reads the code of, by where they are. */
  private readonly read = new Map<string, ts.SourceFile>();
  private readonly own: readonly ts.SourceFile[];
  /** Those that TypeScript has two of: by a folder that is a link, say. What is done to the one is not seen of the other. */
  private readonly twice = new Set<string>();
  private readonly cache: ts.ModuleResolutionCache;
  /** Or why there is none. */
  private readonly graph: Graph | string;
  constructor(a: Analysis) {
    this.a = a;
    this.loads = new Loads(a);
    this.own = a.program.getSourceFiles().filter(isOwn);
    for (const sf of this.own) {
      if (this.read.has(this.at(sf))) this.twice.add(this.at(sf));
      this.read.set(this.at(sf), sf);
    }
    this.cache = ts.createModuleResolutionCache(a.folder, (f) => f, a.program.getCompilerOptions());
    this.graph = this.bundle();
  }

  /** Why it is not known what `sf` loads. */
  notKnown(sf: ts.SourceFile): string | undefined {
    if (typeof this.graph === "string") return this.graph;
    for (const from of this.from(this.at(sf), (f) => this.of(f).flatMap((x) => x.to ?? []))) {
      if (!this.read.has(from)) continue;
      for (const x of this.of(from)) {
        const by = `\`${x.spec}\` (${this.name(from)})`;
        if (x.isRequire) return `${by} is loaded by \`require\``;
        if (!x.to) return `Convex's bundler finds no file for ${by}`;
      }
    }
    return undefined;
  }
  /** Why other code than is read may have what is in `sf`: another file runs for an import, and it or the one that is read loads `sf`; or code that is not read does. */
  otherThanHas(sf: ts.SourceFile): string | undefined {
    if (typeof this.graph === "string") return this.graph;
    const has = this.at(sf);
    if (this.twice.has(has)) return `${this.name(has)} is read as two files, and is one in Convex`;
    const loaders = this.from(has, (f) => this.loadedBy.get(f) ?? []);
    for (const { read, runs, why } of this.others) if ((runs && loaders.has(runs)) || [...this.loads.from(read)].some((f) => this.at(f) === has)) return why;
    const unread = [...loaders].find((f) => !this.read.has(f));
    return unread && `${this.name(unread)}, whose code is not read, loads ${this.name(has)}`;
  }
  /** Whether `from` comes to load `to`: then `to` may be run after a part of `from`, in a cycle. */
  reaches(from: ts.SourceFile, to: ts.SourceFile): boolean {
    return typeof this.graph !== "string" && this.of(this.at(from)).some((x) => x.to && this.from(x.to, (f) => this.of(f).flatMap((y) => y.to ?? [])).has(this.at(to)));
  }

  /** The imports for which another file is read than runs. */
  private get others(): readonly Other[] {
    if (this.other) return this.other;
    const out: Other[] = (this.other = []);
    for (const sf of this.own) for (const x of this.of(this.at(sf))) {
      const read = this.readFor(sf, x);
      if (read && read !== x.to) out.push({ read: this.read.get(read)!, runs: x.to, why: `for \`${x.spec}\` (${this.a.name(sf.fileName)}), ${this.name(read)} is read, and ${x.to ? this.name(x.to) : "no file"} runs in Convex` });
    }
    return out;
  }
  private other: Other[] | undefined;
  private of(f: string): readonly Import[] {
    return typeof this.graph === "string" ? [] : (this.graph.get(f) ?? []);
  }
  private from(f: string, next: (f: string) => Iterable<string>): ReadonlySet<string> {
    const out = new Set([f]);
    for (const x of out) for (const y of next(x)) out.add(y);
    return out;
  }
  private get loadedBy(): ReadonlyMap<string, ReadonlySet<string>> {
    if (this.by) return this.by;
    const out = (this.by = new Map<string, Set<string>>());
    if (typeof this.graph !== "string") for (const [from, all] of this.graph) for (const { to } of all) if (to) out.set(to, (out.get(to) ?? new Set()).add(from));
    return out;
  }
  private by: Map<string, Set<string>> | undefined;
  /** The file that TypeScript has for an import, where its code is read. */
  private readFor(sf: ts.SourceFile, { spec, isRequire, isCall }: Import): string | undefined {
    const { program, checker } = this.a;
    // (What the names of it are read of. A module that has none, or is imported otherwise, is looked for as TypeScript does.)
    const st = isRequire || isCall ? undefined : sf.statements.find((x): x is ts.ImportDeclaration | ts.ExportDeclaration => (ts.isImportDeclaration(x) || ts.isExportDeclaration(x)) && !!x.moduleSpecifier && (x.moduleSpecifier as ts.StringLiteral).text === spec);
    const has = st && checker.getSymbolAtLocation(st.moduleSpecifier!)?.valueDeclaration;
    if (has && ts.isSourceFile(has)) return this.read.has(this.at(has)) ? this.at(has) : undefined;
    const mode = isRequire ? ts.ModuleKind.CommonJS : ((!isCall && sf.impliedNodeFormat) || ts.ModuleKind.ESNext);
    const to = ts.resolveModuleName(spec, this.path(sf), program.getCompilerOptions(), ts.sys, this.cache, undefined, mode).resolvedModule?.resolvedFileName;
    const at = to && real(to);
    return at && this.read.has(at) ? at : undefined;
  }
  /** Where a file is: of a copy (outside.ts), its original. */
  private at(sf: ts.SourceFile): string {
    return real(this.path(sf));
  }
  private path(sf: ts.SourceFile): string {
    return resolve(this.a.folder, this.a.name(sf.fileName));
  }
  private name(f: string): string {
    const sf = this.read.get(f);
    return sf ? this.a.name(sf.fileName) : this.a.rel(f);
  }

  private bundle(): Graph | string {
    // (TypeScript reads `./more` beside the link, and esbuild beside the file; and the file may be there a second time.)
    const link = this.own.find((sf) => lstatSync(this.path(sf), { throwIfNoEntry: false })?.isSymbolicLink());
    if (link) return `${this.a.name(link.fileName)} is a link to a file in another place`;
    const entryPoints = [...this.read].flatMap(([at, sf]) => (this.a.files.has(sf.fileName) && !isTest(this.a.program, sf) && !isOfNode(sf) && existsSync(at) ? [at] : []));
    const cwd = real(dirname(this.a.folder));
    const lost: string[] = [];
    // (What it does not find is an error, and there is no list then: without that, again.)
    for (;;) {
      try {
        const { metafile } = esbuild.buildSync({
          // (With names of their own: `lists.js` may be beside `lists.ts`.)
          entryPoints: entryPoints.map((at, i) => ({ in: at, out: String(i) })), absWorkingDir: cwd, outdir: "out", bundle: true, write: false, metafile: true, logLevel: "silent", logLimit: 0,
          platform: "browser", format: "esm", target: "esnext", splitting: true, treeShaking: true, jsx: "automatic", conditions: ["convex", "module"],
          define: { "process.env.NODE_ENV": '"production"' }, loader: { ".wasm": "empty", ".node": "empty" }, external: [...GENERATED, ...OF_CONVEX, ...lost],
        });
        return new Map(Object.entries(metafile.inputs).map(([f, { imports }]) => [
          real(resolve(cwd, f)),
          imports.flatMap((x): Import[] => {
            const spec = x.original ?? x.path;
            // (One of which no value is used is on the list too, and is left out.)
            if (x.external && (isBuiltin(spec) || !lost.some((y) => spec === y || spec.startsWith(`${y}/`)))) return [];
            return [{ spec, to: x.external ? undefined : real(resolve(cwd, x.path)), isRequire: x.kind.startsWith("require"), isCall: x.kind === "dynamic-import" }];
          }),
        ]));
      } catch (e) {
        const errors = (e as Partial<esbuild.BuildFailure>).errors ?? [];
        const more = errors.flatMap((x) => /^Could not resolve "(.*)"$/.exec(x.text)?.[1] ?? []).filter((x) => !lost.includes(x));
        if (!more.length) return `Convex's bundler does not build the app: ${errors[0]?.text ?? String(e)}`;
        lost.push(...new Set(more));
      }
    }
  }
}

const real = (f: string): string => (existsSync(f) ? realpathSync(f) : f).replaceAll("\\", "/");
/** `"use node"`: it runs elsewhere, and no trigger does there. */
const isOfNode = (sf: ts.SourceFile): boolean => sf.statements.some((s) => ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression) && s.expression.text === "use node");
