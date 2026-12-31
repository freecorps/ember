// `bun scripts/convex-corpus-ci.ts [--app <name>]... [--update]` (#246, docs/migrate-from-convex.md "Measuring the
// codemod on a corpus"): the public Convex corpus and its ratchet. For each app of packages/cli/test/corpus/manifest.json
// it fetches the pinned tarball (codeload, full commit SHA, SHA-256 checked), installs its dependencies with scripts
// disabled and a frozen lockfile, runs scripts/convex-corpus.ts on it (the in-repo fixture is copied out first) and
// compares the four numbers with packages/cli/test/corpus/baselines.json:
//
// - `manual`, `roots` or `tsc` going up fails, and so does `codegen` going ok → failed;
// - `tsc` is compared only when both the baseline and the run have `codegen=ok`;
// - an improvement passes; `--update` writes the current numbers of every app that did not regress (a regression is
//   never written: fix it, or change the baseline by hand in a reviewed commit, saying why).
//
// The numbers and their deltas go to stdout and, in GitHub Actions, to the step summary; each app's full report (the
// raw codemod report, findings and verify output: public code only) to `--reports <dir>`. `--work <dir>` holds the
// downloads and installs (default: a folder in the OS temp dir; it must be outside this repository).
// `--results <file.json>` skips fetching and measuring and ratchets the given `{ "<app>": <measure> }` (tests).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkMeasure, childEnv, inside, parseMeasure, REPO, type Measure } from "./convex-corpus.ts";

export const MANIFEST = join(REPO, "packages", "cli", "test", "corpus", "manifest.json");
export const BASELINES = join(REPO, "packages", "cli", "test", "corpus", "baselines.json");

interface FixtureApp {
  name: string;
  /** In this repository: copied out before measuring. */
  path: string;
  src: string;
  license: string;
  shape: string;
}
interface GitHubApp {
  name: string;
  repo: string;
  sha: string;
  sha256: string;
  /** The app root inside the tarball (`--app`). */
  app: string;
  src: string;
  install: Array<{ dir: string; pm: string }>;
  /** The app imports the package that its repository is, which nothing here builds (`installSelf`). */
  self?: { dist: string; src: string };
  license: string;
  shape: string;
}
export type CorpusApp = FixtureApp | GitHubApp;
export type Baselines = Record<string, Measure>;

export function readManifest(file = MANIFEST): CorpusApp[] {
  return (JSON.parse(readFileSync(file, "utf8")) as { apps: CorpusApp[] }).apps;
}

export function readBaselines(file = BASELINES): Baselines {
  if (!existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const out: Baselines = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith("$")) continue;
    const m = checkMeasure(v);
    if (!m) throw new Error(`${file}: the baseline of ${k} is not a measure`);
    out[k] = m;
  }
  return out;
}

export function writeBaselines(b: Baselines, file = BASELINES): void {
  const sorted = Object.fromEntries(Object.keys(b).sort().map((k) => [k, b[k]]));
  writeFileSync(file, `${JSON.stringify({ $comment: "scripts/convex-corpus-ci.ts: the ratchet's baseline per corpus app (#246). Lower is better; `bun scripts/convex-corpus-ci.ts --update` writes improvements.", ...sorted }, null, 2)}\n`);
}

// -------------------------------------------------------------------------------------------------------- the ratchet

export interface Verdict {
  app: string;
  baseline: Measure | null;
  current: Measure | null;
  /** Why the run fails for this app (a regression, a missing baseline, a failed measurement). */
  failures: string[];
  /** What got better than the baseline (`--update` locks it in). */
  improvements: string[];
}

