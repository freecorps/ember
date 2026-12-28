// The declarations that every TypeScript program of a process reads the same (TypeScript's own library, the packages' .d.ts) are parsed once:
// they are most of a small program's time. TypeScript's language services share them in the same way (`ts.DocumentRegistry`): a program
// never writes to them once they are bound, and what a checker finds out is kept in the checker.

import { statSync } from "node:fs";
import { dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const parsed = new Map<string, { stamp: string; sf: ts.SourceFile }>();
let registry: ts.DocumentRegistry | undefined;
/** Ember's own packages where an app has their sources and not their `.d.ts`: in this repository (its tests build hundreds of small apps). */
const packages = dirname(dirname(dirname(fileURLToPath(import.meta.url)))).split(sep).join("/");
const isEmbers = (file: string) => file.startsWith(`${packages}/`) && /^[^/]+\/src\/.*\.ts$/.test(file.slice(packages.length + 1));

/**
 * `host`, which asks the disk once for each file and folder: a program is made in one turn, in which nothing else writes, and asks
 * for the same ones again and again (each import looks in every folder above it). For the time of one program, or one conversion: the
 * next has a host of its own, and looks again.
 */
export function lookOnce(host: ts.CompilerHost): ts.CompilerHost {
  const once = <T>(ask: (path: string) => T): ((path: string) => T) => {
    const known = new Map<string, T>();
    return (path) => {
      let hit = known.get(path);
      if (hit === undefined) known.set(path, (hit = ask(path)));
      return hit;
    };
  };
  host.fileExists = once(host.fileExists.bind(host));
  if (host.directoryExists) host.directoryExists = once(host.directoryExists.bind(host));
  if (host.realpath) host.realpath = once(host.realpath.bind(host));
  if (host.getDirectories) host.getDirectories = once(host.getDirectories.bind(host));
  return host;
}

/** `host`, whose declaration files are shared with the other programs of this process. `own`: a file that is not what the disk has. */
export function shareDeclarations(host: ts.CompilerHost, options: ts.CompilerOptions, own: (file: string) => boolean = () => false): ts.CompilerHost {
  const read = host.getSourceFile.bind(host);
  // What of the options changes how a file is parsed or bound.
  const settings = String((registry ??= ts.createDocumentRegistry()).getKeyForCompilationSettings(options));
  const lib = host.getDefaultLibLocation?.();
  const shared = (file: string) => ((/\.d\.[cm]?ts$/.test(file) && (file.includes("/node_modules/") || (lib !== undefined && file.startsWith(`${lib}/`)))) || isEmbers(file)) && !own(file);
  host.getSourceFile = (file, language, onError, anew) => {
    const at = shared(file) ? stampOf(file) : undefined;
    if (at === undefined) return read(file, language, onError, anew);
    const how = typeof language === "object" ? [language.languageVersion, language.impliedNodeFormat, language.jsDocParsingMode] : [language];
    const key = [file, ...how, settings].join("|");
    const had = anew ? undefined : parsed.get(key);
    if (had?.stamp === at) return had.sf;
    const sf = read(file, language, onError, anew);
    if (sf) {
      // (What a builder program knows a file by: the same in every program that shares it.)
      (sf as ts.SourceFile & { version?: string }).version = at;
      parsed.set(key, { stamp: at, sf });
    }
    return sf;
  };
  return host;
}

/** What changes when the file does. */
function stampOf(file: string): string | undefined {
  const s = statSync(file, { throwIfNoEntry: false });
  return s && `${s.ino} ${s.size} ${s.mtimeMs} ${s.ctimeMs}`;
}
