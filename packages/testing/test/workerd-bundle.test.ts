// What a run on the build of the code under test (vitest.workerd-bundle.mjs) says when it fails, and that each run builds from the sources as
// they are. What the build must not change is test/workerd-bundle, in workerd (vitest.workerd-bundle.config.ts).
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const THROWS = path.join(root, "test/workerd-bundle/packages/lib/src/throws.ts");
const builds = () => readdirSync(tmpdir()).filter((name) => name.startsWith("ember-code-"));

async function run(file: string): Promise<string> {
  const args = ["vitest", "run", "-c", "vitest.workerd-bundle.config.ts", "--project", "fails", file];
  return await new Promise((resolve) => {
    execFile("npx", args, { cwd: root, env: { ...process.env, EMBER_BUNDLE_FAILS: "1", NO_COLOR: "1" } }, (_error, stdout, stderr) => resolve(stdout + stderr));
  });
}

test("an error points to the line of the sources, as they are at each run", { timeout: 60_000 }, async () => {
  const source = readFileSync(THROWS, "utf8");
  const line = source.split("\n").findIndex((text) => text.includes("throw new Error")) + 1;
  const first = await run("throws");
  expect(first).toContain("Error: from the sources");
  expect(first).toMatch(new RegExp(`❯ throws test/workerd-bundle/packages/lib/src/throws\\.ts:${line}:\\d+`));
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
  const before = builds();
  const said = await run("computed");
  expect(said).toMatch(/computed\.test\.ts imports .*src\/only-other\.ts, which is not in the build/);
  expect(said).toContain("1 failed");
  // Each run removes its build. (Those of other runs at this moment are not its business.)
  expect(builds().filter((name) => !before.includes(name) && said.includes(name))).toEqual([]);
});
