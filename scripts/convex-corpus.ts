// `bun scripts/convex-corpus.ts --app <dir> [--src convex] [--json] [--report-dir <dir>]` (#246,
// docs/migrate-from-convex.md "Measuring the codemod on a corpus"): runs `ember migrate convex` and its `--verify` on
// one Convex app and prints four numbers, nothing else:
//
//   manual=<n>          manual items (what `--check` fails on)
//   roots=<n>           root items (`MigrateResult.roots.rootItems`, #238)
//   tsc=<n>|n/a         type errors left in the converted folder; n/a when codegen failed (compared only once it is ok)
//   codegen=ok|failed   `ember codegen` on the converted folder
//
// one `key=value` per line in that order, or with `--json` one object `{"manual":n,"roots":n,"tsc":n|null,"codegen":"ok"}`.
// Exit code 0 whatever the numbers. When the measurement itself cannot be made, the only output is one line
// `error=<reason>` (`{"error":"<reason>"}` with `--json`) and the exit code is 2; the reason is one of REASONS, never a
// message.
//
// The app may be private: stdout and stderr carry the fields above and nothing else, on success and on failure. The
// codemod and codegen run in a child process whose stdout and stderr are never forwarded (they go nowhere, or to
// `--report-dir`), which hands back a result file; this process prints only that file's numbers once their shape is
// checked, and prints a fixed reason for anything else (a throw, a crash, a timeout, a malformed result). No message,
// path, identifier or stack is ever printed. `--report-dir <dir>` (off by default; never in CI for a private app)
// writes the raw report, findings, verify output and the child's log there, for the maintainer.
//
// What it touches in the app, removed afterwards: the converted folder `.ember-corpus/` next to the source folder (a
// sibling, so the source's relative imports outside it still resolve; a run refuses with `error=setup` when one is
// already there, so it never removes what it did not create), the codegen state `.ember/` next to it when it was not
// there, and links `node_modules/@freecorps/<pkg>` to this workspace's packages (so the converted code resolves
// `@freecorps/ember-*` with the sources, under the
// "@freecorps/ember-source" condition). An app inside this repository is refused: nothing is written into the repo.
//
// Codegen evaluates the app's modules, so the child has none of this process's environment but what `childEnv` lists (#466).

import { spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SELF = fileURLToPath(import.meta.url);
export const REPO = resolve(dirname(SELF), "..");
const SOURCE_CONDITION = "@freecorps/ember-source";
/** The converted folder's name, next to the source folder. */
export const OUT_NAME = ".ember-corpus";

export interface Measure {
  manual: number;
  roots: number;
  /** null: codegen failed, so the type errors are not counted (`n/a`). */
  tsc: number | null;
  codegen: "ok" | "failed";
}

/** Why a measurement could not be made. Fixed strings: nothing about the app ever reaches the output. */
export const REASONS = ["usage", "app", "setup", "migrate", "verify", "timeout", "internal"] as const;
export type Reason = (typeof REASONS)[number];

export function formatMeasure(m: Measure, json = false): string {
  if (json) return `${JSON.stringify({ manual: m.manual, roots: m.roots, tsc: m.tsc, codegen: m.codegen })}\n`;
  return `manual=${m.manual}\nroots=${m.roots}\ntsc=${m.tsc === null ? "n/a" : m.tsc}\ncodegen=${m.codegen}\n`;
}

export function formatError(reason: Reason, json = false): string {
  return json ? `${JSON.stringify({ error: reason })}\n` : `error=${reason}\n`;
}

const count = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

/** The measure in `x` when it has exactly the expected shape (tsc is null exactly when codegen failed), else null. */
export function checkMeasure(x: unknown): Measure | null {
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  if (Object.keys(o).sort().join() !== "codegen,manual,roots,tsc") return null;
  if (!count(o.manual) || !count(o.roots)) return null;
  if (o.codegen === "ok" ? !count(o.tsc) : o.codegen !== "failed" || o.tsc !== null) return null;
  return { manual: o.manual, roots: o.roots, tsc: o.tsc as number | null, codegen: o.codegen as Measure["codegen"] };
}

/** Parses this script's output (either format); throws on anything else, an `error=` line included. */
export function parseMeasure(text: string): Measure {
  const t = text.trim();
  if (t.startsWith("{")) {
    const m = checkMeasure(JSON.parse(t));
    if (!m) throw new Error("not a convex-corpus measure");
    return m;
  }
  const lines = t.split("\n");
  const keys = lines.map((l) => l.split("=")[0]);
  if (keys.join() !== "manual,roots,tsc,codegen") throw new Error("not a convex-corpus measure");
  const v = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const int = (s: string | undefined) => (s !== undefined && /^\d+$/.test(s) ? Number(s) : NaN);
  const m = checkMeasure({ manual: int(v.manual), roots: int(v.roots), tsc: v.tsc === "n/a" ? null : int(v.tsc), codegen: v.codegen });
  if (!m) throw new Error("not a convex-corpus measure");
  return m;
}

// ------------------------------------------------------------------------------------------------ the child process

/** What a process that runs an app's code gets of the environment: by name, so a token that a job has one day is not in it. */
const CHILD_ENV = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot", "CI", "LANG", "LC_ALL", "TZ", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "BUN_INSTALL", "BUN_RUNTIME_TRANSPILER_CACHE_PATH"];
export function childEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return Object.fromEntries(CHILD_ENV.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])));
}

