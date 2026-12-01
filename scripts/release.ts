// Release staging for npm. Packages are published from staged copies in .release/<dir>/, never from packages/*:
//
//   bun scripts/release.ts stage                  build, then write .release/* (publishable package.json, files, LICENSE, README)
//   bun scripts/release.ts pack [dest]            stage + `npm pack` every package into dest (default .release/tarballs)
//   bun scripts/release.ts publish [--dry-run] [--provenance] [--tag next]
//                                                 stage + `npm publish` each package in dependency order; versions
//                                                 already on the registry are skipped (re-runnable after a failure)
//
// Staged package.json = the workspace one with: `workspace:*|^|~` dependency ranges pinned to the version of that
// workspace package (`*` → exact, `^`/`~` kept as prefix), the "@freecorps/ember-source" export condition removed
// (it points to src/, which is not shipped), and scripts/devDependencies dropped. All packages share one version.
// We publish with npm (not `bun publish`) because the workflow needs `npm publish --provenance` (Sigstore via GitHub
// OIDC) and npm trusted publishing; npm itself would publish `workspace:*` verbatim, hence the staging.

import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, join } from "node:path";
import { build, publishablePackages, ROOT } from "./build.ts";

export const RELEASE_DIR = join(ROOT, ".release");
const SOURCE_CONDITION = "@freecorps/ember-source";
const DEP_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"] as const;

export interface Staged {
  name: string;
  version: string;
  dir: string;
}

function stripSourceCondition(exp: unknown): unknown {
  if (!exp || typeof exp !== "object") return exp;
  return Object.fromEntries(
    Object.entries(exp as Record<string, unknown>)
      .filter(([k]) => k !== SOURCE_CONDITION)
      .map(([k, v]) => [k, stripSourceCondition(v)]),
  );
}

function readme(json: Record<string, any>): string {
  const dir = json.repository?.directory as string;
  return `# ${json.name}

${json.description}

Part of [Ember](https://github.com/freecorps/ember), a Convex-style backend on Cloudflare Workers and Durable
Objects. Source: [\`${dir}\`](https://github.com/freecorps/ember/tree/main/${dir}).

\`\`\`sh
npm install ${json.name}
\`\`\`

License: MIT.
`;
}

/** Writes the publishable copies into .release/ (run `bun run build` first, or pass build: true). */
export async function stage(opts: { build?: boolean } = {}): Promise<Staged[]> {
  if (opts.build) await build();
  const pkgs = publishablePackages();
  const versions = new Map(pkgs.map((p) => [p.name, p.json.version as string]));
  const distinct = new Set(versions.values());
  if (distinct.size !== 1) throw new Error(`packages must share one version, found: ${[...distinct].join(", ")}`);

  rmSync(RELEASE_DIR, { recursive: true, force: true });
  const staged: Staged[] = [];
  for (const p of pkgs) {
    const out = join(RELEASE_DIR, basename(p.dir));
    mkdirSync(out, { recursive: true });
    const json = structuredClone(p.json);
    delete json.scripts;
    delete json.devDependencies;
    json.exports = stripSourceCondition(json.exports);
    for (const field of DEP_FIELDS) {
      for (const [dep, range] of Object.entries((json[field] ?? {}) as Record<string, string>)) {
        if (!range.startsWith("workspace:")) continue;
        const v = versions.get(dep);
        if (!v) throw new Error(`${p.name}: ${field}.${dep} is ${range} but ${dep} is not a publishable package`);
        const spec = range.slice("workspace:".length);
        json[field][dep] = spec === "*" || spec === "" ? v : spec === "^" || spec === "~" ? `${spec}${v}` : spec;
      }
    }
    const text = JSON.stringify(json, null, 2) + "\n";
    if (text.includes("workspace:")) throw new Error(`${p.name}: workspace: protocol left in the staged package.json`);
    if (text.includes(SOURCE_CONDITION)) throw new Error(`${p.name}: source condition left in the staged package.json`);
    for (const f of json.files as string[]) {
      const src = join(p.dir, f);
      if (!existsSync(src)) throw new Error(`${p.name}: "${f}" listed in files is missing (run \`bun run build\`)`);
      cpSync(src, join(out, f), { recursive: true });
    }
    writeFileSync(join(out, "package.json"), text);
    cpSync(join(ROOT, "LICENSE"), join(out, "LICENSE"));
    writeFileSync(join(out, "README.md"), existsSync(join(p.dir, "README.md")) ? readFileSync(join(p.dir, "README.md"), "utf8") : readme(json));
    staged.push({ name: p.name, version: json.version, dir: out });
  }
  return staged;
}

function npm(args: string[], cwd: string, capture = false): string {
  const r = spawnSync("npm", args, { cwd, stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit", encoding: "utf8" });
  if (r.status !== 0) throw new Error(`npm ${args.join(" ")} failed in ${cwd}`);
  return r.stdout ?? "";
}

export interface PackInfo {
  filename: string;
  size: number;
  unpackedSize: number;
  entryCount: number;
  files: Array<{ path: string; size: number }>;
}

function npmAsync(args: string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("npm", args, { cwd, stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolvePromise(stdout);
      else reject(new Error(`npm ${args.join(" ")} failed in ${cwd} (exit ${code ?? "signal"})`));
    });
  });
}

