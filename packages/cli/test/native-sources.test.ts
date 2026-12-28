// What the tests rely on where Node loads the sources of the packages itself (vitest.config.ts, NATIVE; test/native-sources.ts).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as server from "@freecorps/ember-server";
import { expect, it, vi } from "vitest";
import { loadProject } from "../src/config.ts";
import * as sources from "../src/shared-sources.ts";
import { MODULE_MOCKS } from "./native-sources.ts";

const require = createRequire(import.meta.url);
const packages = fileURLToPath(new URL("../../", import.meta.url));

it("the packages are their sources, not a build of them that happens to be there", () => {
  expect(require.resolve("@freecorps/ember-server")).toBe(join(packages, "server/src/index.ts"));
  expect(require.resolve("@freecorps/ember-values")).toBe(join(packages, "values/src/index.ts"));
});

it("a module that a test imports is the one that the sources import: there is no second copy of its state", () => {
  expect((require("../src/shared-sources.ts") as typeof sources).shareDeclarations).toBe(sources.shareDeclarations);
  expect((require("@freecorps/ember-server") as typeof server).AppError).toBe(server.AppError);
});

it("an error of a source says the line and the column of the file", () => {
  let stack = "";
  try {
    loadProject(join(packages, "nowhere"));
  } catch (e) {
    stack = (e as Error).stack!;
  }
  const [, line, column] = /packages\/cli\/src\/config\.ts:(\d+):(\d+)/.exec(stack)!;
  expect(readFileSync(join(packages, "cli/src/config.ts"), "utf8").split("\n")[Number(line) - 1]!.slice(Number(column) - 1)).toMatch(/^new ConfigError\(/);
});

it("a module cannot be replaced here, and the call says so", () => {
  for (const name of MODULE_MOCKS) expect(() => (vi as unknown as Record<string, (path: string) => void>)[name]!("../src/config.ts"), name).toThrow(/project "mocks"/);
});