interface ChildArgs {
  src: string;
  out: string;
  result: string;
  reportDir: string | null;
}

/** Runs in the child: the codemod and verify, the result (or a reason) written to `args.result`. */
async function child(args: ChildArgs): Promise<void> {
  const put = (x: Measure | { error: Reason }) => writeFileSync(args.result, JSON.stringify(x));
  // Second layer: the parent never forwards this process's output, and without --report-dir nothing is logged either.
  if (!args.reportDir) for (const k of ["log", "info", "warn", "error", "debug", "trace"] as const) console[k] = () => {};
  const report = (name: string, text: string) => {
    if (args.reportDir) writeFileSync(join(args.reportDir, name), text);
  };
  let stage: Reason = "internal";
  try {
    // Loaded here, not at the top: the parent never loads the CLI (it runs without the source condition).
    const m = (await import("../packages/cli/src/migrate/index.ts")) as typeof import("../packages/cli/src/migrate/index.ts");
    stage = "migrate";
    const r = m.migrateConvex({ src: args.src, out: args.out });
    report("report.md", r.report);
    report("roots.json", m.rootsJson(r));
    report("files.json", `${JSON.stringify(r.files, null, 2)}\n`);
    stage = "verify";
    const v = await m.verifyMigration(args.out, { compilerOptions: { customConditions: [SOURCE_CONDITION] } });
    report("verify.json", `${JSON.stringify(v, null, 2)}\n`);
    const ok = v.codegenError === undefined;
    const measure: Measure = { manual: r.manual, roots: r.roots.rootItems, tsc: ok ? v.diagnostics.length : null, codegen: ok ? "ok" : "failed" };
    report("measure.txt", formatMeasure(measure));
    put(measure);
  } catch (e) {
    if (args.reportDir) report("error.txt", `${stage}\n${(e as Error)?.stack ?? String(e)}\n`);
    put({ error: stage });
  }
}

// ----------------------------------------------------------------------------------------------- the parent process

class Refused extends Error {
  constructor(readonly reason: Reason) {
    super(reason);
  }
}

/** `dir` is `parent` or under it (a child named `..x` is under it: only `..` and `../` lead out). */
export function inside(dir: string, parent: string): boolean {
  const r = relative(parent, dir);
  return r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
}

/** The workspace packages to link: `@freecorps/<x>` → packages/<dir>. */
function workspacePackages(): Array<{ name: string; dir: string }> {
  const out: Array<{ name: string; dir: string }> = [];
  for (const d of readdirSync(join(REPO, "packages")).sort()) {
    const pj = join(REPO, "packages", d, "package.json");
    if (!existsSync(pj)) continue;
    const name = (JSON.parse(readFileSync(pj, "utf8")) as { name?: unknown }).name;
    if (typeof name === "string" && name.startsWith("@freecorps/")) out.push({ name, dir: join(REPO, "packages", d) });
  }
  return out;
}

/** What the run added to the app, undone in `restore`. */
interface Touched {
  dirs: string[];
  links: Array<{ path: string; previous: string | null }>;
  remove: string[];
}

/**
 * Makes the app ready, recording each change in `t` as it is made: a throw halfway leaves `t` describing exactly what
 * to undo. A `.ember-corpus/` already there is refused, never removed (it may not be ours).
 */