/** `npm pack` every staged package into dest (in parallel); returns the tarball paths and npm's file listing. */
export async function pack(staged: Staged[], dest: string): Promise<Array<Staged & { tarball: string; info: PackInfo }>> {
  mkdirSync(dest, { recursive: true });
  const results = new Array<Staged & { tarball: string; info: PackInfo }>(staged.length);
  const concurrency = Math.min(Math.max(availableParallelism(), 2), 6);
  let next = 0;
  let firstError: unknown = null;
  async function worker() {
    while (next < staged.length && !firstError) {
      const i = next++;
      const s = staged[i]!;
      try {
        const [info] = JSON.parse(await npmAsync(["pack", "--json", "--pack-destination", dest], s.dir)) as PackInfo[];
        results[i] = { ...s, tarball: join(dest, info!.filename), info: info! };
      } catch (err) {
        firstError ??= err;
      }
    }
  }
  await Promise.allSettled(Array.from({ length: Math.min(concurrency, staged.length) }, worker));
  if (firstError) throw firstError;
  return results;
}

function published(name: string, version: string): boolean {
  const r = spawnSync("npm", ["view", `${name}@${version}`, "version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 && r.stdout.trim() === version;
}

/** The names a staged package needs at install time: dependencies and peers, without the optional ones. */
function requiredDeps(dir: string): string[] {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  };
  const peers = Object.keys(pkg.peerDependencies ?? {}).filter((d) => !pkg.peerDependenciesMeta?.[d]?.optional);
  return [...Object.keys(pkg.dependencies ?? {}), ...peers];
}

/** What `publish` does to the outside, replaceable in tests (scripts/release.test.ts). */
export interface PublishIo {
  published(name: string, version: string): boolean;
  /** `npm publish` in the staged directory; throws when it fails. */
  npmPublish(args: string[], dir: string): void;
  requiredDeps(dir: string): string[];
  log(line: string): void;
}

const realIo: PublishIo = { published, npmPublish: (args, dir) => void npm(args, dir), requiredDeps, log: (l) => console.log(l) };

export function publish(staged: Staged[], opts: { dryRun?: boolean; provenance?: boolean; tag?: string }, io: PublishIo = realIo) {
  // One package that cannot be published (a new package's first publish needs NPM_TOKEN: trusted publishing only
  // works for packages that already exist on npm) does not stop the others: every package that does not need a
  // failed one still goes out, and the run fails at the end naming what is left. Re-running publishes only those.
  const failed = new Map<string, string>();
  for (const s of staged) {
    // npm refuses to publish over an existing version, with --dry-run too: a dry run of a version that is already on
    // npm (a branch before its version bump) skips it as the real run would, instead of failing on the first package.
    if (io.published(s.name, s.version)) {
      io.log(`skip ${s.name}@${s.version} (already published)`);
      continue;
    }
    // Only what an install needs: npm leaves out an optional dependency (or optional peer) it cannot resolve, so a
    // package is not held back for one of those.
    const blockedBy = io.requiredDeps(s.dir).filter((d) => failed.has(d));
    if (blockedBy.length) {
      failed.set(s.name, `depends on ${blockedBy.join(", ")}`);
      io.log(`not published: ${s.name}@${s.version} (depends on ${blockedBy.join(", ")}, which was not published)`);
      continue;
    }
    const args = ["publish", "--access", "public"];
    if (opts.provenance) args.push("--provenance");
    if (opts.tag) args.push("--tag", opts.tag);
    if (opts.dryRun) args.push("--dry-run");
    io.log(`npm ${args.join(" ")}  (${s.name}@${s.version})`);
    try {
      io.npmPublish(args, s.dir);
    } catch (e) {
      failed.set(s.name, (e as Error).message);
      io.log(`FAILED: ${s.name}@${s.version} was not published (${(e as Error).message}); going on with the packages that do not depend on it`);
    }
  }
  if (failed.size) throw new Error(`${failed.size} package(s) not published: ${[...failed.keys()].join(", ")} (fix the cause and run again: published versions are skipped)`);
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (f: string) => rest.includes(f);
  const value = (f: string) => {
    const i = rest.indexOf(f);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  if (cmd === "stage") {
    for (const s of await stage({ build: !flag("--no-build") })) console.log(`staged ${s.name}@${s.version} → ${s.dir}`);
  } else if (cmd === "pack") {
    const dest = rest.find((a) => !a.startsWith("--")) ?? join(RELEASE_DIR, "tarballs");
    for (const t of await pack(await stage({ build: !flag("--no-build") }), dest)) console.log(t.tarball);
  } else if (cmd === "publish") {
    const staged = await stage({ build: !flag("--no-build") });
    const expected = value("--expect-version");
    if (expected && staged.some((s) => s.version !== expected.replace(/^v/, ""))) {
      throw new Error(`tag ${expected} does not match package version ${staged[0]!.version}`);
    }
    publish(staged, { dryRun: flag("--dry-run"), provenance: flag("--provenance"), tag: value("--tag") });
  } else {
    console.error("usage: bun scripts/release.ts stage|pack [dest]|publish [--dry-run] [--provenance] [--tag T] [--expect-version vX.Y.Z] [--no-build]");
    process.exit(1);
  }
}
