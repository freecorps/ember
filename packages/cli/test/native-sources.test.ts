// Which test files have the sources of the packages loaded by Node itself and which by Vite, and what the tests rely on where it is Node
// (vitest.config.ts, NATIVE; test/native-sources.ts).
import { accessSync, constants, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as server from "@freecorps/ember-server";
import { expect, it, vi } from "vitest";
import { loadProject } from "../src/config.ts";
import * as sources from "../src/shared-sources.ts";
import config from "../vitest.config.ts";
import { MODULE_MOCKS } from "./native-sources.ts";

const require = createRequire(import.meta.url);
const packages = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Node loads the files of the codemod and codegen: they walk the syntax tree of a whole app many times, and Vite's module runner makes each
 * call into another module slower. Vite loads every other file: there it is the load that counts, and Vite transforms a source once for all.
 */
const BY_NODE = /^(migrate|codegen)-|^(codegen|native-sources)\.test\.ts$/;
/** Of those, the ones that Vite loads all the same. The config sees it by their text, so one that only writes a mock down is among them. */
const BY_VITE_ALL_THE_SAME = {
  "codegen-ts-crash.test.ts": "replaces `typescript`, to have it crash",
  "migrate-left-out.test.ts": "replaces the codemod's rewrite.ts, to have it fail",
  "migrate-scale.test.ts": "replaces `typescript`, to count what is asked of it",
  "migrate-client.test.ts": "has mocks in the texts that it converts",
  "migrate-client-native.test.ts": "has mocks in the texts that it converts",
  "migrate-test-sync.test.ts": "has mocks in the texts that it converts",
};

it("Node loads the sources for the files of the codemod and codegen, and Vite for every other: each file runs once", () => {
  const projects = config.test!.projects!.map((p) => (p as { test: { name: string; include?: string[]; exclude: string[]; setupFiles?: string[]; server?: object } }).test);
  expect(projects.map((p) => [p.name, p.server !== undefined, p.setupFiles?.[0]])).toEqual([
    ["cli", false, undefined],
    ["native", true, "./test/native-sources.ts"],
    ["codemod", true, "./test/native-sources.ts"],
  ]);
  const [cli, native, codemod] = projects;
  // Not those that this CI job may not read: it does not run them either, and the config cannot know what is in them.
  const readable = (f: string) => {
    try {
      accessSync(join(import.meta.dirname, f), constants.R_OK);
      return true;
    } catch {
      return false;
    }
  };
  const files = readdirSync(import.meta.dirname).filter((f) => f.endsWith(".test.ts") && readable(f));
  expect(files).toContain("native-sources.test.ts");
  const loads = (f: string) => [...(cli!.exclude.includes(`test/${f}`) ? [] : ["Vite"]), ...[native, codemod].flatMap((p) => p!.include!.filter((x) => x === `test/${f}`).map(() => "Node"))];
  expect(Object.fromEntries(files.map((f) => [f, loads(f)]))).toEqual(Object.fromEntries(files.map((f) => [f, [BY_NODE.test(f) && !Object.hasOwn(BY_VITE_ALL_THE_SAME, f) ? "Node" : "Vite"]])));
});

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
  for (const name of MODULE_MOCKS) expect(() => (vi as unknown as Record<string, (path: string) => void>)[name]!("../src/config.ts"), name).toThrow(/project "cli"/);
});