/** The ratchet for one app: `baseline` null means the app has none yet; `current` null, the measurement failed. */
export function compare(app: string, baseline: Measure | null, current: Measure | null, error?: string): Verdict {
  const v: Verdict = { app, baseline, current, failures: [], improvements: [] };
  if (!current) {
    v.failures.push(`${app}: the measurement failed (${error ?? "no result"})`);
    return v;
  }
  if (!baseline) {
    v.failures.push(`${app}: no baseline in packages/cli/test/corpus/baselines.json (run \`bun scripts/convex-corpus-ci.ts --app ${app} --update\`)`);
    return v;
  }
  const num = (key: "manual" | "roots" | "tsc", b: number, c: number) => {
    if (c > b) v.failures.push(`${app}: ${key} went up from ${b} to ${c} (+${c - b})`);
    else if (c < b) v.improvements.push(`${app}: ${key} ${b} → ${c} (${c - b})`);
  };
  num("manual", baseline.manual, current.manual);
  num("roots", baseline.roots, current.roots);
  if (baseline.codegen === "ok" && current.codegen === "failed") v.failures.push(`${app}: codegen went from ok to failed`);
  else if (baseline.codegen === "failed" && current.codegen === "ok") v.improvements.push(`${app}: codegen failed → ok (tsc=${current.tsc} is measured from now on)`);
  else if (baseline.codegen === "ok" && current.codegen === "ok") num("tsc", baseline.tsc!, current.tsc!);
  // `--update` keeps a regressed app's baseline, so nothing of it is offered to lock in.
  if (v.failures.length) v.improvements = [];
  return v;
}

/** The baselines after `--update`: every app measured without a failure takes its current numbers. */
export function updated(baselines: Baselines, verdicts: Verdict[]): Baselines {
  const out = { ...baselines };
  for (const v of verdicts) {
    if (!v.current) continue;
    const regressed = v.baseline !== null && v.failures.length > 0;
    if (!regressed) out[v.app] = v.current;
  }
  return out;
}

const fmtTsc = (m: Measure) => (m.tsc === null ? "n/a" : String(m.tsc));
function cell(b: number | null, c: number | null): string {
  if (c === null) return "n/a";
  if (b === null || b === c) return String(c);
  return `${c} (${c > b ? "+" : ""}${c - b})`;
}

/** The markdown table of the step summary. */
export function summary(verdicts: Verdict[]): string {
  const rows = verdicts.map((v) => {
    const c = v.current;
    const b = v.baseline;
    const status = v.failures.length ? "❌" : v.improvements.length ? "⬇️ improved" : "✅";
    if (!c) return `| ${v.app} | – | – | – | – | ❌ measurement failed |`;
    const tsc = b && b.codegen === "ok" && c.codegen === "ok" ? cell(b.tsc, c.tsc) : fmtTsc(c);
    const codegen = b && b.codegen !== c.codegen ? `${c.codegen} (was ${b.codegen})` : c.codegen;
    return `| ${v.app} | ${cell(b?.manual ?? null, c.manual)} | ${cell(b?.roots ?? null, c.roots)} | ${tsc} | ${codegen} | ${status} |`;
  });
  const failures = verdicts.flatMap((v) => v.failures);
  const improvements = verdicts.flatMap((v) => v.improvements);
  return [
    "### Convex corpus (#246)",
    "",
    "Deltas are against packages/cli/test/corpus/baselines.json; lower is better. `tsc` is compared only while both sides have `codegen=ok`.",
    "",
    "| app | manual | roots | tsc | codegen | |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    ...(failures.length ? ["**Ratchet failed:**", "", ...failures.map((f) => `- ${f}`), ""] : []),
    ...(improvements.length ? ["**Improved** (run `bun scripts/convex-corpus-ci.ts --update` to lock it in):", "", ...improvements.map((f) => `- ${f}`), ""] : []),
  ].join("\n");
}

// ------------------------------------------------------------------------------------------ fetching and measuring

/** `p` with symlinks resolved through its nearest existing ancestor (the rest of it may not exist yet). */
export function realThrough(p: string): string {
  let head = resolve(p);
  const rest: string[] = [];
  while (!existsSync(head)) {
    const up = dirname(head);
    if (up === head) break;
    rest.unshift(basename(head));
    head = up;
  }
  return join(existsSync(head) ? realpathSync(head) : head, ...rest);
}

/** A fetch step (extract, install) that hangs fails the job instead of blocking it. */
const STEP_TIMEOUT_MS = 10 * 60_000;

/**
 * Runs one fetch step in its own process group. On a timeout the whole group is killed, so an installer that
 * `npx` started does not outlive its parent.
 */
