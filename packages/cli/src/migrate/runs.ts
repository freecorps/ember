// The file that runs for an import (`ember migrate convex`, #240). TypeScript reads a package by its types, and Convex's bundler by its
// code: for `{ "types": "./index.ts", "default": "./dist/index.js" }` these are two files, and what the one says of a constant may not be so
// in the other. So the bundler is asked: esbuild bundles the app's files with the settings of Convex's CLI (src/bundler/debugBundle.ts), for
// the runtime that triggers run in. It writes nothing, runs no code of the app, and has no plugin: only the list of what loads what is used.
import { existsSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, resolve } from "node:path";
import * as esbuild from "esbuild";
import ts from "typescript";
import type { Analysis } from "./analyze.ts";
import { Loads } from "./loads.ts";
import { isOwn, isTest } from "./references.ts";

/** What is not there yet, or is not of the app: these are left as they are. */
const GENERATED = ["server", "server.js", "api", "api.js", "dataModel", "dataModel.js"].map((f) => `*/_generated/${f}`);
const OF_CONVEX = ["server-only", ...builtinModules, "node:*"];

interface Import {
  spec: string;
  /** The file that runs. (None: esbuild finds none.) */
  to: string | undefined;
  isRequire: boolean;
}
type Graph = ReadonlyMap<string, readonly Import[]>;

export class Runs {
  private readonly a: Analysis;
  private readonly loads: Loads;
  /** The files that the analysis reads the code of, by where they are. */
  private readonly read = new Map<string, ts.SourceFile>();
  private readonly cache: ts.ModuleResolutionCache;
  /** Or why there is none. */
  private readonly graph: Graph | string;
  constructor(a: Analysis) {
    this.a = a;
    this.loads = new Loads(a);
    for (const sf of a.program.getSourceFiles()) if (isOwn(sf)) this.read.set(this.at(sf), sf);
    this.cache = ts.createModuleResolutionCache(a.folder, (f) => f, a.program.getCompilerOptions());
    this.graph = this.bundle();
  }

  /** Why what is read of `sf`, and of what it loads, may not be what runs. */
  otherThanRead(sf: ts.SourceFile): string | undefined {
    if (typeof this.graph === "string") return this.graph;
    for (const from of this.from(this.at(sf), (f) => this.of(f).flatMap((x) => x.to ?? []))) {
      if (!this.read.has(from)) continue;
      for (const x of this.of(from)) {
        const by = `\`${x.spec}\` (${this.name(from)})`;
        if (x.isRequire) return `${by} is loaded by \`require\``;
        if (!x.to) return `Convex's bundler finds no file for ${by}`;
      }
      const [other] = this.others.get(from) ?? [];
      if (other) return other.why;
    }
    return undefined;
  }
  /** The same, of a file that has a part of the value: for a file that names it by another one, and for code that is not read and loads it. */
  otherThanHas(sf: ts.SourceFile): string | undefined {
    if (typeof this.graph === "string") return this.graph;
    const has = this.at(sf);
    for (const all of this.others.values()) for (const { read, why } of all) if ([...this.loads.from(read)].some((f) => this.at(f) === has)) return why;
    const unread = [...this.from(has, (f) => this.loadedBy.get(f) ?? [])].find((f) => !this.read.has(f));
    return unread && `${this.name(unread)}, whose code is not read, loads ${this.name(has)}`;
  }
  /** Whether `from` comes to load `to`: then `to` may be run after a part of `from`, in a cycle. */
  reaches(from: ts.SourceFile, to: ts.SourceFile): boolean {
    return typeof this.graph !== "string" && this.of(this.at(from)).some((x) => x.to && this.from(x.to, (f) => this.of(f).flatMap((y) => y.to ?? [])).has(this.at(to)));
  }

  /** The imports for which another file is read than runs, by the file that has them. */
  private get others(): ReadonlyMap<string, ReadonlyArray<{ read: ts.SourceFile; why: string }>> {
    if (this.other) return this.other;
    this.other = new Map();
    if (typeof this.graph !== "string") for (const [from, all] of this.graph) {
      if (this.read.has(from)) this.other.set(from, all.flatMap((x) => {
        const read = this.readFor(from, x);
        return read && read !== x.to ? [{ read: this.read.get(read)!, why: `for \`${x.spec}\` (${this.name(from)}), ${this.name(read)} is read, and ${x.to ? this.name(x.to) : "no file"} runs in Convex` }] : [];
      }));
    }
    return this.other;
  }
  private other: Map<string, Array<{ read: ts.SourceFile; why: string }>> | undefined;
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
  private readFor(from: string, { spec }: Import): string | undefined {
    const to = ts.resolveModuleName(spec, from, this.a.program.getCompilerOptions(), ts.sys, this.cache).resolvedModule?.resolvedFileName;
    const at = to && real(to);
    return at && this.read.has(at) ? at : undefined;
  }
  /** Where a file is: of a copy (outside.ts), its original. */
  private at(sf: ts.SourceFile): string {
    return real(resolve(this.a.folder, this.a.name(sf.fileName)));
  }
  private name(f: string): string {
    const sf = this.read.get(f);
    return sf ? this.a.name(sf.fileName) : this.a.rel(f);
  }

  private bundle(): Graph | string {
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
            if (x.external && !lost.some((y) => spec === y || spec.startsWith(`${y}/`))) return [];
            return [{ spec, to: x.external ? undefined : real(resolve(cwd, x.path)), isRequire: x.kind.startsWith("require") }];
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
