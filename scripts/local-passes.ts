// Which local checks have already passed with the very same files, so that `bun run check` and `bun run check:changed` do not
// repeat them (`--fresh` runs them all).
//
// The key of a check is that of ci-passes.mjs, over the working tree as it is, committed or not: the files that CI runs the check
// for. That list is held in CI, where a job cannot read a file outside it (`lock`). A check without a `unit` (types, lints) has
// every file in its key. The machine is in it too: its tools, its installed packages and browsers, its environment. The passes
// are files in a directory of this machine, for all of its worktrees. CI neither reads nor writes them, and it decides a merge.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { CheckTask, Passes } from "./check.ts";
import { readWorkspaces, ROOT } from "./ci-changes.mjs";
import { filesOf, keysOf, unitsFor } from "./ci-passes.mjs";

/** As in CI: what depends on more than all this (a clock, luck) is run again after a week. */
const MAX_AGE_MS = 7 * 24 * 3_600_000;

const git = (root: string, args: string[], env = {}) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

/** The working tree as a git tree: what is tracked as it is now, and what is new and not ignored. The index is left alone. */
export function workingTree(root = ROOT): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ember-tree-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(dir, "index") };
    git(root, ["read-tree", "HEAD"], env);
    git(root, ["add", "-A"], env);
    return git(root, ["write-tree"], env).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const list = (dir: string) => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};

/** What a result depends on besides the files of the repository. */
export function machine(root = ROOT, env: Record<string, string | undefined> = process.env): string {
  const browsers = [env.PLAYWRIGHT_BROWSERS_PATH, path.join(homedir(), "Library/Caches/ms-playwright"), path.join(homedir(), ".cache/ms-playwright")];
  return JSON.stringify([
    process.platform,
    process.arch,
    process.versions.bun,
    execFileSync("node", ["--version"], { encoding: "utf8" }).trim(),
    // (Installed, which is not always what bun.lock says.)
    list(path.join(root, "node_modules/.bun")),
    browsers.map((dir) => (dir ? list(dir) : [])),
    Object.entries(env).filter(([name]) => (/^EMBER_/.test(name) && !/^EMBER_CHECK_/.test(name)) || /^(CI|TZ|LANG|LC_ALL|NODE_ENV|NODE_OPTIONS)$/.test(name)).sort(),
  ]);
}

export interface LocalPassesOptions {
  root?: string;
  dir?: string;
  salt?: string;
  /** Runs everything, and still stores what passes. */
  fresh?: boolean;
}

/** Reads the working tree once, for the checks of one run. */
export function localPasses({ root = ROOT, dir = process.env.EMBER_CHECK_PASSES || path.join(homedir(), ".cache/ember-checks"), salt = machine(root), fresh = false }: LocalPassesOptions = {}): Passes {
  const start = Date.now();
  const untracked = () => git(root, ["ls-files", "-z", "--others", "--exclude-standard"]);
  const newFiles = untracked();
  const tree = workingTree(root);
  const packages = readWorkspaces(root);
  const files = filesOf(tree, root) as Array<[string, string]>;
  const keys = keysOf(files, packages) as Record<string, string>;

  mkdirSync(dir, { recursive: true });
  for (const name of list(dir)) if (start - statSync(path.join(dir, name)).mtimeMs > MAX_AGE_MS) rmSync(path.join(dir, name), { force: true });

  const fileOf = (task: CheckTask) => {
    const key = task.unit === undefined ? tree : keys[task.unit];
    if (key === undefined) throw new Error(`no such unit in ci-passes.mjs: ${task.unit}`);
    return path.join(dir, createHash("sha256").update(JSON.stringify([salt, key, task.label, task.cmd, task.args])).digest("hex"));
  };
  /** Whether a file of the check is not what it was when its key was made, or was something else in between. */
  const edited = (task: CheckTask) =>
    untracked() !== newFiles ||
    files.some(([file]) => {
      if (task.unit !== undefined && !unitsFor(file, packages).includes(task.unit)) return false;
      const stat = lstatSync(path.join(root, file), { throwIfNoEntry: false });
      return stat === undefined || stat.ctimeMs >= start;
    });

  return {
    has: (task) => {
      const file = fileOf(task);
      if (fresh) return false;
      try {
        return start - Date.parse(JSON.parse(readFileSync(file, "utf8")).at) < MAX_AGE_MS;
      } catch {
        return false;
      }
    },
    done: (task, ok) => {
      if (!ok) rmSync(fileOf(task), { force: true });
      else if (!edited(task)) writeFileSync(fileOf(task), JSON.stringify({ at: new Date(start).toISOString(), label: task.label, root }));
    },
  };
}
