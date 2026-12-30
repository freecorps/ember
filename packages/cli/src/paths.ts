// Paths as TypeScript spells them: with `/` on every system. On Windows `node:path` makes them with `\`, and TypeScript (`sf.fileName`, a
// resolved module) and git have `/`, so that a path of the one is never a key or a prefix of the other (#1033). The codemods compare the two
// all the time, and take every path function from here. Node reads a path with `/` on Windows too.

import { realpathSync } from "node:fs";
import * as path from "node:path";

/** The functions of `node:path`, over the ones of a system (`path.win32` in a test). */
export function slashed(of: path.PlatformPath) {
  // (Elsewhere `\` is a character that a name may have.)
  const posix = (p: string): string => (of.sep === "\\" ? p.replaceAll("\\", "/") : p);
  return {
    posix,
    sep: "/",
    join: (...parts: string[]): string => posix(of.join(...parts)),
    resolve: (...parts: string[]): string => posix(of.resolve(...parts)),
    relative: (from: string, to: string): string => posix(of.relative(from, to)),
    dirname: (p: string): string => posix(of.dirname(p)),
    basename: (p: string): string => of.basename(p),
    extname: (p: string): string => of.extname(p),
    isAbsolute: (p: string): boolean => of.isAbsolute(p),
  };
}

export const { posix, sep, join, resolve, relative, dirname, basename, extname, isAbsolute } = slashed(path);
/** With no link in it. */
export const realpath = (p: string): string => posix(realpathSync(p));

/** In one order on every system: `\` sorts after the capital letters and `/` before them (#1036). */
export const byPosix = (of: path.PlatformPath = path) => {
  const { posix: spelled } = slashed(of);
  return (a: string, b: string): number => (spelled(a) < spelled(b) ? -1 : spelled(a) > spelled(b) ? 1 : 0);
};