function prepare(app: string, out: string, t: Touched): void {
  if (existsSync(out) || isLink(out)) throw new Refused("setup");
  t.remove.push(out);
  const state = join(dirname(out), ".ember");
  if (!existsSync(state)) t.remove.push(state);
  const mkdir = (d: string) => {
    if (existsSync(d)) return;
    mkdirSync(d);
    t.dirs.unshift(d);
  };
  mkdir(join(app, "node_modules"));
  mkdir(join(app, "node_modules", "@freecorps"));
  for (const p of workspacePackages()) {
    const path = join(app, "node_modules", p.name);
    let previous: string | null = null;
    if (existsSync(path) || isLink(path)) {
      if (!isLink(path)) continue; // the app's own copy: kept
      previous = readlinkSync(path);
    }
    // Recorded before the old link goes, so restore() puts it back whatever happens next.
    t.links.push({ path, previous });
    if (previous !== null) unlinkSync(path);
    symlinkSync(p.dir, path, "dir");
  }
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function restore(t: Touched): void {
  for (const p of t.remove) rmSync(p, { recursive: true, force: true });
  for (const l of t.links) {
    try {
      if (isLink(l.path)) unlinkSync(l.path);
      if (l.previous !== null) symlinkSync(l.previous, l.path, "dir");
    } catch {
      // best effort
    }
  }
  for (const d of t.dirs) {
    try {
      rmdirSync(d); // only when empty
    } catch {
      // not empty: something else was installed meanwhile
    }
  }
}

function runChild(args: ChildArgs, cwd: string, timeoutMs: number): Promise<"done" | "timeout"> {
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  const flags = isBun ? [`--conditions=${SOURCE_CONDITION}`] : ["--experimental-transform-types", "--no-warnings", `--conditions=${SOURCE_CONDITION}`];
  const log = args.reportDir ? openSync(join(args.reportDir, "child.log"), "w") : null;
  return new Promise((done, fail) => {
    const p = spawn(process.execPath, [...flags, SELF], {
      cwd,
      env: { ...childEnv(), EMBER_CORPUS_CHILD: JSON.stringify(args), NO_COLOR: "1" },
      stdio: ["ignore", log ?? "ignore", log ?? "ignore"],
    });
    // Killed on timeout; settled on exit either way, so the cleanup never races a child still writing.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      p.kill("SIGKILL");
    }, timeoutMs);
    let settled = false;
    const settle = (r: "done" | "timeout" | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (log !== null) closeSync(log);
      if (r instanceof Error) fail(r);
      else done(r);
    };
    p.on("error", (e) => settle(e));
    p.on("exit", () => settle(timedOut ? "timeout" : "done"));
  });
}

async function parent(argv: string[]): Promise<{ text: string; code: number }> {
  let json = argv.includes("--json");
  try {
    let values;
    try {
      ({ values } = parseArgs({
        args: argv,
        options: { app: { type: "string" }, src: { type: "string" }, json: { type: "boolean" }, "report-dir": { type: "string" }, timeout: { type: "string" } },
      }));
    } catch {
      throw new Refused("usage");
    }
    json = !!values.json;
    if (!values.app) throw new Refused("usage");
    const timeoutS = values.timeout === undefined ? 1800 : Number(values.timeout);
    if (!Number.isFinite(timeoutS) || timeoutS <= 0) throw new Refused("usage");
    let app: string;
    try {
      app = realpathSync(resolve(values.app));
    } catch {
      throw new Refused("app");
    }
    const srcRel = values.src ?? "convex";
    const src = resolve(app, srcRel);
    if (!existsSync(src) || !statSync(src).isDirectory()) throw new Refused("app");
    if (!inside(src, app) || src === app) throw new Refused("usage");
    // Never write into this repository (the in-repo fixture is copied out first by convex-corpus-ci.ts).
    if (inside(app, realpathSync(REPO))) throw new Refused("app");
    const reportDir = values["report-dir"] ? resolve(values["report-dir"]) : null;
    if (reportDir) {
      try {
        mkdirSync(reportDir, { recursive: true });
      } catch {
        throw new Refused("setup");
      }
    }
    const out = join(dirname(src), OUT_NAME);
    const tmp = mkdtempSync(join(tmpdir(), "ember-corpus-"));
    const touched: Touched = { dirs: [], links: [], remove: [] };
    try {
      try {
        prepare(app, out, touched);
      } catch {
        throw new Refused("setup");
      }
      const result = join(tmp, "result.json");
      const r = await runChild({ src, out, result, reportDir }, app, timeoutS * 1000);
      if (r === "timeout") throw new Refused("timeout");
      if (!existsSync(result)) throw new Refused("internal");
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(result, "utf8"));
      } catch {
        throw new Refused("internal");
      }
      const m = checkMeasure(parsed);
      if (m) return { text: formatMeasure(m, json), code: 0 };
      const reason = (parsed as { error?: unknown })?.error;
      throw new Refused(REASONS.includes(reason as Reason) ? (reason as Reason) : "internal");
    } finally {
      restore(touched);
      rmSync(tmp, { recursive: true, force: true });
    }
  } catch (e) {
    return { text: formatError(e instanceof Refused ? e.reason : "internal", json), code: 2 };
  }
}

if (import.meta.main) {
  const childArgs = process.env.EMBER_CORPUS_CHILD;
  if (childArgs) {
    await child(JSON.parse(childArgs) as ChildArgs);
    // The app's code may leave timers or sockets open: the measure is written, so stop here.
    process.exit(0);
  } else {
    const json = process.argv.includes("--json");
    // Nothing but the fields: an unexpected throw anywhere becomes a fixed reason.
    const bail = () => {
      process.stdout.write(formatError("internal", json));
      process.exit(2);
    };
    process.on("uncaughtException", bail);
    process.on("unhandledRejection", bail);
    for (const k of ["log", "info", "warn", "error", "debug", "trace"] as const) console[k] = () => {};
    const { text, code } = await parent(process.argv.slice(2));
    process.stdout.write(text);
    process.exitCode = code;
  }
}
