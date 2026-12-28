// What a run on the build of the code under test (vitest.workerd-bundle.mjs) says when it fails, what it refuses, and what it
// leaves behind. What the build must not change is test/workerd-bundle, in workerd (vitest.workerd-bundle.config.ts).
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const LIB = "test/workerd-bundle/packages/lib/src";
const THROWS = path.join(root, LIB, "throws.ts");

/** The temporary directory of the runs of one test: what they leave there is theirs. */
let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(path.join(tmpdir(), "bundle-test-"))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));
const builds = () => readdirSync(tmp).filter((name) => name.startsWith("ember-code-"));

async function vitest(args: string[], env: Record<string, string> = {}): Promise<string> {
  return await new Promise((resolve) => {
    execFile("npx", ["vitest", ...args, "-c", "vitest.workerd-bundle.config.ts"], { cwd: root, env: { ...process.env, ...env, TMPDIR: tmp, NO_COLOR: "1" } }, (_error, stdout, stderr) => resolve(stdout + stderr));
  });
}
/** A run of one file of test/workerd-bundle/fails. */
const run = (file: string, env: Record<string, string> = {}) => vitest(["run", "--project", "fails"], { EMBER_BUNDLE_FAILS: file, ...env });

test("an error points to the line of the sources, as they are at each run", { timeout: 60_000 }, async () => {
  const source = readFileSync(THROWS, "utf8");
  const line = source.split("\n").findIndex((text) => text.includes("throw new Error")) + 1;
  const first = await run("throws");
  expect(first).toContain("Error: from the sources");
  expect(first).toMatch(new RegExp(`❯ throws ${LIB}/throws\\.ts:${line}:\\d+`));
  try {
    writeFileSync(THROWS, `\n\n${source.replace("from the sources", "from the changed sources")}`);
    const second = await run("throws");
    expect(second).toContain("Error: from the changed sources");
    expect(second).toMatch(new RegExp(`src/throws\\.ts:${line + 2}:\\d+`));
  } finally {
    writeFileSync(THROWS, source);
  }
});

test("a module that the build does not have fails the run, and never becomes a second copy", { timeout: 60_000 }, async () => {
  const said = await run("computed");
  expect(said).toMatch(/computed\.test\.ts imports .*src\/only-other\.ts, which is not in the build/);
  expect(said).toContain("1 failed");
});

test.each([
  ["mocks", 'vi.mock("../packages/lib/src/state.ts")'],
  ["mocks-last", 'vi.mock("../packages/lib/src/state.ts")'],
  ["mocks-platform", 'vi.mock("cloudflare:workers")'],
  ["resets", "vi.resetModules()"],
])("%s: what would not reach the code under test fails the run", { timeout: 60_000 }, async (file, call) => {
  const said = await run(file);
  expect(said).toContain(`${call} does not reach the code under test`);
  expect(said).toContain("Test Files  1 failed (1)");
});

test.each(["parallel", "list"].flatMap((order) => [
  ["setup-mocks", 'vi.mock("../packages/lib/src/state.ts")', order],
  ["setup-resets", "vi.resetModules()", order],
] as const))("%s: the same in a setup file of the project (%s, %s)", { timeout: 60_000 }, async (setup, call, order) => {
  const said = await run("passes", { EMBER_BUNDLE_SETUP: setup, EMBER_BUNDLE_ORDER: order });
  expect(said).toContain(`${call} does not reach the code under test`);
  expect(said).toContain("Test Files  1 failed (1)");
});

test("a setup file begins when the one in front of it has ended, the first being the build's own, also where `parallel` is asked for", { timeout: 60_000 }, async () => {
  expect(await run("passes", { EMBER_BUNDLE_SETUP: "setup-slow,setup-after", EMBER_BUNDLE_ORDER: "parallel" })).toContain("Test Files  1 passed (1)");
});

test("without `isolate`, a refused mock fails its own file, also when the test swallows it, and not the next one", { timeout: 60_000 }, async () => {
  for (const file of ["mocks", "mocks-last", "mocks-caught"]) {
    const said = await run(`${file},passes`);
    expect(said, file).toContain('vi.mock("../packages/lib/src/state.ts") does not reach the code under test');
    expect(said, file).toContain("Test Files  1 failed | 1 passed (2)");
    expect(said, file).toMatch(new RegExp(`FAIL .*fails/${file}\\.test\\.ts`));
  }
});

