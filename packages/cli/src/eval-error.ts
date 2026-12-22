// Where in the app an error thrown while `loadProjectCode` evaluates it came from (#245). The app runs as one bundle, so
// the error's own stack names lines of that bundle: here they are mapped back to the source files, and the message
// starts with the app's file and line (`ember/schema.ts:12:5: ...`).
import { SourceMap, type SourceMapPayload } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { Metafile } from "esbuild";

/** The bundle that was evaluated, with its source map (built only once an evaluation has failed). */
export interface EvaluatedBundle {
  /** Absolute path the map's sources are relative to, and the evaluated text. */
  outfile: string;
  code: string;
  map: string;
  meta: Metafile;
}

export interface EvalErrorOptions {
  /** The project's root (paths are printed relative to it) and its generated folder (never the place to look). */
  root: string;
  generatedDir: string;
  /** The functions directory: the first stack line in it is the one to name. */
  dir: string;
  /** The name the bundle has in stack traces (a path or a file name), and the text that was evaluated. */
  file: string;
  code: string;
  bundle: () => Promise<EvaluatedBundle>;
}

type Place = { file: string; line: number; column: number };

const inPackage = (file: string) => /[\\/]node_modules[\\/]/.test(file);
const within = (dir: string, file: string) => {
  const rel = relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/** `e` with the place in the app it came from in its message and stack (`cause`: the error itself). */
export async function locateEvalError(e: unknown, o: EvalErrorOptions): Promise<Error> {
  // Nothing to look up in a thrown value: only what it was can be told.
  if (!isErrorLike(e)) return new Error(`the project's code threw ${describe(e)} while it was evaluated (not an Error, so it has no line to show)`, { cause: e });
  let bundle: EvaluatedBundle;
  let map: SourceMap;
  try {
    bundle = await o.bundle();
    // A file edited since: the lines of this map are not those of the code that threw.
    if (bundle.code !== o.code) return e;
    map = new SourceMap(JSON.parse(bundle.map) as SourceMapPayload);
  } catch {
    return e;
  }
  const places: Place[] = [];
  const stack = String(e.stack ?? "")
    .split("\n")
    .map((l) => {
      // `    at name (path:line:column)`, or without the name and its parentheses.
      const at = /^(\s+at (?:.* \()?)(.*):(\d+):(\d+)\)?$/.exec(l);
      if (!at || !at[2]!.endsWith(o.file)) return l;
      const place = sourceOf(map, bundle.outfile, Number(at[3]), Number(at[4]));
      if (!place) return l;
      places.push(place);
      return `${at[1]}${place.file}:${place.line}:${place.column}${at[1]!.endsWith("(") ? ")" : ""}`;
    })
    .join("\n");
  const own = places.filter((p) => !inPackage(p.file) && !within(o.generatedDir, p.file));
  const place = own.find((p) => within(o.dir, p.file)) ?? own.find((p) => within(o.root, p.file)) ?? own[0] ?? places[0];
  if (!place) return e;
  const shown = (p: Place) => `${relative(o.root, p.file).split("\\").join("/")}:${p.line}:${p.column}`;
  // A package that throws while it loads has no line of the app under it: the app's file that imports it is named too.
  const importer = own.length ? undefined : importerOf(bundle.meta, place.file, (f) => !inPackage(f) && !within(o.generatedDir, f) && within(o.root, f));
  const located = new Error(`${shown(place)}${importer ? ` (imported by ${relative(o.root, importer).split("\\").join("/")})` : ""}: ${e.message}`, { cause: e });
  located.name = e.name;
  located.stack = `${located.name}: ${located.message}\n${stack.split("\n").filter((l) => /^\s+at /.test(l)).join("\n")}`;
  return located;
}

const isErrorLike = (e: unknown): e is Error => typeof e === "object" && e !== null && typeof (e as Error).message === "string";

function describe(x: unknown): string {
  try {
    return typeof x === "string" ? JSON.stringify(x) : typeof x === "object" ? (JSON.stringify(x) ?? "an object") : String(x);
  } catch {
    return `a value of type ${typeof x}`;
  }
}

/** The source position of a bundle position (1-based both), or null (the generated entry, code esbuild wrote). */
function sourceOf(map: SourceMap, outfile: string, line: number, column: number): Place | null {
  const m = map.findEntry(line - 1, column - 1);
  if (!("originalSource" in m) || !m.originalSource) return null;
  // `ember-virtual:...` (a generated file served from memory) and the entry itself are nobody's source.
  if (/^[A-Za-z][\w-]+:/.test(m.originalSource) || m.originalSource === "ember-eval.js" || m.originalSource.endsWith("/ember-eval.js")) return null;
  return { file: resolve(dirname(outfile), m.originalSource), line: m.originalLine + 1, column: m.originalColumn + 1 };
}

/** The app's file whose imports lead to `file`, the shortest way. */
function importerOf(meta: Metafile, file: string, isApp: (f: string) => boolean): string | undefined {
  const importers = new Map<string, string[]>();
  for (const [from, input] of Object.entries(meta.inputs)) for (const i of input.imports) importers.set(i.path, [...(importers.get(i.path) ?? []), from]);
  const start = Object.keys(meta.inputs).find((p) => resolve(p) === file);
  const seen = new Set(start === undefined ? [] : [start]);
  for (const p of seen) {
    const abs = resolve(p);
    if (isApp(abs)) return abs;
    for (const from of importers.get(p) ?? []) seen.add(from);
  }
  return undefined;
}