export function run(cmd: string, args: string[], cwd: string, what: string, timeoutMs = STEP_TIMEOUT_MS): void {
  const r = spawnSync(cmd, args, { cwd, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CI: "1" }, timeout: timeoutMs, killSignal: "SIGKILL", detached: true });
  const line = `${what}: \`${[cmd, ...args].join(" ")}\``;
  if (r.error) {
    const timedOut = (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    if (timedOut && r.pid) {
      try {
        process.kill(-r.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
    }
    throw new Error(`${line} ${timedOut ? `timed out after ${timeoutMs / 1000} s` : `failed: ${r.error.message}`}`);
  }
  if (r.status !== 0) throw new Error(`${line} exited with ${r.status ?? r.signal}`);
}

/**
 * Installs the package that the repository `dir` is into `app`, which imports it by its name, as an app that has it from npm: a copy
 * in `node_modules`. Nobody built it, so in its `exports` each file under `dist` is the source under `src` that it is built from
 * (#463); the build itself is code of a third party, which never runs here. The repository's own package.json loses its `exports`: with
 * them the name means the repository itself for every file in it, before any `node_modules`.
 */
export function installSelf(dir: string, app: string, { dist, src }: { dist: string; src: string }): void {
  const file = join(dir, "package.json");
  const { exports, ...pkg } = JSON.parse(readFileSync(file, "utf8")) as { name: string; exports?: unknown };
  let moved = 0;
  const source = (target: string): string => {
    const built = /^(.*?)(?:\.d\.ts|\.js)$/.exec(target)?.[1];
    if (!built?.startsWith(dist)) return target;
    const base = src + built.slice(dist.length);
    // (A pattern names no one file.)
    const found = base.includes("*") ? `${base}.ts` : [".ts", ".tsx"].map((ext) => base + ext).find((f) => existsSync(join(dir, f)));
    if (found === undefined) return target;
    moved++;
    return found;
  };
  const walk = (x: unknown): unknown => (typeof x === "string" ? source(x) : x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walk(v)])) : x);
  const sources = walk(exports);
  if (!moved) throw new Error(`${file}: no export under ${dist} has a source under ${src}`);
  const at = join(app, "node_modules", pkg.name);
  rmSync(at, { recursive: true, force: true }); // (the link to the repository that the install made)
  cpSync(join(dir, src), join(at, src), { recursive: true });
  writeFileSync(join(at, "package.json"), `${JSON.stringify({ ...pkg, exports: sources }, null, 2)}\n`);
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
}

