import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildTestTasks, MODEL_TASKS, runScheduled, staticCheckTasks, type CheckTask } from "./check.ts";
import { readWorkspaces } from "./ci-changes.mjs";
import { filesOf, keysOf } from "./ci-passes.mjs";
import { localPasses, machine, workingTree } from "./local-passes.ts";

let [root, dir] = ["", ""];
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
const write = (file: string, text: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const task = (name: string): CheckTask => ({ label: `test (${name})`, cmd: "true", args: [], weight: 1, unit: `test_rest:${name}` });
const [a, b, all]: CheckTask[] = [task("a"), task("b"), { label: "lint", cmd: "true", args: [], weight: 1 }];
const passes = (more = {}) => localPasses({ root, dir, salt: "", ...more });
/** Which of the three would not run now. */
const known = (more = {}) => {
  const p = passes(more);
  return [a, b, all].filter((t) => p.has(t!)).map((t) => t!.label);
};

beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "ember-local-")));
  dir = path.join(root, "node_modules/passes");
  write(".gitignore", "node_modules/\n");
  write("package.json", JSON.stringify({ workspaces: ["packages/*"] }));
  for (const name of ["a", "b"]) {
    write(`packages/${name}/package.json`, JSON.stringify({ name, scripts: { test: "true" } }));
    write(`packages/${name}/src/index.ts`, "1");
  }
  write("docs/x.md", "1");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "x");
  // (A file that is as new as the run counts as edited during it.)
  await Bun.sleep(5);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a check that passed does not run again until one of its files changes", async () => {
  expect(known()).toEqual([]);
  const first = await runScheduled([a!, b!, all!], { passes: passes() });
  expect(first.map((r) => [r.ok, r.reused])).toEqual([[true, undefined], [true, undefined], [true, undefined]]);
  expect((await runScheduled([a!, b!, all!], { passes: passes() })).map((r) => [r.ok, r.reused])).toEqual([[true, true], [true, true], [true, true]]);

  write("packages/a/src/index.ts", "2");
  expect(known()).toEqual(["test (b)"]);
  // The contents count, not whether they are committed.
  git("commit", "-qam", "y");
  expect(known()).toEqual(["test (b)"]);
  write("packages/a/src/index.ts", "1");
  expect(known()).toEqual(["test (a)", "test (b)", "lint"]);

  write("packages/b/src/new.ts", "1");
  expect(known()).toEqual(["test (a)"]);
  unlinkSync(path.join(root, "packages/b/src/new.ts"));
  unlinkSync(path.join(root, "packages/b/src/index.ts"));
  expect(known()).toEqual(["test (a)"]);
  write("packages/b/src/index.ts", "1");

  write("docs/x.md", "2");
  expect(known()).toEqual(["test (a)", "test (b)"]);
  write("package.json", JSON.stringify({ workspaces: ["packages/*"], x: 1 }));
  expect(known()).toEqual([]);
});

test("another command, another machine and --fresh run it again", async () => {
  await runScheduled([a!], { passes: passes() });
  expect(known()).toEqual(["test (a)"]);
  expect(passes().has({ ...a!, args: ["--shard=1/2"] })).toBe(false);
  expect(known({ salt: "other" })).toEqual([]);
  expect(known({ fresh: true })).toEqual([]);
  const now = machine(root, { PATH: process.env.PATH });
  expect(machine(root, { PATH: "elsewhere", EMBER_CHECK_CONCURRENCY: "2" })).toBe(now);
  expect(machine(root, { EMBER_REQUIRE_BROWSER: "1" })).not.toBe(now);
  mkdirSync(path.join(root, "node_modules/.bun/x@1.0.1"), { recursive: true });
  expect(machine(root, {})).not.toBe(now);
});

test("a failure is not stored, and takes an earlier pass back", async () => {
  await runScheduled([a!], { passes: passes() });
  passes().done(a!, false);
  expect(known()).toEqual([]);
  passes().done(a!, false);
  expect(readdirSync(dir)).toEqual([]);
});

test("files that changed while a check ran leave no pass of it", async () => {
  const p = passes();
  // Put back before the end, as one does with a mutant.
  write("packages/a/src/index.ts", "2");
  write("packages/a/src/index.ts", "1");
  for (const t of [a, b, all]) p.done(t!, true);
  expect(known()).toEqual(["test (b)"]);

  await Bun.sleep(5);
  const q = passes();
  write("packages/a/src/new.ts", "1");
  q.done(a!, true);
  unlinkSync(path.join(root, "packages/a/src/new.ts"));
  expect(known()).toEqual(["test (b)"]);
});

test("a pass is of no use after a week", async () => {
  await runScheduled([a!], { passes: passes() });
  const [file] = readdirSync(dir);
  writeFileSync(path.join(dir, file!), JSON.stringify({ at: new Date(Date.now() - 8 * 24 * 3_600_000).toISOString() }));
  expect(known()).toEqual([]);
  writeFileSync(path.join(dir, file!), "{");
  expect(known()).toEqual([]);
});

test("the working tree is read without touching the index", () => {
  write("packages/a/src/index.ts", "2");
  git("add", "-A");
  write("packages/a/src/index.ts", "3");
  write("packages/a/src/new.ts", "1");
  const status = git("status", "--porcelain");
  const tree = workingTree(root);
  expect(git("status", "--porcelain")).toBe(status);
  expect(git("show", `${tree}:packages/a/src/index.ts`)).toBe("3");
  expect(git("show", `${tree}:packages/a/src/new.ts`)).toBe("1");
});

test("every check of this repository is a unit of CI", () => {
  const workspaces = readWorkspaces();
  const units = new Set(Object.keys(keysOf(filesOf(), workspaces)));
  const tasks = [...staticCheckTasks({ dashboard: true, expo: true }), ...buildTestTasks(workspaces.filter((w) => w.hasTest).map((w) => w.name), workspaces), ...MODEL_TASKS];
  expect(tasks.filter((t) => t.unit === undefined || !units.has(t.unit)).map((t) => t.label)).toEqual([]);
  // Only the parts of one suite, and what shares a job, share one.
  const suites = tasks.filter((t) => /^test_(browser|rest):/.test(t.unit!));
  expect(suites.filter((t) => !t.label.includes(t.unit!.split(":")[1]!)).map((t) => t.label)).toEqual([]);
});