const STATE = 'vi.mock("../packages/lib/src/state.ts")';
test.each([
  ["a snapshot serializer", { EMBER_BUNDLE_SERIALIZER: "serializer-mocks" }, STATE, ["passes"], "1 failed (1)"],
  // Vitest loads it once for all the files of a worker.
  ["a snapshot serializer, without `isolate`", { EMBER_BUNDLE_SERIALIZER: "serializer-mocks" }, STATE, ["passes", "passes-too"], "1 failed | 1 passed (2)"],
  ["a `diff`", { EMBER_BUNDLE_DIFF: "serializer-mocks" }, STATE, ["passes"], "1 failed (1)"],
  ["a setup file that a later plugin puts in front", { EMBER_BUNDLE_IN_FRONT: "setup-mocks" }, STATE, ["passes"], "1 failed (1)"],
  ["the same without `isolate`", { EMBER_BUNDLE_IN_FRONT: "setup-mocks" }, STATE, ["passes", "passes-too"], "2 failed (2)"],
  ["the same with one behind it", { EMBER_BUNDLE_IN_FRONT: "setup-mocks,setup-slow" }, STATE, ["passes"], "1 failed (1)"],
  ["the same with a module of the platform", { EMBER_BUNDLE_IN_FRONT: "setup-mocks-platform" }, 'vi.mock("cloudflare:workers")', ["passes"], "1 failed (1)"],
] as const)("%s: a mock from before the build's own setup file fails the run", { timeout: 60_000 }, async (_what, env, call, files, failed) => {
  const said = await run(files.join(","), env);
  expect(said).toContain(`${call} does not reach the code under test`);
  expect(said).toContain(`Test Files  ${failed}`);
});

test("a mock from before of what Vitest loads itself stays", { timeout: 60_000 }, async () => {
  expect(await run("sees-mock", { EMBER_BUNDLE_IN_FRONT: "setup-mocks-helper" })).toContain("Test Files  1 passed (1)");
});

test("without `isolate`, a mock of a file that never came to its end is not held against the next one", { timeout: 60_000 }, async () => {
  const said = await run("mocks-skipped,passes,mocks-throws,passes-too,mocks");
  expect(said).toContain("Test Files  2 failed | 2 passed | 1 skipped (5)");
  expect(said).toContain("Error: while it loads");
  // The last one's own is still refused.
  expect(said).toContain(`${STATE} does not reach the code under test`);
  expect([...said.matchAll(/FAIL .*fails\/([\w-]+)\.test\.ts \[/g)].map((m) => m[1]).sort()).toEqual(["mocks", "mocks-throws"]);
});

test("a run removes its build, and those of runs that were killed, but not another run's", { timeout: 60_000 }, async () => {
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const old = `ember-code-${process.pid}-old`;
  const locked = `ember-code-${gone}-locked`;
  for (const name of [`ember-code-${gone}-killed`, locked, old, `ember-code-${process.pid}-running`]) {
    mkdirSync(path.join(tmp, name));
    writeFileSync(path.join(tmp, name, "ember-code.mjs"), "");
  }
  // Two days: the process that has the number now is another.
  utimesSync(path.join(tmp, old), new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
  // As another user's: one that cannot be deleted is left, and does not stop the run.
  chmodSync(path.join(tmp, locked), 0o555);
  try {
    expect(await run("throws")).toContain("Error: from the sources");
    expect(builds().sort()).toEqual([locked, `ember-code-${process.pid}-running`].sort());
  } finally {
    chmodSync(path.join(tmp, locked), 0o755);
  }
});

test("`vitest related` finds the tests of a source", { timeout: 60_000 }, async () => {
  const said = await vitest(["related", `${LIB}/only-other.ts`, "--run", "--project", "bundle", "--reporter=verbose"]);
  expect(said).toContain("workerd-bundle/other.test.ts");
  expect(said).toContain("Test Files  1 passed (1)");
});