/** Download, check and install one GitHub app into `<work>/<name>`; skipped when a previous run left it ready. */
async function prepareGitHub(a: GitHubApp, work: string): Promise<string> {
  const dir = join(work, a.name);
  const stamp = join(dir, ".ember-corpus-ready");
  const made = JSON.stringify([a.sha, a.self ?? null]);
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === made) return join(dir, a.app);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const url = `https://codeload.github.com/${a.repo}/tar.gz/${a.sha}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${a.name}: GET ${url} answered ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== a.sha256) throw new Error(`${a.name}: the tarball of ${a.repo}@${a.sha} has SHA-256 ${got}, the manifest says ${a.sha256}`);
  const tarball = join(work, `${a.name}.tar.gz`);
  writeFileSync(tarball, bytes);
  run("tar", ["-xzf", tarball, "-C", dir, "--strip-components=1"], work, a.name);
  rmSync(tarball);
  const cache = join(work, ".cache");
  for (const i of a.install) {
    const cwd = join(dir, i.dir);
    if (i.pm === "npm") run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error", "--cache", join(cache, "npm")], cwd, a.name);
    else if (/^pnpm@\d+\.\d+\.\d+$/.test(i.pm))
      run("npx", ["-y", "--cache", join(cache, "npm"), i.pm, "install", "--frozen-lockfile", "--ignore-scripts", "--reporter=silent", "--store-dir", join(cache, "pnpm")], cwd, a.name);
    else throw new Error(`${a.name}: unknown package manager ${i.pm}`);
  }
  if (a.self) installSelf(dir, join(dir, a.app), a.self);
  writeFileSync(stamp, made);
  return join(dir, a.app);
}

function prepareFixture(a: FixtureApp, work: string): string {
  const dir = join(work, a.name);
  rmSync(dir, { recursive: true, force: true });
  cpSync(join(REPO, a.path), dir, { recursive: true });
  // Its node/ module imports node:crypto: the types an app installs, as packages/cli/test/migrate-convex.test.ts has.
  mkdirSync(join(dir, "node_modules", "@types"), { recursive: true });
  symlinkSync(realpathSync(join(REPO, "node_modules", "@types", "node")), join(dir, "node_modules", "@types", "node"), "dir");
  return dir;
}

/** Runs scripts/convex-corpus.ts on one app (its raw report to `<reports>/<name>`), without this process's environment (`childEnv`). */
export function measure(a: Pick<CorpusApp, "name" | "src">, appDir: string, reports: string, script = join(REPO, "scripts", "convex-corpus.ts")): { measure: Measure | null; error?: string } {
  const reportDir = join(reports, a.name);
  rmSync(reportDir, { recursive: true, force: true });
  const r = spawnSync(process.execPath, [script, "--app", appDir, "--src", a.src, "--report-dir", reportDir], { encoding: "utf8", env: childEnv() });
  try {
    return { measure: parseMeasure(r.stdout) };
  } catch {
    return { measure: null, error: r.stdout.trim() || `exit ${r.status ?? r.signal}` };
  }
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      app: { type: "string", multiple: true },
      update: { type: "boolean" },
      work: { type: "string" },
      reports: { type: "string" },
      results: { type: "string" },
      baselines: { type: "string" },
      manifest: { type: "string" },
    },
  });
  const manifest = readManifest(values.manifest ? resolve(values.manifest) : MANIFEST);
  const baselinesFile = values.baselines ? resolve(values.baselines) : BASELINES;
  const baselines = readBaselines(baselinesFile);
  const names = values.app ?? manifest.map((a) => a.name);
  const unknown = names.filter((n) => !manifest.some((a) => a.name === n));
  if (unknown.length) throw new Error(`not in the corpus manifest: ${unknown.join(", ")}`);
  const apps = manifest.filter((a) => names.includes(a.name));

  const results = new Map<string, { measure: Measure | null; error?: string }>();
  if (values.results) {
    const given = JSON.parse(readFileSync(resolve(values.results), "utf8")) as Record<string, unknown>;
    for (const a of apps) {
      const m = checkMeasure(given[a.name]);
      results.set(a.name, m ? { measure: m } : { measure: null, error: "not in --results" });
    }
  } else {
    const work = resolve(values.work ?? join(tmpdir(), "ember-convex-corpus"));
    if (inside(work, REPO) || inside(realThrough(work), realpathSync(REPO))) throw new Error("--work must be outside this repository (scripts/convex-corpus.ts refuses an app inside it)");
    const reports = resolve(values.reports ?? join(work, "reports"));
    mkdirSync(work, { recursive: true });
    mkdirSync(reports, { recursive: true });
    // Fetch and install concurrently (network and disk), measure one at a time (memory).
    const t0 = Date.now();
    const dirs = await Promise.all(
      apps.map(async (a) => {
        try {
          return "repo" in a ? await prepareGitHub(a, work) : prepareFixture(a, work);
        } catch (e) {
          return e as Error;
        }
      }),
    );
    console.log(`convex-corpus: prepared ${apps.length} app(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    for (const [i, a] of apps.entries()) {
      const d = dirs[i]!;
      if (d instanceof Error) {
        results.set(a.name, { measure: null, error: d.message });
        continue;
      }
      const t = Date.now();
      results.set(a.name, measure(a, d, reports));
      console.log(`convex-corpus: measured ${a.name} in ${((Date.now() - t) / 1000).toFixed(1)}s`);
    }
  }

  const verdicts = apps.map((a) => {
    const r = results.get(a.name)!;
    return compare(a.name, baselines[a.name] ?? null, r.measure, r.error);
  });
  const text = summary(verdicts);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  if (values.update) {
    const next = updated(baselines, verdicts);
    if (JSON.stringify(next) !== JSON.stringify(baselines)) {
      writeBaselines(next, baselinesFile);
      console.log(`convex-corpus: ${relative(REPO, baselinesFile)} updated`);
    }
    // A missing baseline is written by --update: only regressions and failed measurements still fail.
    return verdicts.some((v) => !v.current || (v.baseline !== null && v.failures.length)) ? 1 : 0;
  }
  return verdicts.some((v) => v.failures.length) ? 1 : 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`convex-corpus: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
