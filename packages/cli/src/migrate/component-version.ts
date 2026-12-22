// Which `@convex-dev/better-auth` the Convex app runs. Up to 0.12.7 its adapter's `updateOne` threw when no row matched
// (which undid the mutation); from 0.13.0 it answers null (`create-api.ts` of each release). `deleteOne` did nothing then in
// every release.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const PKG = "@convex-dev/better-auth";
const LOCKS: ReadonlyArray<readonly [file: string, version: RegExp]> = [
  ["package-lock.json", /"(?:[^"]*node_modules\/)?@convex-dev\/better-auth":\s*\{\s*"version":\s*"([^"]+)"/g],
  ["npm-shrinkwrap.json", /"(?:[^"]*node_modules\/)?@convex-dev\/better-auth":\s*\{\s*"version":\s*"([^"]+)"/g],
  ["bun.lock", /\["@convex-dev\/better-auth@([^"]+)"/g],
  ["pnpm-lock.yaml", /@convex-dev\/better-auth[@/](\d[^\s:'"(_]*)/g],
  ["yarn.lock", /^"?@convex-dev\/better-auth@[^\n]*:\n\s+version:?\s+"?([^"\s]+)/gm],
  ["bun.lockb", /(?!)/g], // binary: there is one, and it does not say
];

/** At least 0.13.0, as a version or as the lowest one of a range. */
const answersNull = (version: string): boolean => {
  const m = /^(?:\^|~|>=|=|v)?\s*(\d+)\.(\d+)(?:\.(?:\d+|x|\*))?$/.exec(version.trim());
  return !!m && (Number(m[1]) > 0 || Number(m[2]) >= 13);
};

/**
 * Whether `updateOne` on a missing row threw in the version this app has: true unless every sign of the version (what is
 * installed and what the lockfile has; without either, the range of package.json) is known to be 0.13.0 or later.
 */
export function updateOneThrew(src: string): boolean {
  let installed: string | undefined;
  let locked: string[] | undefined;
  let range: string | undefined;
  const json = (file: string): Record<string, unknown> => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  for (let dir = resolve(src), up = ""; dir !== up; up = dir, dir = dirname(dir)) {
    const module = join(dir, "node_modules", PKG, "package.json");
    if (installed === undefined && existsSync(module)) installed = String(json(module).version);
    const locks = LOCKS.filter(([f]) => existsSync(join(dir, f)));
    if (!locked && locks.length) {
      const found = locks.map(([f, re]) => [...readFileSync(join(dir, f), "utf8").matchAll(re)].map((m) => m[1]!));
      // A lockfile without it is not this app's, or cannot be read.
      locked = found.flatMap((v) => (v.length ? v : ["unknown"]));
    }
    if (range === undefined && existsSync(join(dir, "package.json"))) {
      const pkg = json(join(dir, "package.json"));
      for (const key of ["dependencies", "devDependencies", "peerDependencies"]) range ??= (pkg[key] as Record<string, string> | undefined)?.[PKG];
    }
    if (locked || existsSync(join(dir, ".git"))) break;
  }
  const known = [...(installed === undefined ? [] : [installed]), ...(locked ?? [])];
  return !(known.length ? known : [range ?? "unknown"]).every(answersNull);
}
